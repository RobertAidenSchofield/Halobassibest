// Website accounts: who may open this site at all. Separate from the HALO logins in
// accounts.js; each website user links one HALO login after signing in.
//
// Everything is in users.json. Passwords are scrypt hashes; session tokens and invite
// codes are random and only their SHA-256 is stored. The file is re-read on every access,
// so src/reset-password.js can add a reset code while the server is running.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ValidationError } from './halo.js';

const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DAY = 86_400_000;
export const SESSION_DAYS = 30;
const CODE_DAYS = { invite: 2, reset: 1 };
export const MIN_PASSWORD = 12;

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');

export class UserStore {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'users.json');
    this.hashing = Promise.resolve(); // one hash at a time: each needs 32 MB
    this.queued = 0;
    // Needed to create the first account; printed in the container's log.
    this.setupCode = this.empty() ? crypto.randomBytes(9).toString('base64url') : null;
  }

  // ---------- file ----------

  read() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return { users: {}, sessions: {}, codes: {} };
      throw err;
    }
    return JSON.parse(text); // a damaged file must fail, not look like a fresh install
  }

  /** Read, change, write. fn is synchronous, so requests can't interleave inside it. */
  update(fn) {
    const data = this.read();
    const now = Date.now();
    for (const kind of ['sessions', 'codes']) {
      for (const [k, v] of Object.entries(data[kind])) if (v.expires < now) delete data[kind][k];
    }
    const result = fn(data);
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return result;
  }

  empty() {
    return !Object.keys(this.read().users).length;
  }

  list() {
    return Object.entries(this.read().users).map(([id, u]) => ({ id, name: u.name, admin: u.admin, haloId: u.haloId ?? null }));
  }

  // ---------- passwords ----------

  async hash(password, salt) {
    if (this.queued >= 20) throw new ValidationError('Busy. Try again in a moment.');
    this.queued += 1;
    const run = this.hashing.then(() => scrypt(password, salt, 32, COST));
    this.hashing = run.catch(() => {});
    try {
      return (await run).toString('hex');
    } finally {
      this.queued -= 1;
    }
  }

  async newPassword(password) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 200) {
      throw new ValidationError(`Use a password of at least ${MIN_PASSWORD} characters`);
    }
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: await this.hash(password, salt) };
  }

  /** The user id if the name and password match, else null. Takes as long for unknown names. */
  async verify(name, password) {
    const wanted = String(name ?? '').trim().toLowerCase();
    const [id, user] = Object.entries(this.read().users).find(([, u]) => u.name.toLowerCase() === wanted) ?? [];
    const hash = await this.hash(String(password ?? '').slice(0, 200), user?.salt ?? 'no-such-user');
    return user && crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash)) ? id : null;
  }

  // ---------- users ----------

  static checkName(name, data) {
    const clean = String(name ?? '').trim();
    if (!/^[\p{L}\p{N}._@+-]{2,64}$/u.test(clean)) throw new ValidationError('Use 2-64 letters, numbers or . _ - @ + for the username');
    if (Object.values(data.users).some((u) => u.name.toLowerCase() === clean.toLowerCase())) throw new ValidationError('That username is taken');
    return clean;
  }

  /** The first account, an admin. Needs the code from the log. */
  async setup(code, name, password) {
    const valid = () => this.setupCode && this.empty() && sha(code ?? '') === sha(this.setupCode);
    if (!valid()) throw new ValidationError("That setup code isn't right. It's in the container's log.");
    UserStore.checkName(name, this.read());
    const secret = await this.newPassword(password);
    if (!valid()) throw new ValidationError('Setup is already done');
    const id = this.update((d) => UserStore.add(d, name, secret, true));
    this.setupCode = null;
    return id;
  }

  static add(d, name, secret, admin) {
    const id = crypto.randomBytes(8).toString('hex');
    d.users[id] = { name: UserStore.checkName(name, d), ...secret, admin, haloId: null };
    return id;
  }

  /** A one-time code for a new account (kind 'invite') or a new password ('reset'). */
  createCode(kind, userId = null) {
    const code = token();
    this.update((d) => {
      if (kind === 'reset') {
        if (!Object.hasOwn(d.users, userId)) throw new ValidationError('No such user');
        for (const [k, c] of Object.entries(d.codes)) if (c.userId === userId) delete d.codes[k];
      }
      d.codes[sha(code)] = { kind, userId, expires: Date.now() + CODE_DAYS[kind] * DAY };
    });
    return code;
  }

  checkCode(code, d = this.read()) {
    const found = d.codes[sha(code ?? '')];
    if (!found || found.expires < Date.now()) throw new ValidationError('This link has expired or was already used. Ask for a new one.');
    return { kind: found.kind, userId: found.userId, name: d.users[found.userId]?.name ?? null };
  }

  /** Uses up an invite (creates the account) or a reset link (sets the password). */
  async redeem(code, name, password) {
    const { kind } = this.checkCode(code);
    if (kind === 'invite') UserStore.checkName(name, this.read());
    const secret = await this.newPassword(password);
    return this.update((d) => {
      const { userId } = this.checkCode(code, d); // still unused after hashing
      const id = kind === 'invite' ? UserStore.add(d, name, secret, false) : userId;
      if (kind === 'reset') UserStore.setSecret(d, id, secret);
      delete d.codes[sha(code)];
      return id;
    });
  }

  static setSecret(d, id, secret) {
    if (!Object.hasOwn(d.users, id)) throw new ValidationError('No such user');
    Object.assign(d.users[id], secret);
    UserStore.dropSessions(d, id); // a new password signs out every device
  }

  static dropSessions(d, id) {
    for (const [k, s] of Object.entries(d.sessions)) if (s.userId === id) delete d.sessions[k];
  }

  async changePassword(id, current, password) {
    const user = this.list().find((u) => u.id === id);
    if (!user || (await this.verify(user.name, current)) !== id) return false;
    const secret = await this.newPassword(password);
    this.update((d) => UserStore.setSecret(d, id, secret));
    return true;
  }

  remove(id) {
    this.update((d) => {
      if (!Object.hasOwn(d.users, id)) throw new ValidationError('No such user');
      delete d.users[id];
      UserStore.dropSessions(d, id);
      for (const [k, c] of Object.entries(d.codes)) if (c.userId === id) delete d.codes[k];
    });
  }

  link(id, haloId) {
    this.update((d) => {
      if (!Object.hasOwn(d.users, id)) throw new ValidationError('No such user');
      d.users[id].haloId = haloId;
    });
  }

  // ---------- sessions ----------

  startSession(userId) {
    const value = token();
    this.update((d) => (d.sessions[sha(value)] = { userId, expires: Date.now() + SESSION_DAYS * DAY }));
    return value;
  }

  /** The signed-in user for a session token, or null. */
  session(value) {
    if (!value) return null;
    const d = this.read();
    const s = d.sessions[sha(value)];
    if (!s || s.expires < Date.now() || !Object.hasOwn(d.users, s.userId)) return null;
    const { name, admin, haloId } = d.users[s.userId];
    return { id: s.userId, name, admin, haloId: haloId ?? null };
  }

  endSession(value) {
    this.update((d) => delete d.sessions[sha(value)]);
  }
}
