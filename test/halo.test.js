import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AuthError, HaloClient, ValidationError, jwtExp } from '../src/halo.js';
import { AccountManager, NotAllowedError } from '../src/accounts.js';
import { createServer } from '../src/server.js';
import { MAC, makeToken, startFakeHalo, waitFor } from './fake-halo.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
let fake;
let client;
let dir;

function newClient(extra = {}) {
  return new HaloClient({
    email: 'a@example.com',
    password: 'pw',
    clientId: 'test-client',
    backstopFile: path.join(dir, 'backstop.json'),
    log: quiet,
    refreshAfterCommand: 0.02,
    reconnectDelay: 0.05,
    ...extra,
    restUrl: fake.restUrl, // always the fake cloud
    socketUrl: fake.socketUrl,
  });
}

async function connected(extra) {
  client = newClient(extra);
  await client.start();
  await waitFor(() => client.available(MAC));
  return client;
}

const sent = (event) => fake.emits.filter((e) => e.event === event).map((e) => ({ ...JSON.parse(e.payload), acked: e.acked }));

beforeEach(async () => {
  fake = await startFakeHalo();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-'));
});
afterEach(async () => {
  await client?.stop();
  client = null;
  await fake.close();
});

test('logs in, loads bassinets and presets, connects with the token, reads the snapshot', async () => {
  await connected();
  assert.equal(fake.logins, 1);
  assert.deepEqual(client.presets[MAC], ['Calm', 'Deep']); // same-named presets are one
  assert.equal(client.snapshot().bassinets[0].name, 'Nursery');
  assert.equal(client.status, 'Connected');
});

test('state is matched to the bassinet even if HALO formats the MAC differently', async () => {
  fake.snapshot[0].bassinest_id = MAC.toLowerCase().replaceAll(':', '');
  await connected();
  assert.deepEqual(Object.keys(client.states), [MAC]);
  assert.equal(client.snapshot().bassinets[0].hasState, true);
});

test('jwtExp reads the exp claim', () => {
  assert.equal(jwtExp(makeToken(1234)), 1234);
  assert.equal(jwtExp('garbage'), 0);
});

test('a rejected login stops instead of retrying', async () => {
  fake.loginStatus = 401;
  client = newClient();
  await client.start();
  assert.match(client.status, /rejected/);
  assert.equal(fake.logins, 1);
});

test('control payload matches the app: JSON string, action/data envelope, ack requested', async () => {
  await connected();
  client.setControl(MAC, 'MOTION', true, { level: 2, runtime: 45 });
  await waitFor(() => sent('MOTION').length === 1);
  const [msg] = sent('MOTION');
  assert.equal(msg.action, 'MOTION');
  assert.equal(msg.acked, true);
  const d = msg.data;
  assert.equal(typeof d.eventId, 'number');
  assert.deepEqual(
    { mac: d.mac, bassinestId: d.bassinestId, device_id: d.device_id, motionState: d.motionState, previousMotionState: d.previousMotionState, motionRuntimeState: d.motionRuntimeState, motionRuntime: d.motionRuntime, previousMotionRuntimeState: d.previousMotionRuntimeState, motion: d.motion },
    { mac: MAC, bassinestId: 7, device_id: 'test-client', motionState: 1, previousMotionState: 0, motionRuntimeState: 1, motionRuntime: 45, previousMotionRuntimeState: 0, motion: 2 },
  );
  // Unconfirmed writes show immediately and feed the next command's "keep current" fields.
  assert.equal(client.current(MAC).motionState, 1);
  client.setControl(MAC, 'MOTION', undefined, { runtime: 0 });
  await waitFor(() => sent('MOTION').length === 2);
  const second = sent('MOTION')[1].data;
  assert.equal(second.motionState, 1);
  assert.equal(second.motionRuntimeState, 0);
  assert.equal(second.motionRuntime, 30); // the app's default when the timer is off
});

