// The web app: login, REST API and static UI.
//
// Every change made through the API is saved to the store and then applied
// (render → freeradius -XC → restart) straight away. The response includes the
// apply result so the UI can show success or the validation error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieSession from 'cookie-session';

import { hashPassword, verifyPassword, LoginLimiter } from './auth.js';
import { renderAll } from './render.js';
import { UnifiService, unifiRouter } from './unifi-routes.js';
import { EventLog } from './event-log.js';
import { readRadiusEvents, summarize, unregisteredDevices } from './radius-log.js';
import {
  ValidationError,
  normalizeMac,
  macToDisplay,
  validateIpOrCidr,
  validateName,
  validatePassword,
  validateSecret,
  validateUsername,
  validateVlanId,
} from './validate.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Release images set EEZEE_VERSION at build time; otherwise use package.json's.
export const VERSION =
  process.env.EEZEE_VERSION && process.env.EEZEE_VERSION !== 'dev'
    ? process.env.EEZEE_VERSION
    : `${JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}${process.env.EEZEE_VERSION === 'dev' ? '-dev' : ''}`;

class HttpError extends Error {
  constructor(status, message, field) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

/** Runs applies one at a time; each one renders the latest saved state. */
class ApplyService {
  constructor(store, applier, eventLog) {
    this.store = store;
    this.applier = applier;
    this.eventLog = eventLog;
    this.queue = Promise.resolve();
    this.last = null; // { ok, message, at, revision }
  }

  run() {
    const job = this.queue.then(() => this.#applyOnce());
    this.queue = job.catch(() => {});
    return job;
  }

  async #applyOnce() {
    const state = this.store.snapshot();
    const at = new Date().toISOString();
    let result;
    try {
      const files = renderAll(state);
      result = await this.applier.apply(files);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      result = { ok: false, message: err.message };
    }
    this.last = { ...result, at, revision: state.revision };
    if (result.ok) this.eventLog.add('ok', 'Config applied: FreeRADIUS restarted with the latest changes');
    else this.eventLog.add('error', 'Config not applied: FreeRADIUS is still running the previous config', result.message);
    if (result.ok) {
      this.store.update((draft) => {
        draft.applied = { revision: state.revision, at };
      }, { bumpRevision: false });
    }
    return this.last;
  }
}

function deviceView(d) {
  return { id: d.id, mac: macToDisplay(d.mac), name: d.name, vlanId: d.vlanId };
}

function findIndexOr404(list, id, what) {
  const idx = list.findIndex((x) => x.id === id);
  if (idx === -1) throw new HttpError(404, `${what} not found.`);
  return idx;
}

function parseId(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'Not found.');
  return n;
}

/**
 * @param {object} opts
 * @param {import('./store.js').Store} opts.store
 * @param {{apply(files): Promise<{ok:boolean,message:string}>}} opts.applier
 * @param {boolean} [opts.secureCookies]
 * @param {string|null} [opts.logsDir]  FreeRADIUS logs on the shared volume (null in dry-run mode)
 * @param {EventLog} [opts.eventLog]
 */
