// Web server: website login, HALO linking, live state over Server-Sent Events, and a small command API.
// Uses only Node's built-in http module; the HALO login never reaches the browser.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotAllowedError } from './accounts.js';
import { AuthError, PREFIX, ValidationError } from './halo.js';
import { SESSION_DAYS } from './users.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const OPEN_FILES = new Set(['/style.css', '/auth.js', '/manifest.webmanifest', '/icon-180.png', '/icon-512.png']);
const VERSION = (process.env.APP_VERSION || 'dev').slice(0, 7);
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

const MAX_FAILURES = 5; // per address (or per user, for HALO logins) per 15 minutes
const FAILURE_WINDOW = 15 * 60_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Counts failed tries. An attempt is counted before it's checked, so parallel tries can't slip by. */
class Limiter {
  constructor() {
    this.tries = new Map(); // key -> { count, since }
  }

  async attempt(key, fn) {
    const now = Date.now();
    for (const [k, t] of this.tries) if (now - t.since > FAILURE_WINDOW) this.tries.delete(k);
    const t = this.tries.get(key) ?? { count: 0, since: now };
    if (t.count >= MAX_FAILURES) throw new HttpError(429, 'Too many tries. Wait 15 minutes and try again.');
    t.count += 1;
    this.tries.set(key, t);
    const result = await fn();
    this.tries.delete(key);
    return result;
  }
}

/**
 * @param {object} o
 * @param {AccountManager} o.accounts  linked HALO logins
 * @param {UserStore} o.users          website accounts and sessions
 * @param {URL} [o.publicUrl]          the https:// address when behind a reverse proxy. Setting it
 *   also means X-Forwarded-For is believed, so only the proxy should be able to reach this port.
 */
