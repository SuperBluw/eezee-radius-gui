import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEventLine, parseServerLine, explain, readRadiusEvents, readTailLines, summarize, unregisteredDevices } from '../src/radius-log.js';
import { loggedIn } from './helpers.js';

const hex = (s) => Buffer.from(s, 'utf8').toString('hex');

/** A line as freeradius/supervisor.sh's linelog module writes it. */
function eventLine({ t = 1796086652, type = 'Access-Accept', src = '192.168.1.10', cli = 'AA-BB-CC-DD-EE-FF', user = cli, called = '', nas = '', vlan = '', eap = '' } = {}) {
  return JSON.stringify({ t, type, src, nasip: '', cli: hex(cli), user: hex(user), called: hex(called), nas: hex(nas), vlan: hex(vlan), eap });
}

const STATE = {
  clients: [
    { id: 1, name: 'Living room AP', ipaddr: '192.168.1.10', secret: 'x' },
    { id: 2, name: 'Upstairs APs', ipaddr: '192.168.1.32/28', secret: 'x' },
  ],
  devices: [{ id: 3, mac: 'aabbccddeeff', name: 'TV', vlanId: 30 }],
  vlans: [
    { id: 30, name: 'Media', isGuest: false },
    { id: 99, name: 'Guests', isGuest: true },
  ],
};

// ---- parsing ---------------------------------------------------------------------------

test('parseEventLine decodes an accept, including AP MAC and SSID from Called-Station-Id', () => {
  const e = parseEventLine(eventLine({ called: '11-22-33-44-55-66:Home', nas: 'U6-Lite', vlan: '30' }));
  assert.deepEqual(e, {
    time: new Date(1796086652000).toISOString(),
    source: 'radius',
    kind: 'accept',
    srcIp: '192.168.1.10',
    nasIp: null,
    nasId: 'U6-Lite',
    mac: 'aa:bb:cc:dd:ee:ff',
    callingStationId: null,
    userName: 'AA-BB-CC-DD-EE-FF',
    apMac: '11:22:33:44:55:66',
    ssid: 'Home',
    vlan: 30,
    eap: false,
  });
});

test('parseEventLine survives hostile values and garbage', () => {
  const e = parseEventLine(eventLine({ type: 'Access-Reject', cli: 'weird"},{\n<script>', user: 'x"y', eap: '8' }));
  assert.equal(e.kind, 'reject');
  assert.equal(e.mac, null);
  assert.equal(e.callingStationId, 'weird"},{<script>', 'kept as text, control characters dropped');
  assert.equal(e.eap, true);
  for (const bad of ['', 'not json', '{}', '{"t":1,"type":"Accounting-Response"}', '[]', 'null', JSON.stringify({ t: 'x', type: 'Access-Accept' })]) {
    assert.equal(parseEventLine(bad), null, bad);
  }
  assert.equal(parseEventLine(JSON.stringify({ t: 1, type: 'Access-Accept', src: 'not-an-ip', cli: 'zz' })).srcIp, null);
});

