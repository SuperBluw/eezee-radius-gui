// Admin recovery commands.
//
//   docker compose stop app
//   docker compose run --rm app node src/cli.js reset-admin
//   docker compose start app
//
// Stop the app first: it keeps the data in memory and would otherwise write
// the old admin account back on its next save.
//
// Removes the admin account and rotates the session key, which logs out every
// browser. The next visit to the web UI shows the "create admin" form again.
// VLANs, access points and devices are kept.

import path from 'node:path';
import crypto from 'node:crypto';
import { Store } from './store.js';

const [command] = process.argv.slice(2);
const store = new Store(path.resolve(process.env.EEZEE_DATA_DIR ?? 'data'));

switch (command) {
  case 'reset-admin':
    store.update((draft) => {
      draft.admin = null;
      draft.sessionSecret = crypto.randomBytes(32).toString('hex');
    }, { bumpRevision: false });
    console.log('Admin account removed. Open the web UI to create a new one.');
    break;
  default:
    console.log('Usage: node src/cli.js reset-admin');
    process.exit(command ? 1 : 0);
}
