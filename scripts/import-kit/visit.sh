#!/bin/bash
# Адреса, Host, окружения, OAuth2, подготовка пользователя, своя строка пользователя и gRPC: программа и движок после импорта
. "$(dirname "$0")/env.sh"; P=18995; H=http://127.0.0.1:$P; N=http://shop.kit.example:$P; export K6_NO_USAGE_REPORT=true
run() { STAND=visit blood "$W/LOAD" $P "$W/b" "$@"; }
# keys ЖУРНАЛ поле… — сколько каких запросов: номер входа у каждого прогона свой, поэтому `t-3` пишется как `t-N`
keys() { bun -e 'const [file, ...names] = process.argv.slice(1); const rows = (await Bun.file(file).text()).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); const count = {}; for (const row of rows) { const key = names.map((name) => String(row[name] ?? "")).join(" ").replace(/\b([ts])-\d+/g, "$1-N"); count[key] = (count[key] ?? 0) + 1 } console.log(Object.entries(count).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, times]) => `${times}× ${key}`).join("\n"))' "$@"; }
same() { local name=$1 a b; shift; a=$(keys "$W/a" "$@"); b=$(keys "$W/b" "$@"); [ -n "$a" ] && [ "$a" = "$b" ] && echo "ok     $name: $(echo "$a" | tr '\n' ';')" || { fail "$name"; diff <(echo "$a") <(echo "$b"); tail -25 "$W/out"; grep -A3 'level: lost' "$W/LOAD/import-report.json" 2>/dev/null | head; }; }
want() { grep -q -- "$2" "$W/b" && echo "ok     $1" || { fail "$1: нет $2"; cat "$W/b"; tail -5 "$W/out"; }; }
# ONLY=curl|k6|jmeter|postman|grpc — одна часть
only() { [[ -z ${ONLY:-} || $1 =~ $ONLY ]]; }

if only curl; then
  echo "curl -4 --resolve 'shop.kit.example:$P:127.0.0.1' '$N/a?x=1'; curl -H 'Host: other.kit.example' '$H/b'" | sed 's/; /\n/' > "$W/a.sh"
  start visit $P "$W/a"; bash "$W/a.sh" > /dev/null 2>&1; stop; load "$W/a.sh" --from curl
  start visit $P "$W/b"; scripts/blood-run.sh "$W/LOAD" "$ENGINE" $(bun -e 'import {parse} from "yaml"; const d=parse(await Bun.file(process.argv[1]).text()); console.log(d.sourceDescriptions.map(s=>`--target ${s.name}=${s.url}`).join(" "))' "$W/LOAD/scenario.arazzo.yaml") --smoke > "$W/out" 2>&1; stop
  same "curl --resolve, -4, Host" url host
fi
if only k6; then need k6
  cat > "$W/s.js" <<X