test('values outside the app ranges are refused before sending', async () => {
  await connected();
  assert.throws(() => client.setControl(MAC, 'MOTION', true, { level: 3 }), ValidationError);
  assert.throws(() => client.setControl(MAC, 'MOTION', true, { runtime: 121 }), ValidationError);
  assert.throws(() => client.setControl(MAC, 'SOUND', true, { volume: 4 }), ValidationError);
  assert.throws(() => client.setControl(MAC, 'NIGHT_LIGHT', true, { brightness: 30 }), ValidationError);
  assert.throws(() => client.setGlobalTimer(MAC, 200), ValidationError);
  assert.throws(() => client.setPreset(MAC, { sensitivity: 2 }), ValidationError); // AutoSoothe is off
  client.setControl(MAC, 'SOUND', true, { runtime: 600 }); // sound and lights allow 600
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(fake.emits.map((e) => e.event), ['SOUND']);
});

test('preset falls back to the bassinet preset', async () => {
  await connected();
  client.setPreset(MAC, { on: true });
  await waitFor(() => sent('SOOTHING_PRESET').length === 1);
  assert.equal(sent('SOOTHING_PRESET')[0].data.soothingPresetId, 'Calm');
});

test('Soothe starts low rocking + vibration on the 2 h bassinet timer and saves the backstop', async () => {
  await connected();
  await client.soothe(MAC, true);
  await waitFor(() => sent('VIBRATION').length === 1);
  for (const event of ['MOTION', 'VIBRATION']) {
    const p = event === 'MOTION' ? 'motion' : 'vibration';
    const d = sent(event)[0].data;
    assert.equal(d[`${p}State`], 1);
    assert.equal(d[p], 1);
    assert.equal(d[`${p}Runtime`], 120);
    assert.equal(d[`${p}RuntimeState`], 1);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'backstop.json'), 'utf8'));
  assert.ok(saved[MAC] > Date.now() + 120 * 60_000);
});

test('Soothe refuses to start while anything is moving', async () => {
  fake.snapshot[0].motionState = 1;
  await connected();
  await assert.rejects(client.soothe(MAC, true), ValidationError);
  assert.equal(fake.emits.length, 0);
});

test('backstop sends a stop when motion is still running at the deadline', async () => {
  await connected({ backstopMs: 300 });
  await client.soothe(MAC, true);
  fake.snapshot[0].motionState = 1; // the bassinet timer "missed"
  fake.snapshot[0].vibrationState = 1;
  client.refreshSoon();
  await waitFor(() => sent('MOTION').some((m) => m.data.motionState === 0), 3000);
  assert.ok(sent('VIBRATION').some((m) => m.data.vibrationState === 0));
  assert.deepEqual(client.deadlines, {});
});

test('backstop just clears when fresh state shows the timer worked', async () => {
  await connected({ backstopMs: 300 });
  await client.soothe(MAC, true);
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(client.deadlines, {});
  assert.equal(sent('MOTION').length, 1); // only the start
});

test('a saved backstop survives a restart', async () => {
  fs.writeFileSync(path.join(dir, 'backstop.json'), JSON.stringify({ [MAC]: Date.now() - 1000 }));
  fake.snapshot[0].motionState = 1;
  await connected();
  await waitFor(() => sent('MOTION').some((m) => m.data.motionState === 0));
});

test('reconnects after the server drops the socket', async () => {
  await connected();
  for (const s of fake.io.of('/').sockets.values()) s.disconnect(true);
  await waitFor(() => !client.connected);
  assert.equal(client.available(MAC), false); // state cleared until a fresh snapshot
  await waitFor(() => client.available(MAC), 5000);
});

function newAccounts({ clientOptions, ...extra } = {}) {
  return new AccountManager({
    dataDir: dir,
    key: 'test-key',
    log: quiet,
    ...extra,
    // Always the fake cloud, whatever else a test overrides.
    clientOptions: { refreshAfterCommand: 0.02, reconnectDelay: 0.05, ...clientOptions, restUrl: fake.restUrl, socketUrl: fake.socketUrl },
  });
}

