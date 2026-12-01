import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeUnifi } from '../scripts/fake-unifi.js';
import { UnifiClient, UnifiError, testConnection, validateControllerUrl } from '../src/unifi.js';
import { ValidationError } from '../src/validate.js';
import { loggedIn } from './helpers.js';

const CREDS = { username: 'admin', password: 'password123' };

// ---- settings validation ---------------------------------------------------------

test('controller URL: https origin only', () => {
  assert.equal(validateControllerUrl('https://192.168.1.1'), 'https://192.168.1.1');
  assert.equal(validateControllerUrl('192.168.1.1'), 'https://192.168.1.1', 'https:// is assumed');
  assert.equal(validateControllerUrl('https://unifi.lan:8443/'), 'https://unifi.lan:8443');
  for (const bad of ['', 'http://192.168.1.1', 'https://192.168.1.1/manage', 'https://u:p@1.2.3.4', 'https://1.2.3.4?x=1', 'not a url at all']) {
    assert.throws(() => validateControllerUrl(bad), ValidationError, bad);
  }
});

// ---- client, against both controller flavours --------------------------------------

for (const flavour of ['unifios', 'classic']) {
  test(`${flavour}: an untrusted certificate is refused before any credentials are sent`, async (t) => {
    const fake = await startFakeUnifi({ flavour });
    t.after(fake.close);
    const res = await testConnection({ url: fake.url, ...CREDS });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'cert_untrusted');
    assert.equal(res.cert.fingerprint, fake.fingerprint);
    assert.equal(res.cert.subject, 'UniFi');
    assert.equal(fake.stats.requests.length, 0, 'no HTTP request reached the server');
    assert.equal(fake.stats.logins, 0);
  });

  test(`${flavour}: with the pinned fingerprint it detects the controller, logs in and lists sites`, async (t) => {
    const fake = await startFakeUnifi({ flavour });
    t.after(fake.close);
    const res = await testConnection({ url: fake.url, ...CREDS, fingerprint: fake.fingerprint });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.controllerType, flavour);
    assert.deepEqual(res.sites, [{ name: 'default', desc: 'Default' }]);
    assert.equal(res.siteFound, true);
    const prefix = flavour === 'unifios' ? '/proxy/network' : '';
    assert.ok(fake.stats.requests.includes(`GET ${prefix}/api/self/sites`));
  });

  test(`${flavour}: wrong password is reported clearly`, async (t) => {
    const fake = await startFakeUnifi({ flavour });
    t.after(fake.close);
    const res = await testConnection({ url: fake.url, username: 'admin', password: 'nope', fingerprint: fake.fingerprint });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'auth');
    assert.match(res.error, /local UniFi account/);
  });

  test(`${flavour}: an expired session triggers one re-login, not one per request`, async (t) => {
    const fake = await startFakeUnifi({ flavour });
    t.after(fake.close);
    const client = new UnifiClient({ url: fake.url, ...CREDS, fingerprint: fake.fingerprint });
    await client.listSites();
    await client.listSites();
    assert.equal(fake.stats.logins, 1, 'session is reused');
    fake.expireSessions();
    await client.listSites();
    assert.equal(fake.stats.logins, 2);
  });
}

test('a different certificate than the pinned one is refused', async (t) => {
  const fake = await startFakeUnifi();
  t.after(fake.close);
  const wrong = fake.fingerprint.replace(/^../, fake.fingerprint.startsWith('00') ? '11' : '00');
  const res = await testConnection({ url: fake.url, ...CREDS, fingerprint: wrong });
  assert.equal(res.code, 'cert_changed');
  assert.equal(fake.stats.logins, 0);
});

test('an unreachable controller gives a connection error', async () => {
  const res = await testConnection({ url: 'https://127.0.0.1:1', ...CREDS });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'connect');
});

test('an unknown site is reported as an API error', async (t) => {
  const fake = await startFakeUnifi();
  t.after(fake.close);
  const client = new UnifiClient({ url: fake.url, ...CREDS, fingerprint: fake.fingerprint, site: 'nope' });
  await assert.rejects(client.listActiveClients(), (err) => err instanceof UnifiError && err.code === 'api');
});

// ---- /api/unifi -----------------------------------------------------------------------

test('API: save settings, trust the certificate, then connect', async (t) => {
  const s = await loggedIn();
  const fake = await startFakeUnifi();
  t.after(async () => {
    await s.close();
    await fake.close();
  });

  let res = await s.req('GET', '/api/unifi');
  assert.deepEqual(res.body, { configured: false });

  res = await s.req('PUT', '/api/unifi', { url: fake.url, username: 'admin', password: 'password123' });
  assert.equal(res.status, 200);
  assert.equal(res.body.configured, true);
  assert.equal(res.body.lastTest.ok, false);
  assert.equal(res.body.lastTest.code, 'cert_untrusted');
  const { fingerprint } = res.body.lastTest.cert;

  // Trust it; the password can be left out because it's already saved.
  res = await s.req('PUT', '/api/unifi', { url: fake.url, username: 'admin', fingerprint });
  assert.equal(res.body.lastTest.ok, true, res.body.lastTest.error);
  assert.equal(res.body.controllerType, 'unifios');
  assert.equal(res.body.fingerprint, fingerprint);
  assert.deepEqual(res.body.lastTest.sites, [{ name: 'default', desc: 'Default' }]);

  // The password is stored (it's needed to log in) but never sent to the browser.
  assert.equal(res.body.password, undefined);
  assert.equal(res.body.hasPassword, true);
  res = await s.req('GET', '/api/unifi');
  assert.ok(!JSON.stringify(res.body).includes('password123'));

  res = await s.req('POST', '/api/unifi/test', {});
  assert.equal(res.body.lastTest.ok, true);

  // Saving UniFi settings doesn't touch the RADIUS config.
  assert.equal(s.store.state.revision, 0);
  assert.equal(s.applier.calls.length, 0);

  // A different controller address forgets the pinned certificate.
  res = await s.req('PUT', '/api/unifi', { url: 'https://127.0.0.1:1', username: 'admin' });
  assert.equal(res.body.fingerprint, null);

  res = await s.req('DELETE', '/api/unifi');
  assert.deepEqual(res.body, { configured: false });
  assert.equal(s.store.state.unifi, null);
});

test('API: validation and auth', async (t) => {
  const s = await loggedIn();
  t.after(s.close);
  let res = await s.req('PUT', '/api/unifi', { url: 'http://1.2.3.4', username: 'a', password: 'b' });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'url');
  res = await s.req('PUT', '/api/unifi', { url: 'https://1.2.3.4', username: 'a' });
  assert.equal(res.status, 400, 'password required the first time');
  assert.equal(res.body.field, 'password');
  res = await s.req('PUT', '/api/unifi', { url: 'https://1.2.3.4', username: 'a', password: 'b', fingerprint: 'zz' });
  assert.equal(res.status, 400);

  s.clearCookie();
  res = await s.req('GET', '/api/unifi');
  assert.equal(res.status, 401);
});
