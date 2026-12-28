#!/bin/bash
# пик журнала 60 запросов/с у workflow из трёх шагов — 20 итераций/с на проводе; quick; 1 и 4 потока. BIG=1 — журнал 5 ГиБ
. "$(dirname "$0")/env.sh"; P=18983; export API_TOKEN=tok-1
printf 'curl https://shop.example.com/catalog\ncurl https://shop.example.com/orders\ncurl -d a=b https://shop.example.com/cart\n' > "$W/a.txt"; load "$W/a.txt"
python3 -I -c 'import sys
for i in range(3600): print("203.0.113.%d - - [12/Dec/2026:17:03:%02d +0000] \"%s HTTP/1.1\" 200 5 \"-\" \"Mozilla/5.0\""%(i%250,i%60,["GET /catalog","GET /orders","POST /cart"][i%3]))' > "$W/log"
cli profile-from-log "$W/log" --merge "$W/LOAD" > "$W/prof" 2>&1 || { cat "$W/prof"; fail "журнал"; }
# сервиса нет: папка сохраняется раньше обращения к нему
CAPACITYLAB_API_URL=http://localhost:9 CAPACITYLAB_KEY=cl_test_x timeout 5 bun cli/cli.ts quick https://shop.example.com/api/orders -H 'Authorization: Bearer $API_TOKEN' --json-body '{"product":42,"qty":2}' --expect-status 201 --rps 20 --duration 5s --region fra --save "$W/Q" > "$W/q" 2>&1
count() { local got; got=$(bun -e 'const c={}; for(const l of (await Bun.file(process.argv[1]).text()).trim().split("\n")){const x=JSON.parse(l), k=`${x.method} ${x.url} ${x.status}`; c[k]=(c[k]??0)+1} console.log(JSON.stringify(c))' "$W/j"); [ "$got" = "$2" ] && echo "ok     $1: $got" || fail "$1: $got вместо $2"; }
for t in 1 4; do export LOADGEN_THREADS=$t
  blood "$W/LOAD" $P "$W/j" --profile peak-1x --duration 5s; count "журнал, потоков $t" '{"GET /catalog 200":100,"GET /orders 200":100,"POST /cart 200":100}'
  blood "$W/Q" $P "$W/j" --profile quick; count "quick, потоков $t" '{"POST /api/orders 201":100}'
done
if [ -n "${BIG:-}" ]; then
  python3 -I - "$W/part" <<'PY'
import sys, random
random.seed(1); o = open(sys.argv[1], 'w'); n = i = 0
while n < 64 * 2**20:
    p = random.choice(['/catalog/%d' % random.randrange(10**7), '/search?q=%d' % i, '/u/user-%d-x/items' % random.randrange(10**6), '/cart', '/app.js'])
    l = '%d.%d.%d.%d - - [%02d/Dec/2026:%02d:%02d:%02d +0300] "GET %s HTTP/1.1" 200 512 "https://shop.example.com/" "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"\n' % (i % 223 + 1, i % 250, i % 99, i % 77, random.randrange(1, 8), random.randrange(24), i % 60, i % 60, p); o.write(l); n += len(l); i += 1
PY
  gzip -1 "$W/part"; for _ in $(seq 80); do cat "$W/part.gz"; done > "$W/big.gz"
  python3 -I - "$W/big.gz" <<'PY' || bad=1
import resource, subprocess, sys, time
t = time.time(); r = subprocess.run(['bun', 'cli/cli.ts', 'profile-from-log', sys.argv[1]], capture_output=True, text=True)
m = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss // 1024; good = r.returncode == 0 and m < 300
print('%s 5 ГиБ журнала: %.0f с, %d МиБ' % ('ok    ' if good else 'РАЗНО ', time.time() - t, m)); sys.exit(0 if good else 1)
PY
fi; exit $bad
