// The HALO logins that website users (users.js) have linked: one HaloClient each, kept running so live state and the Soothe safety stop work while their page is closed.
//
// HALO has no token refresh, so the server must keep each HALO password to log in again.
// Passwords are encrypted (AES-256-GCM) in accounts.json; the key lives outside it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HaloClient, ValidationError } from './halo.js';

export class NotAllowedError extends Error {}

export class AccountManager {
  /**
   * @param {object} o
   * @param {string} o.dataDir     where accounts.json and per-account backstop files go
   * @param {string} o.key         encryption key material (any string; hashed to 32 bytes)
   * @param {string[]} [o.allowedEmails]  if set, only these HALO emails may sign in
   * @param {object} [o.clientOptions]    extra HaloClient options (URLs and timings in tests)
   */
  constructor({ dataDir, key, allowedEmails, log = console, clientOptions = {} }) {
    this.dataDir = dataDir;
    this.key = crypto.createHash('sha256').update(key).digest();
    this.allowed = allowedEmails?.length ? new Set(allowedEmails.map((e) => e.trim().toLowerCase())) : null;
    this.log = log;
    this.clientOptions = clientOptions;
    this.file = path.join(dataDir, 'accounts.json');
    this.accounts = this.load(); // id -> { email, password (encrypted), clientId, forgetWhenIdle? }
    this.clients = new Map(); // id -> HaloClient
  }

  static idFor(email) {
    return crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 16);
  }

  /** Starts a client for every saved account (after a restart). */
  startAll() {
    for (const [id, record] of Object.entries(this.accounts)) {
      let password;
      try {
        password = this.decrypt(record.password);
      } catch {
        this.log.warn(`Can't decrypt the saved HALO login for account ${id} (encryption key changed?); it must sign in again`);
        continue;
      }
      const client = this.makeClient(id, record.email, password, record.clientId);
      this.clients.set(id, client);
      if (record.forgetWhenIdle) this.forgetWhenIdle(id, client);
      client.start();
    }
  }

  /** Checks the login with HALO, saves it, and (re)starts that account's connection. */
  async signIn(email, password) {
    email = String(email ?? '').trim();
    if (!email || !password) throw new ValidationError('Enter your HALO email and password');
    if (this.allowed && !this.allowed.has(email.toLowerCase())) throw new NotAllowedError('This server only accepts certain HALO accounts');
    const id = AccountManager.idFor(email);
    const clientId = this.accounts[id]?.clientId ?? crypto.randomBytes(8).toString('hex'); // like the phone's ANDROID_ID
    const client = this.makeClient(id, email, password, clientId);
    await client.login(); // AuthError for a wrong password; other errors if HALO is unreachable

    this.accounts[id] = { email, password: this.encrypt(password), clientId, updatedAt: new Date().toISOString() };
    this.save();
    const old = this.clients.get(id);
    this.clients.set(id, client); // the new client reloads any pending backstop from disk
    await old?.stop();
    client.start();
    return id;
  }

  /** The running client for a signed-in account, or undefined. */
  get(id) {
    const record = this.accounts[id];
    return record && !record.forgetWhenIdle ? this.clients.get(id) : undefined;
  }

  /** Signs out everywhere and forgets the HALO login. If a Soothe safety stop is still
   *  pending, the connection stays up (with the login) until it's done, then is forgotten. */
  async signOut(id) {
    const client = this.clients.get(id);
    if (!this.accounts[id]) return;
    if (client && Object.keys(client.deadlines).length) {
      this.accounts[id].forgetWhenIdle = true;
      this.save();
      this.forgetWhenIdle(id, client);
      client.emit('stopped'); // closes open pages for this account
      return;
    }
    await this.forget(id);
  }

  /** Drops saved HALO logins that no website user is linked to. */
  async prune(keep) {
    for (const id of Object.keys(this.accounts)) if (!keep.includes(id)) await this.signOut(id);
  }

  forgetWhenIdle(id, client) {
    client.once('idle', () => {
      if (this.clients.get(id) === client && this.accounts[id]?.forgetWhenIdle) this.forget(id);
    });
  }

  async forget(id) {
    const client = this.clients.get(id);
    this.clients.delete(id);
    delete this.accounts[id];
    this.save();
    await client?.stop();
    fs.rmSync(path.join(this.dataDir, `backstop-${id}.json`), { force: true });
  }

  async stopAll() {
    await Promise.all([...this.clients.values()].map((c) => c.stop()));
  }

  makeClient(id, email, password, clientId) {
    return new HaloClient({
      email,
      password,
      clientId,
      backstopFile: path.join(this.dataDir, `backstop-${id}.json`),
      log: this.log,
      ...this.clientOptions,
    });
  }

  encrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
  }

  decrypt(blob) {
    const [iv, tag, data] = blob.split('.').map((part) => Buffer.from(part, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.accounts, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
