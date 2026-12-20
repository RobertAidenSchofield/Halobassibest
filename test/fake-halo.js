// A local stand-in for the HALO cloud: REST login/account/presets plus a socket.io server.
// Tests never touch the real cloud or a real bassinet.

import http from 'node:http';
import { Server } from 'socket.io';

export const MAC = 'AA:BB:CC:00:00:01'; // fake

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const makeToken = (expSeconds = Math.floor(Date.now() / 1000) + 3600) => `${b64({ alg: 'none' })}.${b64({ exp: expSeconds })}.sig`;

export async function startFakeHalo() {
  const fake = {
    logins: 0,
    loginStatus: 200,
    token: makeToken(),
    emits: [], // { event, payload, acked }
    snapshot: [{ bassinest_id: MAC, bassinestConnected: 1, motionState: 0, vibrationState: 0, motion: 1, vibration: 1 }],
    io: null,
  };

  const rest = http.createServer((req, res) => {
    const json = (code, body) => (res.writeHead(code, { 'Content-Type': 'application/json' }), res.end(JSON.stringify(body)));
    if (req.url === '/api/auth/login') {
      fake.logins += 1;
      return fake.loginStatus === 200 ? json(200, { accessToken: fake.token }) : json(fake.loginStatus, { message: 'Invalid credentials' });
    }
    if (req.headers.authorization !== `Bearer ${fake.token}`) return json(401, {});
    if (req.url === '/api/user/accountInformation') return json(200, { account: { bassinests: [{ id: 7, mac: MAC, device_name: 'Nursery' }] } });
    if (req.url.startsWith('/api/soothingPresetInfo/')) {
      return json(200, { allPresets: [{ soothingPresetName: 'Calm' }, { soothingPresetName: 'Calm' }, { soothingPresetName: 'Deep' }], presetAssociatedWithMac: { soothingPresetId: 'Calm' } });
    }
    json(404, {});
  });

  const sockHttp = http.createServer();
  const io = new Server(sockHttp);
  fake.io = io;
  io.use((socket, next) => (socket.handshake.auth?.token === fake.token ? next() : next(new Error('bad token'))));
  io.on('connection', (socket) => {
    socket.onAny((event, ...args) => {
      const ack = typeof args.at(-1) === 'function' ? args.pop() : null;
      if (event === 'DEVICE_SETTINGS_AND_STATES') return socket.emit(event, fake.snapshot);
      fake.emits.push({ event, payload: args[0], acked: Boolean(ack) });
      ack?.({ ok: true });
    });
  });

  await Promise.all([rest, sockHttp].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  fake.restUrl = `http://127.0.0.1:${rest.address().port}`;
  fake.socketUrl = `http://127.0.0.1:${sockHttp.address().port}`;
  fake.close = async () => {
    io.close();
    rest.close();
  };
  return fake;
}

export const waitFor = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting');
};
