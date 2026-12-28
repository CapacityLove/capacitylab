#!/bin/bash
# newman против импорта и движка; порядок шагов одной папки у newman свой, поэтому сверяется состав
. "$(dirname "$0")/env.sh"; need newman/node_modules/.bin/newman; P=18971; S=$SAMPLES/postman
# 11 и 12 — скрипты, которых импорт не исполняет: их потери проверяет cli/test/import/postman.test.ts
for f in "$S"/${1:-[01]*}*.postman_collection.json; do n=$(basename "$f" .postman_collection.json); [[ -z ${1:-} && $n == 1[12]* ]] && continue
  rm -rf "$W/src"; cp -r "$S" "$W/src"; sed -i "s#https://shop.example.com#http://127.0.0.1:$P#g; s#\"protocol\": \"https\"#\"protocol\": \"http\"#g" "$W"/src/*.json
  # разложенный по частям хост
  bun -e 'const f=process.argv[1], d=JSON.parse(await Bun.file(f).text()); const w=(o)=>{ if(o&&typeof o=="object"){ if(Array.isArray(o.host)&&o.host.join(".")=="shop.example.com"){o.host=["127","0","0","1"];o.port=process.argv[2]} Object.values(o).forEach(w)} }; w(d); await Bun.write(f,JSON.stringify(d))' "$W/src/$n.postman_collection.json" $P
  start shop $P "$W/a"; (cd "$W/src" && timeout 30 "$TOOLS/newman/node_modules/.bin/newman" run "$n.postman_collection.json" -e staging.postman_environment.json -g globals.postman_globals.json --working-dir "$W/src" --no-insecure-file-read > "$W/real" 2>&1); stop
  load "$f" --with "$S/staging.postman_environment.json" --with "$S/globals.postman_globals.json"
  blood "$W/LOAD" $P "$W/b" --smoke; compare "$n" "$W/a" "$W/b" --any-order "$(grep -c "disabled: " "$W/LOAD/scenario.arazzo.yaml")"
done; exit $bad
