// A small client for the UniFi Network controller API.
//
// Supports both flavours of controller:
//   - UniFi OS consoles (UDM, UDR, UCG, Cloud Key Gen2+, UniFi OS Server):
//     login at /api/auth/login, Network API under /proxy/network
//   - the classic self-hosted Network Application (usually port 8443):
//     login at /api/login, Network API at the root
// Which one is detected automatically, the same way other UniFi clients do:
// UniFi OS answers GET / with 200, the classic app redirects.
//
// TLS: UniFi controllers almost always use a self-signed certificate. Rather
// than switching verification off, we pin the certificate's SHA-256
// fingerprint (trust on first use). The TLS handshake and the fingerprint
// check happen before the HTTP request is handed the socket, so credentials
// are never sent to a server we haven't verified.
//
// Login needs a *local* UniFi account (Ubiquiti cloud accounts with MFA can't
// log in through the API). A read-only ("View Only") account is enough for
// everything eezee-radius does.

import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import { ValidationError } from './validate.js';

const TIMEOUT_MS = 10_000;

export class UnifiError extends Error {
  /**
   * @param {string} message  safe to show in the UI
   * @param {object} [extra]  { code, cert, status }
   */
  constructor(message, extra = {}) {
    super(message);
    this.name = 'UnifiError';
    Object.assign(this, extra);
  }
}

// ---- settings validation ------------------------------------------------------

/** Controller URL: https only, host and optional port, no path. Returns the origin. */
export function validateControllerUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError('Controller URL is required, e.g. https://192.168.1.1', 'url');
  }
  let input = value.trim();
  if (!/^[a-z]+:\/\//i.test(input)) input = `https://${input}`;
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ValidationError('That is not a valid URL. Use something like https://192.168.1.1', 'url');
  }
  if (url.protocol !== 'https:') throw new ValidationError('The controller URL must use https://', 'url');
  if (url.username || url.password) throw new ValidationError("Don't put credentials in the URL.", 'url');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ValidationError('Enter just the address, e.g. https://192.168.1.1 or https://unifi.lan:8443 (no path).', 'url');
  }
  return url.origin;
}

export function validateSite(value) {
  const site = typeof value === 'string' && value.trim() !== '' ? value.trim() : 'default';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(site)) throw new ValidationError('Invalid site ID.', 'site');
  return site;
}

export function validateFingerprint(value) {
  if (typeof value !== 'string' || !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value)) {
    throw new ValidationError('Invalid certificate fingerprint.', 'fingerprint');
  }
  return value;
}

// ---- HTTP over a verified TLS socket ------------------------------------------

function describeCert(cert) {
  return {
    fingerprint: cert.fingerprint256,
    subject: cert.subject?.CN ?? null,
    issuer: cert.issuer?.CN ?? null,
    validTo: cert.valid_to ?? null,
  };
}

