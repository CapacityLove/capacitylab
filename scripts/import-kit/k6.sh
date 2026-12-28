#!/bin/bash
# настоящий k6 против импорта и движка: один проход каждой функции, затем число итераций открытых исполнителей
. "$(dirname "$0")/env.sh"; need k6; K=$TOOLS/k6; P=18975; S=$SAMPLES/k6; export ADMIN_PASSWORD=pw-test-1 K6_NO_USAGE_REPORT=true
JSLIB='export const randomIntBetween = (min, max) => min + Math.floor(Math.random() * (max - min + 1))
export const uuidv4 = () => "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16))
const parse = (text) => { const [head, ...rows] = text.trim().split(/\r?\n/).map((line) => line.split(",")); return { data: rows.map((row) => Object.fromEntries(head.map((name, at) => [name, row[at]]))) } }
export default { parse }'
for n in ${1:-01-checkout 02-users 04-mixed 05-csv}; do
  # сети у сверки нет: вместо jslib.k6.io — свои функции с теми же именами
  rm -rf "$W/src"; cp -r "$S" "$W/src"; sed -i "s#https://shop.example.com#http://127.0.0.1:$P#g; s#https://jslib.k6.io/[^\"]*#./jslib.js#" "$W"/src/*.js; echo "$JSLIB" > "$W/src/jslib.js"; "$K" inspect --execution-requirements "$W/src/$n.js" > "$W/opt.json" 2> "$W/err" || head -3 "$W/err"
  for exec in $(bun -e 'const d=JSON.parse(await Bun.file(process.argv[1]).text()); console.log([...new Set(Object.values(d.scenarios??{}).map(s=>s.exec||"default"))].join(" ")||"default")' "$W/opt.json"); do
    # один проход одной функции: настройки подменены, код тот же
    sed "s/export const options = /const unusedOptions = /" "$W/src/$n.js" > "$W/src/one.js"; echo "export const options={scenarios:{one:{executor:'shared-iterations',vus:1,iterations:1,exec:'$exec'}}}" >> "$W/src/one.js"
    start shop $P "$W/a"; (cd "$W/src" && timeout 60 "$K" run -q one.js > "$W/real" 2>&1); stop
    load "$S/$n.js" --options "$W/opt.json"; wf=; [ "$exec" = default ] || wf="--workflow $exec"
    FILL=pw-test-1 blood "$W/LOAD" $P "$W/b" --smoke $wf; compare "$n/$exec" "$W/a" "$W/b" --any-order
  done
done
[ -n "${1:-}" ] && exit $bad
rm -f "$W/env"
while IFS='|' read -r least most spec; do
  echo "export const options={scenarios:{a:$spec}}; export default function(){}" > "$W/e.js"; echo "import http from 'k6/http'; export const options={scenarios:{a:$spec}}; export default function(){ http.get('http://127.0.0.1:$P/') }" > "$W/s.js"
  "$K" inspect "$W/s.js" > "$W/opt.json"; "$K" run -q --summary-export "$W/sum.json" "$W/e.js" > /dev/null 2>&1
  load "$W/s.js" --options "$W/opt.json"; STAND=echo blood "$W/LOAD" $P "$W/log" --profile k6
  a=$(bun -e 'console.log(JSON.parse(await Bun.file(process.argv[1]).text()).metrics.iterations.count)' "$W/sum.json"); b=$(wc -l < "$W/log"); d=$((b - a))
  [ $d -ge "$least" ] && [ $d -le "$most" ] && echo "ok     итераций: k6 $a, движок $b" || fail "итераций: k6 $a, движок $b: $spec"
done <<'LIST'
-1|1|{executor:"constant-arrival-rate",rate:90,timeUnit:"1m",duration:"10s",preAllocatedVUs:5}
-2|2|{executor:"ramping-arrival-rate",startRate:0,preAllocatedVUs:20,stages:[{duration:"5s",target:20},{duration:"5s",target:20}]}
-12|2|{executor:"ramping-arrival-rate",startRate:5,preAllocatedVUs:20,stages:[{duration:"5s",target:5},{duration:"0s",target:25},{duration:"5s",target:25}]}
LIST
# третий: скачок записан подъёмом за секунду (changed/step_became_ramp), поэтому итераций до 10 меньше
exit $bad
