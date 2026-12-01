#!/bin/sh
# eezee-radius FreeRADIUS supervisor.
#
# Runs as the entrypoint of the stock freeradius/freeradius-server image.
# It starts FreeRADIUS and watches the shared volume for "apply" requests from
# the web app. For each request it:
#
#   1. copies the live config to a scratch directory and drops in the
#      generated clients.conf + authorize from the request,
#   2. runs `freeradius -XC` against the scratch copy,
#   3. only if that passes, installs the files and restarts FreeRADIUS
#      (a restart, not a HUP, because FreeRADIUS 3 does not re-read
#      clients.conf on HUP),
#   4. writes the result back to the shared volume for the app to read.
#
# If validation fails, the running server is never touched.
#
# Shared volume layout ($SHARED, default /shared):
#   requests/<id>/clients.conf   written by the app (dir renamed into place
#   requests/<id>/authorize      atomically once both files are complete)
#   results/<id>.status          "ok" or "error", written last
#   results/<id>.log             human-readable message / validator output
#   active/                      last config that passed; restored on restart
#   logs/radius.log              FreeRADIUS server log (also echoed to stdout)
#   logs/radius-events.jsonl     one JSON line per Access-Accept/-Reject/-Challenge,
#                                read by the app's Logs page

set -u

RADDB=/etc/freeradius
SHARED=${EEZEE_SHARED_DIR:-/shared}
APP_UID=${EEZEE_APP_UID:-1000}
REQUESTS=$SHARED/requests
RESULTS=$SHARED/results
ACTIVE=$SHARED/active
SCRATCH=/tmp/eezee-candidate
PREVIOUS=/tmp/eezee-previous
LOGS=$SHARED/logs
MARKER="# added by eezee-radius"
LOG_MARKER="# eezee-radius event log"
LOG_MAX_BYTES=5242880 # rotate logs at 5 MB, keeping one old copy
PID=""
TAIL_PID=""
# EEZEE_DEBUG=1 runs FreeRADIUS with -X: every request is logged in detail to
# stdout (docker compose logs). In that mode logs/radius.log isn't written, but
# the event log (and so the Logs page) still is.
if [ "${EEZEE_DEBUG:-0}" = "1" ]; then RUN_FLAGS="-X"; else RUN_FLAGS="-f -l $LOGS/radius.log"; fi

log() { echo "eezee-supervisor: $*"; }

# --- one-time setup -------------------------------------------------------

