# eezee-radius MVP specification

> This is the original MVP brief that the code in this repo implements. For
> how it was built, see [architecture.md](architecture.md). For the parts of
> this spec that were interpreted or extended, see
> [Implementation notes](#implementation-notes) at the end.

## The one-sentence goal
Someone at home runs `docker compose up`, opens a web page, adds their devices, and when a device joins Wi-Fi the access point puts it on the right VLAN. Unknown devices go to a guest VLAN.

## What the MVP does

1. **Admin login**: one admin account, set on first run.
2. **Access points (RADIUS clients)**: add an AP or switch by IP/subnet and shared secret.
3. **VLANs**: a list of ID + name. Exactly one is marked **Guest**.
4. **Devices**: MAC + friendly name + VLAN. Add, edit, delete.
5. **RADIUS behavior** (MAC authentication):
   - Known MAC → Accept + that device's VLAN.
   - Unknown MAC → Accept + the Guest VLAN.
   - Unknown AP or wrong secret → no response (FreeRADIUS handles this).
6. **Apply**: saving regenerates the FreeRADIUS config, validates it, and reloads. If validation fails, the old config keeps running and the error shows in the UI.

## What the MVP leaves out

- 802.1X / WPA-Enterprise username+password logins (add after the MVP).
- Accounting, "last seen", live sessions.
- CoA / instant VLAN moves (the device reconnects to pick up a change).
- Multiple admins, SQL backend, EAP-TLS, a setup wizard.

## How it works

```
Device joins Wi-Fi
  → AP sends Access-Request (UDP 1812) with Calling-Station-Id = device MAC
  → FreeRADIUS checks the AP is a known client (IP + secret)
  → looks up the MAC in the generated authorize file
  → replies Access-Accept with:
       Tunnel-Type             = VLAN
       Tunnel-Medium-Type      = IEEE-802
       Tunnel-Private-Group-Id = "<vlan id>"
  → AP puts the device on that VLAN
```

**Two containers, one shared volume:**

- `freeradius`: official `freeradius/freeradius-server:3.2` image, ports 1812/1813 UDP, reads the generated config from the volume.
- `app`: your API + web UI, port 8080, writes the config to the volume and reloads FreeRADIUS.

Your app never handles RADIUS packets itself. It only writes FreeRADIUS config.

## Data model (the whole thing)

```
Vlan     { id: number (1–4094), name: string, isGuest: boolean }   // exactly one isGuest
Client   { id, name, ipaddr: string /* IP or CIDR */, secret: string }
Device   { id, mac: string /* 12 lowercase hex */, name, vlanId: number }
Admin    { username, passwordHash }
```

Store it in one JSON file or SQLite. Either works for an MVP. The generated FreeRADIUS files are output only: always rebuild them from this data, and never read them back.

## Generated FreeRADIUS config

`clients.conf`:

```
client living_room_ap {
    ipaddr = 192.168.1.10
    secret = 'the-secret'
}
```

`mods-config/files/authorize`, with known devices first and the guest catch-all **last**:

```
DEFAULT Calling-Station-Id == "AA-BB-CC-DD-EE-FF", Auth-Type := Accept
    Tunnel-Type := VLAN,
    Tunnel-Medium-Type := IEEE-802,
    Tunnel-Private-Group-Id := "30"

DEFAULT Auth-Type := Accept
    Tunnel-Type := VLAN,
    Tunnel-Medium-Type := IEEE-802,
    Tunnel-Private-Group-Id := "99"
```

Plus one small edit in `sites-enabled/default`: call `rewrite_calling_station_id` before `files` in `authorize`, so every vendor's MAC format becomes `AA-BB-CC-DD-EE-FF`.

## Rules to bake in from day one

1. **Validate everything before it reaches a config file.** MAC = 12 hex digits, IP/CIDR via a real parser, VLAN 1–4094, names have no line breaks, and quote/escape every string. This is what stops someone injecting arbitrary config.
2. **The server is the source of truth.** The UI loads from the API and saves through it, with no `localStorage` data.
3. **Check before reload.** Run `freeradius -C`, and only reload if it passes.
4. **Never commit the data file.** Git-ignore it from the first commit.

## API (minimal)

```
POST /login, POST /logout, GET /session
GET/POST/PUT/DELETE /api/clients
GET/POST/PUT/DELETE /api/vlans        (can't delete a VLAN in use, or the guest VLAN)
GET/POST/PUT/DELETE /api/devices
POST /api/apply                       (render → freeradius -C → reload)
```

## Screens

1. **Login**
2. **Devices** (home page): table of name, MAC, VLAN, with add/edit/delete.
3. **VLANs**: list, plus a "Guest" radio button.
4. **Access Points**: list of clients and secrets, with a short "how to configure your AP" note.
5. An **Apply** button with success or error feedback, in the header or after each save.

## Done means

- `docker compose up` on a fresh machine gives a working UI and RADIUS.
- Test with `radclient` from the host:
  - registered MAC → `Tunnel-Private-Group-Id` = its VLAN
  - unknown MAC → the guest VLAN
  - request from an unregistered IP → no reply
- A real AP (UniFi with "RADIUS MAC Authentication" turned on, or OpenWrt) puts a phone on the expected VLAN.

## Suggested build order

1. Docker Compose with stock FreeRADIUS, plus hand-written `clients.conf` and `authorize`. Prove the VLAN replies with `radclient` **before writing any app code**.
2. Config renderer + validators, with tests comparing the output to expected files.
3. API + data store + apply/reload.
4. UI: Devices, then VLANs, then Access Points, then login.
5. Test against a real AP, then write the README.

## Things learned from the first attempt

- The old code wrote MACs as `AA:BB:…`, which won't match what FreeRADIUS and most APs use. Use dashes.
- The old "defaults" user was a login, not a guest VLAN. The guest VLAN has to be a catch-all MAC entry.
- The vendored session library never set its cookie, so use standard libraries for auth.
- The old `state.json` with real secrets is in git history, so change those secrets.

## Implementation notes

Where the implementation interprets or adds to the spec above:

- **Image tag.** `freeradius/freeradius-server:3.2` doesn't exist on Docker
  Hub, so compose uses `latest-3.2`, which follows the 3.2.x releases. Pin it
  (e.g. `3.2.11`) if you want fully reproducible deploys.
- **Validate and reload happen in the FreeRADIUS container.** The app image
  has no `freeradius` binary and no Docker socket. It drops the rendered files
  into the shared volume, and [`freeradius/supervisor.sh`](../freeradius/supervisor.sh)
  (the FreeRADIUS container's entrypoint) runs `freeradius -XC` against a
  scratch copy of the config, installs the files only if that passes, and
  reports back. See [architecture.md](architecture.md#the-apply-flow).
- **"Reload" is a restart.** FreeRADIUS 3 doesn't re-read `clients.conf` on
  SIGHUP, so new APs would be ignored until a restart anyway. The restart
  takes about a second, and a failed start rolls back to the previous files.
- **The `sites-enabled/default` edit** is applied by the supervisor at
  container start. It targets only the `files` line in `authorize`, because
  the stock file also has an uncommented `files` in `preacct`.
- **Client section names** are `ap_<id>`, never user text. The friendly name
  goes into a quoted `shortname`.
- **Every save applies.** Each successful create, update or delete runs the
  full render → `-XC` → restart flow and returns the result. The header
  **Apply** button re-runs it, and a status pill shows **Live** or **Not applied**.
- **Extra endpoints:** `POST /setup` (first-run admin creation, only while no
  admin exists) and `GET /api/status` (applied vs saved revision).
- **Guest VLAN rules:** the first VLAN created becomes the guest VLAN. The flag
  can be moved to another VLAN but not cleared. Until a guest VLAN exists,
  nothing is applied and the UI says why.
- **Stricter than the spec:** `/0` subnets are refused. Shared secrets must be
  8–64 printable ASCII characters with no spaces, `'` or `\`. VLAN renumbering
  moves the VLAN's devices with it.
- **Admin recovery:** `node src/cli.js reset-admin` (see the README).
- **Not done yet:** testing against a real AP (build step 5). Everything up to
  that point is verified with `radclient`: see `scripts/smoke-test.sh`.
