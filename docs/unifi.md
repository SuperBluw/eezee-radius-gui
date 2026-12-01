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

## eezee-radius API

| Method & path | Purpose |
| --- | --- |
| `GET /api/unifi` | Settings (never includes the password) and the last test result |
| `PUT /api/unifi` | Save `{ url, username, password?, site?, fingerprint? }`, then test. Leave `password` out to keep the saved one. Send `fingerprint` to trust a certificate. |
| `POST /api/unifi/test` | Test the saved settings again |
| `DELETE /api/unifi` | Disconnect and forget the settings |

## Developing without a controller

```sh
npm run fake-unifi            # UniFi OS flavour on https://127.0.0.1:8443
node scripts/fake-unifi.js --classic --port 8444
```

Log in with `admin` / `password123`. The certificate is a test-only
self-signed one in `test/fixtures/unifi/`.
