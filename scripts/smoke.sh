#!/usr/bin/env bash
# usage: API=http://localhost:8080 bash scripts/smoke.sh
set -uo pipefail
B=${API:-http://localhost:8080}; FAILS=0
j() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)" 2>/dev/null; }
pass() { echo "PASS  $1"; }; fail() { echo "FAIL  $1"; FAILS=$((FAILS+1)); }
code() { curl -s -m 10 -o /dev/null -w '%{http_code}' "$@"; }
expect() { [ "$2" = "$3" ] && pass "$1" || fail "$1 (got $2, want $3)"; }
SUF=$RANDOM
post() { curl -s -m 10 -X POST "$B$1" -H 'content-type: application/json' ${3:+-H "authorization: Bearer $3"} -d "$2"; }

expect "health" "$(curl -s -m 5 $B/health | j 'd["ok"]')" "True"
A=$(post /v1/auth/signup "{\"username\":\"al$SUF\",\"email\":\"al$SUF@x.io\",\"password\":\"password123\",\"birthday\":\"2000-01-01\"}")
TA=$(echo "$A" | j 'd["token"]'); UA=$(echo "$A" | j 'd["user"]["id"]')
Bq=$(post /v1/auth/signup "{\"username\":\"bo$SUF\",\"password\":\"password123\"}")
TB=$(echo "$Bq" | j 'd["token"]'); UB=$(echo "$Bq" | j 'd["user"]["id"]')
[ -n "$TA" ] && pass "signup alice" || fail "signup alice"
DM=$(post /v1/conversations/dm "{\"user_id\":\"$UB\"}" "$TA"); CID=$(echo "$DM" | j 'd["id"]')
[ -n "$CID" ] && pass "create dm" || fail "create dm"
M=$(post /v1/conversations/$CID/messages '{"ciphertext":"{\"text\":\"hi\"}","nonce":"n","client_msg_id":"c1","device_id":"d1"}' "$TA")
[ -n "$(echo "$M" | j 'd["id"]')" ] && pass "send message" || fail "send message"
expect "list messages" "$(curl -s -m 10 $B/v1/conversations/$CID/messages -H "authorization: Bearer $TA" | j 'len(d)')" "1"
for p in moments/feed notes tasks vault presence; do expect "GET /v1/$p" "$(code $B/v1/$p -H "authorization: Bearer $TA")" "200"; done
# --- add new checks below as each task lands ---
echo; [ $FAILS -eq 0 ] && echo "ALL PASS" || { echo "$FAILS FAILED"; exit 1; }
