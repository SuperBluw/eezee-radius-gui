<div align="center">

# eezee-radius

**Put every device on your home Wi-Fi onto the right VLAN, from a simple web page.**

[![CI](https://github.com/SuperBluw/eezee-radius-gui/actions/workflows/ci.yml/badge.svg)](https://github.com/SuperBluw/eezee-radius-gui/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/SuperBluw/eezee-radius-gui?sort=semver)](https://github.com/SuperBluw/eezee-radius-gui/releases/latest)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Docker Compose](https://img.shields.io/badge/runs%20with-docker%20compose-2496ED?logo=docker&logoColor=white)
![FreeRADIUS 3.2](https://img.shields.io/badge/FreeRADIUS-3.2-0b5394)
![Node.js 22+](https://img.shields.io/badge/node-22%2B-339933?logo=nodedotjs&logoColor=white)
![UniFi](https://img.shields.io/badge/works%20with-UniFi-0559C9?logo=ubiquiti&logoColor=white)

[Quick start](#-quick-start) · [Screenshots](#-a-tour-of-the-app) · [How it works](#-how-it-works) · [UniFi](#-unifi-integration) · [Troubleshooting](#-troubleshooting) · [Docs](#-documentation)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/devices-dark.png">
  <img alt="The Devices page: each device's name, MAC address and VLAN" src="docs/images/devices-light.png" width="100%">
</picture>

</div>

<br>

You run `docker compose up`, open a web page and list your devices. When a
device joins Wi-Fi, your access point asks eezee-radius which VLAN it belongs
on and puts it there. **Devices you haven't listed go to a guest VLAN.**

Under the hood it's the stock [FreeRADIUS](https://freeradius.org/) server
doing RADIUS MAC authentication. eezee-radius writes and checks its config for
you, so you never edit a FreeRADIUS file by hand.

## ✨ Features

|   |   |
| --- | --- |
| 📋 **Devices, VLANs, access points** | Add a device by name and MAC (any format), pick its VLAN, done. One VLAN is the guest VLAN for everything else. |
| ✅ **Safe changes** | Every save regenerates the config, checks it with `freeradius -C`, and only then restarts FreeRADIUS. If the check fails, the old config keeps running and you see the error. |
| 🔌 **UniFi integration** | Pull your client list straight from your UniFi controller and assign VLANs from a dropdown. Read-only, with certificate pinning. |
| 🔍 **VLAN check** | See which connected devices are on the VLAN they should be on, and which need to reconnect. |
| 🩺 **Logs that explain themselves** | Every Wi-Fi request is shown live with a plain-English diagnosis, e.g. "wrong shared secret" or "AP not registered". |
| ➕ **One-click registration** | New devices that land on the guest VLAN show up on the Devices page within seconds. Click **Assign VLAN** and you're done. |
| 🕵️ **Private MAC warnings** | Randomized phone and laptop MACs are flagged everywhere, with steps for each OS to keep them from changing. |
| 🐳 **Prebuilt, easy to update** | One compose file, prebuilt images for amd64 and arm64 (Raspberry Pi). Update with `docker compose pull`. No database, no Docker socket. |

## 🚀 Quick start

**You need:**

- **A machine on your LAN with Docker and Docker Compose v2.** A Raspberry Pi,
  NAS or small Linux server is ideal. Docker Desktop on Windows/macOS works
  too: see [Running on Windows](#-running-on-windows-docker-desktop).
- **Access points that support RADIUS MAC authentication with dynamic VLANs**,
  e.g. UniFi ("RADIUS MAC Authentication") or OpenWrt/hostapd.
- **VLANs already set up** on your router (with DHCP on each) and tagged on the
  switch ports your APs use. eezee-radius assigns VLANs. It doesn't create them.

**1. Start it**

All you need is the compose file from the
[latest release](https://github.com/SuperBluw/eezee-radius-gui/releases/latest):

```sh
mkdir eezee-radius && cd eezee-radius
curl -fsSLO https://github.com/SuperBluw/eezee-radius-gui/releases/latest/download/docker-compose.yml
docker compose up -d
```

On Windows, run the same commands in PowerShell, using `curl.exe` instead of
`curl`. Prefer building it yourself? See [from source](#-development).

**2. Open `http://<server-ip>:8080` and create the admin account.** Do this
straight away: until you do, anyone who can reach port 8080 could claim it.

**3. Add your VLANs.** Start with the guest VLAN (the first VLAN you add is
the guest VLAN), then the others, e.g. `10 Trusted`, `20 IoT`, `30 Media`.

**4. Add your access points.** Enter each AP's IP (or a subnet covering
several) and a shared secret. The **Generate** button makes a strong one.

**5. Add your devices.** Enter a name, the MAC in any format, and a VLAN. With
UniFi, you can [pick them from a list](#-unifi-integration) instead.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/add-device-dark.png">
  <img alt="The Add device dialog: name, MAC address and VLAN" src="docs/images/add-device-light.png" width="100%">
</picture>

**6. Point your APs at eezee-radius.** Turn on RADIUS MAC authentication with
this server's LAN IP, port `1812` and the same shared secret
([vendor steps](#-set-up-your-access-points)).

**7. Connect a device and watch the [Logs](#logs) page.** You should see it
accepted onto its VLAN within seconds.

The pill in the header shows **Live** when FreeRADIUS is running your latest
changes.

## 📸 A tour of the app

### Register new devices in one click

Connect a device to Wi-Fi and it appears at the top of the Devices page under
**Seen on Wi-Fi, not registered**, with the network and AP it used. Click
**Assign VLAN**, give it a name, pick a VLAN, and it's registered. The same
button is on every Wi-Fi request in the Logs and on unregistered devices in
the UniFi VLAN check.

MACs with a **private** tag are randomized addresses. Click the tag to see how
to keep them fixed on iPhone, Android, Mac and Windows.

### UniFi clients: assign VLANs from your controller's device list

Every device your UniFi controller knows about, online or offline, with a VLAN
dropdown on each row. Change as many as you like, then save once. Private
(randomized) MAC addresses are flagged, because they can change.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/unifi-clients-dark.png">
  <img alt="UniFi clients list with a VLAN dropdown per device and two unsaved changes" src="docs/images/unifi-clients-light.png" width="100%">
</picture>

### VLAN check: is everyone where they should be?

For devices connected right now, the VLAN they **should** be on next to the
VLAN UniFi says they **are** on. A device that connected before your latest
change is marked **Needs reconnect**, not "wrong".

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/vlan-check-dark.png">
  <img alt="VLAN check: summary tiles and a per-device comparison of expected and actual VLAN" src="docs/images/vlan-check-light.png" width="100%">
</picture>

### Logs

Every request FreeRADIUS receives, live, with what it means and what to do
about it. The first place to look when a device won't connect.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/logs-dark.png">
  <img alt="Logs page showing accepted devices, an unregistered AP, a wrong secret and a WPA-Enterprise attempt, each with an explanation" src="docs/images/logs-light.png" width="100%">
</picture>

<details>
<summary><b>More screens:</b> VLANs, access points, UniFi settings, login</summary>
<br>

**VLANs.** Your VLANs, with the guest VLAN marked. A VLAN can't be deleted
while devices use it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/vlans-dark.png">
  <img alt="VLANs page" src="docs/images/vlans-light.png" width="100%">
</picture>

**Access points.** Which APs may ask, their shared secrets (hidden until you
click Show), and a short setup guide.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/access-points-dark.png">
  <img alt="Access Points page with setup instructions" src="docs/images/access-points-light.png" width="100%">
</picture>

**UniFi settings.** Connect with a local read-only account. The controller's
certificate is pinned the first time you connect.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/unifi-settings-dark.png">
  <img alt="UniFi connection settings" src="docs/images/unifi-settings-light.png" width="100%">
</picture>

**Login.** One admin account, created on first run.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/login-dark.png">
  <img alt="Login page" src="docs/images/login-light.png" width="100%">
</picture>

</details>

## 🧩 How it works

```mermaid
sequenceDiagram
    autonumber
    participant D as Phone
    participant AP as Access point
    participant FR as FreeRADIUS
    D->>AP: Joins Wi-Fi
    AP->>FR: Access-Request (UDP 1812)<br/>Calling-Station-Id = phone's MAC
    Note over FR: Is this a known AP with the right secret?<br/>Look the MAC up in the device list
    FR-->>AP: Access-Accept<br/>Tunnel-Private-Group-Id = "10"
    AP->>D: Connected, on VLAN 10
    Note over FR,AP: Unknown MAC → guest VLAN<br/>Unknown AP or wrong secret → no reply
```

Two containers share one volume:

| Container | Image | Ports | Job |
| --- | --- | --- | --- |
| `freeradius` | `ghcr.io/superbluw/eezee-radius-freeradius`: the official `freeradius/freeradius-server:latest-3.2` plus a small [supervisor script](freeradius/supervisor.sh) | 1812/udp, 1813/udp | Answers RADIUS. The supervisor validates and installs new config. |
| `app` | `ghcr.io/superbluw/eezee-radius-app` (Node.js) | 8080/tcp | Web UI and API. Stores your data and writes FreeRADIUS config. Never handles RADIUS packets itself. |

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
any format. The [architecture doc](docs/architecture.md) covers the apply flow,
data model and security design in detail.

## 📡 Set up your access points

For any AP:

| Setting on the AP | Value |
| --- | --- |
| RADIUS server | LAN IP of the machine running eezee-radius |
| Auth port | `1812` (UDP) |
| Shared secret | the secret from the Access Points page |
| Feature to enable | RADIUS MAC authentication + RADIUS-assigned / dynamic VLAN |
| Wi-Fi security | WPA2/WPA3 **Personal**. eezee-radius doesn't do WPA-Enterprise. |

**UniFi:** add a RADIUS profile (*Settings → Profiles → RADIUS*) with the
server, port and secret, and turn on **RADIUS assigned VLAN** for wireless.
Then, on your Wi-Fi network, turn on **RADIUS MAC Authentication** and pick
that profile.

**OpenWrt / hostapd:** `macaddr_acl=2`, the `auth_server_*` settings and
`dynamic_vlan`. See the example in [docs/ap-setup.md](docs/ap-setup.md#openwrt-hostapd).

Two things trip people up:

- **Private / random MAC addresses.** Phones use a different MAC per network by
  default. That's fine while the address stays *fixed*, but devices that
  *rotate* it drop back to the guest VLAN. Set the private address to **Fixed**
  or **Off** for your network (iOS/macOS), or "Use device MAC" (Android).
  Click any **private** tag in the app for steps per OS.
- **Changes apply on reconnect.** RADIUS decides the VLAN when a device joins,
  so toggle Wi-Fi to pick up a change straight away.

## 🪟 Running on Windows (Docker Desktop)

It works, with two differences from a Linux host:

**1. Windows Firewall must let UDP 1812 in.** If Windows treats your network as
**Public**, Docker Desktop's ports are usually blocked from the rest of your
LAN. Requests from your APs then never arrive, and the Logs page stays empty.
In an **Administrator** PowerShell, make your home network Private and allow
RADIUS and the web UI from your local subnet:

```powershell
Get-NetConnectionProfile          # find your LAN adapter's InterfaceAlias
Set-NetConnectionProfile -InterfaceAlias "Ethernet" -NetworkCategory Private

New-NetFirewallRule -DisplayName "eezee-radius RADIUS (UDP 1812)" -Direction Inbound -Action Allow `
  -Protocol UDP -LocalPort 1812 -Profile Private -RemoteAddress LocalSubnet `
  -Program "C:\Program Files\Docker\Docker\resources\com.docker.backend.exe"
New-NetFirewallRule -DisplayName "eezee-radius web UI (TCP 8080)" -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 8080 -Profile Private -RemoteAddress LocalSubnet `
  -Program "C:\Program Files\Docker\Docker\resources\com.docker.backend.exe"
```

**2. Every AP shows up as `172.29.0.1`.** Docker Desktop forwards traffic into
the containers through its own proxy, which replaces the AP's real IP with the
Docker network's gateway. On the Access Points page, add **`172.29.0.1`** with
your AP's shared secret. The Logs page tells you exactly which address it
sees ("Ignored a request from 172.29.0.1").

The secret still protects you, but FreeRADIUS can't tell your APs apart by IP.
For permanent use, a Linux host keeps the real AP addresses.

## 🔌 UniFi integration

Connect eezee-radius to your UniFi controller on **UniFi → Settings**. It
**only reads** from UniFi, so a local **View Only** account is all it needs.

- **Connect:** UniFi OS consoles (UDM, UCG, Cloud Key…) and the classic
  Network Application are detected automatically. The controller's self-signed
  certificate is **pinned by fingerprint** the first time (trust on first use),
  not ignored, and your password is never sent before that check passes.
- **Clients:** every device UniFi knows, with a VLAN dropdown per row and
  one-click batch saving.
- **VLAN check:** expected vs actual VLAN for everything connected to your
  RADIUS-enabled SSIDs.

Setup, the account to create, and the API endpoints used are all in
**[docs/unifi.md](docs/unifi.md)**.

## 🩺 Troubleshooting

**Open the Logs page and connect a device.** Whatever you see points to the fix:

| Logs page shows | Fix |
| --- | --- |
| Nothing at all | Requests aren't arriving. Check the AP's RADIUS server IP and port 1812, that MAC authentication is on, and the host firewall ([Windows](#-running-on-windows-docker-desktop)). |
| *Ignored a request from X: not a registered access point* | Add an access point with IP X. On Docker Desktop, X is `172.29.0.1`. |
| *Wrong shared secret* | Copy the secret from the Access Points page into the AP again. |
| *Tried to log in with 802.1X / EAP* | The Wi-Fi network is WPA-Enterprise. Switch it to WPA2/WPA3 Personal with RADIUS MAC authentication. |
| *Accepted onto VLAN N*, but no internet | RADIUS worked. Check that "RADIUS assigned VLAN" is on, that VLAN N is tagged on the AP's switch port, and that VLAN N has DHCP. |
| A registered device lands on the guest VLAN | It's using a different (private) MAC. The log line shows the MAC it actually used. |

More symptoms, plus how to run FreeRADIUS in full debug mode:
[docs/ap-setup.md → Troubleshooting](docs/ap-setup.md#troubleshooting).

## 🧪 Testing

```sh
npm install
npm test
```

The tests cover the validators, the config renderer (checked against
[expected files](test/fixtures)), injection attempts, the full API, the apply
protocol, log parsing, and the UniFi client (against a
[fake controller](scripts/fake-unifi.js)).

**End-to-end**, against the running stack: the smoke test creates a temporary
VLAN, AP and device, fires real RADIUS requests with `radclient`, checks the
answers, and cleans up. [CI](.github/workflows/ci.yml) runs both on every push
and pull request (the unit tests on Node 22 and 24, then the smoke test against
a freshly built stack):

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

<details>
<summary><b>Testing by hand with <code>radclient</code></b></summary>
<br>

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

</details>

## 🧰 Day-to-day

**Logs from the command line**

```sh
docker compose logs -f app
docker compose logs -f freeradius
EEZEE_DEBUG=1 docker compose up -d freeradius   # freeradius -X: every request in full detail
docker compose up -d freeradius                 # back to normal
```

**Back up.** Everything lives in one file in the `app-data` volume:

```sh
docker compose cp app:/data/eezee-radius.json ./eezee-radius-backup.json
```

It holds your RADIUS secrets, UniFi password and admin password hash. Keep it
private, and never commit it. To restore, copy it back the same way and
restart the app.

**Update**

In the folder with your `docker-compose.yml`:

```sh
docker compose pull
docker compose up -d
```

That's it. Your devices, VLANs and settings live in Docker volumes and are
kept, and FreeRADIUS restores the last applied config on start, so there's no
need to press Apply. The running version is shown at the bottom of every page.

Every release also gets a fresh FreeRADIUS 3.2.x base. To stay on a specific
version instead of the latest, create a `.env` file next to
`docker-compose.yml`:

```sh
EEZEE_VERSION=0.2.0
```

To roll back, set an older version there and run the two commands again. Each
release's notes are on the
[releases page](https://github.com/SuperBluw/eezee-radius-gui/releases).

<details>
<summary>Upgrading an install that was set up with <code>git clone</code> (before releases)</summary>

Your data is kept: the volumes are the same. Pull the latest code, then switch
to the prebuilt images:

```sh
git pull
docker compose pull
docker compose up -d --remove-orphans
```

Or keep building from your checkout with the dev file (see
[Development](#-development)).

</details>

**Forgot the admin password?**

```sh
docker compose stop app
docker compose run --rm app node src/cli.js reset-admin
docker compose start app
```

This removes the admin account and logs out every browser. Your VLANs, APs and
devices are kept, and the next visit asks you to create a new admin.

**Start completely fresh** (deletes all data): `docker compose down -v`

## 🔧 Configuration

Environment variables for the `app` service (set them in `docker-compose.yml`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port inside the container |
| `EEZEE_DATA_DIR` | `/data` | Where `eezee-radius.json` lives |
| `RADIUS_SHARED_DIR` | `/shared` | Volume shared with FreeRADIUS. If unset, the app runs in **dry-run** mode: files go to `$EEZEE_DATA_DIR/generated` and nothing is validated or reloaded. |
| `EEZEE_APPLY_TIMEOUT` | `30` | Seconds to wait for FreeRADIUS to apply |
| `COOKIE_SECURE` | `false` | `true` when serving the UI over HTTPS (e.g. behind a reverse proxy) |

For the `freeradius` service:

| Variable | Default | Meaning |
| --- | --- | --- |
| `EEZEE_DEBUG` | `0` | `1` runs `freeradius -X` (verbose request logging) |
| `EEZEE_APP_UID` | `1000` | UID of the app container's user, which gets write access to the request directory |

The compose network is fixed at `172.29.0.0/24` (FreeRADIUS at `.2`). Change
it in `docker-compose.yml` if it clashes with your LAN.

## 🔒 Security notes

- **MAC authentication isn't strong authentication.** MAC addresses are easy to
  spoof, so treat VLANs assigned this way as segmentation and convenience, not
  as a lock. Keep using a Wi-Fi password.
- **Everything is validated before it reaches a config file**, and validated
  again when it's rendered: real MAC and IP/CIDR parsing, VLAN 1–4094, no line
  breaks in names, and quoted, escaped strings. This prevents config injection.
- **Logins** use scrypt password hashing and a signed `HttpOnly`,
  `SameSite=Strict` session cookie, with rate limiting on failed attempts.
- **The data file holds secrets.** It's git-ignored and lives in a Docker
  volume. Don't put it in git, a pastebin or a bug report.
- **Port 8080 is plain HTTP.** Keep it on your LAN. For remote access, use a VPN
  or an HTTPS reverse proxy (and set `COOKIE_SECURE=true`).

More detail in [docs/architecture.md](docs/architecture.md#security).

## 🧭 Limitations

Left out on purpose, for now:

- 802.1X / WPA-Enterprise (username/password or certificate logins)
- Accounting, "last seen" and live session views
- CoA (instant VLAN moves): devices pick up changes when they reconnect
- Multiple admin accounts, SQL backends

Every save restarts FreeRADIUS, which takes about a second. APs retry, so it
goes unnoticed on a home network.

## 💻 Development

```sh
npm install
npm run dev          # http://localhost:8080 in dry-run mode, restarts on change
npm run fake-unifi   # a fake UniFi controller on https://127.0.0.1:8443 (admin / password123)
npm test
```

**Run the full stack from source.** This builds both images from your
checkout instead of pulling releases. It uses the same volumes, so your data
carries over:

```sh
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

**CI and releases.** [GitHub Actions](.github/workflows/ci.yml) runs the tests
and a Docker end-to-end test on every push and pull request. Pushing a `v*`
tag [publishes a release](.github/workflows/release.yml): multi-arch images on
GHCR plus a GitHub release with `docker-compose.yml` attached. See
[docs/releasing.md](docs/releasing.md).

<details>
<summary><b>Project layout</b></summary>

```
src/
  server.js            entry point, env config
  app.js               Express app: auth, REST API, static UI
  validate.js          input validation and normalisation
  render.js            clients.conf + authorize generation
  store.js             JSON file store
  applier.js           hand-off to the FreeRADIUS container
  auth.js              scrypt hashing, login rate limiting
  cli.js               reset-admin
  radius-log.js        reads and explains FreeRADIUS's logs for the Logs page
  event-log.js         the app's own events (applies, logins, UniFi errors)
  unifi.js             UniFi controller API client (TLS pinning, login, reads)
  unifi-routes.js      /api/unifi/* endpoints
  unifi-clients.js     merge UniFi client lists with registered devices
  unifi-vlan-check.js  expected vs actual VLAN for connected clients
public/                UI: index.html, app.js, style.css (no build step)
freeradius/
  Dockerfile           official FreeRADIUS 3.2 image + supervisor.sh
  supervisor.sh        FreeRADIUS entrypoint: validate → install → restart, logs
docker-compose.yml     the release: prebuilt images from GHCR
docker-compose.dev.yml build both images from this checkout instead
.github/workflows/     ci.yml (tests + smoke test), release.yml (publish on v* tags)
test/                  node:test suites + expected config fixtures
scripts/
  smoke-test.sh        end-to-end RADIUS test against a running stack
  fake-unifi.js        fake UniFi controller for tests and UI development
docs/                  spec, architecture, AP setup, UniFi, screenshots
```

</details>

<details>
<summary><b>API</b></summary>
<br>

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
| `POST /api/devices/bulk` | Register, re-assign or unregister many devices with one apply |
| `POST /api/apply` | Render → `freeradius -XC` → restart |
| `GET /api/status` | Saved vs applied revision, last apply result |
| `GET /api/logs` | Recent RADIUS requests and app events, each with `level`, `title` and `hint` |
| `/api/unifi/*` | UniFi integration: see [docs/unifi.md](docs/unifi.md#eezee-radius-api) |

Every create/update/delete response includes an `apply` object
(`{ ok, message, at, revision }`) with the result of applying the change.

</details>

## 📚 Documentation

| Doc | What's in it |
| --- | --- |
| [docs/ap-setup.md](docs/ap-setup.md) | Configuring UniFi / OpenWrt, Docker networking, troubleshooting |
| [docs/unifi.md](docs/unifi.md) | Connecting to a UniFi controller: account, certificates, clients, VLAN check |
| [docs/architecture.md](docs/architecture.md) | Components, apply flow, data model, logs, security |
| [docs/releasing.md](docs/releasing.md) | Cutting a release: version bump, tag, what the workflow publishes |
| [docs/mvp-spec.md](docs/mvp-spec.md) | The original MVP brief, plus notes on how it was implemented |

## 📄 License

[Apache 2.0](LICENSE)
