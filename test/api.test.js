import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { Store } from '../src/store.js';

/** Records every apply and returns a configurable result. */
class FakeApplier {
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

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eezee-test-'));
  const store = new Store(dataDir);
  const applier = new FakeApplier();
  const app = createApp({ store, applier });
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
    dataDir,
    base,
    clearCookie: () => (cookie = ''),
    close: () => new Promise((r) => server.close(r)),
  };
}

async function loggedIn() {
  const t = await startServer();
  const res = await t.req('POST', '/setup', { username: 'admin', password: 'correct horse' });
  assert.equal(res.status, 201);
  return t;
}

test('first run: setup creates the admin once, then login works', async (t) => {
  const s = await startServer();
  t.after(s.close);

  let res = await s.req('GET', '/session');
  assert.deepEqual(res.body, { authenticated: false, username: null, setupRequired: true });

  res = await s.req('GET', '/api/devices');
  assert.equal(res.status, 401);

  res = await s.req('POST', '/setup', { username: 'admin', password: 'short' });
  assert.equal(res.status, 400);

  res = await s.req('POST', '/setup', { username: 'admin', password: 'correct horse' });
  assert.equal(res.status, 201);
  assert.ok(res.headers.get('set-cookie')?.includes('samesite=strict'), 'cookie is SameSite=Strict');
  assert.ok(res.headers.get('set-cookie')?.includes('httponly'), 'cookie is HttpOnly');

  res = await s.req('GET', '/session');
  assert.equal(res.body.authenticated, true);

  res = await s.req('POST', '/setup', { username: 'other', password: 'another one' });
  assert.equal(res.status, 409, 'setup only works once');

  await s.req('POST', '/logout', {});
  res = await s.req('GET', '/api/devices');
  assert.equal(res.status, 401);

  res = await s.req('POST', '/login', { username: 'admin', password: 'wrong password' });
  assert.equal(res.status, 401);
  res = await s.req('POST', '/login', { username: 'admin', password: 'correct horse' });
  assert.equal(res.status, 200);
  res = await s.req('GET', '/api/devices');
  assert.equal(res.status, 200);

  // Password is stored hashed, never in plain text.
  const raw = fs.readFileSync(s.store.file, 'utf8');
  assert.ok(!raw.includes('correct horse'));
  assert.match(s.store.state.admin.passwordHash, /^scrypt\$/);
});

test('login is rate limited after repeated failures', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  s.clearCookie();
  let res;
  for (let i = 0; i < 10; i++) res = await s.req('POST', '/login', { username: 'admin', password: 'nope-nope' });
  assert.equal(res.status, 401);
  res = await s.req('POST', '/login', { username: 'admin', password: 'correct horse' });
  assert.equal(res.status, 429);
});

test('a forged or stale cookie is not accepted', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  const res = await fetch(`${s.base}/api/devices`, { headers: { cookie: 'eezee.sid=eyJ1IjoiYWRtaW4ifQ==' } });
  assert.equal(res.status, 401);
});

