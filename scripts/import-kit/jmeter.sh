#!/bin/bash
# настоящий JMeter (один поток, один проход) против импорта и движка
. "$(dirname "$0")/env.sh"; need jmeter/bin/ApacheJMeter.jar; J=$TOOLS/jmeter; P=18979; S=$SAMPLES/jmeter
for n in ${1:-01-shop 06-scope}; do
  rm -rf "$W/src"; cp -r "$S" "$W/src"
  python3 -I - "$W/src/$n.jmx" $P <<'PY'
import sys, re
path, port = sys.argv[1:3]; s = open(path).read().replace('shop.example.com', '127.0.0.1').replace('>https<', '>http<')
s = re.sub(r'(<stringProp name="HTTPSampler.domain">)', rf'<stringProp name="HTTPSampler.port">{port}</stringProp>\1', s)
for name, was, now in [('ThreadGroup.num_threads', r'\d+', '1'), ('ThreadGroup.ramp_time', r'\d+', '0'), ('ThreadGroup.scheduler', 'true', 'false'), ('LoopController.loops', '-1', '1')]:
    s = re.sub(rf'({name}">){was}', rf'\g<1>{now}', s)
open(path, 'w').write(s)
PY
  start shop $P "$W/a"; (cd "$W/src" && timeout 90 java -Xmx512m -Djava.awt.headless=true -Djmeter.home="$J" -jar "$J/bin/ApacheJMeter.jar" -n -t "$n.jmx" -l "$W/res.jtl" -j "$W/jmeter.log" > "$W/real" 2>&1); stop; [ -s "$W/a" ] || tail -5 "$W/real"
  load "$S/$n.jmx"; blood "$W/LOAD" $P "$W/b" --smoke; compare "$n" "$W/a" "$W/b"
done; exit $bad