test('parseServerLine picks out unknown clients, bad secrets, errors and restarts', () => {
  // Real lines from FreeRADIUS 3.2.
  assert.deepEqual(
    parseServerLine('Mon Nov 30 23:40:55 2026 : Error: Ignoring request to auth address * port 1812 bound to server default from unknown client 172.29.0.1 port 56888 proto udp'),
    { time: '2026-11-30T23:40:55.000Z', source: 'radius', kind: 'unknown_client', srcIp: '172.29.0.1' },
  );
  assert.deepEqual(
    parseServerLine('Tue Dec  1 00:57:04 2026 : Info: Dropping packet without response because of error: Received packet from 127.0.0.1 with invalid Message-Authenticator!  (Shared secret is incorrect.) (from client Living "room" AP)'),
    { time: '2026-12-01T00:57:04.000Z', source: 'radius', kind: 'bad_secret', srcIp: '127.0.0.1' },
  );
  assert.equal(parseServerLine('Tue Dec  1 00:57:00 2026 : Info: Ready to process requests').kind, 'started');
  assert.equal(
    parseServerLine('Tue Dec  1 00:57:03 2026 : ERROR: (1) eap: ERROR: Malformed EAP Message: Malformed EAP packet.').kind,
    'error',
  );
  // Noise is skipped.
  for (const line of [
    'Tue Dec  1 00:57:00 2026 : Info: Starting - reading configuration files ...',
    'Tue Dec  1 00:57:03 2026 : Auth: (0) Login OK: [aa:bb:cc:dd:ee:ff] (from client ap_1 port 0 cli AA-BB-CC-DD-EE-FF)',
    'Tue Dec  1 00:57:03 2026 : Warning: Ignoring "sql"',
    'random text',
  ]) {
    assert.equal(parseServerLine(line), null, line);
  }
});

// ---- explanations ----------------------------------------------------------------------

test('explain: registered device accepted onto its VLAN', () => {
  const e = explain(parseEventLine(eventLine({ vlan: '30' })), STATE);
  assert.equal(e.level, 'ok');
  assert.equal(e.title, '“TV” accepted onto VLAN 30 (Media)');
  assert.equal(e.apName, 'Living room AP');
  assert.equal(e.deviceName, 'TV');
  assert.match(e.hint, /RADIUS assigned VLAN/);
});

test('explain: registered device answered with the wrong VLAN means changes not applied', () => {
  const e = explain(parseEventLine(eventLine({ vlan: '99' })), STATE);
  assert.equal(e.level, 'warn');
  assert.match(e.hint, /press Apply/);
});

test('explain: guests, private MACs, EAP, subnets', () => {
  const guest = explain(parseEventLine(eventLine({ cli: '5a-00-00-00-00-01', src: '192.168.1.40', vlan: '99' })), STATE);
  assert.equal(guest.title, 'Unregistered device accepted onto VLAN 99 (Guests)');
  assert.equal(guest.apName, 'Upstairs APs', 'matched by subnet');
  assert.match(guest.hint, /private/);

  const eap = explain(parseEventLine(eventLine({ type: 'Access-Reject', eap: '20' })), STATE);
  assert.equal(eap.level, 'error');
  assert.match(eap.hint, /WPA-Enterprise/);

  const challenge = explain(parseEventLine(eventLine({ type: 'Access-Challenge', cli: '11-22-33-44-55-77', eap: '8' })), STATE);
  assert.equal(challenge.kind, 'challenge');
  assert.equal(challenge.level, 'warn');
  assert.match(challenge.title, /802\.1X/);
  assert.equal(summarize([challenge], STATE).hints.some((h) => /WPA-Enterprise/.test(h.text)), true);
});

test('explain: unknown client and wrong secret', () => {
  const unknown = explain({ time: 't', kind: 'unknown_client', srcIp: '192.168.1.99' }, STATE);
  assert.equal(unknown.level, 'error');
  assert.match(unknown.hint, /Add an access point with IP 192\.168\.1\.99/);

  const docker = explain({ time: 't', kind: 'unknown_client', srcIp: '172.29.0.1' }, STATE);
  assert.match(docker.hint, /Docker internal address/);

  const secret = explain({ time: 't', kind: 'bad_secret', srcIp: '192.168.1.10' }, STATE);
  assert.equal(secret.title, 'Wrong shared secret from 192.168.1.10 (Living room AP)');
});

