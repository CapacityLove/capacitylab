#!/bin/bash
# От LOAD/ до сводки на движке Blood, локально: scripts/blood-run.sh LOAD/ ./loadgen [флаги запуска]
# Сверяет списки возможностей, проверяет и компилирует сценарий под Blood, запускает и печатает сводку (без гистограмм).
# Без --target цель — свой стенд: на любой запрос 200 и JSON, в конце — счёт запросов по путям. Без расписания — --smoke.
# OUT=папка сохраняет summary.json. Код возврата — код прогона. Сам план: bun cli/cli.ts compile LOAD/ --engine blood --target …
#   scripts/blood-run.sh LOAD ../blood-loadgen/loadgen
#   scripts/blood-run.sh LOAD ../blood-loadgen/loadgen --target http://127.0.0.1:18080 --rps 50 --duration 10s
set -eu
[ $# -ge 2 ] || { sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd); load=$1; engine=$(realpath "$2"); shift 2
out=${OUT:-$(mktemp -d)}; mkdir -p "$out"; stand=
trap '[ -z "$stand" ] || kill "$stand" 2>/dev/null; [ -n "${OUT:-}" ] || rm -r "$out"' EXIT

"$engine" capabilities | bun -e '
  const own = JSON.stringify(JSON.parse(await Bun.stdin.text()).capabilities), edge = JSON.stringify(await Bun.file(process.argv[1]).json())
  if (own !== edge) { console.error(`списки возможностей разошлись:\n  движок ${own}\n  shared/blood-capabilities.json ${edge}`); process.exit(1) }
' "$root/shared/blood-capabilities.json"

# Все цели — `endpoints` (не HTTP): их адреса уже в сценарии, стенд не нужен.
grep -qs '^sourceDescriptions:' "$load"/*.yaml || set -- "$@" --target=
case " $* " in *" --target"*) ;; *)
  bun -e '
    const hits = {}
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const key = `${request.method} ${new URL(request.url).pathname}`
      hits[key] = (hits[key] ?? 0) + 1
      return Response.json({ ok: true, id: "1" })
    } })
    process.on("SIGTERM", () => { console.error("стенд получил:", JSON.stringify(hits)); process.exit(0) })
    await Bun.write(process.argv[1], String(server.port))
  ' "$out/port" & stand=$!
  for _ in $(seq 100); do [ -s "$out/port" ] && break; sleep 0.05; done
  set -- --target "http://127.0.0.1:$(cat "$out/port")" "$@" ;;
esac
[ "${*: -1}" != --target= ] || set -- "${@:1:$#-1}"
case " $* " in *" --rps"*|*" --stages"*|*" --profile"*|*" --search"*|*" --users"*|*" --duration"*|*" --smoke"*) ;; *) set -- "$@" --smoke ;; esac

bun "$root/cli/cli.ts" check "$load" --engine blood
code=0; CAPACITYLAB_ENGINE_BIN=$engine bun "$root/cli/enterprise-cli.ts" run "$load" "$@" --summary "$out/summary.json" || code=$?
[ -z "$stand" ] || { kill "$stand"; wait "$stand" || true; stand=; }
[ ! -s "$out/summary.json" ] || bun -e '
  const short = (value) => Array.isArray(value) ? value.map(short) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !/histogram|hist$/.test(key)).map(([key, item]) => [key, short(item)])) : value
  console.log(JSON.stringify(short(await Bun.file(process.argv[1]).json()), null, 1))
' "$out/summary.json"
exit $code
