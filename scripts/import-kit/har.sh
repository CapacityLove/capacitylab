#!/bin/bash
# записи семи программ: импорт, check и проход по стенду магазина; статусы на проводе — как в записи
. "$(dirname "$0")/env.sh"; P=18961
for f in "$SAMPLES"/har/${1:-*}.har; do n=$(basename "$f" .har); before=$bad; bad=0
  load "$f"; blood "$W/LOAD" $P "$W/log" --smoke
  [ $bad = 0 ] && echo "ok     $n: $(grep -c . "$W/log") запросов"; [ $before = 0 ] || bad=1
done; exit $bad
