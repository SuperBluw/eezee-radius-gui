# UniFi integration

eezee-radius can connect to your UniFi controller to make setup easier. It
**only reads** from UniFi: it never changes UniFi settings.

> **Status:** built and tested against a fake controller
> ([`scripts/fake-unifi.js`](../scripts/fake-unifi.js)) that imitates the
> community-documented UniFi Network API for both controller types. It hasn't
> been checked against real UniFi hardware yet. If something doesn't match
> your controller, please open an issue with your console model and UniFi
> Network version.

## Connecting

**UniFi** page → **Controller**:

| Field | What to enter |
| --- | --- |
| Controller address | `https://<console IP>` for UniFi OS consoles (UDM, UDR, UCG, Cloud Key Gen2+, UniFi OS Server), or `https://<host>:8443` for the classic self-hosted Network Application |
| Username / password | A **local** UniFi account (see below) |
| Site | `default` unless your controller manages several sites. After a successful test you can pick from a list. |

**Save and test** detects the controller type, checks the certificate, logs in
and lists the sites.

### Use a dedicated, read-only local account

Ubiquiti cloud (SSO) accounts with two-factor authentication can't sign in
through the API, so create a local one:

- **UniFi OS:** *Settings → Admins & Users → Create New Admin*: tick
  **Restrict to local access only**, and give it the **View Only** role for
  the Network application.
- **Classic Network Application:** *Settings → Admins → Add Admin*: local
  account, role **Read Only**.

eezee-radius never needs more than read access.

### Certificates (trust on first use)

UniFi controllers almost always use a self-signed certificate. Instead of
switching certificate checks off, eezee-radius shows you the certificate's
SHA-256 fingerprint the first time and asks you to trust it. After that it
only talks to a controller presenting **exactly that certificate**.

- Credentials are never sent before the certificate check passes. The check
  happens during the TLS handshake, before the HTTP request is written.
- If the certificate later changes (a new console, a renewed certificate),
  the connection stops with **The certificate has changed** and shows the new
  fingerprint. Trust it only if you know why it changed.
- Changing the controller address forgets the pinned certificate.
- A certificate from a CA your system already trusts (e.g. a Let's Encrypt
  certificate behind a hostname) is accepted without pinning.

To check a fingerprint yourself, open the controller in your browser, click
the padlock or "Not secure" label, view the certificate, and compare its
SHA-256 fingerprint.

### Where the login is stored

The UniFi password is stored in the data file (`eezee-radius.json`) next to
the RADIUS secrets, because it's needed to log in. It's never sent to the
browser. That's another reason to use a dedicated read-only account and to
keep backups of the data file private.

## Assigning UniFi clients to VLANs

**UniFi → Clients** lists every client the controller knows: online now,
or remembered from before. Each row shows:

- the UniFi name (or hostname) and vendor
- the MAC, with a **private** badge when it's a randomized MAC (see below)
- whether it's online, and on which SSID and IP (or when it was last seen)
- a **VLAN** dropdown: the device's current registration, or
  **Not registered (guest)**

Change as many dropdowns as you like. The bar at the bottom collects the
changes, and **Save and apply** writes them all in one go, with a single
FreeRADIUS validate and restart. Picking **Not registered** for a registered
device removes it, so it falls back to the guest VLAN. New devices are
registered under their UniFi name. You can rename them on the Devices page.

Search matches name, hostname, vendor, MAC and IP. The filter narrows the list
to clients that are online now or not registered yet.

### Private (randomized) MAC addresses

Phones and laptops use a different, random MAC per Wi-Fi network by default.
eezee-radius marks these with a **private** tag everywhere a MAC is shown (the
"locally administered" bit is set: the second hex digit is 2, 6, A or E);
click the tag for per-device steps.

