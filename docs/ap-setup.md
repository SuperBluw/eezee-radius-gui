# Connecting your access points

eezee-radius answers **RADIUS MAC authentication** requests. Your AP asks
"which VLAN should this MAC address be on?" and eezee-radius answers with
standard RFC 3580 tunnel attributes:

```
Tunnel-Type             = VLAN
Tunnel-Medium-Type      = IEEE-802
Tunnel-Private-Group-Id = "<vlan id>"
```

Most business and prosumer APs support this, usually under a name like "RADIUS
MAC authentication", "MAC-based authentication" or "dynamic VLAN".

> **Status:** the RADIUS side is tested end to end with `radclient`
> (see the README). The vendor steps below follow each vendor's documented
> settings, but they haven't been checked against real hardware for this
> release yet. If you get a real AP working (or not), please open an issue
> with the model and firmware version.

## Before you start

1. **The VLANs must already exist** on your router (with DHCP on each) and be
   tagged on the switch port the AP is plugged into. eezee-radius only tells
   the AP which VLAN tag to use. It doesn't create VLANs.
2. **Add the AP in eezee-radius** (Access Points page) with the IP address it
   sends RADIUS requests from and a shared secret. Use a subnet such as
   `192.168.1.0/24` to cover several APs with one secret.
3. **Set the RADIUS server on the AP** to the LAN IP of the machine running
   eezee-radius, port **1812**, with the same secret.
4. **Stop phones and laptops rotating their MAC** for this network. A
   private MAC that stays *fixed* is fine, but a *rotating* one makes the
   device look new and it lands on the guest VLAN. iOS 18+: "Rotate Wi-Fi
   Address" off (or Private Wi-Fi Address: Fixed/Off); macOS 15+: Private
   Wi-Fi address Fixed/Off; Android: Privacy → "Use device MAC"; Windows:
   "Random hardware addresses" off. Click any **private** tag in the app for
   the full steps.

## UniFi

Menu names move around between UniFi Network versions. These are the settings to look for:

1. **Settings → Profiles → RADIUS → Create New**
   - Auth server: the eezee-radius host IP, port `1812`, the shared secret.
   - Enable **RADIUS assigned VLAN** for wireless networks.
   - Accounting can stay off. eezee-radius doesn't use it.
2. **Settings → WiFi → (your network) → Advanced**
   - Turn on **RADIUS MAC Authentication** and pick the profile above.
   - MAC address format: any. eezee-radius normalises them all.
   - Security can stay WPA2/WPA3 Personal. MAC auth happens alongside the
     Wi-Fi password, not instead of it.
3. In eezee-radius, the AP's IP is the **UniFi AP's own IP**, not the
   controller's: each AP sends its own RADIUS requests. A subnet covering all
   your APs is the easiest option.

## OpenWrt (hostapd)

OpenWrt's `/etc/config/wireless` exposes the RADIUS server and dynamic VLAN
options. RADIUS MAC authentication itself is the hostapd option
`macaddr_acl=2`. The underlying hostapd settings are:

```
macaddr_acl=2                      # ask RADIUS about every MAC
auth_server_addr=192.168.1.5       # eezee-radius host
auth_server_port=1812
auth_server_shared_secret=<secret>
dynamic_vlan=1                     # use the VLAN from the RADIUS reply (2 = require it)
vlan_tagged_interface=eth0         # uplink that carries the VLAN tags
vlan_bridge=br-vlan                # bridges are created as br-vlan<id>
vlan_naming=1
```

In UCI terms, the `wifi-iface` section takes `auth_server`, `auth_port`,
`auth_secret`, `dynamic_vlan`, `vlan_tagged_interface`, `vlan_bridge` and
`vlan_naming`. How you set `macaddr_acl=2` depends on your OpenWrt version
(newer builds expose it through the `hostapd_options` list). Check the
[OpenWrt wireless documentation](https://openwrt.org/docs/guide-user/network/wifi/basic)
for your release.

## Docker networking: what source IP does FreeRADIUS see?

FreeRADIUS only answers clients whose **source IP** matches an access point
entry. Which IP it sees depends on how the request reaches the container:

| Where the request comes from | Source IP FreeRADIUS sees |
| --- | --- |
| An AP on your LAN, Docker on **Linux** | The AP's real IP (Docker's port forwarding keeps it) |
| The Docker host itself (`radclient … 127.0.0.1`) | `172.29.0.1`, the compose network gateway |
| Anything, with **Docker Desktop** (Windows/macOS) | Usually the gateway, e.g. `172.29.0.1`, not the real IP |

