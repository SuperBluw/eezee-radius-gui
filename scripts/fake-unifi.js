// A fake UniFi controller for tests and UI development.
//
// It imitates the parts of the UniFi Network API that eezee-radius uses, for
// both controller flavours (UniFi OS and the classic Network Application),
// over HTTPS with a self-signed certificate. It is NOT a full emulation; the
// response shapes follow the community-documented API.
//
//   node scripts/fake-unifi.js [--classic] [--port 8443]
//   → prints the URL and the login (admin / password123)

import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const FIXTURES = new URL('../test/fixtures/unifi/', import.meta.url);

export const SAMPLE_DATA = {
  sites: [{ name: 'default', desc: 'Default', _id: 's1' }],
  // Keyed by the path after /api/s/<site>/
  site: {},
};

/**
 * @param {object} [opts]
 * @param {'unifios'|'classic'} [opts.flavour]
 * @param {{username:string,password:string}} [opts.user]
 * @param {object} [opts.data]  { sites: [...], site: { 'stat/sta': [...], ... } }
 * @param {number} [opts.port]
 */
export async function startFakeUnifi({ flavour = 'unifios', user = { username: 'admin', password: 'password123' }, data = SAMPLE_DATA, port = 0 } = {}) {
  const sessions = new Set();
  const stats = { logins: 0, requests: [] };
  const prefix = flavour === 'unifios' ? '/proxy/network' : '';
  const cookieName = flavour === 'unifios' ? 'TOKEN' : 'unifises';

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const ok = (res, items) => send(res, 200, { meta: { rc: 'ok' }, data: items });

  const server = https.createServer(
    { key: fs.readFileSync(new URL('key.pem', FIXTURES)), cert: fs.readFileSync(new URL('cert.pem', FIXTURES)) },
    (req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const url = new URL(req.url, 'https://x');
        stats.requests.push(`${req.method} ${url.pathname}`);

        if (req.method === 'GET' && url.pathname === '/') {
          if (flavour === 'unifios') {
            res.writeHead(200, { 'content-type': 'text/html' });
            return res.end('<html>UniFi OS</html>');
          }
          res.writeHead(302, { location: '/manage' });
          return res.end();
        }

        const loginPath = flavour === 'unifios' ? '/api/auth/login' : '/api/login';
        if (req.method === 'POST' && url.pathname === loginPath) {
          stats.logins += 1;
          let creds = {};
          try {
            creds = JSON.parse(body);
          } catch {
            // fall through to 400
          }
          if (creds.username !== user.username || creds.password !== user.password) {
            return send(res, flavour === 'unifios' ? 401 : 400, { meta: { rc: 'error', msg: 'api.err.Invalid' }, data: [] });
          }
          const token = crypto.randomBytes(16).toString('hex');
          sessions.add(token);
          const headers = { 'set-cookie': [`${cookieName}=${token}; path=/; secure; httponly`] };
          if (flavour === 'unifios') headers['x-csrf-token'] = crypto.randomBytes(8).toString('hex');
          else headers['set-cookie'].push(`csrf_token=${crypto.randomBytes(8).toString('hex')}; path=/`);
          return send(res, 200, { meta: { rc: 'ok' }, data: [] }, headers);
        }

        // Everything else needs a session.
        const cookie = req.headers.cookie ?? '';
        const token = cookie.match(new RegExp(`${cookieName}=([0-9a-f]+)`))?.[1];
        if (!token || !sessions.has(token)) {
          return send(res, 401, { meta: { rc: 'error', msg: 'api.err.LoginRequired' }, data: [] });
        }

        if (!url.pathname.startsWith(prefix + '/api/')) return send(res, 404, { error: 'not found' });
        const apiPath = url.pathname.slice(prefix.length);

        if (apiPath === '/api/self/sites') return ok(res, data.sites);

        const m = apiPath.match(/^\/api\/s\/([^/]+)\/(.+)$/);
        if (m && data.sites.some((s) => s.name === m[1]) && m[2] in data.site) return ok(res, data.site[m[2]]);
        if (m && !data.sites.some((s) => s.name === m[1])) {
          return send(res, 400, { meta: { rc: 'error', msg: 'api.err.NoSiteContext' }, data: [] });
        }
        return send(res, 404, { meta: { rc: 'error', msg: 'api.err.NotFound' }, data: [] });
      });
    },
  );

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `https://127.0.0.1:${server.address().port}`;
  const fingerprint = new crypto.X509Certificate(fs.readFileSync(new URL('cert.pem', FIXTURES))).fingerprint256;

  return {
    url,
    fingerprint,
    stats,
    data,
    /** Forget all sessions, as if they expired. */
    expireSessions: () => sessions.clear(),
    close: () => new Promise((r) => server.close(r)),
  };
}

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const port = Number(args[args.indexOf('--port') + 1]) || 8443;
  const fake = await startFakeUnifi({ flavour: args.includes('--classic') ? 'classic' : 'unifios', port });
  console.log(`Fake UniFi controller at ${fake.url}  (login: admin / password123)`);
  console.log(`Certificate fingerprint: ${fake.fingerprint}`);
}
