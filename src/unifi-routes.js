// UniFi integration API: /api/unifi/*
//
// Connection settings live in the data file under `unifi`:
//   { url, username, password, site, fingerprint, controllerType }
// The password has to be stored in a usable form to log in to UniFi, so it
// gets the same protection as the RADIUS secrets in that file. It is never
// sent back to the browser.

import express from 'express';
import { UnifiClient, UnifiError, testConnection, validateControllerUrl, validateFingerprint, validateSite } from './unifi.js';
import { mergeClients } from './unifi-clients.js';
import { checkVlans } from './unifi-vlan-check.js';
import { ValidationError } from './validate.js';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function validateCredential(value, field, label, max) {
  if (typeof value !== 'string' || value.length === 0) throw new ValidationError(`${label} is required.`, field);
  if (value.length > max) throw new ValidationError(`${label} must be ${max} characters or fewer.`, field);
  if (CONTROL_CHARS.test(value)) throw new ValidationError(`${label} cannot contain control characters.`, field);
  return value;
}

function settingsView(s, lastTest) {
  if (!s) return { configured: false };
  return {
    configured: true,
    url: s.url,
    username: s.username,
    hasPassword: Boolean(s.password),
    site: s.site,
    fingerprint: s.fingerprint ?? null,
    controllerType: s.controllerType ?? null,
    lastTest: lastTest ?? null,
  };
}

/** Holds one logged-in UniFi client per saved settings, to avoid logging in on every request. */
export class UnifiService {
  constructor(store, eventLog = null) {
    this.store = store;
    this.eventLog = eventLog;
    this.cached = null; // { key, client }
    this.lastTest = null;
  }

  get settings() {
    return this.store.state.unifi ?? null;
  }

  #key(s) {
    return JSON.stringify([s.url, s.username, s.password, s.site, s.fingerprint]);
  }

  /** A client for the saved settings, or null if UniFi isn't set up. */
  client() {
    const s = this.settings;
    if (!s) return null;
    const key = this.#key(s);
    if (this.cached?.key !== key) this.cached = { key, client: new UnifiClient(s) };
    return this.cached.client;
  }

  async test() {
    const s = this.settings;
    if (!s) return null;
    const result = await testConnection(s);
    this.lastTest = { ...result, at: new Date().toISOString() };
    if (result.ok) this.eventLog?.add('ok', `Connected to UniFi (${s.url}, site “${s.site}”)`);
    else this.eventLog?.add('warn', `UniFi connection test failed (${s.url})`, result.error);
    if (result.ok && result.controllerType !== s.controllerType) {
      this.store.update((draft) => {
        if (draft.unifi) draft.unifi.controllerType = result.controllerType;
      }, { bumpRevision: false });
    }
    return this.lastTest;
  }
}

export function unifiRouter({ store, unifi }) {
  const router = express.Router();

  router.get('/', (req, res) => {
    res.json(settingsView(unifi.settings, unifi.lastTest));
  });

  // Save settings, then test them. Saved even if the test fails, so the user
  // can fix one thing at a time (e.g. trust the certificate next).
  router.put('/', async (req, res) => {
    const body = req.body ?? {};
    const prev = unifi.settings;
    const url = validateControllerUrl(body.url);
    const username = validateCredential(body.username, 'username', 'Username', 128);
    const password =
      typeof body.password === 'string' && body.password !== ''
        ? validateCredential(body.password, 'password', 'Password', 256)
        : prev?.password
          ? prev.password
          : validateCredential(body.password, 'password', 'Password', 256);
    const site = validateSite(body.site ?? prev?.site);

    // Keep a pinned certificate only while the controller address is unchanged.
    let fingerprint = prev && prev.url === url ? (prev.fingerprint ?? null) : null;
    if (body.fingerprint !== undefined && body.fingerprint !== null) fingerprint = validateFingerprint(body.fingerprint);

    store.update((draft) => {
      draft.unifi = {
        url,
        username,
        password,
        site,
        fingerprint,
        controllerType: prev && prev.url === url ? (prev.controllerType ?? null) : null,
      };
    }, { bumpRevision: false });

    const test = await unifi.test();
    res.json(settingsView(unifi.settings, test));
  });

  router.post('/test', async (req, res) => {
    if (!unifi.settings) return res.status(404).json({ error: 'UniFi is not set up.' });
    const test = await unifi.test();
    res.json(settingsView(unifi.settings, test));
  });

  /** Run a UniFi read, turning connection problems into a 502 the UI can show. */
  const withClient = async (res, fn) => {
    const client = unifi.client();
    if (!client) return res.status(409).json({ error: 'Connect to UniFi first (UniFi → Settings).', code: 'not_configured' });
    try {
      return await fn(client);
    } catch (err) {
      if (!(err instanceof UnifiError)) throw err;
      unifi.eventLog?.add('warn', 'Couldn’t read from UniFi', err.message);
      return res.status(502).json({ error: err.message, code: err.code });
    }
  };

  // Every client UniFi knows about, matched against registered devices.
  router.get('/clients', (req, res) =>
    withClient(res, async (client) => {
      const [active, known] = await Promise.all([client.listActiveClients(), client.listKnownClients()]);
      res.json({
        site: client.site,
        fetchedAt: new Date().toISOString(),
        clients: mergeClients({ active, known, devices: store.state.devices }),
      });
    }),
  );

  // Are connected clients on the VLAN eezee-radius intends for them?
  router.get('/vlan-check', (req, res) =>
    withClient(res, async (client) => {
      const [active, networks, wlans] = await Promise.all([client.listActiveClients(), client.listNetworks(), client.listWlans()]);
      const s = store.state;
      res.json({
        site: client.site,
        fetchedAt: new Date().toISOString(),
        configLive: s.applied?.revision === s.revision,
        appliedAt: s.applied?.at ?? null,
        ...checkVlans({ active, networks, wlans, devices: s.devices, vlans: s.vlans, appliedAt: s.applied?.at ?? null }),
      });
    }),
  );

  router.delete('/', (req, res) => {
    store.update((draft) => {
      draft.unifi = null;
    }, { bumpRevision: false });
    unifi.lastTest = null;
    res.json(settingsView(null));
  });

  return router;
}
