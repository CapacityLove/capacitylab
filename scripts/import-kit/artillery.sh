#!/bin/bash
# настоящий Artillery (один пользователь на сценарий) против импорта и движка
. "$(dirname "$0")/env.sh"; A=artillery/node_modules/.bin/artillery; need $A; P=18977; S=$SAMPLES/artillery
export ARTILLERY_DISABLE_TELEMETRY=true ARTILLERY_DISABLE_ENSURE=true ADMIN_PASSWORD=pw-test-1
for pair in 01-shop:0:browse_and_buy 01-shop:1:cart 02-live:0:; do IFS=: read -r n i wf <<< "$pair"; [[ $n == ${1:-*} ]] || continue
  rm -rf "$W/src"; cp -r "$S" "$W/src"
  bun -e 'import {parse,stringify} from "yaml"; const [dir,name,index,port]=process.argv.slice(1); const d=parse(await Bun.file(`${dir}/${name}.yml`).text()); d.scenarios=[d.scenarios[index]]; const c=d.config; c.target=c.target.replace("https://shop.example.com",`http://127.0.0.1:${port}`).replace("wss://shop.example.com",`ws://127.0.0.1:${port}`); c.phases=[{duration:1,arrivalCount:1}]; delete c.environments; if(c.plugins) delete c.plugins.ensure; await Bun.write(`${dir}/one.yml`,stringify(d))' "$W/src" "$n" "$i" $P
  start shop $P "$W/a"; (cd "$W/src" && timeout 90 "$TOOLS/$A" run one.yml > "$W/real" 2>&1); stop; [ -s "$W/a" ] || tail -15 "$W/real"
  load "$S/$n.yml"; FILL=pw-test-1 blood "$W/LOAD" $P "$W/b" --smoke ${wf:+--workflow $wf}; compare "$n/$wf" "$W/a" "$W/b"
done; exit $bad
