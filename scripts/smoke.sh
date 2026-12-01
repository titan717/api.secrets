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
# --- Task 6: notifications ---
N=$(post /v1/auth/signup "{\"username\":\"no$SUF\",\"password\":\"password123\"}"); TN=$(echo "$N" | j 'd["token"]'); UN=$(echo "$N" | j 'd["user"]["id"]')
expect "new user 0 unread" "$(curl -s -m 10 $B/v1/notifications/unread-count -H "authorization: Bearer $TN" | j 'd["count"]')" "0"
CDN=$(post /v1/conversations/dm "{\"user_id\":\"$UN\"}" "$TA"); CIDN=$(echo "$CDN" | j 'd["id"]')
post /v1/conversations/$CIDN/messages '{"ciphertext":"{\"text\":\"n1\"}","nonce":"n","client_msg_id":"n1","device_id":"d1"}' "$TA" > /dev/null
NOTIFS=$(curl -s -m 10 $B/v1/notifications -H "authorization: Bearer $TN")
expect "notification kind message" "$(echo "$NOTIFS" | j 'd[0]["kind"]')" "message"
NCOUNT=$(curl -s -m 10 $B/v1/notifications/unread-count -H "authorization: Bearer $TN" | j 'd["count"]')
[ "$NCOUNT" -ge 1 ] 2>/dev/null && pass "notification unread count" || fail "notification unread count"
NID=$(echo "$NOTIFS" | j 'd[0]["id"]')
expect "mark notifications read" "$(curl -s -m 10 -X POST $B/v1/notifications/read -H 'content-type: application/json' -H "authorization: Bearer $TN" -d '{}' | j 'd["ok"]')" "True"
expect "unread zero after read" "$(curl -s -m 10 $B/v1/notifications/unread-count -H "authorization: Bearer $TN" | j 'd["count"]')" "0"
expect "other user cannot delete notification" "$(code -X DELETE $B/v1/notifications/$NID -H "authorization: Bearer $TA")" "404"
expect "delete own notification" "$(code -X DELETE $B/v1/notifications/$NID -H "authorization: Bearer $TN")" "200"
WS_OUT=$TMPDIR/ws-notify.out
node scripts/ws-notify.mjs "$B" "$TN" 12 > "$WS_OUT" 2>&1 &
WSPID=$!
sleep 2
post /v1/conversations/$CIDN/messages '{"ciphertext":"{\"text\":\"n2\"}","nonce":"n","client_msg_id":"n2","device_id":"d1"}' "$TA" > /dev/null
wait $WSPID; WSRC=$?
[ $WSRC -eq 0 ] && pass "websocket notification frame" || fail "websocket notification frame ($(cat "$WS_OUT"))"
post /v1/conversations/$CIDN/messages "{\"ciphertext\":\"{\\\"text\\\":\\\"@no$SUF hi\\\"}\",\"nonce\":\"n\",\"client_msg_id\":\"n3\",\"device_id\":\"d1\"}" "$TA" > /dev/null
expect "mention notification" "$(curl -s -m 10 $B/v1/notifications -H "authorization: Bearer $TN" | j 'd[0]["kind"]')" "mention"
# --- end task 6 ---

