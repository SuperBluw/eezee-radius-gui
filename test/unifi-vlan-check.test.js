import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeUnifi } from '../scripts/fake-unifi.js';
import { checkVlans, actualVlan, ipInSubnet, networkVlan } from '../src/unifi-vlan-check.js';
import { loggedIn } from './helpers.js';

const NETWORKS = [
  { _id: 'n1', name: 'Default', purpose: 'corporate', ip_subnet: '192.168.1.1/24', vlan_enabled: false },
  { _id: 'n20', name: 'IoT', purpose: 'corporate', ip_subnet: '192.168.20.1/24', vlan_enabled: true, vlan: '20' },
  { _id: 'n99', name: 'Guests', purpose: 'guest', ip_subnet: '192.168.99.1/24', vlan_enabled: true, vlan: 99 },
  { _id: 'w', name: 'WAN', purpose: 'wan' },
];
const VLANS = [
  { id: 20, name: 'IoT', isGuest: false },
  { id: 99, name: 'Guests', isGuest: true },
];
const WLANS = [
  { _id: 'w1', name: 'Home', radius_mac_auth_enabled: true },
  { _id: 'w2', name: 'Office', radius_mac_auth_enabled: false },
];

test('ipInSubnet', () => {
  assert.equal(ipInSubnet('192.168.20.14', '192.168.20.1/24'), true);
  assert.equal(ipInSubnet('192.168.21.14', '192.168.20.1/24'), false);
  assert.equal(ipInSubnet('10.1.2.3', '10.0.0.0/8'), true);
  assert.equal(ipInSubnet('nope', '10.0.0.0/8'), false);
  assert.equal(ipInSubnet('10.1.2.3', undefined), false);
});

test('networkVlan: tagged networks use their VLAN ID, the untagged LAN is VLAN 1', () => {
  assert.equal(networkVlan(NETWORKS[1]), 20);
  assert.equal(networkVlan(NETWORKS[2]), 99);
  assert.equal(networkVlan(NETWORKS[0]), 1);
  assert.equal(networkVlan(NETWORKS[3]), null);
});

test('actualVlan prefers the client VLAN field, then network ID, then name, then subnet', () => {
  assert.deepEqual(actualVlan({ vlan: 30, network_id: 'n20' }, NETWORKS), { vlan: 30, network: 'IoT', source: 'client' });
  assert.deepEqual(actualVlan({ network_id: 'n20' }, NETWORKS), { vlan: 20, network: 'IoT', source: 'network' });
  assert.deepEqual(actualVlan({ network: 'Guests' }, NETWORKS), { vlan: 99, network: 'Guests', source: 'network' });
  assert.deepEqual(actualVlan({ ip: '192.168.1.50' }, NETWORKS), { vlan: 1, network: 'Default', source: 'subnet' });
  assert.deepEqual(actualVlan({ ip: '172.16.0.5' }, NETWORKS), { vlan: null, network: null, source: null });
});

test('checkVlans: statuses for registered, guest, stale and unknown clients', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const appliedAt = '2026-12-01T11:00:00Z';
  const result = checkVlans({
    now,
    appliedAt,
    networks: NETWORKS,
    wlans: WLANS,
    vlans: VLANS,
    devices: [
      { id: 1, mac: 'aabbcc000001', name: 'Thermostat', vlanId: 20 },
      { id: 2, mac: 'aabbcc000002', name: 'Laptop', vlanId: 20 },
      { id: 3, mac: 'aabbcc000003', name: 'Camera', vlanId: 20 },
    ],
    active: [
      // registered, on its VLAN
      { mac: 'aa:bb:cc:00:00:01', essid: 'Home', network_id: 'n20', uptime: 600 },
      // registered, on guest, connected 3h ago (before the apply) → reconnect
      { mac: 'aa:bb:cc:00:00:02', essid: 'Home', network_id: 'n99', uptime: 3 * 3600 },
      // registered, on guest, connected 10 min ago (after the apply) → wrong
      { mac: 'aa:bb:cc:00:00:03', essid: 'Home', network_id: 'n99', uptime: 600 },
      // unregistered, on guest → ok
      { mac: '5a:00:00:00:00:04', essid: 'Home', ip: '192.168.99.20', uptime: 60 },
      // unregistered, VLAN unknown
      { mac: 'aa:bb:cc:00:00:05', essid: 'Home', ip: '172.16.0.9', uptime: 60 },
      // not on a MAC-auth SSID, or wired: skipped
      { mac: 'aa:bb:cc:00:00:06', essid: 'Office', network_id: 'n1' },
      { mac: 'aa:bb:cc:00:00:07', is_wired: true, network_id: 'n1' },
    ],
  });

  assert.deepEqual(result.summary, { ok: 2, wrong: 1, reconnect: 1, unknown: 1 });
  assert.equal(result.skipped, 2);
  assert.deepEqual(
    result.wlans.map((w) => [w.name, w.macAuth]),
    [
      ['Home', true],
      ['Office', false],
    ],
  );

  const by = Object.fromEntries(result.clients.map((c) => [c.mac, c]));
  assert.equal(by['aa:bb:cc:00:00:01'].status, 'ok');
  assert.deepEqual(by['aa:bb:cc:00:00:01'].expected, { vlan: 20, name: 'IoT', source: 'registered' });
  assert.equal(by['aa:bb:cc:00:00:02'].status, 'reconnect');
  assert.equal(by['aa:bb:cc:00:00:03'].status, 'wrong');
  assert.match(by['aa:bb:cc:00:00:03'].reason, /RADIUS-assigned VLANs/);
  assert.equal(by['5a:00:00:00:00:04'].status, 'ok');
  assert.equal(by['5a:00:00:00:00:04'].expected.source, 'guest');
  assert.equal(by['5a:00:00:00:00:04'].randomMac, true);
  assert.equal(by['aa:bb:cc:00:00:05'].status, 'unknown');

  assert.deepEqual(
    result.clients.map((c) => c.status),
    ['wrong', 'reconnect', 'unknown', 'ok', 'ok'],
    'problems first',
  );
});

