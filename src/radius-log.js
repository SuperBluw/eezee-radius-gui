// Reads FreeRADIUS's logs from the shared volume and turns them into events
// with plain-English explanations, for the Logs page.
//
// Two sources, both written by the FreeRADIUS container (see
// freeradius/supervisor.sh):
//   logs/radius-events.jsonl  one JSON line per Access-Accept / -Reject /
//                             -Challenge (challenges only happen with EAP).
//                             Values from the AP/device are hex-encoded.
//   logs/radius.log           the server log. Used for what never reaches the
//                             event log: requests from unknown addresses,
//                             wrong shared secrets, errors, restarts.
//
// Everything in these files can contain text sent by devices on the network,
// so parsing is defensive and nothing is trusted.

import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { normalizeMac, macToDisplay } from './validate.js';

const MAX_READ_BYTES = 512 * 1024;

/** The last `maxBytes` of a file as complete lines (oldest first). Missing file → []. */
export async function readTailLines(file, maxBytes = MAX_READ_BYTES) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // probably a partial line
    return lines.filter((l) => l.trim() !== '');
  } finally {
    await handle.close();
  }
}

function unhex(value) {
  if (typeof value !== 'string' || value === '' || !/^[0-9a-f]*$/i.test(value) || value.length % 2) return null;
  // Drop control characters so nothing odd reaches the UI.
  return Buffer.from(value, 'hex').toString('utf8').replace(/[\u0000-\u001f\u007f]/g, '').trim() || null;
}

function tryMac(value) {
  try {
    return normalizeMac(String(value ?? ''));
  } catch {
    return null;
  }
}

const ip = (v) => (typeof v === 'string' && net.isIP(v) ? v : null);

/** One line of radius-events.jsonl → event, or null if it isn't one. */
export function parseEventLine(line) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.t)) return null;
  const kind = { 'Access-Accept': 'accept', 'Access-Reject': 'reject', 'Access-Challenge': 'challenge' }[raw.type] ?? null;
  if (!kind) return null;

  const cli = unhex(raw.cli);
  const called = unhex(raw.called);
  // UniFi and most APs send Called-Station-Id as "<AP MAC>:<SSID>".
  const calledMatch = called?.match(/^([0-9A-Fa-f]{2}(?:[-:]?[0-9A-Fa-f]{2}){5})[:]?(.*)$/);
  const vlan = Number(unhex(raw.vlan));
  const mac = tryMac(cli);

  return {
    time: new Date(raw.t * 1000).toISOString(),
    source: 'radius',
    kind,
    srcIp: ip(raw.src),
    nasIp: ip(raw.nasip),
    nasId: unhex(raw.nas),
    mac: mac ? macToDisplay(mac) : null,
    callingStationId: mac ? null : cli, // only kept when it isn't a MAC
    userName: unhex(raw.user),
    apMac: calledMatch ? macToDisplay(tryMac(calledMatch[1])) : null,
    ssid: calledMatch ? calledMatch[2] || null : called,
    vlan: Number.isInteger(vlan) && vlan >= 1 && vlan <= 4094 ? vlan : null,
    eap: Number(raw.eap) > 0,
  };
}

// "Tue Dec  1 00:57:00 2026 : Error: message"
const SERVER_LINE = /^(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}) : (\w+): (.*)$/;

/** One line of radius.log → event, or null for lines we don't surface. */
export function parseServerLine(line) {
  const m = SERVER_LINE.exec(line);
  if (!m) return null;
  const [, stamp, level, message] = m;
  // FreeRADIUS logs in the container's time zone, which is UTC by default.
  const parsed = Date.parse(`${stamp.replace(/ +/g, ' ')} UTC`);
  const time = Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  if (!time) return null;

  let match;
  if ((match = /from unknown client (\S+) port \d+/.exec(message))) {
    return { time, source: 'radius', kind: 'unknown_client', srcIp: ip(match[1]) ?? match[1] };
  }
  if (/invalid Message-Authenticator/i.test(message)) {
    const from = /Received packet from (\S+)/.exec(message);
    return { time, source: 'radius', kind: 'bad_secret', srcIp: from ? (ip(from[1]) ?? from[1]) : null };
  }
  if (/^Ready to process requests/.test(message)) {
    return { time, source: 'radius', kind: 'started' };
  }
  if (/^(Error|ERROR)$/.test(level)) {
    // EAP errors repeat for each round; they're explained on the request itself.
    return { time, source: 'radius', kind: 'error', message: message.slice(0, 500) };
  }
  return null;
}

// ---- explanations ---------------------------------------------------------------

function buildMatchers(clients) {
  return clients.map((c) => {
    const [addr, prefix] = c.ipaddr.split('/');
    const family = net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
    const list = new net.BlockList();
    if (prefix === undefined) list.addAddress(addr, family);
    else list.addSubnet(addr, Number(prefix), family);
    return { client: c, list };
  });
}

