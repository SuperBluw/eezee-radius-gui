// Hands generated config to the FreeRADIUS container and waits for the result.
//
// The app never touches FreeRADIUS directly. It drops a request directory
// into the shared volume; freeradius/supervisor.sh (running in the FreeRADIUS
// container) validates it with `freeradius -XC`, installs it and restarts the
// server only if validation passes, then writes back a status file.
// See the protocol description at the top of freeradius/supervisor.sh.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SharedDirApplier {
  constructor({ dir, timeoutMs = 30_000, pollMs = 250 }) {
    this.dir = dir;
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
  }

  /** @returns {Promise<{ok: boolean, message: string}>} */
  async apply({ clientsConf, authorize }) {
    const requests = path.join(this.dir, 'requests');
    const results = path.join(this.dir, 'results');
    try {
      await fs.access(requests);
    } catch {
      return {
        ok: false,
        message:
          'The FreeRADIUS container has not set up the shared volume yet. Is it running? Check: docker compose ps',
      };
    }

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const tmpDir = path.join(requests, `${id}.tmp`);
    await fs.mkdir(tmpDir, { mode: 0o700 });
    await fs.writeFile(path.join(tmpDir, 'clients.conf'), clientsConf, { mode: 0o600 });
    await fs.writeFile(path.join(tmpDir, 'authorize'), authorize, { mode: 0o600 });
    // Renaming makes the request visible to the supervisor in one step.
    await fs.rename(tmpDir, path.join(requests, id));

    const statusFile = path.join(results, `${id}.status`);
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      let status;
      try {
        status = (await fs.readFile(statusFile, 'utf8')).trim();
      } catch {
        await sleep(this.pollMs);
        continue;
      }
      let message = '';
      try {
        message = (await fs.readFile(path.join(results, `${id}.log`), 'utf8')).trim();
      } catch {
        // The log is written before the status, so this is unexpected but not fatal.
      }
      return { ok: status === 'ok', message: message || (status === 'ok' ? 'Applied.' : 'Apply failed.') };
    }

    // Give up, and withdraw the request so it isn't applied later by surprise.
    await fs.rm(path.join(requests, id), { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      message: `FreeRADIUS did not respond within ${Math.round(this.timeoutMs / 1000)} seconds. Check: docker compose logs freeradius`,
    };
  }
}

/**
 * For running the UI without FreeRADIUS (local development). Writes the
 * generated files to a directory so you can inspect them, and reports success.
 */
export class DryRunApplier {
  constructor({ dir }) {
    this.dir = dir;
  }

  async apply({ clientsConf, authorize }) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, 'clients.conf'), clientsConf, { mode: 0o600 });
    await fs.writeFile(path.join(this.dir, 'authorize'), authorize, { mode: 0o600 });
    return {
      ok: true,
      message: `Dry run: files written to ${this.dir}. FreeRADIUS was not validated or reloaded (RADIUS_SHARED_DIR is not set).`,
    };
  }
}
