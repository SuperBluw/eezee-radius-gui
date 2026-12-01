// Turns UniFi's client lists into one list for the UI, matched against the
// devices registered in eezee-radius. Pure functions, no I/O.

import { normalizeMac, macToDisplay } from './validate.js';

function tryMac(value) {
  try {
    return normalizeMac(String(value ?? ''));
  } catch {
    return null;
  }
}

/**
 * Private / randomized MAC addresses have the "locally administered" bit set:
 * the second hex digit is 2, 6, A or E. Phones use these per network by
 * default, and they can change, which would drop the device back to guest.
 */
export function isRandomMac(mac) {
  return /^.[26ae]/.test(mac);
}

const toIso = (unixSeconds) =>
  Number.isFinite(unixSeconds) && unixSeconds > 0 ? new Date(unixSeconds * 1000).toISOString() : null;

const clean = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** The best human name UniFi has for a client. */
export function unifiName(c) {
  return clean(c?.name) ?? clean(c?.hostname) ?? null;
}

/**
 * @param {object} input
 * @param {object[]} input.active   UniFi stat/sta (online now)
 * @param {object[]} input.known    UniFi rest/user (remembered, maybe offline)
 * @param {object[]} input.devices  eezee-radius devices { id, mac, name, vlanId }
 */
export function mergeClients({ active = [], known = [], devices = [] }) {
  const byMac = new Map();

  const upsert = (raw, online) => {
    const mac = tryMac(raw.mac);
    if (!mac) return;
    const prev = byMac.get(mac) ?? {};
    byMac.set(mac, {
      ...prev,
      mac,
      unifiName: unifiName(raw) ?? prev.unifiName ?? null,
      hostname: clean(raw.hostname) ?? prev.hostname ?? null,
      vendor: clean(raw.oui) ?? prev.vendor ?? null,
      wired: typeof raw.is_wired === 'boolean' ? raw.is_wired : (prev.wired ?? null),
      lastSeen: toIso(raw.last_seen) ?? prev.lastSeen ?? null,
      online: online || prev.online || false,
      ...(online
        ? {
            ip: clean(raw.ip) ?? clean(raw.fixed_ip) ?? null,
            ssid: clean(raw.essid) ?? null,
            network: clean(raw.network) ?? null,
          }
        : {}),
    });
  };

  for (const c of known) upsert(c, false);
  for (const c of active) upsert(c, true);

  const registered = new Map(devices.map((d) => [d.mac, d]));

  return [...byMac.values()]
    .map((c) => {
      const dev = registered.get(c.mac);
      return {
        mac: macToDisplay(c.mac),
        name: c.unifiName,
        hostname: c.hostname,
        vendor: c.vendor,
        online: c.online,
        lastSeen: c.lastSeen,
        wired: c.wired,
        ip: c.ip ?? null,
        ssid: c.ssid ?? null,
        network: c.network ?? null,
        randomMac: isRandomMac(c.mac),
        registered: dev ? { id: dev.id, name: dev.name, vlanId: dev.vlanId } : null,
      };
    })
    .sort(
      (a, b) =>
        Number(b.online) - Number(a.online) ||
        (a.name ?? a.hostname ?? '~').localeCompare(b.name ?? b.hostname ?? '~', undefined, { sensitivity: 'base' }) ||
        a.mac.localeCompare(b.mac),
    );
}
