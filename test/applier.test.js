import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SharedDirApplier } from '../src/applier.js';

const files = { clientsConf: 'client ap_1 {}\n', authorize: 'DEFAULT Auth-Type := Accept\n' };

/** Plays the part of freeradius/supervisor.sh: answers one request. */
function fakeSupervisor(dir, status, message) {
  const timer = setInterval(() => {
    for (const id of fs.readdirSync(path.join(dir, 'requests'))) {
      if (id.endsWith('.tmp')) continue;
      const req = path.join(dir, 'requests', id);
      assert.equal(fs.readFileSync(path.join(req, 'clients.conf'), 'utf8'), files.clientsConf);
      assert.equal(fs.readFileSync(path.join(req, 'authorize'), 'utf8'), files.authorize);
      fs.writeFileSync(path.join(dir, 'results', `${id}.log`), message);
      fs.writeFileSync(path.join(dir, 'results', `${id}.status`), `${status}\n`);
      fs.rmSync(req, { recursive: true });
    }
  }, 20);
  return () => clearInterval(timer);
}

function sharedDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eezee-shared-'));
  fs.mkdirSync(path.join(dir, 'requests'));
  fs.mkdirSync(path.join(dir, 'results'));
  return dir;
}

test('reports success from the supervisor', async () => {
  const dir = sharedDir();
  const stop = fakeSupervisor(dir, 'ok', 'Config validated and FreeRADIUS restarted.');
  try {
    const res = await new SharedDirApplier({ dir, pollMs: 10 }).apply(files);
    assert.deepEqual(res, { ok: true, message: 'Config validated and FreeRADIUS restarted.' });
  } finally {
    stop();
  }
});

test('reports validation errors from the supervisor', async () => {
  const dir = sharedDir();
  const stop = fakeSupervisor(dir, 'error', 'FreeRADIUS rejected the new config.\n/etc/freeradius/clients.conf[3]: Parse error');
  try {
    const res = await new SharedDirApplier({ dir, pollMs: 10 }).apply(files);
    assert.equal(res.ok, false);
    assert.match(res.message, /Parse error/);
  } finally {
    stop();
  }
});

test('times out and withdraws the request if FreeRADIUS never answers', async () => {
  const dir = sharedDir();
  const res = await new SharedDirApplier({ dir, timeoutMs: 100, pollMs: 10 }).apply(files);
  assert.equal(res.ok, false);
  assert.match(res.message, /did not respond/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'requests')), []);
});

test('explains when the shared volume is not set up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eezee-empty-'));
  const res = await new SharedDirApplier({ dir }).apply(files);
  assert.equal(res.ok, false);
  assert.match(res.message, /docker compose ps/);
});