/** Open a TLS connection and check the certificate before anything is sent. */
function connectVerified({ host, port, fingerprint }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false, // we decide below, before any data is written
      ALPNProtocols: ['http/1.1'],
    });
    socket.setTimeout(TIMEOUT_MS, () =>
      socket.destroy(new UnifiError(`Timed out connecting to ${host}:${port}.`, { code: 'timeout' })),
    );
    socket.once('error', (err) =>
      reject(
        err instanceof UnifiError
          ? err
          : new UnifiError(`Couldn't connect to ${host}:${port} (${err.code ?? err.message}).`, { code: 'connect' }),
      ),
    );
    socket.once('secureConnect', () => {
      const cert = describeCert(socket.getPeerCertificate());
      if (fingerprint) {
        if (cert.fingerprint !== fingerprint) {
          socket.destroy();
          return reject(
            new UnifiError(
              "The controller's certificate has changed since you trusted it. If you replaced the certificate or the console, trust the new one; otherwise something may be intercepting the connection.",
              { code: 'cert_changed', cert },
            ),
          );
        }
      } else if (!socket.authorized) {
        socket.destroy();
        return reject(
          new UnifiError("The controller's certificate isn't trusted (it's probably self-signed). Check the fingerprint and trust it to continue.", {
            code: 'cert_untrusted',
            cert,
          }),
        );
      }
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

// ---- the client ----------------------------------------------------------------

export class UnifiClient {
  /**
   * @param {object} opts
   * @param {string} opts.url          controller origin, e.g. https://192.168.1.1
   * @param {string} opts.username
   * @param {string} opts.password
   * @param {string} [opts.site]       site ID ("default" unless you have several)
   * @param {string} [opts.fingerprint] pinned SHA-256 certificate fingerprint
   */
  constructor({ url, username, password, site = 'default', fingerprint = null }) {
    const u = new URL(url);
    this.host = u.hostname.replace(/^\[|\]$/g, '');
    this.port = Number(u.port || 443);
    this.username = username;
    this.password = password;
    this.site = site;
    this.fingerprint = fingerprint;
    this.flavour = null; // 'unifios' | 'classic'
    this.cookies = new Map();
    this.csrf = null;
    this.loggedIn = false;
  }

  /** Low-level request. Returns { status, headers, body (parsed JSON or text) }. */
  async raw(method, path, body) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { accept: 'application/json' };
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.csrf) headers['x-csrf-token'] = this.csrf;

    const res = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: this.host,
          port: this.port,
          method,
          path,
          headers,
          createConnection: (_opts, cb) => {
            connectVerified({ host: this.host, port: this.port, fingerprint: this.fingerprint }).then(
              (socket) => cb(null, socket),
              (err) => cb(err),
            );
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (c) => chunks.push(c));
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', reject);
        },
      );
      req.setTimeout(TIMEOUT_MS, () => req.destroy(new UnifiError('The controller took too long to answer.', { code: 'timeout' })));
      req.on('error', (err) =>
        reject(err instanceof UnifiError ? err : new UnifiError(`Request to the controller failed (${err.code ?? err.message}).`, { code: 'connect' })),
      );
      req.end(payload);
    });

    for (const c of [res.headers['set-cookie'] ?? []].flat()) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const csrf = res.headers['x-updated-csrf-token'] ?? res.headers['x-csrf-token'];
    if (csrf) this.csrf = csrf;
    if (this.cookies.has('csrf_token')) this.csrf = this.cookies.get('csrf_token'); // classic app

    let parsed = res.text;
    try {
      parsed = res.text ? JSON.parse(res.text) : null;
    } catch {
      // not JSON (e.g. the UniFi OS web page); leave as text
    }
    return { status: res.status, headers: res.headers, body: parsed };
  }

  async detect() {
    if (this.flavour) return this.flavour;
    const res = await this.raw('GET', '/');
    this.flavour = res.status === 200 ? 'unifios' : 'classic';
    return this.flavour;
  }

  get apiPrefix() {
    return this.flavour === 'unifios' ? '/proxy/network' : '';
  }

  async login() {
    await this.detect();
    this.cookies.clear();
    this.csrf = null;
    const path = this.flavour === 'unifios' ? '/api/auth/login' : '/api/login';
    const res = await this.raw('POST', path, { username: this.username, password: this.password, remember: false });
    if (res.status === 200) {
      this.loggedIn = true;
      return;
    }
    this.loggedIn = false;
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new UnifiError('UniFi rejected the username or password. Use a local UniFi account (not a Ubiquiti cloud account with 2FA).', {
        code: 'auth',
        status: res.status,
      });
    }
    if (res.status === 429) {
      throw new UnifiError('UniFi is rate-limiting logins. Wait a few minutes and try again.', { code: 'rate_limited', status: 429 });
    }
    if (res.status === 404) {
      throw new UnifiError("That address doesn't look like a UniFi controller (no login endpoint).", { code: 'not_unifi', status: 404 });
    }
    throw new UnifiError(`UniFi login failed (HTTP ${res.status}).`, { code: 'login', status: res.status });
  }

  /**
   * GET a Network API path (e.g. `/api/self/sites`, or a site path built with
   * sitePath()) and return its `data` array. Logs in on demand, and once more
   * if the session has expired.
   */
  async get(path) {
    if (!this.loggedIn) await this.login();
    let res = await this.raw('GET', this.apiPrefix + path);
    if (res.status === 401) {
      await this.login();
      res = await this.raw('GET', this.apiPrefix + path);
    }
    if (res.status !== 200) {
      const msg = res.body?.meta?.msg;
      throw new UnifiError(`UniFi API error on ${path}: HTTP ${res.status}${msg ? ` (${msg})` : ''}.`, { code: 'api', status: res.status });
    }
    if (res.body?.meta && res.body.meta.rc !== 'ok') {
      throw new UnifiError(`UniFi API error on ${path}: ${res.body.meta.msg ?? 'unknown error'}.`, { code: 'api' });
    }
    return Array.isArray(res.body?.data) ? res.body.data : [];
  }

  sitePath(rest) {
    return `/api/s/${encodeURIComponent(this.site)}/${rest}`;
  }

  // ---- read-only helpers used by eezee-radius ----

  /** Sites this account can see: [{ name: 'default', desc: 'Default' }] */
  async listSites() {
    const sites = await this.get('/api/self/sites');
    return sites.map((s) => ({ name: s.name, desc: s.desc ?? s.name }));
  }

  /** Clients connected right now. */
  listActiveClients() {
    return this.get(this.sitePath('stat/sta'));
  }

  /** Every client the controller remembers, online or not. */
  listKnownClients() {
    return this.get(this.sitePath('rest/user'));
  }

  /** Networks (LANs/VLANs) with their VLAN IDs and subnets. */
  listNetworks() {
    return this.get(this.sitePath('rest/networkconf'));
  }

  /** WiFi networks (SSIDs) and their RADIUS settings. */
  listWlans() {
    return this.get(this.sitePath('rest/wlanconf'));
  }
}

/** Try a connection end to end: TLS, login, list sites. Never throws. */
export async function testConnection(settings) {
  const client = new UnifiClient(settings);
  try {
    const sites = await client.listSites();
    return {
      ok: true,
      controllerType: client.flavour,
      sites,
      siteFound: sites.some((s) => s.name === client.site),
    };
  } catch (err) {
    if (!(err instanceof UnifiError)) throw err;
    return { ok: false, code: err.code, error: err.message, cert: err.cert ?? null, controllerType: client.flavour };
  }
}
