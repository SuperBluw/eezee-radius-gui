import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeMac,
  macToRadius,
  macToDisplay,
  validateIpOrCidr,
  validateName,
  validateSecret,
  validateVlanId,
  ValidationError,
} from '../src/validate.js';

const rejects = (fn) => assert.throws(fn, ValidationError);

test('normalizeMac accepts common vendor formats', () => {
  for (const input of [
    'aa:bb:cc:dd:ee:ff',
    'AA-BB-CC-DD-EE-FF',
    'aabb.ccdd.eeff',
    'AABBCCDDEEFF',
    '  aa:bb:cc:dd:ee:ff  ',
  ]) {
    assert.equal(normalizeMac(input), 'aabbccddeeff', input);
  }
});

test('normalizeMac rejects anything that is not 12 hex digits', () => {
  for (const input of [
    '',
    'aa:bb:cc:dd:ee',
    'aa:bb:cc:dd:ee:ff:00',
    'gg:bb:cc:dd:ee:ff',
    'aa bb cc dd ee ff',
    'aabbccddeeff"\nDEFAULT Auth-Type := Accept',
    undefined,
    123,
  ]) {
    rejects(() => normalizeMac(input));
  }
});

test('MAC output formats', () => {
  assert.equal(macToRadius('aabbccddeeff'), 'AA-BB-CC-DD-EE-FF');
  assert.equal(macToDisplay('aabbccddeeff'), 'aa:bb:cc:dd:ee:ff');
  rejects(() => macToRadius('AA:BB'));
});

test('validateVlanId allows 1–4094 only', () => {
  assert.equal(validateVlanId(1), 1);
  assert.equal(validateVlanId(4094), 4094);
  assert.equal(validateVlanId('30'), 30);
  for (const bad of [0, 4095, -1, 1.5, '30a', '', null, undefined, '1e3']) {
    rejects(() => validateVlanId(bad));
  }
});

test('validateIpOrCidr accepts IPv4/IPv6 addresses and subnets', () => {
  assert.equal(validateIpOrCidr('192.168.1.10'), '192.168.1.10');
  assert.equal(validateIpOrCidr(' 10.0.0.0/8 '), '10.0.0.0/8');
  assert.equal(validateIpOrCidr('FD00::1'), 'fd00::1');
  assert.equal(validateIpOrCidr('fd00::/64'), 'fd00::/64');
});

test('validateIpOrCidr rejects bad input', () => {
  for (const bad of [
    '',
    '192.168.1',
    '192.168.1.256',
    '192.168.1.0/33',
    '192.168.1.0/0',
    '192.168.1.0/24/1',
    '192.168.1.0/abc',
    'fe80::1%eth0',
    'fd00::/129',
    'example.com',
    '192.168.1.1\n}\nclient evil {',
  ]) {
    rejects(() => validateIpOrCidr(bad));
  }
});

test('validateName trims and rejects line breaks / control characters', () => {
  assert.equal(validateName('  Living room TV '), 'Living room TV');
  assert.equal(validateName("Kid's tablet"), "Kid's tablet");
  for (const bad of ['', '   ', 'a\nb', 'a\rb', 'a b', 'a\u0000b', 'x'.repeat(65), null]) {
    rejects(() => validateName(bad));
  }
});

test('validateSecret', () => {
  assert.equal(validateSecret('Sw1tch-s3cret!'), 'Sw1tch-s3cret!');
  for (const bad of ['', 'short', 'has space in it', "it's-a-secret", 'back\\slash-secret', 'x'.repeat(65), 'line\nbreak!']) {
    rejects(() => validateSecret(bad));
  }
});