import http from "k6/http"
export const options = { hosts: { "shop.kit.example": "127.0.0.1" }, dns: { ttl: "1m", select: "roundRobin", policy: "onlyIPv4" }, scenarios: { a: { executor: "per-vu-iterations", vus: 3, iterations: 4, maxDuration: "30s" } } }
let token
export default function () {
  if (!token) { const res = http.post("$N/login"); token = res.json("token") }
  http.get("$N/a", { headers: { Authorization: \`Bearer \${token}\` } })
}
X
  start visit $P "$W/a"; "$TOOLS/k6" run -q "$W/s.js" > "$W/real" 2>&1; stop; load "$W/s.js"
  start visit $P "$W/b"; scripts/blood-run.sh "$W/LOAD" "$ENGINE" --target "$N" --profile k6 > "$W/out" 2>&1; stop
  same "k6: вход один раз, hosts, dns" method url host authorization
  # без noCookiesReset k6 забывает cookie входа после первой итерации, а здесь они остаются: так и сказано в отчёте
  grep -q "cleared them after one iteration" "$W/LOAD/import-report.json" "$W/imp" && echo "ok     k6: разница cookie названа" || fail "k6: разница cookie не названа"
  sed -i 's/options = {/options = { noCookiesReset: true,/' "$W/s.js"; start visit $P "$W/a"; "$TOOLS/k6" run -q "$W/s.js" > "$W/real" 2>&1; stop; load "$W/s.js"
  start visit $P "$W/b"; scripts/blood-run.sh "$W/LOAD" "$ENGINE" --target "$N" --profile k6 > "$W/out" 2>&1; stop
  same "k6: cookie с noCookiesReset" url cookie
fi
if only jmeter; then need jmeter/bin/ApacheJMeter.jar; J=$TOOLS/jmeter
  sampler() { echo "<HTTPSamplerProxy guiclass=\"HttpTestSampleGui\" testclass=\"HTTPSamplerProxy\" testname=\"$1\"><stringProp name=\"HTTPSampler.protocol\">http</stringProp><stringProp name=\"HTTPSampler.domain\">127.0.0.1</stringProp><stringProp name=\"HTTPSampler.port\">$P</stringProp><stringProp name=\"HTTPSampler.path\">$2</stringProp><stringProp name=\"HTTPSampler.method\">GET</stringProp></HTTPSamplerProxy>"; }
  people() { echo "<collectionProp name=\"$1\"><stringProp name=\"a\">$1</stringProp></collectionProp>"; }
  cat > "$W/t.jmx" <<X
<?xml version="1.0" encoding="UTF-8"?><jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3"><hashTree><TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="t"/><hashTree>
<ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="g"><stringProp name="ThreadGroup.on_sample_error">continue</stringProp><elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController"><stringProp name="LoopController.loops">4</stringProp><boolProp name="LoopController.continue_forever">false</boolProp></elementProp><stringProp name="ThreadGroup.num_threads">3</stringProp><stringProp name="ThreadGroup.ramp_time">0</stringProp><boolProp name="ThreadGroup.scheduler">false</boolProp></ThreadGroup><hashTree>
<CookieManager guiclass="CookiePanel" testclass="CookieManager" testname="c"><collectionProp name="CookieManager.cookies"/><boolProp name="CookieManager.clearEachIteration">false</boolProp></CookieManager><hashTree/>
<UserParameters guiclass="UserParametersGui" testclass="UserParameters" testname="People"><collectionProp name="UserParameters.names"><stringProp name="n">who</stringProp></collectionProp><collectionProp name="UserParameters.thread_values">$(people anna)$(people boris)</collectionProp><boolProp name="UserParameters.per_iteration">false</boolProp></UserParameters><hashTree/>
<OnceOnlyController guiclass="OnceOnlyControllerGui" testclass="OnceOnlyController" testname="Login"/><hashTree>$(sampler login /login)<hashTree><JSONPostProcessor guiclass="JSONPostProcessorGui" testclass="JSONPostProcessor" testname="j"><stringProp name="JSONPostProcessor.referenceNames">token</stringProp><stringProp name="JSONPostProcessor.jsonPathExprs">\$.token</stringProp><stringProp name="JSONPostProcessor.match_numbers">1</stringProp></JSONPostProcessor><hashTree/></hashTree></hashTree>
$(sampler a '/a/${who}/${token}')<hashTree/></hashTree></hashTree></hashTree></jmeterTestPlan>
X
  start visit $P "$W/a"; (cd "$W" && timeout 90 java -Xmx512m -Djava.awt.headless=true -Djmeter.home="$J" -jar "$J/bin/ApacheJMeter.jar" -n -t t.jmx -l res.jtl -j jmeter.log > "$W/real" 2>&1); stop; [ -s "$W/a" ] || head -12 "$W/real"
  load "$W/t.jmx"; run --profile jmeter; same "JMeter: вход один раз, строка пользователя, cookie" method url cookie
fi
if only postman; then
  oauth() { echo '{"info":{"name":"t","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},"item":[{"name":"a","request":{"method":"GET","url":"{{base}}/oauth/a","auth":{"type":"oauth2","oauth2":[{"key":"accessTokenUrl","value":"'$H'/token"},{"key":"clientId","value":"shop"},{"key":"clientSecret","value":"kit-client-secret"},'"$1"']}}}]}' > "$W/o.json"; }
  env() { echo "{\"name\":\"$1\",\"_postman_variable_scope\":\"environment\",\"values\":[{\"key\":\"base\",\"value\":\"$2\",\"enabled\":true}]}" > "$W/$1.json"; }
  env main http://first.kit.example; env stage "$H"
  for spec in '{"key":"grant_type","value":"client_credentials"}' '{"key":"grant_type","value":"password_credentials"},{"key":"username","value":"anna"},{"key":"password","value":"kit-pass-55"},{"key":"client_authentication","value":"body"}'; do
    oauth "$spec"; load "$W/o.json" --with "$W/main.json" --with "$W/stage.json"
    start visit $P "$W/b"; (secrets "$W/env" x; scripts/blood-run.sh "$W/LOAD" "$ENGINE" --env stage --smoke --target=) > "$W/out" 2>&1; stop
    want "Postman: токен, $(grep -oE "[a-z]+_credentials" <<< "$spec"), адрес из окружения" '"url":"/oauth/a".*"status":200'
  done
fi
if only grpc; then need k6; mkdir -p "$W/protos/common"
  echo 'syntax = "proto3"; package common; message Money { int64 units = 1; }' > "$W/protos/common/money.proto"
  cat > "$W/protos/shop.proto" <<'X'
syntax = "proto3";
package shop.v1;
import "common/money.proto";
service Cart { rpc Add (AddRequest) returns (AddReply); rpc Missing (AddRequest) returns (AddReply); }
message AddRequest { string sku = 1; int32 item_count = 2; common.Money unit_price = 3; repeated string tags = 4; }
message AddReply { string cart_id = 1; }
X
  cat > "$W/g.js" <<X
import grpc from "k6/net/grpc"
import { check } from "k6"
const client = new grpc.Client()
client.load(["protos"], "shop.proto")
export const options = { scenarios: { a: { executor: "per-vu-iterations", vus: 2, iterations: 3, maxDuration: "30s" } } }
export default function () {
  if (__ITER == 0) client.connect("127.0.0.1:$((P + 1))", { plaintext: true })
  const res = client.invoke("shop.v1.Cart/Add", { sku: "a", itemCount: 2, unitPrice: { units: "7" }, tags: ["x", "y"] }, { metadata: { "x-who": "kit" }, timeout: "5s" })
  check(res, { ok: (r) => r && r.status === grpc.StatusOK, cart: (r) => r.message.cartId === "c-7" })
  client.invoke("shop.v1.Cart/Add", { sku: res.message.cartId })
  const missing = client.invoke("shop.v1.Cart/Missing", { sku: "z" })
  check(missing, { gone: (r) => r.status === grpc.StatusNotFound })
}
X
  start visit $P "$W/a"; (cd "$W" && "$TOOLS/k6" run -q g.js > "$W/real" 2>&1); stop; [ -s "$W/a" ] || head -12 "$W/real"
  load "$W/g.js"; start visit $P "$W/b"; scripts/blood-run.sh "$W/LOAD" "$ENGINE" --target "http://127.0.0.1:$((P + 1))" --profile k6 > "$W/out" 2>&1 || fail "прогон gRPC"; stop
  same "k6 gRPC" url who type message
fi
exit $bad
