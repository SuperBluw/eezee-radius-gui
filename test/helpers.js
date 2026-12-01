// Shared test helpers (not a test file itself: `npm test` runs test/*.test.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { Store } from '../src/store.js';
import { EventLog } from '../src/event-log.js';

/** Records every apply and returns a configurable result. */
export class FakeApplier {
  constructor() {
    this.calls = [];
    this.result = { ok: true, message: 'Applied.' };
  }
  async apply(files) {
    this.calls.push(files);
    return this.result;
  }
  get last() {
    return this.calls.at(-1);
  }
}

export async function startServer({ logsDir = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eezee-test-'));
  const store = new Store(dataDir);
  const applier = new FakeApplier();
  const eventLog = new EventLog({ print: false });
  const app = createApp({ store, applier, logsDir, eventLog });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';

  /** Minimal fetch wrapper that keeps the session cookie. */
  const req = async (method, url, body) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookies = res.headers.getSetCookie();
    if (setCookies.length) {
      cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    }
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };

  return {
    req,
    store,
    applier,
    eventLog,
    dataDir,
    base,
    clearCookie: () => (cookie = ''),
    close: () => new Promise((r) => server.close(r)),
  };
}

/** A server with the admin account already created and logged in. */
export async function loggedIn(opts) {
  const t = await startServer(opts);
  const res = await t.req('POST', '/setup', { username: 'admin', password: 'correct horse' });
  if (res.status !== 201) throw new Error('setup failed');
  return t;
}
