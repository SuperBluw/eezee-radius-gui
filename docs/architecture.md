# Architecture

How eezee-radius is put together, and why. The product brief lives in
[mvp-spec.md](mvp-spec.md).

## The big picture

```
                ┌──────────────── docker compose ────────────────┐
 browser ──8080─┤► app (Node.js)                                 │
                │    • web UI + JSON API                         │
                │    • data:  /data/eezee-radius.json            │
                │    • renders clients.conf + authorize          │
                │          │                                     │
                │          ▼  radius-shared volume (/shared)     │
                │    requests/<id>/   results/<id>.*   active/   │
                │          ▲                                     │
                │          │                                     │
 AP ─UDP 1812───┤► freeradius (stock 3.2 image)                  │
                │    • supervisor.sh: validate → install →       │
                │      restart; reports back via results/        │
                └────────────────────────────────────────────────┘
```

The app never handles RADIUS packets. It only writes FreeRADIUS config.
FreeRADIUS never reads the app's data. It only reads files the app generated.

## Components

| Path | What it does |
| --- | --- |
| [`src/validate.js`](../src/validate.js) | Validates and normalises every value that can reach a config file: MAC, IP/CIDR, VLAN ID, names, secrets. |
| [`src/render.js`](../src/render.js) | Turns the data into `clients.conf` and `mods-config/files/authorize`. It validates everything again, so a hand-edited data file can't inject config either. |
| [`src/store.js`](../src/store.js) | A single JSON file, rewritten atomically (temp file + rename) on every change. |
| [`src/applier.js`](../src/applier.js) | Hands rendered files to the FreeRADIUS container through the shared volume and waits for the result. |
| [`src/app.js`](../src/app.js) | Express app: session/login, REST API, static UI, security headers. |
| [`src/auth.js`](../src/auth.js) | scrypt password hashing and a login rate limiter. |
| [`src/cli.js`](../src/cli.js) | `reset-admin` recovery command. |
| [`src/radius-log.js`](../src/radius-log.js), [`src/event-log.js`](../src/event-log.js) | The Logs page: reads FreeRADIUS's logs from the shared volume, explains each event, and keeps the app's own events in memory. See [Logs](#logs). |
| [`src/unifi.js`](../src/unifi.js), [`src/unifi-routes.js`](../src/unifi-routes.js) | Optional read-only UniFi controller integration. See [unifi.md](unifi.md). |
| [`public/`](../public) | The UI: plain HTML/CSS/JS, no build step. |
| [`freeradius/supervisor.sh`](../freeradius/supervisor.sh) | Entrypoint for the FreeRADIUS container: runs the server and handles apply requests. |

## Data model

The whole state is one JSON document (`/data/eezee-radius.json` in the `app-data` volume):

```jsonc
{
  "schemaVersion": 1,
  "admin": { "username": "admin", "passwordHash": "scrypt$16384$8$1$<salt>$<hash>" },
  "sessionSecret": "<random, signs the session cookie>",
  "nextId": 7,
  "revision": 12,                                   // bumped on every config-affecting change
  "applied": { "revision": 12, "at": "2026-…" },    // last revision FreeRADIUS accepted
  "vlans":   [{ "id": 99, "name": "Guests", "isGuest": true }],
  "clients": [{ "id": 1, "name": "Living room AP", "ipaddr": "192.168.1.10", "secret": "…" }],
  "devices": [{ "id": 3, "mac": "aabbccddeeff", "name": "TV", "vlanId": 30 }]
}
```

Invariants the API enforces:

- If any VLAN exists, exactly one has `isGuest: true`. The first VLAN you create
  becomes the guest VLAN. You can move the guest flag to another VLAN, but you
  can't clear it.
- A VLAN can't be deleted while it is the guest VLAN or while devices use it.
  Changing a VLAN's number moves its devices with it.
- MACs are stored as 12 lowercase hex digits and are unique.
- Access point IP/subnet strings are unique. FreeRADIUS refuses duplicate clients.

## Generated config

`clients.conf`. The section name is derived from the internal ID, so user text
never becomes a config token. The friendly name goes into the quoted `shortname`:

```
client ap_1 {
	ipaddr = 192.168.1.10
	secret = 'the-secret'
	shortname = 'Living room AP'
}
```

`mods-config/files/authorize` lists known devices first, sorted by MAC, and the
guest catch-all **last**. FreeRADIUS stops at the first matching entry:

```
# Living room TV
DEFAULT Calling-Station-Id == "AA-BB-CC-DD-EE-FF", Auth-Type := Accept
	Tunnel-Type := VLAN,
	Tunnel-Medium-Type := IEEE-802,
	Tunnel-Private-Group-Id := "30"

# Guest catch-all: any device not listed above (VLAN 99, Guests)
DEFAULT Auth-Type := Accept
	Tunnel-Type := VLAN,
	Tunnel-Medium-Type := IEEE-802,
	Tunnel-Private-Group-Id := "99"
```

The expected output is pinned by
[`test/fixtures/`](../test/fixtures) and [`test/render.test.js`](../test/render.test.js).

### MAC normalisation

APs send `Calling-Station-Id` in different formats (`aa:bb:…`, `AA-BB-…`,
`aabb.ccdd.eeff`, …). On startup the supervisor inserts FreeRADIUS's built-in
`rewrite_calling_station_id` policy before `files` in the `authorize` section of
`sites-enabled/default`. That rewrites every format to `AA-BB-CC-DD-EE-FF`,
which is what the generated file matches on. Only the `files` in `authorize` is
touched. The stock site also calls `files` in `preacct`.

## The apply flow

Every API change is saved, then applied straight away. The **Apply** button in
the header re-runs the same flow, for example after fixing whatever made the
last apply fail.

```
app                                         freeradius/supervisor.sh
───                                         ────────────────────────
render clients.conf + authorize
  (validation error? stop, report it)
write requests/<id>.tmp/{clients.conf,authorize}
rename → requests/<id>          ──────►     sees requests/<id>
                                            cp -a /etc/freeradius → scratch dir
                                            drop the new files into the scratch dir
                                            freeradius -XC -d <scratch>
                                              fail → results/<id>: error + output
                                                     (running server untouched)
                                              pass → install files into /etc/freeradius
                                                     restart freeradius
                                                     started? copy to active/, report ok
                                                     didn't? restore previous files,
                                                             restart, report error
poll results/<id>.status        ◄──────     write results/<id>.log, then .status
record result, show it in the UI
```

Design choices:

- **Restart, not HUP.** FreeRADIUS 3 doesn't re-read `clients.conf` on SIGHUP,
  so new access points wouldn't take effect. A restart takes about a second.
  APs retry, so a device joining at that moment just takes a little longer.
- **No Docker socket, no shared PID namespace.** The app can't control other
  containers. All it can do is put files in one volume. The validation and
  restart logic runs inside the FreeRADIUS container, which has the
  `freeradius` binary needed for `-C` anyway.
- **Near-stock image.** The FreeRADIUS image is the official
  `freeradius/freeradius-server:latest-3.2` with one file added: the
  supervisor script, used as the entrypoint ([freeradius/Dockerfile](../freeradius/Dockerfile)).
  Baking it in means a release is a single `docker-compose.yml`.
- **Last-known-good survives restarts.** Config that passed validation is copied
  to `active/` on the shared volume. When the FreeRADIUS container restarts or
  is recreated, the supervisor validates and restores it before starting the
  server. Until the first successful apply, FreeRADIUS runs its stock config,
  which only knows the `localhost` client.
- **Serialised.** The app runs one apply at a time, and each apply renders the
  latest saved data, so rapid edits can't interleave. If FreeRADIUS doesn't
  answer within 30 seconds, the app withdraws the request and reports a timeout.
- **"Live" indicator.** The app records which data revision FreeRADIUS last
  accepted. The header pill shows **Live** when that matches the saved data,
  and **Not applied** otherwise.

## Logs

The supervisor sets up two logs on the shared volume (`/shared/logs/`, owned
by the `freerad` user, readable by the app):

- **`radius.log`**: the FreeRADIUS server log (`-l` points here instead of
  stdout; a background `tail -F` echoes it to `docker compose logs`). The app
  reads it for events that never reach the virtual server: requests from
  unregistered addresses (`unknown client`), wrong shared secrets
  (`invalid Message-Authenticator`), errors and restarts. `auth = yes` is
  turned on in `radiusd.conf` so each request also gets an `Auth:` line.
- **`radius-events.jsonl`**: one JSON line per Access-Accept, -Reject and
  -Challenge, written by a `linelog` module (`mods-enabled/eezee_log`) called
  at the start of `post-auth`, `Post-Auth-Type REJECT` and
  `Post-Auth-Type Challenge`. Every value that comes from the AP or device
  (Calling-Station-Id, User-Name, Called-Station-Id, NAS-Identifier) is
  hex-encoded, so nothing a device sends can break the JSON. The app decodes
  and sanitises them.

Both are rotated at 5 MB (copied to `.1`, then truncated in place). The app
reads only the last 512 KB of each, so the Logs page stays fast. In debug mode
(`EEZEE_DEBUG=1`) the server log goes to stdout instead of `radius.log`, but
the event log is still written.

The app's own events (applies, logins, UniFi errors) live in memory (last
300) and are printed to stdout with timestamps.

