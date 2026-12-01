# eezee-radius

**Put every device on your home Wi-Fi onto the right VLAN, from a small web page.**

You run `docker compose up`, open a web page and list your devices. When a
device joins Wi-Fi, your access point asks eezee-radius which VLAN it belongs
on and puts it there. Devices you haven't listed go to a guest VLAN.

Under the hood it's the stock [FreeRADIUS](https://freeradius.org/) server doing
RADIUS MAC authentication, plus a web UI that writes its config for you, so you
never edit FreeRADIUS files by hand.

```
Phone joins Wi-Fi ─► AP: "MAC 3c:22:fb:11:0c:4d?" ─► eezee-radius: "VLAN 10"
                                                      (unknown MAC → guest VLAN)
```

| Devices | VLANs | Access points |
| --- | --- | --- |
| Name, MAC and VLAN for each known device | Your VLANs, one of them marked **Guest** | Which APs may ask, and their shared secret |

---

## Contents

- [What you need](#what-you-need)
- [Quick start](#quick-start)
- [Set up your network](#set-up-your-network)
- [How it works](#how-it-works)
- [Testing it](#testing-it)
- [UniFi integration](#unifi-integration)
- [Day-to-day operations](#day-to-day-operations)
- [Configuration](#configuration)
- [Security notes](#security-notes)
- [Limitations](#limitations)
- [Development](#development)
- [Documentation](#documentation)

## What you need

- **A Linux machine on your LAN** with Docker and Docker Compose v2: a
  Raspberry Pi, NAS or small server is plenty. Docker Desktop on Windows/macOS
  is fine for trying it out, but it hides your APs' real IP addresses from
  FreeRADIUS (see [Docker networking](docs/ap-setup.md#docker-networking-what-source-ip-does-freeradius-see)).
- **Access points that support RADIUS MAC authentication with dynamic VLANs**,
  e.g. UniFi ("RADIUS MAC Authentication") or OpenWrt/hostapd.
- **VLANs already set up** on your router (with DHCP on each) and tagged on the
  switch ports your APs use. eezee-radius assigns VLANs. It doesn't create them.

## Quick start

```sh
git clone <this repo> eezee-radius
cd eezee-radius
docker compose up -d
```

Then open **http://\<server-ip\>:8080**:

1. **Create the admin account.** The first visit asks for a username and
   password. Do this straight away: until you do, anyone who can reach port
   8080 could claim it.
2. **VLANs**: add your guest VLAN first (the first VLAN is always the guest
   VLAN), then the others, e.g. `10 Trusted`, `20 IoT`, `30 Media`.
3. **Access Points**: add each AP (or a subnet covering them) with a shared
   secret. The **Generate** button makes a strong one.
4. **Devices**: add a name, MAC and VLAN for each device you know.
5. **Configure your APs** to use this server for RADIUS MAC authentication
   (port 1812, same secret). See [docs/ap-setup.md](docs/ap-setup.md).

Every save is applied right away: eezee-radius regenerates the FreeRADIUS
config, checks it with `freeradius -C`, and restarts FreeRADIUS only if the
check passes. The pill in the header shows **Live** when FreeRADIUS is running
your latest changes. If something fails, a red banner shows FreeRADIUS's error,
and the previous config keeps running.

## Set up your network

The short version, for any AP:

| Setting on the AP | Value |
| --- | --- |
| RADIUS server | LAN IP of the machine running eezee-radius |
| Auth port | `1812` (UDP) |
| Shared secret | the secret from the Access Points page |
| Feature to enable | RADIUS MAC authentication + RADIUS-assigned / dynamic VLAN |

Then:

- **Turn off private/random MAC addresses** on the devices you register, for
  this network. Otherwise they show up with a different MAC and land on the
  guest VLAN.
- **Devices pick up VLAN changes when they reconnect.** Toggle Wi-Fi to apply
  a change straight away.

Vendor-specific steps (UniFi, OpenWrt), the Docker source-IP issue and a
troubleshooting table are in **[docs/ap-setup.md](docs/ap-setup.md)**.

## How it works

Two containers share one volume:

| Container | Image | Ports | Job |
| --- | --- | --- | --- |
| `freeradius` | official `freeradius/freeradius-server:latest-3.2` | 1812/udp, 1813/udp | Answers RADIUS. A small [supervisor script](freeradius/supervisor.sh) validates and installs new config. |
| `app` | built from this repo (Node.js) | 8080/tcp | Web UI + API. Stores your data and writes FreeRADIUS config. Never handles RADIUS packets itself. |

The app generates two files from your data, and nothing else:

```
# clients.conf: who may ask
client ap_1 {
	ipaddr = 192.168.1.10
	secret = 'k3Xr9vTqLm2PwZ8sNc4Hd7Ya'
	shortname = 'Living room AP'
}

# mods-config/files/authorize: known devices first, guest catch-all last
DEFAULT Calling-Station-Id == "3C-22-FB-11-0C-4D", Auth-Type := Accept
	Tunnel-Type := VLAN,
	Tunnel-Medium-Type := IEEE-802,
	Tunnel-Private-Group-Id := "10"

DEFAULT Auth-Type := Accept
	Tunnel-Type := VLAN,
	Tunnel-Medium-Type := IEEE-802,
	Tunnel-Private-Group-Id := "99"
```

FreeRADIUS's built-in `rewrite_calling_station_id` policy turns every vendor's
MAC format into `AA-BB-CC-DD-EE-FF` before the lookup, so you can type MACs in
any format.

The [architecture doc](docs/architecture.md) covers the apply flow, data model
and security design in detail.

## Testing it

### Unit and API tests

```sh
npm install
npm test
```

These cover the validators, the config renderer (compared against
[expected files](test/fixtures)), injection attempts, the full API (login,
sessions, VLAN/device/AP rules, apply status) and the apply protocol.

### End-to-end smoke test

With the stack running, this script creates a temporary VLAN, AP and device
through the API, fires real RADIUS requests at FreeRADIUS with `radclient`,
and removes everything again afterwards:

```sh
ADMIN_USER=admin ADMIN_PASS='your-admin-password' scripts/smoke-test.sh
```

```
  PASS  apply: config validated and FreeRADIUS restarted
  PASS  registered MAC 02:00:5e:00:53:01 -> VLAN 4000
  PASS  unknown MAC 02:00:5e:00:53:02 -> guest VLAN 99
  PASS  unregistered IP 172.29.0.251 -> no reply
  PASS  wrong shared secret -> no reply
```

It needs `bash`, `curl` and `docker`. On a fresh install with no admin yet, it
creates the admin with the credentials you pass.

### By hand with `radclient` from the host

Requests from the Docker host reach FreeRADIUS from the compose network's
gateway, **`172.29.0.1`**. Add an access point with that IP and a secret
(e.g. `test-secret-123`), then:

```sh
# a registered device → its VLAN
echo 'User-Name=3c:22:fb:11:0c:4d, Calling-Station-Id=3c:22:fb:11:0c:4d' \
  | radclient -x 127.0.0.1 auth test-secret-123
#   Received Access-Accept ...
#   Tunnel-Private-Group-Id:0 = "10"

# an unknown device → the guest VLAN
echo 'User-Name=x, Calling-Station-Id=aa-bb-cc-00-11-22' \
  | radclient -x 127.0.0.1 auth test-secret-123
#   Tunnel-Private-Group-Id:0 = "99"
```

No `radclient` on the host? Use the one in the FreeRADIUS image:
`docker run --rm -i --network eezee-radius freeradius/freeradius-server:latest-3.2 radclient -x 172.29.0.2 auth <secret>`.
Requests then come from that container's IP on `172.29.0.0/24`.

A request from an IP that isn't registered gets **no reply**, and FreeRADIUS
logs it:

```sh
docker compose logs freeradius | grep "unknown client"
```

## UniFi integration

If you use UniFi, connect eezee-radius to your controller on the **UniFi**
page. It only reads from UniFi, and a local **View Only** account is enough.

- **Connect**: UniFi OS consoles and the classic Network Application are both
  detected automatically. The controller's self-signed certificate is pinned
  by fingerprint (trust on first use), not ignored.
- **Clients**: every device UniFi knows about, online or not, with a VLAN
  dropdown on each row. Assign a batch, then save once. Private (randomized)
  MACs are flagged.
- **VLAN check**: every device connected to your RADIUS-enabled SSIDs, the
  VLAN it should be on and the VLAN UniFi says it's on: **Correct**,
  **Wrong VLAN** or **Needs reconnect**.

See **[docs/unifi.md](docs/unifi.md)** for setup, the account to create, and how it works.

## Day-to-day operations

**Logs.** The **Logs** page in the web UI shows every Wi-Fi request FreeRADIUS
received, live, with a plain-English explanation of each one:

- accepted, and onto which VLAN
- ignored because the AP's address isn't registered
- dropped because of a wrong shared secret
- a WPA-Enterprise (802.1X) attempt, which eezee-radius doesn't support

It also shows the app's own events: config applied or rejected, failed logins
and UniFi errors. If a device can't join Wi-Fi, open Logs and try to connect
it. The [troubleshooting table](docs/ap-setup.md#troubleshooting) maps each
entry to a fix.

From the command line:

```sh
docker compose logs -f app
docker compose logs -f freeradius
EEZEE_DEBUG=1 docker compose up -d freeradius   # freeradius -X: every request in full detail
docker compose up -d freeradius                 # back to normal
```

**Backups.** Everything lives in one file in the `app-data` volume:

```sh
docker compose cp app:/data/eezee-radius.json ./eezee-radius-backup.json
```

The backup holds your RADIUS shared secrets and admin password hash, so keep
it somewhere safe and never commit it. To restore, copy it back the same way
with `docker compose cp` and restart the app.

**Upgrading**

```sh
git pull
docker compose pull          # newer FreeRADIUS 3.2.x
docker compose up -d --build
```

The FreeRADIUS container restores the last applied config on start, so there's
no need to press Apply after an upgrade.

**Forgot the admin password?**

```sh
docker compose stop app
docker compose run --rm app node src/cli.js reset-admin
docker compose start app
```

This removes the admin account and logs out all browsers. Your VLANs, APs and
devices are kept. The next visit to the UI asks you to create a new admin.

**Start completely fresh** (deletes all data):

```sh
docker compose down -v
```

## Configuration

Environment variables for the `app` service (set them in `docker-compose.yml`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port inside the container |
| `EEZEE_DATA_DIR` | `/data` | Where `eezee-radius.json` lives |
| `RADIUS_SHARED_DIR` | `/shared` | Volume shared with FreeRADIUS. If unset, the app runs in **dry-run** mode: files are written to `$EEZEE_DATA_DIR/generated` and nothing is validated or reloaded. |
| `EEZEE_APPLY_TIMEOUT` | `30` | Seconds to wait for FreeRADIUS to apply |
| `COOKIE_SECURE` | `false` | Set to `true` when serving the UI over HTTPS (e.g. behind a reverse proxy) |

For the `freeradius` service:

| Variable | Default | Meaning |
| --- | --- | --- |
| `EEZEE_DEBUG` | `0` | `1` runs `freeradius -X` (verbose request logging) |
| `EEZEE_APP_UID` | `1000` | UID of the app container's user, which gets write access to the request directory |

The compose network is fixed at `172.29.0.0/24` (FreeRADIUS at `.2`) so the
test tooling knows where requests come from. Change it in
`docker-compose.yml` if it clashes with your LAN.

## Security notes

- **MAC authentication isn't strong authentication.** MAC addresses are easy
  to spoof, so treat VLANs assigned this way as network segmentation and
  convenience, not as a lock. Keep using a Wi-Fi password (WPA2/WPA3).
- **Everything is validated before it reaches a config file**, and the
  renderer validates it again: 12-hex-digit MACs, real IP/CIDR parsing, VLAN
  1–4094, no line breaks in names, and quoted, escaped strings. This prevents
  config injection.
- **Logins** use scrypt password hashing and a signed `HttpOnly`,
  `SameSite=Strict` session cookie, with rate limiting on failed attempts.
- **The data file holds secrets.** It's git-ignored and lives in a Docker
  volume. Don't put it in git, a pastebin or a bug report.
- **Port 8080 is plain HTTP.** Keep it on your LAN. For remote access, put it
  behind a reverse proxy with HTTPS (and set `COOKIE_SECURE=true`), or use a VPN.
- **Upgrading from the first prototype?** Its `state.json` with real shared
  secrets is in that repo's git history. **Change those secrets** on your APs
  and here.

[docs/architecture.md](docs/architecture.md#security) covers the security
design in detail.

## Limitations

Left out of the MVP on purpose:

- 802.1X / WPA-Enterprise (username/password or EAP-TLS logins)
- Accounting, "last seen" and live session views
- CoA (instant VLAN moves): devices pick up changes when they reconnect
- Multiple admin accounts, SQL backends, a setup wizard

Every save restarts FreeRADIUS, which takes about a second. APs retry, so
this goes unnoticed on a home network.

## Development

```sh
npm install
npm run dev        # http://localhost:8080 in dry-run mode, restarts on change
npm test
```

In dry-run mode (no `RADIUS_SHARED_DIR`), the generated files land in
`data/generated/` so you can inspect them. The `data/` directory is
git-ignored.

```
src/
  server.js      entry point, env config
  app.js         Express app: auth, REST API, static UI
  validate.js    input validation and normalisation
  render.js      clients.conf + authorize generation
  store.js       JSON file store
  applier.js     hand-off to the FreeRADIUS container
  auth.js        scrypt hashing, login rate limiting
  cli.js         reset-admin
  radius-log.js  reads and explains FreeRADIUS's logs for the Logs page
  event-log.js   the app's own events (applies, logins, UniFi errors)
  unifi.js       UniFi controller API client (TLS pinning, login, reads)
  unifi-routes.js  /api/unifi/* endpoints
  unifi-clients.js merge UniFi client lists with registered devices
  unifi-vlan-check.js  expected vs actual VLAN for connected clients
public/          UI: index.html, app.js, style.css (no build step)
freeradius/
  supervisor.sh  FreeRADIUS container entrypoint: validate → install → restart
test/            node:test suites + expected config fixtures
scripts/
  smoke-test.sh  end-to-end RADIUS test against a running stack
  fake-unifi.js  fake UniFi controller for tests and UI development
docs/            spec, architecture, AP setup
```

### API

All `/api/*` routes need a logged-in session. All POST/PUT requests must be
`Content-Type: application/json`.

| Method & path | Purpose |
| --- | --- |
| `GET /session` | `{ authenticated, username, setupRequired }` |
| `POST /setup` | Create the admin account (first run only) |
| `POST /login`, `POST /logout` | Session |
| `GET/POST /api/vlans`, `PUT/DELETE /api/vlans/:id` | VLANs. You can't delete the guest VLAN or one that devices use. |
| `GET/POST /api/clients`, `PUT/DELETE /api/clients/:id` | Access points (RADIUS clients) |
| `GET/POST /api/devices`, `PUT/DELETE /api/devices/:id` | Devices |
| `POST /api/apply` | Render → `freeradius -XC` → restart |
| `GET /api/status` | Saved vs applied revision, last apply result |
| `GET /api/logs` | Recent RADIUS requests and app events, newest first, each with `level`, `title` and `hint`, plus overall `hints` |
| `POST /api/devices/bulk` | Register, re-assign or unregister many devices with one apply |
| `/api/unifi/*` | UniFi integration: see [docs/unifi.md](docs/unifi.md#eezee-radius-api) |

Every create/update/delete response includes an `apply` object
(`{ ok, message, at, revision }`) with the result of applying the change.

## Documentation

- [docs/mvp-spec.md](docs/mvp-spec.md): the MVP brief, plus notes on how it was implemented
- [docs/architecture.md](docs/architecture.md): components, apply flow, data model, security
- [docs/ap-setup.md](docs/ap-setup.md): configuring UniFi / OpenWrt, Docker networking, troubleshooting
- [docs/unifi.md](docs/unifi.md): connecting eezee-radius to a UniFi controller

## License

[Apache 2.0](LICENSE)