# --- Task 5: profile ---
expect "patch status" "$(curl -s -m 10 -X PATCH $B/v1/me -H 'content-type: application/json' -H "authorization: Bearer $TA" -d '{"status":"building secrets"}' | j 'd["status"]')" "building secrets"
expect "get me status" "$(curl -s -m 10 $B/v1/me -H "authorization: Bearer $TA" | j 'd["status"]')" "building secrets"
EX=$(curl -s -m 10 -X POST $B/v1/me/export -H "authorization: Bearer $TA")
expect "export user id" "$(echo "$EX" | j 'd["user"]["id"]')" "$UA"
DH=$(curl -s -m 10 -D - -o /dev/null -X POST $B/v1/me/export -H "authorization: Bearer $TA" | tr -d '\r' | grep -i '^content-disposition:')
echo "$DH" | grep -qi 'attachment; filename="secrets-export.json"' && pass "export content-disposition" || fail "export content-disposition"
DEL=$(post /v1/auth/signup "{\"username\":\"del$SUF\",\"password\":\"password123\"}"); TD=$(echo "$DEL" | j 'd["token"]')
expect "delete wrong password 401" "$(code -X DELETE $B/v1/me -H 'content-type: application/json' -H "authorization: Bearer $TD" -d '{"password":"nope-nope"}')" "401"
expect "delete account" "$(code -X DELETE $B/v1/me -H 'content-type: application/json' -H "authorization: Bearer $TD" -d '{"password":"password123"}')" "200"
expect "deleted token rejected" "$(code $B/v1/me -H "authorization: Bearer $TD")" "401"
# --- end task 5 ---
# --- Task 7: service tokens ---
SVC=$(curl -s -m 10 -X POST $B/v1/auth/service-token -H 'content-type: application/json' -H "authorization: Bearer $TA" -d '{}' | j 'd["token"]')
[ -n "$SVC" ] && pass "service-token returns token" || fail "service-token returns token"
expect "svc GET /v1/me" "$(curl -s -m 10 $B/v1/me -H "authorization: Bearer $SVC" | j 'd["id"]')" "$UA"
expect "svc change-password 403" "$(code -X POST $B/v1/auth/change-password -H 'content-type: application/json' -H "authorization: Bearer $SVC" -d '{"current_password":"x","new_password":"y"}' )" "403"
# service-token with svc token refuses
expect "svc mints service-token 403" "$(code -X POST $B/v1/auth/service-token -H 'content-type: application/json' -H "authorization: Bearer $SVC" -d '{}')" "403"
# --- end task 7 ---


# --- Task 4: auth extras ---
expect "auth session" "$(curl -s -m 10 $B/v1/auth/session -H "authorization: Bearer $TA" | j 'd["user"]["id"]')" "$UA"
expect "duplicate email 409" "$(code -X POST $B/v1/auth/signup -H 'content-type: application/json' -d "{\"username\":\"du$SUF\",\"email\":\"al$SUF@x.io\",\"password\":\"password123\"}")" "409"
RV=$(post /v1/auth/resend-verification '{}' "$TA"); VT=$(echo "$RV" | j 'd.get("dev_token","")')
[ -n "$VT" ] && pass "resend verification dev token" || fail "resend verification dev token"
expect "verify email" "$(post /v1/auth/verify-email "{\"token\":\"$VT\"}" | j 'd["verified"]')" "True"
expect "resend already verified" "$(post /v1/auth/resend-verification '{}' "$TA" | j 'd.get("already",False)')" "True"
FP=$(post /v1/auth/forgot-password "{\"email\":\"al$SUF@x.io\"}"); RT=$(echo "$FP" | j 'd.get("dev_token","")')
[ -n "$RT" ] && pass "forgot password dev token" || fail "forgot password dev token"
expect "reset password" "$(post /v1/auth/reset-password "{\"token\":\"$RT\",\"password\":\"newpassword123\"}" | j 'd["revoked_all"]')" "True"
expect "old password rejected" "$(code -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"username\":\"al$SUF\",\"password\":\"password123\"}")" "401"
TA=$(post /v1/auth/login "{\"username\":\"al$SUF\",\"password\":\"newpassword123\"}" | j 'd["token"]')
[ -n "$TA" ] && pass "login new password" || fail "login new password"
expect "change password" "$(post /v1/auth/change-password '{"current_password":"newpassword123","new_password":"password456"}' "$TA" | j 'd["ok"]')" "True"
expect "login changed password" "$(code -X POST $B/v1/auth/login -H 'content-type: application/json' -d "{\"username\":\"al$SUF\",\"password\":\"password456\"}")" "200"
# --- end task 4 ---

echo; [ $FAILS -eq 0 ] && echo "ALL PASS" || { echo "$FAILS FAILED"; exit 1; }