## Security

- **Input validation before rendering.** See `src/validate.js`. MAC = 12 hex
  digits; IP/CIDR via Node's `net.isIP` plus a prefix range check (`/0` is
  refused); VLAN 1–4094; names have no line breaks or control characters;
  every string written to `clients.conf` is single-quoted and escaped. Secrets
  are limited to printable ASCII without spaces, `'` or `\`, so there are no
  escaping edge cases between AP UIs and FreeRADIUS.
- **Defence in depth.** The renderer re-validates everything. The tests include
  injection attempts that bypass the API.
- **Auth uses standard libraries.** Passwords are hashed with scrypt from Node's
  `crypto`. Sessions use the standard
  [`cookie-session`](https://github.com/expressjs/cookie-session) middleware:
  a signed cookie that is `HttpOnly` and `SameSite=Strict`, with
  `Secure` when `COOKIE_SECURE=true`. Failed logins are rate limited to 10 per
  15 minutes per client IP.
- **CSRF.** The cookie is `SameSite=Strict`, and every POST/PUT must be
  `application/json`. A cross-site page can't send that without a CORS
  preflight, and the app never allows one.
- **Headers.** A strict Content-Security-Policy (`'self'` only, no inline
  script or style), `nosniff`, `no-referrer` and `frame-ancestors 'none'`.
  The UI only inserts user text with `textContent`.
- **Least privilege.** The app container runs as the unprivileged `node` user.
  The data file and request files are created mode `0600`.
- **Secrets stay out of git.** `data/` and `eezee-radius.json` are git-ignored.
  In Docker the data lives in a named volume, not in the working tree.

## Known limitations (by design, for the MVP)

- MAC authentication only. A MAC address is not a secret, so a device that
  spoofs a known MAC gets that MAC's VLAN. Treat VLAN assignment as
  convenience and segmentation, not strong access control.
- Every save restarts FreeRADIUS (about 1 second). Fine for a home network,
  noticeable if you script hundreds of changes.
- No accounting, last-seen or CoA. Devices pick up VLAN changes when they reconnect.
- The first-run "create admin" form is open to anyone who reaches port 8080
  before you do. Do the setup straight after `docker compose up`.