A private MAC that stays *fixed* for your network can be registered like any
other. The problem is devices that *rotate* it: they come back with a new
address and land on the guest VLAN. For those, set the private address to
"Fixed" or "Off" for your network (iOS/macOS: Private Wi-Fi address / Rotate
Wi-Fi Address, Android: "Use device MAC", Windows: "Random hardware
addresses"), reconnect, then register the address it uses.

## VLAN check: is each device on the right VLAN?

**UniFi → VLAN check** looks at devices connected right now to the Wi-Fi
networks that use eezee-radius: SSIDs with **RADIUS MAC Authentication**
turned on in UniFi. Wired clients and clients on other SSIDs are skipped,
because eezee-radius doesn't decide their VLAN. For each device it compares:

- **Should be on**: the VLAN registered in eezee-radius, or the guest VLAN
  for unregistered devices.
- **Is on**: the VLAN UniFi reports. eezee-radius uses the client's own
  `vlan` field if UniFi sends it. Otherwise it takes the VLAN of the client's
  network (`network_id`, then network name), and as a last resort the network
  whose subnet contains the client's IP. A network without a VLAN ID is the
  untagged default LAN, VLAN 1. The page shows which method was used.

| Status | Meaning |
| --- | --- |
| **Correct** | On the expected VLAN. |
| **Needs reconnect** | On a different VLAN, but it connected *before* the latest config was applied. RADIUS only decides the VLAN when a device connects, so it moves after reconnecting (toggle Wi-Fi, or use Reconnect in the UniFi app). |
| **Wrong VLAN** | On a different VLAN, even though it connected *after* the latest config was applied. Usually the UniFi RADIUS profile doesn't have RADIUS-assigned VLANs turned on, the SSID doesn't use the profile, or the VLAN isn't available on the AP's uplink. |
| **Unknown** | UniFi doesn't say which VLAN the client is on, or there's no guest VLAN in eezee-radius yet. |

The page also warns when there are saved changes that aren't live yet, and
when no SSID in UniFi has RADIUS MAC Authentication turned on.

## How it talks to UniFi

| | UniFi OS console | Classic Network Application |
| --- | --- | --- |
| Detected by | `GET /` returns 200 | `GET /` redirects |
| Login | `POST /api/auth/login` | `POST /api/login` |
| Network API | `/proxy/network/api/...` | `/api/...` |
| Session | `TOKEN` cookie + `X-CSRF-Token` | `unifises` cookie + `csrf_token` |

The session is reused between requests, with one re-login when it expires.
UniFi OS rate-limits logins, so eezee-radius doesn't log in on every request.

Endpoints used (all `GET`):

| Endpoint | Used for |
| --- | --- |
| `/api/self/sites` | Site list, connection test |
| `/api/s/<site>/stat/sta` | Clients online now (IP, SSID, network) |
| `/api/s/<site>/rest/user` | All clients the controller remembers (names, vendor, last seen) |
| `/api/s/<site>/rest/networkconf` | Networks: VLAN IDs and subnets (VLAN check) |
| `/api/s/<site>/rest/wlanconf` | SSIDs and whether RADIUS MAC auth is on (VLAN check) |

## eezee-radius API

| Method & path | Purpose |
| --- | --- |
| `GET /api/unifi` | Settings (never includes the password) and the last test result |
| `PUT /api/unifi` | Save `{ url, username, password?, site?, fingerprint? }`, then test. Leave `password` out to keep the saved one. Send `fingerprint` to trust a certificate. |
| `POST /api/unifi/test` | Test the saved settings again |
| `DELETE /api/unifi` | Disconnect and forget the settings |
| `GET /api/unifi/clients` | UniFi clients merged with registrations: `{ site, fetchedAt, clients: [{ mac, name, hostname, vendor, online, lastSeen, wired, ip, ssid, network, randomMac, registered }] }`. Returns 409 if UniFi isn't set up, 502 if it can't be reached. |
| `GET /api/unifi/vlan-check` | `{ configLive, appliedAt, wlans, summary: { ok, wrong, reconnect, unknown }, skipped, clients: [{ mac, name, ssid, ip, registered, connectedSince, expected, actual, status, reason }] }` |
| `POST /api/devices/bulk` | `{ devices: [{ mac, name?, vlanId }] }`: create or update registrations, or remove them with `vlanId: null`. All or nothing, one apply. |

## Developing without a controller

```sh
npm run fake-unifi            # UniFi OS flavour on https://127.0.0.1:8443
node scripts/fake-unifi.js --classic --port 8444
```

Log in with `admin` / `password123`. The certificate is a test-only
self-signed one in `test/fixtures/unifi/`.