export function createApp({ store, applier, secureCookies = false, logsDir = null, eventLog = new EventLog() }) {
  const app = express();
  const limiter = new LoginLimiter();
  const applyService = new ApplyService(store, applier, eventLog);
  const unifi = new UnifiService(store, eventLog);

  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  app.use(express.json({ limit: '64kb' }));

  // CSRF defence: state-changing requests must be JSON. Browsers can't send a
  // cross-site JSON POST/PUT without a CORS preflight, which we never allow.
  // The session cookie is also SameSite=Strict.
  app.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) {
      return res.status(415).json({ error: 'Requests must use Content-Type: application/json.' });
    }
    next();
  });

  // cookie-session signs the cookie with the key stored in the data file.
  // Reading the key on each request means a key rotation (reset-admin) logs
  // everyone out immediately.
  app.use((req, res, next) =>
    cookieSession({
      name: 'eezee.sid',
      keys: [store.state.sessionSecret],
      httpOnly: true,
      sameSite: 'strict',
      secure: secureCookies,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    })(req, res, next),
  );

  const currentUser = (req) => {
    const admin = store.state.admin;
    return admin && req.session?.u === admin.username ? admin.username : null;
  };

  const requireAuth = (req, res, next) => {
    if (!currentUser(req)) return res.status(401).json({ error: 'Please log in.' });
    next();
  };

  // ---- session ---------------------------------------------------------------

  app.get('/session', (req, res) => {
    const username = currentUser(req);
    res.json({ authenticated: Boolean(username), username, setupRequired: !store.state.admin });
  });

  // First-run only: create the single admin account.
  app.post('/setup', async (req, res) => {
    if (store.state.admin) throw new HttpError(409, 'An admin account already exists.');
    const username = validateUsername(req.body?.username);
    const password = validatePassword(req.body?.password);
    const passwordHash = await hashPassword(password);
    store.update((draft) => {
      if (draft.admin) throw new HttpError(409, 'An admin account already exists.');
      draft.admin = { username, passwordHash };
    }, { bumpRevision: false });
    eventLog.add('info', `Admin account “${username}” created`);
    req.session = { u: username };
    res.status(201).json({ authenticated: true, username });
  });

  app.post('/login', async (req, res) => {
    const key = req.ip ?? 'unknown';
    if (limiter.isBlocked(key)) {
      eventLog.add('warn', `Login blocked for ${key}: too many failed attempts`);
      throw new HttpError(429, 'Too many failed logins. Try again in 15 minutes.');
    }
    const admin = store.state.admin;
    const { username, password } = req.body ?? {};
    const ok =
      admin &&
      typeof username === 'string' &&
      typeof password === 'string' &&
      username === admin.username &&
      (await verifyPassword(password, admin.passwordHash));
    if (!ok) {
      limiter.recordFailure(key);
      eventLog.add('warn', `Failed admin login from ${key}`);
      throw new HttpError(401, 'Wrong username or password.');
    }
    limiter.reset(key);
    req.session = { u: admin.username };
    res.json({ authenticated: true, username: admin.username });
  });

  app.post('/logout', (req, res) => {
    req.session = null;
    res.json({ authenticated: false });
  });

  // ---- API -------------------------------------------------------------------

  const api = express.Router();
  api.use(requireAuth);

  /** Save a change, then apply it. Responds with `{ ...body, apply }`. */
  const saveAndApply = async (res, status, fn) => {
    const body = store.update(fn) ?? {};
    const apply = await applyService.run();
    res.status(status).json({ ...body, apply });
  };

  api.get('/status', (req, res) => {
    const s = store.state;
    res.json({
      version: VERSION,
      revision: s.revision,
      appliedRevision: s.applied?.revision ?? null,
      appliedAt: s.applied?.at ?? null,
      lastApply: applyService.last,
    });
  });

  // RADIUS requests and app events, newest first, with explanations.
  api.get('/logs', async (req, res) => {
    const state = store.snapshot();
    const radius = logsDir ? await readRadiusEvents(logsDir, state) : [];
    const events = [...radius, ...eventLog.list()]
      .sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0))
      .slice(0, 400);
    res.json({
      fetchedAt: new Date().toISOString(),
      radiusAvailable: Boolean(logsDir),
      ...(logsDir ? summarize(radius, state) : { hints: [], lastRequestAt: null }),
      events,
    });
  });

  api.post('/apply', async (req, res) => {
    res.json({ apply: await applyService.run() });
  });

  // VLANs ----------------------------------------------------------------------

  const sortVlans = (vlans) => [...vlans].sort((a, b) => a.id - b.id);

  api.get('/vlans', (req, res) => {
    const devices = store.state.devices;
    res.json(
      sortVlans(store.state.vlans).map((v) => ({
        ...v,
        deviceCount: devices.filter((d) => d.vlanId === v.id).length,
      })),
    );
  });

  api.post('/vlans', (req, res) => {
    const id = validateVlanId(req.body?.id);
    const name = validateName(req.body?.name);
    const isGuest = req.body?.isGuest === true;
    return saveAndApply(res, 201, (draft) => {
      if (draft.vlans.some((v) => v.id === id)) throw new HttpError(409, `VLAN ${id} already exists.`, 'id');
      // The first VLAN is the guest VLAN, so there is always exactly one.
      const guest = isGuest || draft.vlans.length === 0;
      if (guest) draft.vlans.forEach((v) => (v.isGuest = false));
      const vlan = { id, name, isGuest: guest };
      draft.vlans.push(vlan);
      return { item: vlan };
    });
  });

  api.put('/vlans/:id', (req, res) => {
    const oldId = parseId(req.params.id);
    const body = req.body ?? {};
    const newId = body.id === undefined ? oldId : validateVlanId(body.id);
    const name = body.name === undefined ? undefined : validateName(body.name);
    return saveAndApply(res, 200, (draft) => {
      const vlan = draft.vlans[findIndexOr404(draft.vlans, oldId, 'VLAN')];
      if (newId !== oldId) {
        if (draft.vlans.some((v) => v.id === newId)) throw new HttpError(409, `VLAN ${newId} already exists.`, 'id');
        vlan.id = newId;
        draft.devices.forEach((d) => {
          if (d.vlanId === oldId) d.vlanId = newId;
        });
      }
      if (name !== undefined) vlan.name = name;
      if (body.isGuest === true) {
        draft.vlans.forEach((v) => (v.isGuest = false));
        vlan.isGuest = true;
      } else if (body.isGuest === false && vlan.isGuest) {
        throw new HttpError(400, 'There must always be a guest VLAN. Mark a different VLAN as Guest instead.', 'isGuest');
      }
      return { item: vlan };
    });
  });

  api.delete('/vlans/:id', (req, res) => {
    const id = parseId(req.params.id);
    return saveAndApply(res, 200, (draft) => {
      const idx = findIndexOr404(draft.vlans, id, 'VLAN');
      if (draft.vlans[idx].isGuest) {
        throw new HttpError(409, "The guest VLAN can't be deleted. Mark another VLAN as Guest first.");
      }
      const inUse = draft.devices.filter((d) => d.vlanId === id).length;
      if (inUse) {
        throw new HttpError(409, `VLAN ${id} is used by ${inUse} device${inUse === 1 ? '' : 's'}. Move them first.`);
      }
      draft.vlans.splice(idx, 1);
    });
  });

  // Access points (RADIUS clients) ---------------------------------------------

  const readClient = (body) => ({
    name: validateName(body?.name),
    ipaddr: validateIpOrCidr(body?.ipaddr),
    secret: validateSecret(body?.secret),
  });

  const checkUniqueIp = (draft, ipaddr, exceptId) => {
    const clash = draft.clients.find((c) => c.ipaddr === ipaddr && c.id !== exceptId);
    if (clash) throw new HttpError(409, `${ipaddr} is already used by "${clash.name}".`, 'ipaddr');
  };

  api.get('/clients', (req, res) => {
    res.json([...store.state.clients].sort((a, b) => a.id - b.id));
  });

  api.post('/clients', (req, res) => {
    const input = readClient(req.body);
    return saveAndApply(res, 201, (draft) => {
      checkUniqueIp(draft, input.ipaddr);
      const client = { id: store.nextId(draft), ...input };
      draft.clients.push(client);
      return { item: client };
    });
  });

  api.put('/clients/:id', (req, res) => {
    const id = parseId(req.params.id);
    const input = readClient(req.body);
    return saveAndApply(res, 200, (draft) => {
      const idx = findIndexOr404(draft.clients, id, 'Access point');
      checkUniqueIp(draft, input.ipaddr, id);
      draft.clients[idx] = { id, ...input };
      return { item: draft.clients[idx] };
    });
  });

  api.delete('/clients/:id', (req, res) => {
    const id = parseId(req.params.id);
    return saveAndApply(res, 200, (draft) => {
      draft.clients.splice(findIndexOr404(draft.clients, id, 'Access point'), 1);
    });
  });

  // Devices --------------------------------------------------------------------

  const readDevice = (body, draft) => {
    const input = {
      mac: normalizeMac(body?.mac),
      name: validateName(body?.name),
      vlanId: validateVlanId(body?.vlanId, 'vlanId'),
    };
    if (!draft.vlans.some((v) => v.id === input.vlanId)) {
      throw new HttpError(400, `VLAN ${input.vlanId} doesn't exist. Add it on the VLANs page first.`, 'vlanId');
    }
    return input;
  };

  const checkUniqueMac = (draft, mac, exceptId) => {
    const clash = draft.devices.find((d) => d.mac === mac && d.id !== exceptId);
    if (clash) throw new HttpError(409, `${macToDisplay(mac)} is already registered as "${clash.name}".`, 'mac');
  };

  // Devices FreeRADIUS recently put on the guest VLAN that aren't registered,
  // so they can be registered with one click. Empty in dry-run mode.
  api.get('/devices/unregistered', async (req, res) => {
    const devices = logsDir ? unregisteredDevices(await readRadiusEvents(logsDir, store.snapshot(), { limit: 5000 })) : [];
    res.json({ available: Boolean(logsDir), fetchedAt: new Date().toISOString(), devices });
  });

  api.get('/devices', (req, res) => {
    res.json(
      [...store.state.devices]
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
        .map(deviceView),
    );
  });

  api.post('/devices', (req, res) =>
    saveAndApply(res, 201, (draft) => {
      const input = readDevice(req.body, draft);
      checkUniqueMac(draft, input.mac);
      const device = { id: store.nextId(draft), ...input };
      draft.devices.push(device);
      return { item: deviceView(device) };
    }),
  );

  api.put('/devices/:id', (req, res) => {
    const id = parseId(req.params.id);
    return saveAndApply(res, 200, (draft) => {
      const idx = findIndexOr404(draft.devices, id, 'Device');
      const input = readDevice(req.body, draft);
      checkUniqueMac(draft, input.mac, id);
      draft.devices[idx] = { id, ...input };
      return { item: deviceView(draft.devices[idx]) };
    });
  });

  api.delete('/devices/:id', (req, res) => {
    const id = parseId(req.params.id);
    return saveAndApply(res, 200, (draft) => {
      draft.devices.splice(findIndexOr404(draft.devices, id, 'Device'), 1);
    });
  });

  // Several devices in one go (used by the UniFi client list): one save, one
  // apply. Each item is { mac, name?, vlanId }; vlanId null removes the
  // registration, so the device falls back to the guest VLAN. All or nothing.
  api.post('/devices/bulk', (req, res) => {
    const items = req.body?.devices;
    if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'Send a non-empty "devices" list.');
    if (items.length > 500) throw new HttpError(400, 'At most 500 devices per request.');
    return saveAndApply(res, 200, (draft) => {
      const counts = { created: 0, updated: 0, removed: 0 };
      const seen = new Set();
      for (const [i, item] of items.entries()) {
        const where = `Item ${i + 1}: `;
        let mac;
        try {
          mac = normalizeMac(item?.mac);
        } catch (err) {
          throw new HttpError(400, where + err.message, 'mac');
        }
        if (seen.has(mac)) throw new HttpError(400, `${where}${macToDisplay(mac)} appears twice.`, 'mac');
        seen.add(mac);
        const idx = draft.devices.findIndex((d) => d.mac === mac);

        if (item.vlanId === null) {
          if (idx !== -1) {
            draft.devices.splice(idx, 1);
            counts.removed += 1;
          }
          continue;
        }
        let input;
        try {
          input = readDevice({ mac, name: item.name ?? draft.devices[idx]?.name, vlanId: item.vlanId }, draft);
        } catch (err) {
          throw new HttpError(err.status ?? 400, `${where}${macToDisplay(mac)}: ${err.message}`, err.field);
        }
        if (idx === -1) {
          draft.devices.push({ id: store.nextId(draft), ...input });
          counts.created += 1;
        } else {
          draft.devices[idx] = { id: draft.devices[idx].id, ...input };
          counts.updated += 1;
        }
      }
      return counts;
    });
  });

  api.use('/unifi', unifiRouter({ store, unifi }));

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // ---- UI --------------------------------------------------------------------

  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  // ---- errors ------------------------------------------------------------------

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof ValidationError) {
      return res.status(400).json({ error: err.message, field: err.field });
    }
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, field: err.field });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON.' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