test('checkVlans: no MAC-auth SSIDs means nothing to check', () => {
  const result = checkVlans({ wlans: [{ name: 'Home', radius_mac_auth_enabled: false }], active: [{ mac: 'aa:bb:cc:00:00:01', essid: 'Home' }], vlans: VLANS });
  assert.equal(result.clients.length, 0);
  assert.equal(result.skipped, 1);
});

test('checkVlans: without a guest VLAN, unregistered clients are unknown', () => {
  const result = checkVlans({ wlans: WLANS, networks: NETWORKS, vlans: [], active: [{ mac: 'aa:bb:cc:00:00:01', essid: 'Home', network_id: 'n99' }] });
  assert.equal(result.clients[0].status, 'unknown');
  assert.match(result.clients[0].reason, /guest VLAN/);
});

test('API: GET /api/unifi/vlan-check against the fake controller', async (t) => {
  const s = await loggedIn();
  const fake = await startFakeUnifi();
  t.after(async () => {
    await s.close();
    await fake.close();
  });

  let res = await s.req('GET', '/api/unifi/vlan-check');
  assert.equal(res.status, 409, 'needs UniFi set up');

  await s.req('PUT', '/api/unifi', { url: fake.url, username: 'admin', password: 'password123', fingerprint: fake.fingerprint });
  for (const v of [{ id: 99, name: 'Guests' }, { id: 10, name: 'Trusted' }, { id: 20, name: 'IoT' }, { id: 30, name: 'Media' }]) {
    await s.req('POST', '/api/vlans', v);
  }
  await s.req('POST', '/api/devices/bulk', {
    devices: [
      { mac: 'a4:77:33:12:9b:01', name: 'TV', vlanId: 30 },
      { mac: '18:b4:30:aa:01:23', name: 'Thermostat', vlanId: 20 },
      { mac: '3c:22:fb:11:0c:4d', name: 'Laptop', vlanId: 10 },
    ],
  });

  res = await s.req('GET', '/api/unifi/vlan-check');
  assert.equal(res.status, 200);
  assert.equal(res.body.configLive, true);
  // Only Wi-Fi clients on "Home" (MAC auth on): not the wired Pi or the Office laptop.
  assert.equal(res.body.skipped, 2);
  const by = Object.fromEntries(res.body.clients.map((c) => [c.name, c]));
  assert.equal(by.TV.status, 'ok');
  assert.equal(by.TV.actual.source, 'client');
  assert.equal(by.Thermostat.status, 'ok');
  // Registered just now, connected hours ago, still on guest: needs to reconnect.
  assert.equal(by.Laptop.status, 'reconnect');
  assert.equal(by.Laptop.actual.vlan, 99);
  // Unregistered Pixel on the guest subnet: fine.
  assert.equal(by['Pixel-8'].status, 'ok');
  assert.equal(by['Pixel-8'].actual.source, 'subnet');
  // Unregistered doorbell on the untagged LAN instead of guest, connected 9 days ago.
  assert.equal(by['Ring-Doorbell'].status, 'reconnect');
  assert.equal(by['Ring-Doorbell'].actual.vlan, 1);

  // Saved but not applied changes are flagged.
  s.applier.result = { ok: false, message: 'nope' };
  await s.req('POST', '/api/vlans', { id: 40, name: 'Cameras' });
  res = await s.req('GET', '/api/unifi/vlan-check');
  assert.equal(res.body.configLive, false);
});
