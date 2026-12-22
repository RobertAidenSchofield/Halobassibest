// Entry point: reads settings from the environment, restarts saved accounts, serves the page.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccountManager } from './accounts.js';
import { createServer } from './server.js';
import { UserStore } from './users.js';

const env = process.env;
const dataDir = env.DATA_DIR || './data';
fs.mkdirSync(dataDir, { recursive: true });

/** A random value generated once and kept in the data folder. */
function persistent(name) {
  const file = path.join(dataDir, name);
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const value = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, value, { mode: 0o600 });
    return value;
  }
}

const accounts = new AccountManager({
  dataDir,
  // Set ENCRYPTION_KEY to keep the key out of the data folder (and out of its backups).
  key: env.ENCRYPTION_KEY || persistent('encryption-key'),
  allowedEmails: env.ALLOWED_EMAILS ? env.ALLOWED_EMAILS.split(',').filter(Boolean) : undefined,
  log: { ...console, debug: env.DEBUG ? console.debug : () => {} },
});

let publicUrl = null;
if (env.PUBLIC_URL) {
  try {
    publicUrl = new URL(env.PUBLIC_URL);
  } catch {}
  if (publicUrl?.protocol !== 'https:') {
    console.error('PUBLIC_URL must be the full https:// address, such as https://bassinet.example.com');
    process.exit(1);
  }
}

const users = new UserStore({ dataDir });
const server = createServer({ accounts, users, publicUrl });
const port = Number(env.PORT) || 8080;
server.listen(port, () => {
  console.log(`HALO remote on http://0.0.0.0:${port}${publicUrl ? ` (public address ${publicUrl.origin})` : ''}`);
  if (users.setupCode) console.log(`First-time setup: open the site and enter this setup code: ${users.setupCode}`);
});
accounts.startAll();
if (!users.empty()) accounts.prune(users.list().map((u) => u.haloId));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await accounts.stopAll();
    server.close();
    process.exit(0);
  });
}
