import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AccountManager } from '../src/accounts.js';
import { createServer } from '../src/server.js';
import { UserStore } from '../src/users.js';
import { MAC, startFakeHalo, waitFor } from './fake-halo.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const PW = 'correct horse battery';
const HALO = { email: 'a@example.com', password: 'pw' };
let fake, dir, accounts, users, server, base;

async function start({ publicUrl } = {}) {
  accounts = new AccountManager({ dataDir: dir, key: 'k', log: quiet, clientOptions: { refreshAfterCommand: 0.02, restUrl: fake.restUrl, socketUrl: fake.socketUrl } });
  users = new UserStore({ dataDir: dir });
  server = createServer({ accounts, users, publicUrl: publicUrl && new URL(publicUrl), log: quiet });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
beforeEach(async () => {
  fake = await startFakeHalo();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-web-'));
  await start();
});
afterEach(async () => {
  await accounts.stopAll();
  server.closeAllConnections();
  server.close();
  await fake.close();
});

/** A browser: keeps its cookie. */
function browser(headers = {}) {
  const b = { cookie: '' };
  const go = async (url, opts = {}) => {
    const resp = await fetch(base + url, { redirect: 'manual', ...opts, headers: { cookie: b.cookie, ...headers, ...opts.headers } });
    const set = resp.headers.get('set-cookie');
    if (set) b.cookie = set.split(';')[0];
    return resp;
  };
  b.get = go;
  b.post = (name, body = {}, extra = {}) => go(`/api/${name}`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...extra } });
  return b;
}
async function admin(headers) {
  const b = browser(headers);
  assert.equal((await b.post('setup', { code: users.setupCode, username: 'Robert', password: PW })).status, 200);
  return b;
}
async function invited(by, username) {
  const { path: p } = await (await by.post('invite')).json();
  const b = browser();
  assert.equal((await b.post('join', { code: p.split('#')[1], username, password: PW })).status, 200);
  return b;
}
const to = async (b, url) => (await b.get(url)).headers.get('location');

test('the whole way in: setup code, website login, HALO login, controls', async () => {
  const b = browser();
  assert.equal(await to(b, '/'), '/login');
  assert.equal(await to(b, '/login'), '/setup');
  assert.equal((await b.post('setup', { code: 'guess', username: 'x1', password: PW })).status, 400);
  assert.equal((await b.post('setup', { code: users.setupCode, username: 'Robert', password: 'short' })).status, 400);
  assert.equal((await b.post('setup', { code: users.setupCode, username: 'Robert', password: PW })).status, 200);
  assert.equal(users.setupCode, null);
  assert.equal((await b.post('setup', { code: null, username: 'evil', password: PW })).status, 400);

  assert.equal(await to(b, '/'), '/connect');
  assert.equal((await b.get('/api/state')).status, 401);
  assert.equal((await b.post('command', { action: 'off', mac: MAC })).status, 401);
  fake.loginStatus = 401;
  assert.equal((await b.post('halo', HALO)).status, 403);
  fake.loginStatus = 200;
  assert.equal((await b.post('halo', HALO)).status, 200);
  assert.equal((await b.get('/')).status, 200);
  await waitFor(() => accounts.get(AccountManager.idFor(HALO.email))?.available(MAC));

  const state = await (await b.get('/api/state')).json();
  assert.equal(state.user, 'Robert');
  assert.equal(state.account, HALO.email);
  assert.equal((await b.post('command', { action: 'control', mac: MAC, control: 'NIGHT_LIGHT', on: true, brightness: 50 })).status, 200);
  await waitFor(() => fake.emits.some((e) => e.event === 'NIGHT_LIGHT'));
  for (const bad of [{ control: 'MOTION', level: 9 }, { control: 'MOTION', on: 'yes' }, { control: '__proto__' }]) {
    assert.equal((await b.post('command', { action: 'control', mac: MAC, ...bad })).status, 400);
  }
  assert.equal((await b.post('command', { action: 'off', mac: '__proto__' })).status, 400);

  // Signing out keeps the HALO connection, so the safety stop keeps working.
  const old = b.cookie;
  await b.post('logout');
  assert.equal((await browser({ cookie: old }).get('/api/state')).status, 401); // the old cookie is dead, not just cleared
  assert.ok(accounts.get(AccountManager.idFor(HALO.email)));
  const again = browser();
  assert.equal((await again.post('login', { username: 'robert', password: PW })).status, 200);
  assert.equal((await again.get('/api/state')).status, 200);
});

test('passwords, sessions and codes are not stored readable', async () => {
  const b = await admin();
  const { path: p } = await (await b.post('invite')).json();
  const raw = fs.readFileSync(path.join(dir, 'users.json'), 'utf8');
  for (const secret of [PW, b.cookie.split('=')[1], p.split('#')[1]]) assert.ok(!raw.includes(secret));
});

