#!/bin/bash
# Вход digest (curl, k6), токен JWT (Postman) и число итераций (k6): дверь впускает и программу, и движок после импорта
. "$(dirname "$0")/env.sh"; need k6; P=18993; H=http://127.0.0.1:$P; export K6_NO_USAGE_REPORT=true
passed() { grep -c '"status":200' "$1"; }; refused() { grep -c '"status":401,"called":false' "$1"; }
# same ИМЯ — программа и движок прошли одинаковое число раз, отказов по неверному ответу нет
same() { local a b; a=$(passed "$W/a"); b=$(passed "$W/b"); [ "$a" -gt 0 ] && [ "$a" = "$b" ] && [ "$(refused "$W/b")" = 0 ] && echo "ok     $1: впущено $a и $b" || { fail "$1: программа $a, движок $b"; cat "$W/b"; }; }
door() { STAND=door blood "$W/LOAD" $P "$W/b" "$@"; }
echo "curl --digest -u 'admin:door-pass-7' '$H/a?x=1'" > "$W/a.sh"; start door $P "$W/a"; bash "$W/a.sh" > /dev/null 2>&1; stop
load "$W/a.sh" --from curl; door --smoke; same "digest curl"
cat > "$W/d.js" <<X
import http from "k6/http"
export default function () { http.get("http://admin:door-pass-7@127.0.0.1:$P/a", { auth: "digest" }); http.post("http://admin:door-pass-7@127.0.0.1:$P/b", "x=1", { auth: "digest", headers: { "content-type": "application/x-www-form-urlencoded" } }) }
X
start door $P "$W/a"; "$TOOLS/k6" run -q "$W/d.js" > "$W/real" 2>&1; stop; load "$W/d.js"; door --smoke; same "digest k6"
echo '{"info":{"name":"t","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},"item":[{"name":"a","request":{"method":"GET","url":"'$H'/jwt","auth":{"type":"jwt","jwt":[{"key":"algorithm","value":"HS256"},{"key":"secret","value":"k3y-of-forty-characters-for-hs256-abcdef"},{"key":"payload","value":"{\"sub\":\"u-1\",\"iat\":1700000000,\"exp\":1700000600}"}]}}}]}' > "$W/j.json"
load "$W/j.json"; door --smoke; [ "$(passed "$W/b")" = 1 ] && echo "ok     jwt postman: дверь приняла подпись и срок" || { fail "jwt"; cat "$W/b"; }
for spec in "{executor:'shared-iterations',vus:3,iterations:20}" "{executor:'per-vu-iterations',vus:3,iterations:4,maxDuration:'30s'}"; do
  echo "import http from 'k6/http'; export const options={scenarios:{a:$spec}}; export default function(){ http.get('$H/') }" > "$W/s.js"
  start echo $P "$W/a"; "$TOOLS/k6" run -q "$W/s.js" > "$W/real" 2>&1; stop
  load "$W/s.js"; STAND=echo blood "$W/LOAD" $P "$W/b" --profile k6; a=$(wc -l < "$W/a"); b=$(wc -l < "$W/b")
  [ "$a" = "$b" ] && echo "ok     итерации: $a и $b" || fail "итерации $spec: программа $a, движок $b"
done
exit $bad