test('summarize: no requests yet, unknown addresses, no APs', () => {
  let s = summarize([], STATE);
  assert.equal(s.lastRequestAt, null);
  assert.match(s.hints[0].text, /hasn’t received any requests/);

  s = summarize([], { ...STATE, clients: [] });
  assert.match(s.hints[0].text, /No access points are registered/);

  s = summarize(
    [
      { time: '2026-12-01T00:00:02Z', kind: 'unknown_client', srcIp: '172.29.0.1' },
      { time: '2026-12-01T00:00:01Z', kind: 'unknown_client', srcIp: '172.29.0.1' },
    ],
    STATE,
  );
  assert.equal(s.lastRequestAt, '2026-12-01T00:00:02Z');
  assert.match(s.hints[0].text, /2 requests from 172\.29\.0\.1 were ignored/);
  s = summarize([{ time: '2026-12-01T00:00:01Z', kind: 'unknown_client', srcIp: '10.0.0.5' }], STATE);
  assert.match(s.hints[0].text, /^1 request from 10\.0\.0\.5 was ignored/);
});

// ---- files -------------------------------------------------------------------------------

function logsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eezee-logs-'));
}

test('readTailLines reads only the end of big files and tolerates missing ones', async () => {
  const dir = logsDir();
  assert.deepEqual(await readTailLines(path.join(dir, 'missing')), []);
  const file = path.join(dir, 'big.log');
  fs.writeFileSync(file, Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  const lines = await readTailLines(file, 100);
  assert.equal(lines.at(-1), 'line 999');
  assert.ok(lines.length < 20);
  assert.ok(lines.every((l) => /^line \d+$/.test(l)), 'no partial first line');
});

test('readRadiusEvents collapses an EAP conversation into one challenge line', async () => {
  const dir = logsDir();
  const t = Date.parse('2026-12-01T00:00:00Z') / 1000;
  fs.writeFileSync(
    path.join(dir, 'radius-events.jsonl'),
    [0, 1, 2].map((i) => eventLine({ t: t + i, type: 'Access-Challenge', cli: '11-22-33-44-55-77', eap: '8' })).join('\n') + '\n',
  );
  const events = await readRadiusEvents(dir, STATE);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'challenge');
});

test('readRadiusEvents merges both logs, newest first, and collapses repeated errors', async () => {
  const dir = logsDir();
  fs.writeFileSync(
    path.join(dir, 'radius-events.jsonl'),
    [eventLine({ t: Date.parse('2026-12-01T00:57:03Z') / 1000, vlan: '30' }), 'garbage', ''].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'radius.log'),
    [
      'Tue Dec  1 00:57:00 2026 : Info: Ready to process requests',
      'Tue Dec  1 00:57:01 2026 : ERROR: (1) eap: ERROR: Malformed EAP Message',
      'Tue Dec  1 00:57:01 2026 : ERROR: (1) eap: ERROR: Malformed EAP Message',
      'Tue Dec  1 00:57:05 2026 : Error: Ignoring request to auth address * port 1812 bound to server default from unknown client 10.0.0.9 port 1 proto udp',
    ].join('\n'),
  );
  const events = await readRadiusEvents(dir, STATE);
  assert.deepEqual(
    events.map((e) => e.kind),
    ['unknown_client', 'accept', 'error', 'started'],
  );
});

// ---- API -------------------------------------------------------------------------------------

test('GET /api/logs: RADIUS and app events with hints', async (t) => {
  const dir = logsDir();
  const s = await loggedIn({ logsDir: dir });
  t.after(s.close);

  let res = await s.req('GET', '/api/logs');
  assert.equal(res.status, 200);
  assert.equal(res.body.radiusAvailable, true);
  assert.equal(res.body.lastRequestAt, null);
  assert.ok(res.body.hints.some((h) => /No access points are registered/.test(h.text)));
  assert.ok(res.body.events.some((e) => e.source === 'app' && /Admin account/.test(e.title)));

  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  fs.writeFileSync(path.join(dir, 'radius-events.jsonl'), eventLine({ t: Math.floor(Date.now() / 1000) + 5, vlan: '99' }) + '\n');
  res = await s.req('GET', '/api/logs');
  assert.equal(res.body.events[0].kind, 'accept');
  assert.equal(res.body.events[0].title, 'Unregistered device accepted onto VLAN 99 (Guests)');
  assert.ok(res.body.events.some((e) => e.source === 'app' && e.title.startsWith('Config applied')));

  s.clearCookie();
  res = await s.req('GET', '/api/logs');
  assert.equal(res.status, 401);
});

