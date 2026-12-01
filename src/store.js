// A tiny JSON-file data store. The whole state lives in one file that is
// rewritten atomically (write to a temp file, then rename) on every change.
//
// This file holds the admin password hash, the session signing key, the
// RADIUS shared secrets and the UniFi password. It must never be committed
// (see .gitignore).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE_NAME = 'eezee-radius.json';

function emptyState() {
  return {
    schemaVersion: 1,
    admin: null, // { username, passwordHash }
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    nextId: 1,
    revision: 0, // bumped on every data change
    applied: null, // { revision, at } of the last successful apply
    vlans: [], // { id, name, isGuest }
    clients: [], // { id, name, ipaddr, secret }
    devices: [], // { id, mac, name, vlanId }
    unifi: null, // { url, username, password, site, fingerprint, controllerType }
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, FILE_NAME);
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      this.state = { ...emptyState(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } else {
      this.state = emptyState();
      this.#write();
    }
  }

  /** A deep copy of the current state, safe to read without affecting the store. */
  snapshot() {
    return structuredClone(this.state);
  }

  /**
   * Change the state. `fn` receives a draft copy and may mutate it or throw;
   * if it throws, nothing is saved. Returns whatever `fn` returns.
   * Set `bumpRevision: false` for changes that don't affect the RADIUS config.
   */
  update(fn, { bumpRevision = true } = {}) {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    if (bumpRevision) draft.revision += 1;
    this.state = draft;
    this.#write();
    return result;
  }

  nextId(draft) {
    const id = draft.nextId;
    draft.nextId += 1;
    return id;
  }

  #write() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
