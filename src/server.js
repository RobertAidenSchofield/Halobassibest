// Web server: site password, live state over Server-Sent Events, and a small command API.
// Uses only Node's built-in http module; the HALO login never reaches the browser.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotAllowedError } from './accounts.js';
import { AuthError, PREFIX, ValidationError } from './halo.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const OPEN_FILES = new Set(['/login.html', '/style.css', '/manifest.webmanifest', '/icon-180.png', '/icon-512.png']);
const SESSION_DAYS = 30;
const VERSION = (process.env.APP_VERSION || 'dev').slice(0, 7);
/** What the page gets: the account's state plus which build is running. */
const view = (client) => ({ ...client.snapshot(), version: VERSION });

const MAX_FAILURES = 5; // per address per 15 minutes
const FAILURE_WINDOW = 15 * 60_000;

export function createServer({ accounts, secret, log = console }) {
  const failures = new Map(); // remote address -> { count, since }

  const sign = (value) => crypto.createHmac('sha256', secret).update(value).digest('base64url');
  const makeSession = (id) => {
    const value = `${id}.${Date.now() + SESSION_DAYS * 86_400_000}`;
    return `${value}.${sign(value)}`;
  };
  /** The account id in a valid session cookie, or null. */
  const sessionId = (req) => {
    const cookie = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')));
    const [id, expires, mac] = (cookie.session ?? '').split('.');
    if (!id || !expires || !mac || Number(expires) < Date.now()) return null;
    return safeEqual(mac, sign(`${id}.${expires}`)) ? id : null;
  };
  const tooManyFailures = (addr) => {
    const f = failures.get(addr);
    if (f && Date.now() - f.since > FAILURE_WINDOW) failures.delete(addr);
    return (failures.get(addr)?.count ?? 0) >= MAX_FAILURES;
  };
  const failed = (addr) => {
    const f = failures.get(addr) ?? { count: 0, since: Date.now() };
    f.count += 1;
    failures.set(addr, f);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    try {
      if (url.pathname === '/healthz') return send(res, 200, 'ok');

      if (url.pathname === '/login' && req.method === 'POST') {
        const addr = req.socket.remoteAddress;
        if (tooManyFailures(addr)) return redirect(res, '/login?error=wait');
        const form = new URLSearchParams(await readBody(req, 4096));
        try {
          const id = await accounts.signIn(form.get('email'), form.get('password'));
          failures.delete(addr);
          const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
          res.setHeader('Set-Cookie', `session=${makeSession(id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
          return redirect(res, '/');
        } catch (err) {
          if (err instanceof AuthError || err instanceof NotAllowedError || err instanceof ValidationError) {
            failed(addr);
            await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
            return redirect(res, `/login?error=${err instanceof NotAllowedError ? 'notallowed' : 'wrong'}`);
          }
          log.warn(`HALO sign-in failed: ${err.message}`);
          return redirect(res, '/login?error=down');
        }
      }
      if (url.pathname === '/login') return serveFile(res, '/login.html');
      if (url.pathname === '/logout' && req.method === 'POST') {
        const id = sessionId(req);
        if (id) await accounts.signOut(id);
        res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
        return redirect(res, '/login');
      }
      if (OPEN_FILES.has(url.pathname)) return serveFile(res, url.pathname);

      const id = sessionId(req);
      const client = id && accounts.get(id);
      if (!client) {
        if (url.pathname.startsWith('/api/')) return sendJSON(res, 401, { error: 'Sign in again' });
        return redirect(res, '/login');
      }

      if (url.pathname === '/' || url.pathname === '/index.html') return serveFile(res, '/index.html');
      if (url.pathname === '/app.js') return serveFile(res, '/app.js');
      if (url.pathname === '/api/state') return sendJSON(res, 200, view(client));
      if (url.pathname === '/api/events') return stream(req, res, client);
      if (url.pathname === '/api/command' && req.method === 'POST') {
        // A JSON body can't be sent cross-site without CORS, which we never allow.
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
          return sendJSON(res, 415, { error: 'JSON only' });
        }
        const command = JSON.parse(await readBody(req, 4096));
        await runCommand(client, command);
        return sendJSON(res, 200, { ok: true });
      }
      return send(res, 404, 'Not found');
    } catch (err) {
      const known = err instanceof ValidationError || err instanceof SyntaxError || err.message === 'HALO cloud not connected';
      if (!known) log.error(err);
      return sendJSON(res, known ? 400 : 500, { error: known ? err.message : 'Something went wrong' });
    }
  });
  return server;
}

/** Live state for one account over Server-Sent Events, with bursts coalesced into one push. */
function stream(req, res, client) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(`data: ${JSON.stringify(view(client))}\n\n`);
  let pending = null;
  const push = () => {
    pending ??= setTimeout(() => {
      pending = null;
      res.write(`data: ${JSON.stringify(view(client))}\n\n`);
    }, 100);
  };
  const end = () => res.end(); // signed out or replaced: the page reconnects or goes to sign-in
  const keepalive = setInterval(() => res.write(': keepalive\n\n'), 25_000);
  client.on('change', push);
  client.once('stopped', end);
  req.on('close', () => {
    client.off('change', push);
    client.off('stopped', end);
    clearTimeout(pending);
    clearInterval(keepalive);
  });
}

const isInt = (v) => v === undefined || Number.isInteger(v);
const isBool = (v) => v === undefined || typeof v === 'boolean';

/** Maps a JSON command from the page onto the HALO client, checking types first. */
export async function runCommand(client, cmd) {
  const { action, mac } = cmd ?? {};
  if (typeof mac !== 'string') throw new ValidationError('mac missing');
  client.bassinet(mac);
  switch (action) {
    case 'control': {
      const { control, on, level, runtime, brightness, sound, volume } = cmd;
      if (!PREFIX[control]) throw new ValidationError('Unknown control');
      if (!isBool(on) || ![level, runtime, brightness, sound, volume].every(isInt)) throw new ValidationError('Bad value');
      return client.setControl(mac, control, on, { level, runtime, brightness, sound, volume });
    }
    case 'master':
      if (!Number.isInteger(cmd.minutes)) throw new ValidationError('Bad value');
      return client.setGlobalTimer(mac, cmd.minutes);
    case 'preset': {
      const { on, auto, sensitivity, presetId } = cmd;
      if (!isBool(on) || !isBool(auto) || !isInt(sensitivity) || !(presetId === undefined || typeof presetId === 'string')) {
        throw new ValidationError('Bad value');
      }
      return client.setPreset(mac, { on, auto, sensitivity, presetId });
    }
    case 'soothe':
      if (typeof cmd.on !== 'boolean') throw new ValidationError('Bad value');
      return client.soothe(mac, cmd.on);
    case 'off':
      return client.turnEverythingOff(mac);
    default:
      throw new ValidationError('Unknown action');
  }
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > limit) {
        reject(new ValidationError('Too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function serveFile(res, name) {
  const file = path.join(PUBLIC, name);
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const send = (res, code, text) => (res.writeHead(code, { 'Content-Type': 'text/plain' }), res.end(text));
const sendJSON = (res, code, obj) => (res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }), res.end(JSON.stringify(obj)));
const redirect = (res, to) => (res.writeHead(303, { Location: to }), res.end());