test('invites work once; invited people are not admins and only see their own HALO', async () => {
  const a = await admin();
  await a.post('halo', HALO);
  const { path: p } = await (await a.post('invite')).json();
  const code = p.split('#')[1];
  const results = await Promise.all([1, 2].map((n) => browser().post('join', { code, username: `guest${n}`, password: PW })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  assert.equal((await browser().post('join', { code: 'made-up', username: 'guest3', password: PW })).status, 400);

  const g = await invited(a, 'sam');
  for (const action of ['invite', 'reset', 'remove']) assert.equal((await g.post(action, {})).status, 403);
  assert.equal((await (await g.get('/api/me')).json()).people, null);
  assert.equal(await to(g, '/'), '/connect');
  for (const action of ['invite', 'command', 'halo']) assert.equal((await browser().post(action)).status, 401);
});

test('a shared HALO login is forgotten only when the last person is unlinked', async () => {
  const a = await admin();
  const g = await invited(a, 'sam');
  await a.post('halo', HALO);
  await g.post('halo', HALO);
  await a.post('halo-disconnect');
  const id = AccountManager.idFor(HALO.email);
  assert.ok(accounts.get(id));
  const sam = users.list().find((u) => u.name === 'sam');
  assert.equal((await a.post('remove', { id: sam.id })).status, 200);
  assert.equal(accounts.get(id), undefined);
  assert.equal((await g.get('/api/me')).status, 401);
  assert.equal((await a.post('remove', { id: users.list()[0].id })).status, 400); // not yourself
});

test('changing or resetting a password signs out other devices', async () => {
  const a = await admin();
  const other = browser();
  await other.post('login', { username: 'Robert', password: PW });
  assert.equal((await a.post('password', { current: 'wrong', password: `${PW}2` })).status, 403);
  assert.equal((await a.post('password', { current: PW, password: `${PW}2` })).status, 200);
  assert.equal((await a.get('/api/me')).status, 200);
  assert.equal((await other.get('/api/me')).status, 401);

  // The command-line way back in, used while the server is running.
  const out = execFileSync('node', ['src/reset-password.js', 'ROBERT'], { env: { ...process.env, DATA_DIR: dir, PUBLIC_URL: 'https://x.example.com' } }).toString();
  const code = /https:\/\/x\.example\.com\/join#(\S+)/.exec(out)[1];
  assert.deepEqual(await (await other.post('code', { code })).json(), { kind: 'reset', name: 'Robert' });
  assert.equal((await other.post('join', { code, password: `${PW}3` })).status, 200);
  assert.equal((await a.get('/api/me')).status, 401);
});

test('live updates stop when that session ends', async () => {
  const a = await admin();
  await a.post('halo', HALO);
  const resp = await a.get('/api/events');
  assert.equal(resp.headers.get('x-accel-buffering'), 'no');
  const reader = resp.body.getReader();
  await reader.read();
  await a.post('logout');
  accounts.get(AccountManager.idFor(HALO.email)).emit('change');
  let done = false;
  while (!done) ({ done } = await reader.read());
});

test('wrong passwords are blocked per real address, and the address cannot be faked', async () => {
  await admin();
  const wrong = (xff) => browser({ 'x-forwarded-for': xff }).post('login', { username: 'Robert', password: 'nope' });
  // No proxy configured: the header is ignored.
  const direct = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => wrong(`9.9.9.${n}`)));
  assert.deepEqual(direct.map((r) => r.status).sort(), [403, 403, 403, 403, 403, 429, 429]);

  server.close();
  await start({ publicUrl: 'https://bassinet.example.com' });
  for (let i = 0; i < 5; i++) assert.equal((await wrong(`1.1.1.${i}, 5.5.5.5`)).status, 403);
  assert.equal((await wrong('8.8.8.8, 5.5.5.5')).status, 429); // only the proxy's entry counts
  assert.equal((await wrong('6.6.6.6')).status, 403); // someone else is unaffected
  for (let i = 0; i < 5; i++) assert.equal((await wrong(`2001:db8:1:2::${i}`)).status, 403);
  assert.equal((await wrong('2001:db8:1:2:ffff::1')).status, 429); // same IPv6 network
});

test('behind the proxy: Secure cookie, HSTS, http is sent to https', async () => {
  server.close();
  await start({ publicUrl: 'https://bassinet.example.com' });
  const raw = (method, url, headers, body = '') => new Promise((resolve, reject) => {
    const s = net.connect(server.address().port, '127.0.0.1');
    let out = '';
    s.on('data', (d) => (out += d)).on('end', () => resolve(out)).on('error', reject);
    s.write(`${method} ${url} HTTP/1.1\r\n${Object.entries({ Connection: 'close', 'Content-Length': body.length, ...headers }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`);
  });
  const Host = 'bassinet.example.com';
  assert.match(await raw('GET', '/login', { Host, 'X-Forwarded-Proto': 'http' }), /303[\s\S]*Location: https:\/\/bassinet\.example\.com/);
  const setup = await raw('POST', '/api/setup', { Host, 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json', Origin: `https://${Host}` }, JSON.stringify({ code: users.setupCode, username: 'Robert', password: PW }));
  assert.match(setup, /200 OK/);
  assert.match(setup, /Set-Cookie: session=[^\r]*HttpOnly[^\r]*Secure/);
  assert.match(setup, /Strict-Transport-Security/);
  // Odd request lines get an error, and the server keeps running.
  for (const url of ['//', '//[', 'http://[/', '/%', '/../src/index.js']) assert.match(await raw('GET', url, { Host }), /HTTP\/1\.1 (3|4)\d\d/);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('requests from other websites are refused', async () => {
  const a = await admin();
  for (const h of [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.equal((await a.post('invite', {}, h)).status, 403);
  }
  assert.equal((await a.post('invite', {}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await a.post('invite', {}, { Origin: base })).status, 200);
  assert.match((await a.get('/account')).headers.get('content-security-policy'), /frame-ancestors 'none'/);
});

test('upgrade: a single saved HALO login goes to the first admin', async () => {
  await accounts.signIn(HALO.email, HALO.password);
  const a = await admin();
  assert.equal((await (await a.get('/api/me')).json()).halo, HALO.email);
});

test('a damaged users.json stops the server instead of reopening setup', () => {
  fs.writeFileSync(path.join(dir, 'users.json'), '{oops');
  assert.throws(() => new UserStore({ dataDir: dir }));
});