async function startWeb(accounts) {
  const server = createServer({ accounts, secret: 'x'.repeat(32), log: quiet });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = (email, password) =>
    fetch(`${base}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ email, password }) });
  return { server, base, signIn };
}

test('web: HALO login is the sign-in, then the command API works for that account', async () => {
  const accounts = newAccounts();
  const { server, base, signIn } = await startWeb(accounts);
  try {
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/`, { redirect: 'manual' })).headers.get('location'), '/login');

    fake.loginStatus = 401;
    assert.equal((await signIn('a@example.com', 'nope')).headers.get('location'), '/login?error=wrong');
    fake.loginStatus = 200;

    const login = await signIn('a@example.com', 'pw');
    assert.equal(login.headers.get('location'), '/');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    client = accounts.get(AccountManager.idFor('a@example.com'));
    await waitFor(() => client.available(MAC));

    const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
    assert.equal(state.account, 'a@example.com');
    assert.equal(state.bassinets[0].mac, MAC);

    const post = (body, type = 'application/json') => fetch(`${base}/api/command`, { method: 'POST', headers: { cookie, 'Content-Type': type }, body: JSON.stringify(body) });
    assert.equal((await post({ action: 'control', mac: MAC, control: 'NIGHT_LIGHT', on: true, brightness: 50 })).status, 200);
    await waitFor(() => sent('NIGHT_LIGHT').length === 1);
    assert.equal(sent('NIGHT_LIGHT')[0].data.nightLightBrightness, 50);
    assert.equal((await post({ action: 'control', mac: MAC, control: 'MOTION', level: 9 })).status, 400);
    assert.equal((await post({ action: 'control', mac: MAC, control: 'MOTION', on: 'yes' })).status, 400);
    assert.equal((await post({ action: 'off', mac: MAC }, 'text/plain')).status, 415);

    const [id, expires] = cookie.slice('session='.length).split('.');
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: `session=${id}.${expires}.AAAA` } })).status, 401);

    await fetch(`${base}/logout`, { method: 'POST', redirect: 'manual', headers: { cookie } });
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 401);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')), {});
  } finally {
    await accounts.stopAll();
    server.close();
  }
});

test('accounts: password is encrypted at rest and the account comes back after a restart', async () => {
  const first = newAccounts();
  const id = await first.signIn(' A@Example.com ', 'secret-pw');
  await first.stopAll();
  const raw = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8');
  assert.ok(!raw.includes('secret-pw'));

  const second = newAccounts();
  second.startAll();
  client = second.get(id);
  assert.equal(client.password, 'secret-pw');
  await waitFor(() => client.available(MAC));
  assert.equal(id, AccountManager.idFor('a@example.com')); // email case and spaces don't matter

  const wrongKey = newAccounts({ key: 'other' });
  wrongKey.startAll(); // can't decrypt: skipped, not crashed
  assert.equal(wrongKey.get(id), undefined);
});

test('accounts: ALLOWED_EMAILS refuses other HALO accounts', async () => {
  const accounts = newAccounts({ allowedEmails: ['me@example.com'] });
  await assert.rejects(accounts.signIn('someone@example.com', 'pw'), NotAllowedError);
  assert.equal(fake.logins, 0); // refused before contacting HALO
});

test('accounts: too many wrong passwords from one address are slowed to a stop', async () => {
  const { server, signIn } = await startWeb(newAccounts());
  try {
    fake.loginStatus = 401;
    for (let i = 0; i < 5; i++) await signIn('a@example.com', 'nope');
    assert.equal((await signIn('a@example.com', 'nope')).headers.get('location'), '/login?error=wait');
    assert.equal(fake.logins, 5);
  } finally {
    server.close();
  }
});

test('accounts: signing out mid-Soothe keeps the safety stop running, then forgets the login', async () => {
  const accounts = newAccounts({ clientOptions: { backstopMs: 400 } });
  const id = await accounts.signIn('a@example.com', 'pw');
  client = accounts.get(id);
  await waitFor(() => client.available(MAC));
  await client.soothe(MAC, true);
  await accounts.signOut(id);
  assert.equal(accounts.get(id), undefined); // signed out right away
  assert.ok(accounts.accounts[id].forgetWhenIdle); // login kept for the backstop
  fake.snapshot[0].motionState = 1; // the bassinet timer "missed"
  await waitFor(() => sent('MOTION').some((m) => m.data.motionState === 0), 3000);
  await waitFor(() => !accounts.accounts[id]);
  assert.equal(fs.existsSync(path.join(dir, `backstop-${id}.json`)), false);
});

test('AuthError is exported for callers', () => assert.ok(new AuthError('x') instanceof Error));
