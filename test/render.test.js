import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderAll, renderAuthorize, renderClientsConf, quote } from '../src/render.js';
import { ValidationError } from '../src/validate.js';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const state = {
  vlans: [
    { id: 30, name: 'Media', isGuest: false },
    { id: 99, name: 'Guests', isGuest: true },
    { id: 20, name: 'Kids', isGuest: false },
  ],
  clients: [
    { id: 2, name: "Garage 'switches'", ipaddr: '10.0.20.0/24', secret: 'Sw1tch-s3cret!' },
    { id: 1, name: 'Living room AP', ipaddr: '192.168.1.10', secret: 'the-secret' },
  ],
  devices: [
    { id: 3, mac: 'aabbccddeeff', name: 'Living room TV', vlanId: 30 },
    { id: 4, mac: '112233445566', name: "Kid's tablet", vlanId: 20 },
  ],
};

test('clients.conf matches the expected file', () => {
  assert.equal(renderClientsConf(state.clients), fixture('clients.conf'));
});

test('authorize matches the expected file: devices first, guest catch-all last', () => {
  const out = renderAuthorize(state);
  assert.equal(out, fixture('authorize'));
  assert.ok(out.trimEnd().endsWith('Tunnel-Private-Group-Id := "99"'));
});

test('renderAll returns both files', () => {
  const files = renderAll(state);
  assert.deepEqual(Object.keys(files).sort(), ['authorize', 'clientsConf']);
});

test('authorize with no devices is just the guest catch-all', () => {
  const out = renderAuthorize({ vlans: [{ id: 99, name: 'Guests', isGuest: true }], devices: [] });
  assert.equal((out.match(/^DEFAULT/gm) ?? []).length, 1);
  assert.match(out, /^DEFAULT Auth-Type := Accept$/m);
});

test('authorize refuses to render without exactly one guest VLAN', () => {
  assert.throws(() => renderAuthorize({ vlans: [], devices: [] }), ValidationError);
  assert.throws(
    () =>
      renderAuthorize({
        vlans: [
          { id: 1, name: 'a', isGuest: true },
          { id: 2, name: 'b', isGuest: true },
        ],
        devices: [],
      }),
    ValidationError,
  );
});

test('authorize refuses devices on a VLAN that does not exist', () => {
  assert.throws(
    () =>
      renderAuthorize({
        vlans: [{ id: 99, name: 'Guests', isGuest: true }],
        devices: [{ id: 1, mac: 'aabbccddeeff', name: 'x', vlanId: 30 }],
      }),
    ValidationError,
  );
});

test('quote escapes backslashes and single quotes', () => {
  assert.equal(quote("it's"), "'it\\'s'");
  assert.equal(quote('a\\b'), "'a\\\\b'");
  assert.equal(quote("x\\'"), "'x\\\\\\''");
});

// The renderer re-validates everything, so a hand-edited or corrupted data
// file still can't inject config.
test('renderer rejects injection attempts that bypassed the API', () => {
  const evil = [
    { clients: [{ id: 1, name: 'ap', ipaddr: '1.2.3.4\n}\nclient x {\nipaddr = 0.0.0.0/0', secret: 'longenough' }] },
    { clients: [{ id: 1, name: 'ap\n}\nclient x {', ipaddr: '1.2.3.4', secret: 'longenough' }] },
    { clients: [{ id: 1, name: 'ap', ipaddr: '1.2.3.4', secret: "longenough'\n}" }] },
    { clients: [{ id: '1 {', name: 'ap', ipaddr: '1.2.3.4', secret: 'longenough' }] },
  ];
  for (const { clients } of evil) {
    assert.throws(() => renderClientsConf(clients), ValidationError);
  }
  const vlans = [{ id: 99, name: 'Guests', isGuest: true }];
  assert.throws(
    () => renderAuthorize({ vlans, devices: [{ id: 1, mac: 'AA-BB"\nDEFAULT', name: 'x', vlanId: 99 }] }),
    ValidationError,
  );
  assert.throws(
    () => renderAuthorize({ vlans, devices: [{ id: 1, mac: 'aabbccddeeff', name: 'x\nDEFAULT Auth-Type := Accept', vlanId: 99 }] }),
    ValidationError,
  );
  assert.throws(
    () => renderAuthorize({ vlans: [{ id: '99"\n', name: 'Guests', isGuest: true }], devices: [] }),
    ValidationError,
  );
});
