// Entry point. Configuration comes from environment variables:
//
//   PORT                 HTTP port (default 8080)
//   EEZEE_DATA_DIR       where the JSON data file lives (default ./data)
//   RADIUS_SHARED_DIR    the volume shared with the FreeRADIUS container.
//                        If unset, the app runs in dry-run mode: generated
//                        files go to $EEZEE_DATA_DIR/generated and nothing is
//                        validated or reloaded. Handy for UI development.
//   EEZEE_APPLY_TIMEOUT  seconds to wait for FreeRADIUS to apply (default 30)
//   COOKIE_SECURE        "true" if the UI is served over HTTPS (e.g. behind a
//                        reverse proxy), so the session cookie is HTTPS-only

import path from 'node:path';
import { createApp } from './app.js';
import { Store } from './store.js';
import { SharedDirApplier, DryRunApplier } from './applier.js';

const port = Number(process.env.PORT ?? 8080);
const dataDir = path.resolve(process.env.EEZEE_DATA_DIR ?? 'data');
const sharedDir = process.env.RADIUS_SHARED_DIR;

const store = new Store(dataDir);
const applier = sharedDir
  ? new SharedDirApplier({ dir: sharedDir, timeoutMs: Number(process.env.EEZEE_APPLY_TIMEOUT ?? 30) * 1000 })
  : new DryRunApplier({ dir: path.join(dataDir, 'generated') });

const app = createApp({
  store,
  applier,
  secureCookies: process.env.COOKIE_SECURE === 'true',
  logsDir: sharedDir ? path.join(sharedDir, 'logs') : null,
});

const server = app.listen(port, () => {
  console.log(`eezee-radius listening on http://0.0.0.0:${port}`);
  console.log(`data file: ${store.file}`);
  console.log(sharedDir ? `FreeRADIUS shared dir: ${sharedDir}` : 'RADIUS_SHARED_DIR not set: dry-run mode');
  if (!store.state.admin) console.log('No admin account yet: open the web UI to create one.');
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
