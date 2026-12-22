// Locked out? Prints a one-time link to set a new website password:
//   docker exec halo-remote node src/reset-password.js <username>

import { UserStore } from './users.js';

const users = new UserStore({ dataDir: process.env.DATA_DIR || './data' });
const name = process.argv[2]?.toLowerCase();
const user = users.list().find((u) => u.name.toLowerCase() === name);
if (!user) {
  console.error(`Usage: node src/reset-password.js <username>\nUsernames: ${users.list().map((u) => u.name).join(', ') || '(none yet)'}`);
  process.exit(1);
}
const site = (process.env.PUBLIC_URL || 'http://<this-machine>:8080').replace(/\/+$/, '');
console.log(`Open this within 24 hours to set a new password for ${user.name}:\n${site}/join#${users.createCode('reset', user.id)}`);
