#!/bin/bash
# каждая команда — настоящим curl и движком после импорта, по одному эху; заголовки, тело, адрес
. "$(dirname "$0")/env.sh"; P=18941; H=http://127.0.0.1:$P; export API_TOKEN=tok-123456
cp -r "$SAMPLES/curl" "$W/src"; cd "$W/src" || exit 2
for f in *.sh; do n=${f%.sh}
  sed "s#https\?://ann:Tea-Pot-4411@shop.example.com#http://ann:Tea-Pot-4411@127.0.0.1:$P#; s#https://shop.example.com#$H#g; s#curl shop.example.com#curl 127.0.0.1:$P#" "$f" > "$W/$n.real"
  start echo $P "$W/$n.a"; timeout 10 bash "$W/$n.real" > /dev/null 2>&1; stop
  load "$f" --from curl; [ -f "$W/env" ] && sed -i "s/^API_TOKEN=$/API_TOKEN=tok-123456/" "$W/env"
  cd "$ROOT"; STAND=echo blood "$W/LOAD" $P "$W/$n.b" --smoke; bun "$KIT/wire-diff.ts" "$n" "$W/$n.a" "$W/$n.b" || bad=1; cd "$W/src"
done; exit $bad