export function createServer({ accounts, users, publicUrl = null, log = console }) {
  const limiter = new Limiter();

  /** Who is asking, for rate limits. The proxy appends the real address, so only the last entry counts. */
  const address = (req) => {
    const forwarded = publicUrl && req.headers['x-forwarded-for']?.split(',').at(-1).trim();
    const addr = (forwarded || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!addr.includes(':')) return addr;
    // One IPv6 household has a whole /64, so count that as one address.
    const [head, tail] = addr.split('::');
    const parts = head ? head.split(':') : [];
    if (tail !== undefined) {
      const end = tail ? tail.split(':') : [];
      while (parts.length + end.length < 8) parts.push('0');
      parts.push(...end);
    }
    return parts.slice(0, 4).join(':');
  };
  const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || (publicUrl && req.headers.host === publicUrl.host);

  const cookieOf = (req) => /(?:^|;\s*)session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const setSession = (req, res, value) =>
    res.setHeader('Set-Cookie', `session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${value ? SESSION_DAYS * 86400 : 0}${isHttps(req) ? '; Secure' : ''}`);
  const signIn = (req, res, userId) => {
    setSession(req, res, users.startSession(userId));
    return { ok: true };
  };

  /** Refuses requests another website made the browser send. */
  const checkOrigin = (req) => {
    const site = req.headers['sec-fetch-site'];
    if (site === 'same-origin') return;
    const origin = req.headers.origin;
    const host = origin && URL.canParse(origin) ? new URL(origin).host : null;
    if (site || (origin && host !== req.headers.host && host !== publicUrl?.host)) throw new HttpError(403, 'Refused: request came from another site');
  };

  /** Unlinks a HALO login; it's forgotten once no other website user is linked to it. */
  const unlink = async (haloId) => {
    if (haloId && !users.list().some((u) => u.haloId === haloId)) await accounts.signOut(haloId);
  };

  const link = (code) => ({ path: `/join#${code}`, base: publicUrl?.origin ?? null });

  // POST /api/<name>. Signed-out routes first.
  const open = {
    login: async (req, res, body) => {
      const id = await limiter.attempt(address(req), async () => {
        const found = await users.verify(body.username, body.password);
        if (!found) throw new HttpError(403, 'Wrong username or password');
        return found;
      });
      return signIn(req, res, id);
    },
    setup: async (req, res, body) => {
      const id = await limiter.attempt(address(req), () => users.setup(body.code, body.username, body.password));
      // Upgrading from a version without website accounts: whoever has the setup code runs this
      // server, so a single saved HALO login is theirs. With several we can't tell, so drop them.
      const saved = Object.keys(accounts.accounts);
      if (saved.length === 1 && accounts.get(saved[0])) users.link(id, saved[0]);
      else await accounts.prune([]);
      return signIn(req, res, id);
    },
    code: async (req, res, body) => {
      const { kind, name } = await limiter.attempt(address(req), async () => users.checkCode(body.code));
      return { kind, name };
    },
    join: async (req, res, body) => signIn(req, res, await users.redeem(body.code, body.username, body.password)),
  };
  const signedIn = {
    logout: async (req, res) => {
      users.endSession(cookieOf(req));
      setSession(req, res, '');
      return { ok: true };
    },
    password: async (req, res, body, user) => {
      await limiter.attempt(`password:${user.id}`, async () => {
        if (!(await users.changePassword(user.id, body.current, body.password))) throw new HttpError(403, "Your current password isn't right");
      });
      return signIn(req, res, user.id); // changing it signed out every device, this one included
    },
    halo: async (req, res, body, user) => {
      let haloId;
      try {
        haloId = await limiter.attempt(`halo:${user.id}`, () => accounts.signIn(body.email, body.password));
      } catch (err) {
        if (err instanceof AuthError) throw new HttpError(403, "HALO didn't accept that email and password.");
        if (err instanceof NotAllowedError) throw new HttpError(403, "This server isn't set up for that HALO account.");
        if (err instanceof ValidationError || err instanceof HttpError) throw err;
        log.warn(`HALO sign-in failed: ${err.message}`);
        throw new HttpError(502, "Couldn't reach HALO. Try again in a minute.");
      }
      users.link(user.id, haloId);
      if (user.haloId !== haloId) await unlink(user.haloId);
      return { ok: true };
    },
    'halo-disconnect': async (req, res, body, user) => {
      users.link(user.id, null);
      await unlink(user.haloId);
      return { ok: true };
    },
  };
  const admin = {
    invite: async () => link(users.createCode('invite')),
    reset: async (req, res, body) => link(users.createCode('reset', body.id)),
    remove: async (req, res, body, user) => {
      if (body.id === user.id) throw new ValidationError("You can't remove your own account");
      const haloId = users.list().find((u) => u.id === body.id)?.haloId;
      users.remove(body.id);
      await unlink(haloId);
      return { ok: true };
    },
  };

  const view = (user, client) => ({ ...client.snapshot(), user: user.name, version: VERSION });

  /** Live state over Server-Sent Events, with bursts coalesced into one push. */
  const stream = (req, res, user, client) => {
    // X-Accel-Buffering: nginx (which Synology's reverse proxy is) must not hold updates back.
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const allowed = () => users.session(cookieOf(req))?.haloId === user.haloId; // signed out or unlinked elsewhere?
    const write = (text) => (allowed() ? res.write(text) : res.end());
    const state = () => `data: ${JSON.stringify(view(user, client))}\n\n`;
    write(state());
    let pending = null;
    const push = () => {
      pending ??= setTimeout(() => {
        pending = null;
        write(state());
      }, 100);
    };
    const end = () => res.end(); // unlinked or replaced: the page reconnects or goes to sign-in
    const keepalive = setInterval(() => write(': keepalive\n\n'), 25_000);
    client.on('change', push);
    client.once('stopped', end);
    res.on('close', () => {
      client.off('change', push);
      client.off('stopped', end);
      clearTimeout(pending);
      clearInterval(keepalive);
    });
  };

  const handle = async (req, res) => {
    const { pathname } = new URL(req.url, 'http://local');
    if (pathname === '/healthz') return send(res, 200, 'ok');

    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    if (publicUrl && req.headers.host === publicUrl.host) {
      if (req.headers['x-forwarded-proto'] === 'http') return redirect(res, publicUrl.origin); // never send passwords in the clear
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }

    const user = users.session(cookieOf(req));
    const client = user?.haloId && accounts.get(user.haloId);

    if (req.method === 'POST') {
      checkOrigin(req);
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'JSON only');
      const name = pathname.startsWith('/api/') ? pathname.slice(5) : '';
      const body = JSON.parse(await readBody(req, 4096));
      if (!body || typeof body !== 'object') throw new HttpError(400, 'Bad request');
      if (Object.hasOwn(open, name)) return sendJSON(res, 200, await open[name](req, res, body));
      if (!user) throw new HttpError(401, 'Sign in again');
      if (Object.hasOwn(signedIn, name)) return sendJSON(res, 200, await signedIn[name](req, res, body, user));
      if (Object.hasOwn(admin, name)) {
        if (!user.admin) throw new HttpError(403, 'Only an admin can do that');
        return sendJSON(res, 200, await admin[name](req, res, body, user));
      }
      if (name === 'command') {
        if (!client) throw new HttpError(401, 'Connect your HALO account first');
        await runCommand(client, body);
        return sendJSON(res, 200, { ok: true });
      }
      throw new HttpError(404, 'Not found');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed');

    if (OPEN_FILES.has(pathname)) return serveFile(res, pathname);
    if (pathname === '/join') return serveFile(res, '/join.html');
    if (pathname === '/login' || pathname === '/setup') {
      if (user) return redirect(res, '/');
      const page = users.empty() ? '/setup' : '/login';
      return page === pathname ? serveFile(res, `${page}.html`) : redirect(res, page);
    }
    if (!user) {
      if (pathname.startsWith('/api/')) throw new HttpError(401, 'Sign in again');
      return redirect(res, '/login');
    }
    if (pathname === '/account') return serveFile(res, '/account.html');
    if (pathname === '/account.js' || pathname === '/app.js') return serveFile(res, pathname);
    if (pathname === '/connect') return serveFile(res, '/connect.html');
    if (pathname === '/api/me') {
      return sendJSON(res, 200, {
        id: user.id,
        name: user.name,
        admin: user.admin,
        halo: client ? client.email : null,
        people: user.admin ? users.list().map((u) => ({ id: u.id, name: u.name, admin: u.admin, connected: Boolean(u.haloId) })) : null,
      });
    }
    if (!client) {
      if (pathname.startsWith('/api/')) throw new HttpError(401, 'Connect your HALO account first');
      return redirect(res, pathname === '/' ? '/connect' : '/');
    }
    if (pathname === '/') return serveFile(res, '/index.html');
    if (pathname === '/api/state') return sendJSON(res, 200, view(user, client));
    if (pathname === '/api/events') return stream(req, res, user, client);
    throw new HttpError(404, 'Not found');
  };

  return http.createServer((req, res) => {
    // Everything, URL parsing included, is caught: one odd request must not stop the server.
    handle(req, res).catch((err) => {
      const known = err instanceof HttpError || err instanceof ValidationError || err instanceof SyntaxError
        || err.code === 'ERR_INVALID_URL' || err.message === 'HALO cloud not connected';
      if (!known) log.error(err);
      if (res.headersSent) return res.end();
      sendJSON(res, err.status ?? (known ? 400 : 500), { error: known ? err.message : 'Something went wrong' });
    });
  });
}

const isInt = (v) => v === undefined || Number.isInteger(v);
const isBool = (v) => v === undefined || typeof v === 'boolean';

/** Maps a JSON command from the page onto the HALO client, checking types first. */
export async function runCommand(client, cmd) {
  const { action, mac } = cmd ?? {};
  if (typeof mac !== 'string' || !Object.hasOwn(client.bassinets, mac)) throw new ValidationError('Unknown bassinet');
  switch (action) {
    case 'control': {
      const { control, on, level, runtime, brightness, sound, volume } = cmd;
      if (typeof control !== 'string' || !Object.hasOwn(PREFIX, control)) throw new ValidationError('Unknown control');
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