function findClient(matchers, address) {
  if (!address || !net.isIP(address)) return null;
  const family = net.isIP(address) === 6 ? 'ipv6' : 'ipv4';
  return matchers.find((m) => m.list.check(address, family))?.client ?? null;
}

/** Addresses Docker uses for its own gateways / Docker Desktop's VM. */
function looksLikeDocker(address) {
  return /^172\.(1[6-9]|2\d|3[01])\.\d+\.1$/.test(address ?? '') || /^192\.168\.65\.\d+$/.test(address ?? '');
}

/**
 * Add `level` (ok | warn | error | info), `title`, `hint` and names of the
 * matching AP / device / VLAN to each event.
 */
export function explain(event, { clients, devices, vlans }) {
  const matchers = buildMatchers(clients);
  const vlanName = new Map(vlans.map((v) => [v.id, v.name]));
  const vlanLabel = (id) => (id ? `VLAN ${id}${vlanName.has(id) ? ` (${vlanName.get(id)})` : ''}` : 'no VLAN');
  const guest = vlans.find((v) => v.isGuest);
  const ap = findClient(matchers, event.srcIp);
  const macHex = tryMac(event.mac);
  const device = macHex ? devices.find((d) => d.mac === macHex) : null;
  const out = { ...event, apName: ap?.name ?? null, deviceName: device?.name ?? null };

  switch (event.kind) {
    case 'accept': {
      const who = device ? `“${device.name}”` : 'Unregistered device';
      out.level = 'ok';
      out.title = `${who} accepted onto ${vlanLabel(event.vlan)}`;
      if (event.eap) {
        out.level = 'warn';
        out.hint =
          'This request used 802.1X / EAP (WPA-Enterprise). eezee-radius only does MAC authentication, so the device will fail to join. Set the Wi-Fi network to WPA2/WPA3 Personal and turn on RADIUS MAC authentication instead.';
      } else if (!macHex) {
        out.level = 'warn';
        out.hint = `The AP didn't send a MAC address eezee-radius recognises (Calling-Station-Id was “${event.callingStationId ?? 'empty'}”), so the device was treated as a guest. Check the AP's MAC authentication settings.`;
      } else if (device && event.vlan !== device.vlanId) {
        out.level = 'warn';
        out.hint = `This device is registered for ${vlanLabel(device.vlanId)}, but FreeRADIUS answered ${vlanLabel(event.vlan)}. The latest changes probably weren't applied yet: press Apply.`;
      } else if (!device && /^.[26ae]/i.test(macHex)) {
        out.hint =
          'This is a private (randomized) MAC address, so it got the guest VLAN like any unregistered device. If the device keeps this address fixed for your network, you can register it as it is. If it rotates it, set “Private Wi-Fi address” to Fixed or Off on the device first, then register the address it reconnects with.';
      } else {
        out.hint =
          'FreeRADIUS answered. If the device still can’t get online, the problem is on the network side: check the AP has “RADIUS assigned VLAN” turned on, the VLAN is tagged on the AP’s switch port, and the VLAN has DHCP.';
      }
      if (!device && guest && event.vlan && event.vlan !== guest.id) {
        out.level = 'warn';
        out.hint = `Unregistered devices should get the guest ${vlanLabel(guest.id)}, but got ${vlanLabel(event.vlan)}. The latest changes probably weren't applied yet: press Apply.`;
      }
      return out;
    }
    case 'reject':
      out.level = 'error';
      out.title = `${device ? `“${device.name}”` : 'Device'} rejected`;
      out.hint = event.eap
        ? 'This request used 802.1X / EAP (WPA-Enterprise), which eezee-radius doesn’t support. Set the Wi-Fi network to WPA2/WPA3 Personal and turn on RADIUS MAC authentication instead.'
        : 'FreeRADIUS rejected the request. Look for an error just before this one; if there isn’t one, run FreeRADIUS in debug mode (see the docs) to see why.';
      return out;
    case 'challenge':
      out.level = 'warn';
      out.title = `${device ? `“${device.name}”` : 'A device'} tried to log in with 802.1X / EAP`;
      out.hint =
        'The Wi-Fi network is set to WPA-Enterprise (802.1X), so the device is attempting a username/certificate login. eezee-radius only does MAC authentication and can’t complete it, so the device won’t connect. Set the network to WPA2/WPA3 Personal and turn on RADIUS MAC authentication instead.';
      return out;
    case 'unknown_client':
      out.level = 'error';
      out.title = `Ignored a request from ${event.srcIp}: not a registered access point`;
      out.hint = looksLikeDocker(event.srcIp)
        ? `${event.srcIp} is a Docker internal address, not your AP. Docker Desktop (Windows/macOS) hides the AP’s real IP, so either add ${event.srcIp} as an access point or, better, run eezee-radius on a Linux host. See docs/ap-setup.md.`
        : `Add an access point with IP ${event.srcIp} (and the same shared secret as on the AP) on the Access Points page.`;
      return out;
    case 'bad_secret':
      out.level = 'error';
      out.title = `Wrong shared secret from ${event.srcIp ?? 'an access point'}${ap ? ` (${ap.name})` : ''}`;
      out.hint = `The shared secret configured on the AP doesn’t match the one for ${ap ? `“${ap.name}”` : 'this address'} on the Access Points page. FreeRADIUS drops these requests without answering.`;
      return out;
    case 'started':
      out.level = 'info';
      out.title = 'FreeRADIUS started';
      out.hint = 'It restarts each time changes are applied.';
      return out;
    case 'error':
      out.level = 'error';
      out.title = 'FreeRADIUS error';
      out.hint = event.message;
      return out;
    default:
      return out;
  }
}