test('state-changing requests must be JSON', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  const res = await fetch(`${s.base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'username=admin&password=correct+horse',
  });
  assert.equal(res.status, 415);
});

test('VLANs: first is guest, exactly one guest, guest and in-use VLANs cannot be deleted', async (t) => {
  const s = await loggedIn();
  t.after(s.close);

  let res = await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  assert.equal(res.status, 201);
  assert.equal(res.body.item.isGuest, true, 'first VLAN becomes the guest VLAN');
  assert.equal(res.body.apply.ok, true);

  res = await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });
  assert.equal(res.body.item.isGuest, false);

  res = await s.req('POST', '/api/vlans', { id: 30, name: 'Dup' });
  assert.equal(res.status, 409);

  res = await s.req('POST', '/api/vlans', { id: 5000, name: 'Too big' });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'id');

  // Move guest to 30.
  res = await s.req('PUT', '/api/vlans/30', { isGuest: true });
  assert.equal(res.status, 200);
  res = await s.req('GET', '/api/vlans');
  assert.deepEqual(
    res.body.map((v) => [v.id, v.isGuest]),
    [
      [30, true],
      [99, false],
    ],
  );

  res = await s.req('PUT', '/api/vlans/30', { isGuest: false });
  assert.equal(res.status, 400, 'cannot un-guest without picking another');

  res = await s.req('DELETE', '/api/vlans/30');
  assert.equal(res.status, 409, 'cannot delete the guest VLAN');

  await s.req('POST', '/api/devices', { mac: 'aa:bb:cc:dd:ee:ff', name: 'TV', vlanId: 99 });
  res = await s.req('DELETE', '/api/vlans/99');
  assert.equal(res.status, 409, 'cannot delete a VLAN in use');
  assert.match(res.body.error, /1 device/);

  // Renumbering a VLAN moves its devices with it.
  res = await s.req('PUT', '/api/vlans/99', { id: 40, name: 'Media 2' });
  assert.equal(res.status, 200);
  res = await s.req('GET', '/api/devices');
  assert.equal(res.body[0].vlanId, 40);
});

test('devices: validated, normalised, unique, and rendered into authorize', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });

  let res = await s.req('POST', '/api/devices', { mac: 'AA-BB-CC-DD-EE-FF', name: 'Living room TV', vlanId: 30 });
  assert.equal(res.status, 201);
  assert.equal(res.body.item.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(s.store.state.devices[0].mac, 'aabbccddeeff', 'stored as 12 lowercase hex');

  res = await s.req('POST', '/api/devices', { mac: 'aabb.ccdd.eeff', name: 'Dup', vlanId: 30 });
  assert.equal(res.status, 409, 'same MAC in a different format is still a duplicate');

  res = await s.req('POST', '/api/devices', { mac: 'nope', name: 'x', vlanId: 30 });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'mac');

  res = await s.req('POST', '/api/devices', { mac: '11:22:33:44:55:66', name: 'x', vlanId: 31 });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'vlanId');

  res = await s.req('POST', '/api/devices', { mac: '11:22:33:44:55:66', name: 'Line\nbreak', vlanId: 30 });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'name');

  const { authorize } = s.applier.last;
  assert.match(authorize, /DEFAULT Calling-Station-Id == "AA-BB-CC-DD-EE-FF", Auth-Type := Accept\n\tTunnel-Type := VLAN,\n\tTunnel-Medium-Type := IEEE-802,\n\tTunnel-Private-Group-Id := "30"/);
  assert.ok(authorize.indexOf('AA-BB-CC-DD-EE-FF') < authorize.indexOf('DEFAULT Auth-Type := Accept'), 'guest catch-all last');

  const id = s.store.state.devices[0].id;
  res = await s.req('PUT', `/api/devices/${id}`, { mac: 'aa:bb:cc:dd:ee:ff', name: 'TV', vlanId: 99 });
  assert.equal(res.status, 200);
  assert.match(s.applier.last.authorize, /"AA-BB-CC-DD-EE-FF".*\n.*\n.*\n\tTunnel-Private-Group-Id := "99"/);

  res = await s.req('DELETE', `/api/devices/${id}`);
  assert.equal(res.status, 200);
  assert.ok(!s.applier.last.authorize.includes('AA-BB-CC-DD-EE-FF'));

  res = await s.req('DELETE', `/api/devices/${id}`);
  assert.equal(res.status, 404);
});

test('access points: validated, unique IPs, rendered into clients.conf', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });

  let res = await s.req('POST', '/api/clients', { name: 'Living room AP', ipaddr: '192.168.1.10', secret: 'the-secret' });
  assert.equal(res.status, 201);
  assert.match(s.applier.last.clientsConf, /client ap_\d+ \{\n\tipaddr = 192\.168\.1\.10\n\tsecret = 'the-secret'/);

  res = await s.req('POST', '/api/clients', { name: 'Dup', ipaddr: '192.168.1.10', secret: 'other-secret' });
  assert.equal(res.status, 409);

  res = await s.req('POST', '/api/clients', { name: 'Bad', ipaddr: '192.168.1.300', secret: 'other-secret' });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'ipaddr');

  res = await s.req('POST', '/api/clients', { name: 'Bad', ipaddr: '192.168.1.0/24', secret: "it's-secret" });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'secret');

  const id = s.store.state.clients[0].id;
  res = await s.req('PUT', `/api/clients/${id}`, { name: 'LR AP', ipaddr: '192.168.1.0/24', secret: 'new-secret-123' });
  assert.equal(res.status, 200);
  assert.match(s.applier.last.clientsConf, /ipaddr = 192\.168\.1\.0\/24\n\tsecret = 'new-secret-123'/);

  res = await s.req('DELETE', `/api/clients/${id}`);
  assert.equal(res.status, 200);
  assert.ok(!s.applier.last.clientsConf.includes('client ap_'));
});

test('apply: reports validation errors and tracks applied revision', async (t) => {
  const s = await loggedIn();
  t.after(s.close);

  // No guest VLAN yet: nothing is sent to FreeRADIUS.
  let res = await s.req('POST', '/api/apply', {});
  assert.equal(res.body.apply.ok, false);
  assert.match(res.body.apply.message, /Guest/);
  assert.equal(s.applier.calls.length, 0);

  res = await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  assert.equal(res.body.apply.ok, true);
  res = await s.req('GET', '/api/status');
  assert.equal(res.body.appliedRevision, res.body.revision);

  // FreeRADIUS rejects the config: the data is saved but marked not live.
  s.applier.result = { ok: false, message: 'FreeRADIUS rejected the new config.' };
  res = await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });
  assert.equal(res.status, 201);
  assert.equal(res.body.apply.ok, false);
  res = await s.req('GET', '/api/status');
  assert.notEqual(res.body.appliedRevision, res.body.revision);
  assert.equal(res.body.lastApply.ok, false);

  // Retrying once FreeRADIUS is happy brings it back in sync.
  s.applier.result = { ok: true, message: 'Applied.' };
  res = await s.req('POST', '/api/apply', {});
  assert.equal(res.body.apply.ok, true);
  res = await s.req('GET', '/api/status');
  assert.equal(res.body.appliedRevision, res.body.revision);
});

test('data survives a restart', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  const reopened = new Store(s.dataDir);
  assert.equal(reopened.state.vlans[0].id, 99);
  assert.equal(reopened.state.admin.username, 'admin');
});
