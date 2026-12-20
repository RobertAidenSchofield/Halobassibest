// Entry point: reads settings from the environment, restarts saved accounts, serves the page.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccountManager } from './accounts.js';
import { createServer } from './server.js';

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

const server = createServer({ accounts, secret: persistent('session-secret') });
const port = Number(env.PORT) || 8080;
server.listen(port, () => console.log(`HALO remote on http://0.0.0.0:${port}`));
accounts.startAll();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await accounts.stopAll();
    server.close();
    process.exit(0);
  });
}