mkdir -p "$REQUESTS" "$RESULTS" "$ACTIVE" "$LOGS"
chown "$APP_UID" "$REQUESTS"
chmod 0755 "$REQUESTS" "$RESULTS"
chmod 0700 "$ACTIVE"
# FreeRADIUS drops to the freerad user, so it must own the log directory. The
# app only needs to read it.
touch "$LOGS/radius.log"
chown -R freerad:freerad "$LOGS"
chmod 0755 "$LOGS"
chmod 0644 "$LOGS"/* 2>/dev/null

# Insert `rewrite_calling_station_id` before `files` in the authorize section
# of the default site, so every vendor's MAC format becomes AA-BB-CC-DD-EE-FF.
# Only the first `files` after `authorize {` is touched (preacct has one too).
patch_site() {
    site=$RADDB/sites-enabled/default
    if grep -q "$MARKER" "$site"; then
        return 0
    fi
    awk -v marker="$MARKER" '
        BEGIN { state = 0 }
        /^authorize[ \t]*\{/ { if (state == 0) state = 1 }
        state == 1 && /^[ \t]*files[ \t]*$/ {
            print "\trewrite_calling_station_id\t" marker
            state = 2
        }
        { print }
    ' "$site" > /tmp/default.patched || return 1
    grep -q "$MARKER" /tmp/default.patched || return 1
    # Write through the existing file (sites-enabled/default is a symlink).
    cat /tmp/default.patched > "$site"
    rm -f /tmp/default.patched
}

if ! patch_site; then
    log "could not add rewrite_calling_station_id to sites-enabled/default; refusing to start"
    exit 1
fi

# Event log for the app's Logs page: a linelog module that writes one JSON
# line per Access-Accept, Access-Reject and Access-Challenge. Every value that comes from the AP or the device
# (MAC, user name, SSID, NAS name) is hex-encoded, so nothing a device sends
# can break the JSON. The rest are numbers, IPs or packet type names.
install_event_log() {
    cat > "$RADDB/mods-enabled/eezee_log" <<EOF
# Written by eezee-radius (freeradius/supervisor.sh). Do not edit.
linelog eezee_log {
	filename = $LOGS/radius-events.jsonl
	permissions = 0644
	format = "{\"t\":%l,\"type\":\"%{reply:Packet-Type}\",\"src\":\"%{Packet-Src-IP-Address}\",\"nasip\":\"%{NAS-IP-Address}\",\"cli\":\"%{hex:Calling-Station-Id}\",\"user\":\"%{hex:User-Name}\",\"called\":\"%{hex:Called-Station-Id}\",\"nas\":\"%{hex:NAS-Identifier}\",\"vlan\":\"%{hex:reply:Tunnel-Private-Group-Id}\",\"eap\":\"%{length:EAP-Message}\"}"
}
EOF
    # Call it at the start of post-auth, Post-Auth-Type REJECT and
    # Post-Auth-Type Challenge (EAP / WPA-Enterprise attempts). Each insert is
    # skipped if it's already there, so this is safe to run on every start.
    site=$RADDB/sites-enabled/default
    awk -v marker="$LOG_MARKER" '
        pending { if (index($0, marker) == 0) print indent "eezee_log\t" marker; pending = 0 }
        /^post-auth[ \t]*\{/ { print; pending = 1; indent = "\t"; next }
        /^[ \t]*Post-Auth-Type (REJECT|Challenge)[ \t]*\{/ { print; pending = 1; indent = "\t\t"; next }
        { print }
    ' "$site" > /tmp/default.patched || return 1
    [ "$(grep -c "$LOG_MARKER" /tmp/default.patched)" = "3" ] || return 1
    cat /tmp/default.patched > "$site"
    rm -f /tmp/default.patched
    # Also log one "Auth:" line per request in radius.log, for docker logs readers.
    sed -i 's/^\([[:space:]]*auth = \)no$/yes/' "$RADDB/radiusd.conf"
}

if ! install_event_log; then
    log "could not set up the event log in sites-enabled/default; refusing to start"
    exit 1
fi

# --- helpers ----------------------------------------------------------------

install_files() { # <src dir> <raddb dir>
    install -m 0640 -o root -g freerad "$1/clients.conf" "$2/clients.conf" &&
    install -m 0640 -o root -g freerad "$1/authorize" "$2/mods-config/files/authorize"
}

check_config() { # <raddb dir> <log file>
    freeradius -XC -d "$1" > "$2" 2>&1
}

# True while FreeRADIUS is running. `kill -0` alone is not enough: it also
# succeeds for a process that has died but not yet been reaped (a zombie).
is_alive() {
    [ -n "$PID" ] && [ -r "/proc/$PID/stat" ] &&
        [ "$(awk '{print $3}' "/proc/$PID/stat" 2>/dev/null)" != "Z" ]
}

start_server() {
    # shellcheck disable=SC2086
    freeradius $RUN_FLAGS &
    PID=$!
    # Give it a moment to bind its ports or die trying.
    i=0
    while [ $i -lt 10 ]; do
        sleep 0.2
        is_alive || { wait "$PID" 2>/dev/null; PID=""; return 1; }
        i=$((i + 1))
    done
    return 0
}

stop_server() {
    if [ -n "$PID" ]; then
        kill -TERM "$PID" 2>/dev/null
        wait "$PID" 2>/dev/null
        PID=""
    fi
}

write_result() { # <id> <ok|error> <message> [log file to append]
    {
        echo "$3"
        if [ -n "${4:-}" ] && [ -s "$4" ]; then
            # Show the error lines if we can find them, else the tail of the
            # output. Strip the scratch path so "clients.conf[4]: ..." reads
            # naturally.
            echo
            if grep -qiE 'error|fail|\[[0-9]+\]:' "$4"; then
                grep -iE 'error|fail|\[[0-9]+\]:' "$4" | tail -n 15
            else
                tail -n 30 "$4"
            fi | sed "s#$SCRATCH/##g"
        fi
    } > "$RESULTS/$1.log"
    echo "$2" > "$RESULTS/$1.status.tmp"
    mv "$RESULTS/$1.status.tmp" "$RESULTS/$1.status"
    chmod 0644 "$RESULTS/$1.log" "$RESULTS/$1.status"
}

prune_results() {
    # Keep the 40 most recent result files (20 requests).
    ls -1t "$RESULTS" 2>/dev/null | tail -n +41 | while read -r f; do
        rm -f "$RESULTS/$f"
    done
}

make_scratch() { # <src dir with generated files>
    rm -rf "$SCRATCH"
    cp -a "$RADDB" "$SCRATCH" && install_files "$1" "$SCRATCH"
}

apply_request() { # <id>
    id=$1
    req=$REQUESTS/$id
    checklog=/tmp/eezee-check.log
    : > "$checklog"

    if [ ! -f "$req/clients.conf" ] || [ ! -f "$req/authorize" ]; then
        write_result "$id" error "Request is missing clients.conf or authorize."
        return
    fi

    if ! make_scratch "$req"; then
        write_result "$id" error "Could not stage the new config for validation."
        return
    fi

    if ! check_config "$SCRATCH" "$checklog"; then
        log "request $id: validation failed, keeping the running config"
        write_result "$id" error "FreeRADIUS rejected the new config. The previous config is still running." "$checklog"
        return
    fi

    # Validation passed: remember the current files, install, restart.
    mkdir -p "$PREVIOUS"
    cp "$RADDB/clients.conf" "$PREVIOUS/clients.conf"
    cp "$RADDB/mods-config/files/authorize" "$PREVIOUS/authorize"
    install_files "$req" "$RADDB"

    stop_server
    if start_server; then
        install -m 0600 "$req/clients.conf" "$ACTIVE/clients.conf"
        install -m 0600 "$req/authorize" "$ACTIVE/authorize"
        log "request $id: applied and restarted"
        write_result "$id" ok "Config validated and FreeRADIUS restarted."
    else
        log "request $id: FreeRADIUS failed to start, rolling back"
        install_files "$PREVIOUS" "$RADDB"
        start_server || log "FreeRADIUS failed to start even with the previous config"
        write_result "$id" error "The config passed validation but FreeRADIUS failed to start with it, so the previous config was restored. Check: docker compose logs freeradius"
    fi
}

# Keep each log under LOG_MAX_BYTES: copy to .1, then truncate in place.
# FreeRADIUS appends, so it carries on writing at the start of the file.
rotate_logs() {
    for f in "$LOGS/radius.log" "$LOGS/radius-events.jsonl"; do
        [ -f "$f" ] || continue
        if [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt "$LOG_MAX_BYTES" ]; then
            cp "$f" "$f.1" && : > "$f"
            chmod 0644 "$f.1"
        fi
    done
}

shutdown() {
    log "stopping"
    stop_server
    [ -n "$TAIL_PID" ] && kill "$TAIL_PID" 2>/dev/null
    exit 0
}
trap shutdown TERM INT

# --- boot -------------------------------------------------------------------

# Restore the last config that passed validation, if there is one.
if [ -f "$ACTIVE/clients.conf" ] && [ -f "$ACTIVE/authorize" ]; then
    if make_scratch "$ACTIVE" && check_config "$SCRATCH" /tmp/eezee-boot.log; then
        install_files "$ACTIVE" "$RADDB"
        log "restored last applied config"
    else
        log "last applied config no longer validates; starting with stock config"
        tail -n 30 /tmp/eezee-boot.log
    fi
else
    log "no applied config yet; starting with stock config until the app applies one"
fi

# FreeRADIUS logs to a file on the shared volume (so the app can read it);
# echo that file to stdout so `docker compose logs freeradius` still works.
if [ "${EEZEE_DEBUG:-0}" != "1" ]; then
    tail -n 0 -F "$LOGS/radius.log" 2>/dev/null &
    TAIL_PID=$!
fi

if ! start_server; then
    log "FreeRADIUS failed to start"
    sleep 1   # let tail print the reason
    exit 1
fi

# Requests left over from before a restart are stale; the app has given up
# on them. Drop them.
rm -rf "$REQUESTS"/* 2>/dev/null

# --- main loop --------------------------------------------------------------

ticks=0
while :; do
    ticks=$((ticks + 1))
    if [ $((ticks % 120)) -eq 0 ]; then rotate_logs; fi   # about once a minute
    if ! is_alive; then
        log "FreeRADIUS exited unexpectedly"
        exit 1
    fi
    for req in "$REQUESTS"/*; do
        [ -d "$req" ] || continue
        id=$(basename "$req")
        case "$id" in
            *.tmp) continue ;;              # still being written by the app
            *[!A-Za-z0-9-]*) rm -rf "$req"; continue ;;  # not ours
        esac
        apply_request "$id"
        rm -rf "$req"
        prune_results
    done
    sleep 0.5 &
    wait $!   # interruptible by the TERM trap
done