test('GET /api/logs in dry-run mode has app events only', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  const res = await s.req('GET', '/api/logs');
  assert.equal(res.body.radiusAvailable, false);
  assert.ok(res.body.events.every((e) => e.source === 'app'));
});

// ---- unregistered devices ----------------------------------------------------------------

test('unregisteredDevices groups guest accepts by MAC and skips registered, EAP and MAC-less ones', async () => {
  const dir = logsDir();
  const t = Date.parse('2026-12-01T10:00:00Z') / 1000;
  fs.writeFileSync(
    path.join(dir, 'radius-events.jsonl'),
    [
      eventLine({ t, cli: '02-00-00-00-00-01', vlan: '99', called: '11-22-33-44-55-66:Home' }),
      eventLine({ t: t + 60, cli: '02-00-00-00-00-01', vlan: '99', called: '11-22-33-44-55-66:Home' }),
      eventLine({ t: t + 30, cli: '00-11-22-33-44-55', vlan: '99', src: '192.168.1.33' }),
      eventLine({ t: t + 40, cli: 'AA-BB-CC-DD-EE-FF', vlan: '30' }), // registered (TV)
      eventLine({ t: t + 50, cli: '00-11-22-33-44-66', vlan: '99', eap: '13' }), // EAP
      eventLine({ t: t + 55, cli: 'not-a-mac', vlan: '99' }),
      eventLine({ t: t + 58, type: 'Access-Reject', cli: '00-11-22-33-44-77' }),
    ].join('\n') + '\n',
  );
  const list = unregisteredDevices(await readRadiusEvents(dir, STATE));
  assert.deepEqual(
    list.map((d) => [d.mac, d.count, d.randomMac]),
    [
      ['02:00:00:00:00:01', 2, true],
      ['00:11:22:33:44:55', 1, false],
    ],
  );
  assert.equal(list[0].lastSeen, new Date((t + 60) * 1000).toISOString());
  assert.equal(list[0].firstSeen, new Date(t * 1000).toISOString());
  assert.equal(list[0].ssid, 'Home');
  assert.equal(list[0].apName, 'Living room AP');
  assert.equal(list[1].apName, 'Upstairs APs');
});

test('GET /api/devices/unregistered lists guests until they are registered', async (t) => {
  const dir = logsDir();
  const s = await loggedIn({ logsDir: dir });
  t.after(s.close);
  await s.req('POST', '/api/vlans', { id: 99, name: 'Guests' });
  await s.req('POST', '/api/vlans', { id: 30, name: 'Media' });
  fs.writeFileSync(path.join(dir, 'radius-events.jsonl'), eventLine({ t: Math.floor(Date.now() / 1000), cli: '00-11-22-33-44-55', vlan: '99' }) + '\n');

  let res = await s.req('GET', '/api/devices/unregistered');
  assert.equal(res.status, 200);
  assert.equal(res.body.available, true);
  assert.deepEqual(res.body.devices.map((d) => d.mac), ['00:11:22:33:44:55']);

  res = await s.req('POST', '/api/devices', { name: 'Laptop', mac: res.body.devices[0].mac, vlanId: 30 });
  assert.equal(res.status, 201);
  res = await s.req('GET', '/api/devices/unregistered');
  assert.deepEqual(res.body.devices, []);

  s.clearCookie();
  res = await s.req('GET', '/api/devices/unregistered');
  assert.equal(res.status, 401);
});

test('GET /api/devices/unregistered in dry-run mode is empty', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  const res = await s.req('GET', '/api/devices/unregistered');
  assert.deepEqual([res.body.available, res.body.devices], [false, []]);
});
