import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeUnifi } from '../scripts/fake-unifi.js';
import { mergeClients, isRandomMac } from '../src/unifi-clients.js';
import { loggedIn } from './helpers.js';

// ---- merging ----------------------------------------------------------------------------

test('isRandomMac spots locally administered (private) addresses', () => {
  assert.equal(isRandomMac('5a1e9c442107'), true);
  assert.equal(isRandomMac('d23a00000000'), true);
  assert.equal(isRandomMac('a47733129b01'), false);
  assert.equal(isRandomMac('3c22fb110c4d'), false);
});

test('mergeClients combines online and remembered clients and matches registrations', () => {
  const list = mergeClients({
    known: [
      { mac: 'AA:BB:CC:00:00:01', name: 'TV', hostname: 'tv', oui: 'Acme', last_seen: 1_700_000_000 },
      { mac: 'aa:bb:cc:00:00:02', hostname: 'printer', oui: 'HP', last_seen: 1_600_000_000 },
      { mac: 'not-a-mac', hostname: 'junk' },
    ],
    active: [{ mac: 'aa:bb:cc:00:00:01', ip: '10.0.30.5', essid: 'Home', network: 'Media', last_seen: 1_800_000_000 }],
    devices: [{ id: 7, mac: 'aabbcc000002', name: 'Printer', vlanId: 20 }],
  });

  assert.equal(list.length, 2, 'invalid MACs are skipped');
  const [tv, printer] = list;
  assert.equal(tv.mac, 'aa:bb:cc:00:00:01', 'online first, MAC normalised');
  assert.equal(tv.online, true);
  assert.equal(tv.name, 'TV');
  assert.equal(tv.ssid, 'Home');
  assert.equal(tv.ip, '10.0.30.5');
  assert.equal(tv.lastSeen, new Date(1_800_000_000_000).toISOString());
  assert.equal(tv.registered, null);

  assert.equal(printer.online, false);
  assert.equal(printer.name, 'printer', 'falls back to hostname');
  assert.equal(printer.ip, null, 'no stale IP for offline clients');
  assert.deepEqual(printer.registered, { id: 7, name: 'Printer', vlanId: 20 });
});

// ---- GET /api/unifi/clients ------------------------------------------------------------------

async function connected(t) {
  const s = await loggedIn();
  const fake = await startFakeUnifi();
  t.after(async () => {
    await s.close();
    await fake.close();
  });
  const res = await s.req('PUT', '/api/unifi', { url: fake.url, username: 'admin', password: 'password123', fingerprint: fake.fingerprint });
  assert.equal(res.body.lastTest.ok, true, res.body.lastTest.error);
  return { s, fake };
}

test('clients: needs UniFi to be set up', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  const res = await s.req('GET', '/api/unifi/clients');
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'not_configured');
});

test('clients: lists UniFi clients and shows which are registered', async (t) => {
  const { s } = await connected(t);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });
  await s.req('POST', '/api/devices', { mac: 'A4-77-33-12-9B-01', name: 'TV', vlanId: 30 });

  const res = await s.req('GET', '/api/unifi/clients');
  assert.equal(res.status, 200);
  assert.equal(res.body.site, 'default');
  const clients = res.body.clients;
  assert.equal(clients.length, 8);
  assert.equal(clients.filter((c) => c.online).length, 6);

  const tv = clients.find((c) => c.mac === 'a4:77:33:12:9b:01');
  assert.deepEqual(tv.registered, { id: tv.registered.id, name: 'TV', vlanId: 30 });
  assert.equal(tv.name, 'Living room TV');

  const pixel = clients.find((c) => c.mac === '5a:1e:9c:44:21:07');
  assert.equal(pixel.randomMac, true);
  assert.equal(pixel.registered, null);

  const pi = clients.find((c) => c.hostname === 'raspberrypi');
  assert.equal(pi.wired, true);

  const printer = clients.find((c) => c.name === 'Office printer');
  assert.equal(printer.online, false);
});

test('clients: an unreachable controller is a 502 with a readable message', async (t) => {
  const { s, fake } = await connected(t);
  await fake.close();
  const res = await s.req('GET', '/api/unifi/clients');
  assert.equal(res.status, 502);
  assert.equal(res.body.code, 'connect');
  assert.match(res.body.error, /Couldn't connect/);
});

// ---- POST /api/devices/bulk ------------------------------------------------------------------------

test('bulk: create, update and remove in one save and one apply', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  await s.req('POST', '/api/vlans', { id: 20, name: 'IoT' });
  await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });
  await s.req('POST', '/api/devices', { mac: 'aa:bb:cc:00:00:01', name: 'TV', vlanId: 30 });
  await s.req('POST', '/api/devices', { mac: 'aa:bb:cc:00:00:02', name: 'Old', vlanId: 30 });
  const appliesBefore = s.applier.calls.length;

  const res = await s.req('POST', '/api/devices/bulk', {
    devices: [
      { mac: 'AA-BB-CC-00-00-01', vlanId: 20 }, // update, keeps its name
      { mac: 'aa:bb:cc:00:00:02', vlanId: null }, // unregister
      { mac: 'aabb.cc00.0003', name: 'Thermostat', vlanId: 20 }, // create
      { mac: 'aa:bb:cc:00:00:04', vlanId: null }, // not registered: no-op
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual({ created: res.body.created, updated: res.body.updated, removed: res.body.removed }, { created: 1, updated: 1, removed: 1 });
  assert.equal(res.body.apply.ok, true);
  assert.equal(s.applier.calls.length, appliesBefore + 1, 'one apply for the whole batch');

  const devices = (await s.req('GET', '/api/devices')).body;
  assert.deepEqual(
    devices.map((d) => [d.name, d.mac, d.vlanId]),
    [
      ['Thermostat', 'aa:bb:cc:00:00:03', 20],
      ['TV', 'aa:bb:cc:00:00:01', 20],
    ],
  );
});

test('bulk: all or nothing', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  const revision = s.store.state.revision;

  let res = await s.req('POST', '/api/devices/bulk', {
    devices: [
      { mac: 'aa:bb:cc:00:00:01', name: 'Fine', vlanId: 99 },
      { mac: 'aa:bb:cc:00:00:02', name: 'Bad VLAN', vlanId: 31 },
    ],
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /^Item 2: aa:bb:cc:00:00:02: VLAN 31 doesn't exist/);
  assert.equal(s.store.state.devices.length, 0, 'nothing saved');
  assert.equal(s.store.state.revision, revision);

  res = await s.req('POST', '/api/devices/bulk', {
    devices: [
      { mac: 'aa:bb:cc:00:00:01', name: 'A', vlanId: 99 },
      { mac: 'AABBCC000001', name: 'B', vlanId: 99 },
    ],
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /appears twice/);

  res = await s.req('POST', '/api/devices/bulk', { devices: [{ mac: 'zz', name: 'A', vlanId: 99 }] });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'mac');

  res = await s.req('POST', '/api/devices/bulk', { devices: [{ mac: 'aa:bb:cc:00:00:09', vlanId: 99 }] });
  assert.equal(res.status, 400, 'a new device needs a name');
  assert.equal(res.body.field, 'name');

  res = await s.req('POST', '/api/devices/bulk', { devices: [] });
  assert.equal(res.status, 400);
});
