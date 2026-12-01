#!/usr/bin/env bash
# End-to-end check of a running eezee-radius stack (`docker compose up -d`).
#
# It uses the web API to add a temporary VLAN, access point and device, then
# sends real RADIUS requests with radclient from a throwaway container on the
# compose network and checks:
#
#   1. registered MAC         -> Access-Accept with that device's VLAN
#   2. unknown MAC            -> Access-Accept with the guest VLAN
#   3. unregistered AP IP     -> no reply
#   4. wrong shared secret    -> no reply
#
# Everything it creates is removed again afterwards. On a fresh install (no
# admin yet) it creates the admin account with the credentials you pass.
#
# Usage:
#   ADMIN_USER=admin ADMIN_PASS='your password' scripts/smoke-test.sh
#
# Needs: bash, curl, docker.

set -euo pipefail

BASE_URL=${BASE_URL:-http://localhost:8080}
ADMIN_USER=${ADMIN_USER:-admin}
ADMIN_PASS=${ADMIN_PASS:?set ADMIN_PASS to the eezee-radius admin password}
IMAGE=${RADIUS_IMAGE:-freeradius/freeradius-server:latest-3.2}
NETWORK=${RADIUS_NETWORK:-eezee-radius}
SERVER_IP=${RADIUS_SERVER_IP:-172.29.0.2}
TESTER_IP=172.29.0.250   # registered as an access point for the test
STRANGER_IP=172.29.0.251 # never registered
TEST_VLAN=4000
TEST_SECRET="smoke-$RANDOM$RANDOM-secret"
KNOWN_MAC=02:00:5e:00:53:01   # locally administered, documentation range
UNKNOWN_MAC=02:00:5e:00:53:02

JAR=$(mktemp)
FAILURES=0
DEVICE_ID="" CLIENT_ID="" VLAN_CREATED=""

pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*"; FAILURES=$((FAILURES + 1)); }

call() { # <method> <path> [json body]  -> prints response body
  local args=(-sS -b "$JAR" -c "$JAR" -X "$1" "$BASE_URL$2")
  if [ $# -ge 3 ]; then args+=(-H 'content-type: application/json' --data "$3"); fi
  curl "${args[@]}"
}

cleanup() {
  echo "Cleaning up test data..."
  [ -n "$DEVICE_ID" ] && call DELETE "/api/devices/$DEVICE_ID" >/dev/null || true
  [ -n "$CLIENT_ID" ] && call DELETE "/api/clients/$CLIENT_ID" >/dev/null || true
  [ -n "$VLAN_CREATED" ] && call DELETE "/api/vlans/$TEST_VLAN" >/dev/null || true
  rm -f "$JAR"
}
trap cleanup EXIT

radclient_from() { # <source ip> <secret> <mac>  -> radclient output, exit code preserved
  printf 'User-Name = "%s", User-Password = "%s", Calling-Station-Id = "%s"\n' "$3" "$3" "$3" |
    docker run --rm -i --network "$NETWORK" --ip "$1" "$IMAGE" \
      radclient -x -r 1 -t 3 "$SERVER_IP:1812" auth "$2" 2>&1
}

echo "== eezee-radius smoke test against $BASE_URL"

# --- log in (or create the admin on a fresh install) -------------------------
session=$(call GET /session)
creds=$(printf '{"username":"%s","password":"%s"}' "$ADMIN_USER" "$ADMIN_PASS")
if echo "$session" | grep -q '"setupRequired":true'; then
  echo "Fresh install: creating admin '$ADMIN_USER'"
  call POST /setup "$creds" | grep -q '"authenticated":true' || { echo "setup failed"; exit 1; }
else
  call POST /login "$creds" | grep -q '"authenticated":true' || { echo "login failed: check ADMIN_USER / ADMIN_PASS"; exit 1; }
fi

# --- test data ----------------------------------------------------------------
vlans=$(call GET /api/vlans)
GUEST=$(echo "$vlans" | grep -o '"id":[0-9]*,"name":"[^"]*","isGuest":true' | grep -o '^"id":[0-9]*' | cut -d: -f2 || true)
if [ -z "$GUEST" ]; then
  echo "No guest VLAN yet: creating VLAN 99 'Guests'"
  call POST /api/vlans '{"id":99,"name":"Guests","isGuest":true}' >/dev/null
  GUEST=99
fi
echo "Guest VLAN is $GUEST"

out=$(call POST /api/vlans "{\"id\":$TEST_VLAN,\"name\":\"smoke-test\"}")
echo "$out" | grep -q '"item"' || { echo "Could not create test VLAN $TEST_VLAN: $out"; exit 1; }
VLAN_CREATED=1

out=$(call POST /api/clients "{\"name\":\"smoke-test radclient\",\"ipaddr\":\"$TESTER_IP\",\"secret\":\"$TEST_SECRET\"}")
CLIENT_ID=$(echo "$out" | grep -o '"item":{"id":[0-9]*' | grep -o '[0-9]*$' || true)
[ -n "$CLIENT_ID" ] || { echo "Could not create test AP: $out"; exit 1; }

out=$(call POST /api/devices "{\"name\":\"smoke-test device\",\"mac\":\"$KNOWN_MAC\",\"vlanId\":$TEST_VLAN}")
DEVICE_ID=$(echo "$out" | grep -o '"item":{"id":[0-9]*' | grep -o '[0-9]*$' || true)
[ -n "$DEVICE_ID" ] || { echo "Could not create test device: $out"; exit 1; }

if echo "$out" | grep -q '"apply":{"ok":true'; then
  pass "apply: config validated and FreeRADIUS restarted"
else
  fail "apply did not succeed: $out"
fi

# --- RADIUS checks ------------------------------------------------------------
echo "Sending RADIUS requests from a container on the '$NETWORK' network..."

out=$(radclient_from "$TESTER_IP" "$TEST_SECRET" "$KNOWN_MAC" || true)
if echo "$out" | grep -q 'Access-Accept' && echo "$out" | grep -q "Tunnel-Private-Group-Id:0 = \"$TEST_VLAN\""; then
  pass "registered MAC $KNOWN_MAC -> VLAN $TEST_VLAN"
else
  fail "registered MAC $KNOWN_MAC should get VLAN $TEST_VLAN"; echo "$out" | sed 's/^/        /'
fi

out=$(radclient_from "$TESTER_IP" "$TEST_SECRET" "${UNKNOWN_MAC//:/-}" || true)
if echo "$out" | grep -q 'Access-Accept' && echo "$out" | grep -q "Tunnel-Private-Group-Id:0 = \"$GUEST\""; then
  pass "unknown MAC $UNKNOWN_MAC -> guest VLAN $GUEST"
else
  fail "unknown MAC $UNKNOWN_MAC should get guest VLAN $GUEST"; echo "$out" | sed 's/^/        /'
fi

out=$(radclient_from "$STRANGER_IP" "$TEST_SECRET" "$KNOWN_MAC" || true)
if echo "$out" | grep -q 'Received'; then
  fail "request from unregistered IP $STRANGER_IP should get no reply"; echo "$out" | sed 's/^/        /'
else
  pass "unregistered IP $STRANGER_IP -> no reply"
fi

out=$(radclient_from "$TESTER_IP" "wrong-secret-123" "$KNOWN_MAC" || true)
if echo "$out" | grep -q 'Received'; then
  fail "request with the wrong secret should get no reply"; echo "$out" | sed 's/^/        /'
else
  pass "wrong shared secret -> no reply"
fi

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "All checks passed."
else
  echo "$FAILURES check(s) failed."
  exit 1
fi
