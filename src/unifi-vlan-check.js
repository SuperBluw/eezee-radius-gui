// Compares the VLAN each connected client *should* be on (according to
// eezee-radius) with the VLAN UniFi says it *is* on. Pure functions, no I/O.
//
// Only wireless clients on SSIDs with RADIUS MAC authentication turned on are
// checked: those are the only ones eezee-radius decides the VLAN for.

import { normalizeMac, macToDisplay } from './validate.js';
import { unifiName, isRandomMac } from './unifi-clients.js';

function tryMac(value) {
  try {
    return normalizeMac(String(value ?? ''));
  } catch {
    return null;
  }
}

function vlanNumber(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(n) && n >= 1 && n <= 4094 ? n : null;
}

/**
 * The VLAN a UniFi network (rest/networkconf entry) carries. A LAN without a
 * VLAN ID is the untagged default network, which is VLAN 1.
 */
export function networkVlan(net) {
  if (!net) return null;
  if (net.vlan_enabled) return vlanNumber(net.vlan);
  if (net.purpose === 'corporate' || net.purpose === 'guest') return 1;
  return null;
}

function ipv4ToInt(ip) {
  const parts = String(ip ?? '').split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

/** Is `ip` inside `cidr` (e.g. "192.168.30.1/24", as UniFi stores ip_subnet)? IPv4 only. */
export function ipInSubnet(ip, cidr) {
  const [base, bitsStr] = String(cidr ?? '').split('/');
  const addr = ipv4ToInt(ip);
  const net = ipv4ToInt(base);
  const bits = Number(bitsStr);
  if (addr === null || net === null || !Number.isInteger(bits) || bits < 1 || bits > 32) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(addr / size) === Math.floor(net / size);
}

/**
 * Work out which VLAN UniFi says a client is on, trying the most direct
 * evidence first. Returns { vlan, network, source } (vlan may be null).
 */
export function actualVlan(sta, networks) {
  const direct = vlanNumber(sta.vlan);
  const byId = networks.find((n) => n._id && n._id === sta.network_id);
  const byName = networks.find((n) => n.name && n.name === sta.network);
  if (direct) return { vlan: direct, network: byId?.name ?? byName?.name ?? sta.network ?? null, source: 'client' };
  if (byId && networkVlan(byId)) return { vlan: networkVlan(byId), network: byId.name, source: 'network' };
  if (byName && networkVlan(byName)) return { vlan: networkVlan(byName), network: byName.name, source: 'network' };
  const bySubnet = sta.ip ? networks.find((n) => n.ip_subnet && ipInSubnet(sta.ip, n.ip_subnet)) : null;
  if (bySubnet && networkVlan(bySubnet)) return { vlan: networkVlan(bySubnet), network: bySubnet.name, source: 'subnet' };
  return { vlan: null, network: sta.network ?? null, source: null };
}

/** When the client connected, from UniFi's uptime / association time. */
function connectedSince(sta, nowMs) {
  const assoc = sta.latest_assoc_time ?? sta.assoc_time;
  if (Number.isFinite(assoc) && assoc > 0) return new Date(assoc * 1000);
  if (Number.isFinite(sta.uptime) && sta.uptime >= 0) return new Date(nowMs - sta.uptime * 1000);
  return null;
}

const STATUS_ORDER = { wrong: 0, reconnect: 1, unknown: 2, ok: 3 };

/**
 * @param {object} input
 * @param {object[]} input.active    UniFi stat/sta
 * @param {object[]} input.networks  UniFi rest/networkconf
 * @param {object[]} input.wlans     UniFi rest/wlanconf
 * @param {object[]} input.devices   eezee-radius devices
 * @param {object[]} input.vlans     eezee-radius VLANs
 * @param {string|null} input.appliedAt  when FreeRADIUS last took a new config
 * @param {number} [input.now]       for tests
 */
export function checkVlans({ active = [], networks = [], wlans = [], devices = [], vlans = [], appliedAt = null, now = Date.now() }) {
  const macAuthWlans = wlans.filter((w) => w.radius_mac_auth_enabled === true && w.enabled !== false);
  const macAuthIds = new Set(macAuthWlans.map((w) => w._id).filter(Boolean));
  const macAuthNames = new Set(macAuthWlans.map((w) => w.name));
  const registered = new Map(devices.map((d) => [d.mac, d]));
  const vlanName = new Map(vlans.map((v) => [v.id, v.name]));
  const guest = vlans.find((v) => v.isGuest) ?? null;
  const appliedMs = appliedAt ? new Date(appliedAt).getTime() : null;

  const clients = [];
  let skipped = 0;

  for (const sta of active) {
    const mac = tryMac(sta.mac);
    if (!mac) continue;
    const onMacAuthWlan = !sta.is_wired && (macAuthIds.has(sta.wlanconf_id) || macAuthNames.has(sta.essid));
    if (!onMacAuthWlan) {
      skipped += 1;
      continue;
    }

    const dev = registered.get(mac);
    const expected = dev ? dev.vlanId : (guest?.id ?? null);
    const actual = actualVlan(sta, networks);
    const since = connectedSince(sta, now);

    let status;
    let reason;
    if (expected === null) {
      status = 'unknown';
      reason = 'No guest VLAN is set up in eezee-radius yet.';
    } else if (actual.vlan === null) {
      status = 'unknown';
      reason = 'UniFi doesn’t say which VLAN this client is on.';
    } else if (actual.vlan === expected) {
      status = 'ok';
      reason = null;
    } else if (appliedMs !== null && since !== null && since.getTime() < appliedMs) {
      status = 'reconnect';
      reason = 'Connected before the latest config was applied. It moves to the right VLAN when it reconnects.';
    } else {
      status = 'wrong';
      reason =
        'On the wrong VLAN even though it connected after the latest config was applied. Check that the UniFi RADIUS profile has RADIUS-assigned VLANs turned on and that this VLAN is available on the AP’s uplink.';
    }

    clients.push({
      mac: macToDisplay(mac),
      name: dev?.name ?? unifiName(sta) ?? null,
      vendor: sta.oui || null,
      ip: sta.ip ?? null,
      ssid: sta.essid ?? null,
      randomMac: isRandomMac(mac),
      registered: Boolean(dev),
      connectedSince: since ? since.toISOString() : null,
      expected: expected === null ? null : { vlan: expected, name: vlanName.get(expected) ?? null, source: dev ? 'registered' : 'guest' },
      actual: { vlan: actual.vlan, name: actual.vlan === null ? null : (vlanName.get(actual.vlan) ?? actual.network ?? null), network: actual.network, source: actual.source },
      status,
      reason,
    });
  }

  clients.sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.name ?? a.mac).localeCompare(b.name ?? b.mac, undefined, { sensitivity: 'base' }),
  );

  const summary = { ok: 0, wrong: 0, reconnect: 0, unknown: 0 };
  for (const c of clients) summary[c.status] += 1;

  return {
    wlans: wlans.map((w) => ({ name: w.name, macAuth: macAuthWlans.includes(w), enabled: w.enabled !== false })),
    clients,
    summary,
    skipped, // online clients not on a MAC-auth SSID (wired, or other SSIDs)
  };
}
