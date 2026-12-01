// Input validation. Everything that ends up in a FreeRADIUS config file goes
// through one of these first. They either return a clean, normalised value or
// throw a ValidationError with a message that is safe to show in the UI.

import net from 'node:net';

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

// Control characters, plus the Unicode line/paragraph separators, which some
// parsers treat as line breaks.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * A human-friendly name: 1–64 characters, no line breaks or other control
 * characters. Leading/trailing whitespace is trimmed.
 */
export function validateName(value, field = 'name') {
  if (typeof value !== 'string') throw new ValidationError('Name is required.', field);
  const name = value.trim();
  if (name.length === 0) throw new ValidationError('Name is required.', field);
  if (name.length > 64) throw new ValidationError('Name must be 64 characters or fewer.', field);
  if (CONTROL_CHARS.test(name)) {
    throw new ValidationError('Name cannot contain line breaks or control characters.', field);
  }
  return name;
}

/**
 * A MAC address in any common vendor format:
 *   aa:bb:cc:dd:ee:ff, AA-BB-CC-DD-EE-FF, aabb.ccdd.eeff, aabbccddeeff
 * Returns 12 lowercase hex digits.
 */
export function normalizeMac(value, field = 'mac') {
  if (typeof value !== 'string') throw new ValidationError('MAC address is required.', field);
  const trimmed = value.trim();
  if (!/^[0-9a-fA-F:.\-]+$/.test(trimmed)) {
    throw new ValidationError('MAC address can only contain hex digits and : - . separators.', field);
  }
  const hex = trimmed.replace(/[:.\-]/g, '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(hex)) {
    throw new ValidationError('MAC address must be 12 hex digits, e.g. aa:bb:cc:dd:ee:ff.', field);
  }
  return hex;
}

/** 12 lowercase hex digits → AA-BB-CC-DD-EE-FF (the format FreeRADIUS normalises to). */
export function macToRadius(mac) {
  if (!/^[0-9a-f]{12}$/.test(mac)) throw new ValidationError('Invalid stored MAC address.', 'mac');
  return mac.toUpperCase().match(/../g).join('-');
}

/** 12 lowercase hex digits → aa:bb:cc:dd:ee:ff (for display). */
export function macToDisplay(mac) {
  return mac.match(/../g).join(':');
}

/** A VLAN ID: an integer from 1 to 4094. Accepts a number or a string of digits. */
export function validateVlanId(value, field = 'id') {
  let n = value;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 4094) {
    throw new ValidationError('VLAN ID must be a whole number from 1 to 4094.', field);
  }
  return n;
}

/**
 * A single IPv4/IPv6 address or a CIDR network, checked with Node's IP parser.
 * Returns the address in canonical form (IPv6 lowercased).
 */
export function validateIpOrCidr(value, field = 'ipaddr') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError('IP address or subnet is required.', field);
  }
  const input = value.trim();
  const parts = input.split('/');
  if (parts.length > 2) throw new ValidationError('Enter an IP address or a subnet like 192.168.1.0/24.', field);

  const [addr, prefix] = parts;
  // net.isIP accepts IPv6 zone IDs (fe80::1%eth0); FreeRADIUS doesn't.
  const family = addr.includes('%') ? 0 : net.isIP(addr);
  if (family === 0) {
    throw new ValidationError(`"${addr}" is not a valid IP address.`, field);
  }

  if (prefix === undefined) return family === 6 ? addr.toLowerCase() : addr;

  const max = family === 4 ? 32 : 128;
  if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) {
    throw new ValidationError(`Subnet prefix must be a number from 0 to ${max}.`, field);
  }
  const bits = Number(prefix);
  if (bits === 0) {
    throw new ValidationError('A /0 subnet would accept requests from any address. Use a narrower subnet.', field);
  }
  return `${family === 6 ? addr.toLowerCase() : addr}/${bits}`;
}

/**
 * A RADIUS shared secret: 8–64 printable ASCII characters, with no spaces,
 * quotes (') or backslashes (\). Those three are excluded because AP admin
 * UIs and FreeRADIUS escaping disagree about them, which produces secrets that
 * silently don't match.
 */
export function validateSecret(value, field = 'secret') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError('Shared secret is required.', field);
  }
  if (value.length < 8) throw new ValidationError('Shared secret must be at least 8 characters.', field);
  if (value.length > 64) throw new ValidationError('Shared secret must be 64 characters or fewer.', field);
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new ValidationError('Shared secret can only use printable ASCII characters, with no spaces.', field);
  }
  if (/['\\]/.test(value)) {
    throw new ValidationError("Shared secret cannot contain ' or \\ characters.", field);
  }
  return value;
}

export function validateUsername(value, field = 'username') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._@-]{1,64}$/.test(value.trim())) {
    throw new ValidationError('Username must be 1–64 letters, digits, or . _ @ - characters.', field);
  }
  return value.trim();
}

export function validatePassword(value, field = 'password') {
  if (typeof value !== 'string' || value.length < 8) {
    throw new ValidationError('Password must be at least 8 characters.', field);
  }
  if (value.length > 256) throw new ValidationError('Password must be 256 characters or fewer.', field);
  return value;
}