So:

- **Run eezee-radius on a Linux host** (a Raspberry Pi, NAS or small server)
  for real use.
- To find out what address FreeRADIUS sees, send a request and check its log:

  ```sh
  docker compose logs freeradius | grep "unknown client"
  # ... Ignoring request ... from unknown client 172.29.0.1 port 56888 proto udp
  ```

  Then add that IP on the Access Points page.

The compose network uses `172.29.0.0/24`. If that clashes with your LAN,
change the subnet (and the `ipv4_address`) in `docker-compose.yml`.

## Troubleshooting

**Start with the Logs page.** Open **Logs** in eezee-radius, then try to
connect a device to Wi-Fi. Within a few seconds you should see a line for it,
and each line explains what it means. What you see tells you where the problem is:

| What the Logs page shows | Meaning | Fix |
| --- | --- | --- |
| **Nothing at all** ("FreeRADIUS hasn't received any requests") | No RADIUS request reached eezee-radius. | On the AP: RADIUS server = this machine's LAN IP, port 1812, and MAC authentication turned on for the Wi-Fi network. On the host: the firewall must allow UDP 1812 in (on Windows, Docker Desktop asks for this the first time). |
| **Ignored a request from X: not a registered access point** | The request arrived, but from an address with no entry on the Access Points page. | Add an access point with that IP. If X is a Docker address (172.x.x.1, 192.168.65.x), you're on Docker Desktop, which hides the AP's real IP (see above). |
| **Wrong shared secret** | The AP's secret doesn't match. FreeRADIUS stays silent. | Copy the secret from the Access Points page into the AP again. |
| **Tried to log in with 802.1X / EAP** | The Wi-Fi network is set to WPA-Enterprise. | Set it to WPA2/WPA3 Personal with RADIUS MAC authentication. |
| **Accepted onto VLAN N**, but the device still can't get online | RADIUS worked. The problem is on the network side. | Turn on "RADIUS assigned VLAN" on the AP; tag VLAN N on the AP's switch port; make sure VLAN N has DHCP. |
| **Accepted onto the guest VLAN** for a device you registered | The device used a different MAC, usually a private/random one. | Turn off private Wi-Fi address for this network on the device. The log line shows the MAC it actually used. |

The same RADIUS logs are on the shared volume as `logs/radius.log` and
`logs/radius-events.jsonl`. `radius.log` is also shown by
`docker compose logs freeradius`. Both rotate at 5 MB.

More symptoms:

| Symptom | Check |
| --- | --- |
| AP says the RADIUS server doesn't respond | See the Logs page: usually an unregistered AP address (Docker may show a different source IP, see above) or a wrong shared secret. With a wrong secret FreeRADIUS stays silent. |
| Device always lands on the guest VLAN | The device is using a private/random MAC. Compare its current MAC with the one on the Devices page. |
| Device gets no network at all on its VLAN | The VLAN isn't tagged on the AP's switch port, or there's no DHCP on that VLAN. |
| Header shows **Not applied** | The last apply failed. The red banner shows FreeRADIUS's error. Fix it and press **Apply**. |
| VLAN change didn't take effect | Devices only pick up changes when they reconnect. Toggle Wi-Fi on the device. |

To watch requests live, restart FreeRADIUS in debug mode (`freeradius -X`),
which logs every request and reply in detail:

```sh
EEZEE_DEBUG=1 docker compose up -d freeradius
docker compose logs -f freeradius
# when done, switch back to normal logging:
docker compose up -d freeradius
```