/**
 * Read both logs and return the newest events first, explained.
 * @param {string} logsDir
 * @param {object} state  store snapshot (clients, devices, vlans)
 */
export async function readRadiusEvents(logsDir, state, { limit = 300 } = {}) {
  const [eventLines, oldEventLines, serverLines] = await Promise.all([
    readTailLines(path.join(logsDir, 'radius-events.jsonl')),
    readTailLines(path.join(logsDir, 'radius-events.jsonl.1'), 64 * 1024),
    readTailLines(path.join(logsDir, 'radius.log')),
  ]);
  const events = [
    ...[...oldEventLines, ...eventLines].map(parseEventLine),
    ...serverLines.map(parseServerLine),
  ].filter(Boolean);

  // Repeats add nothing (one error or challenge per EAP round): keep the first of a run.
  events.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
  const sameAsNext = (e, next) =>
    next &&
    ((e.kind === 'error' && next.kind === 'error' && next.message === e.message) ||
      (e.kind === 'challenge' && next.kind === 'challenge' && next.mac === e.mac && next.srcIp === e.srcIp));
  const deduped = events.filter((e, i) => !sameAsNext(e, events[i + 1]));

  return deduped.slice(0, limit).map((e) => explain(e, state));
}

/**
 * Top-of-page advice from the overall picture: e.g. nothing has ever
 * arrived, or the last few requests were all from an unknown address.
 */
export function summarize(events, state) {
  const requests = events.filter((e) => ['accept', 'reject', 'challenge', 'unknown_client', 'bad_secret'].includes(e.kind));
  const hints = [];
  if (state.clients.length === 0) {
    hints.push({ level: 'error', text: 'No access points are registered, so FreeRADIUS ignores every request. Add your AP on the Access Points page.' });
  }
  if (requests.length === 0) {
    hints.push({
      level: 'warn',
      text: 'FreeRADIUS hasn’t received any requests yet. When a device tries to join Wi-Fi, a line should appear here within seconds. If nothing appears: check the AP’s RADIUS server address is this machine’s LAN IP and the port is 1812, that MAC authentication is turned on for the Wi-Fi network, and that the host’s firewall allows UDP 1812 in.',
    });
    return { hints, lastRequestAt: null };
  }
  const unknown = new Map();
  for (const e of requests) if (e.kind === 'unknown_client' && e.srcIp) unknown.set(e.srcIp, (unknown.get(e.srcIp) ?? 0) + 1);
  for (const [address, count] of unknown) {
    hints.push({
      level: 'error',
      text: `${count === 1 ? '1 request' : `${count} requests`} from ${address} ${count === 1 ? 'was' : 'were'} ignored because no access point is registered for that address.`,
    });
  }
  if (requests.some((e) => e.kind === 'bad_secret')) {
    hints.push({ level: 'error', text: 'Some requests had the wrong shared secret. Make sure the secret on the AP matches the Access Points page exactly.' });
  }
  if (events.some((e) => e.eap || e.kind === 'challenge')) {
    hints.push({ level: 'warn', text: 'Some devices tried 802.1X / WPA-Enterprise. eezee-radius only supports MAC authentication on WPA2/WPA3 Personal networks.' });
  }
  return { hints, lastRequestAt: requests[0].time };
}

/**
 * Devices that FreeRADIUS let on as guests but that aren't registered, one
 * entry per MAC, most recently seen first. Built from explained events (see
 * `explain`), so a MAC drops off the list as soon as it's registered.
 * EAP attempts are left out: registering those devices wouldn't help.
 */
export function unregisteredDevices(events) {
  const byMac = new Map();
  for (const e of events) {
    if (e.kind !== 'accept' || e.eap || !e.mac || e.deviceName) continue;
    const seen = byMac.get(e.mac);
    if (seen) {
      seen.count += 1;
      if (e.time < seen.firstSeen) seen.firstSeen = e.time;
      if (e.time > seen.lastSeen) Object.assign(seen, latest(e));
    } else {
      byMac.set(e.mac, { mac: e.mac, randomMac: /^.[26ae]/i.test(e.mac), count: 1, firstSeen: e.time, ...latest(e) });
    }
  }
  return [...byMac.values()].sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
}

const latest = (e) => ({ lastSeen: e.time, vlan: e.vlan, apName: e.apName, srcIp: e.srcIp, ssid: e.ssid, nasId: e.nasId });
