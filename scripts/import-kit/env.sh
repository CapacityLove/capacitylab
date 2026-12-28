# Общее для сверок: пути, стенд, счёт провалов. Подключается через `. "$(dirname "$0")/env.sh"`
KIT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); ROOT=$(cd "$KIT/../.." && pwd); SAMPLES=$ROOT/cli/test/import/samples
ENGINE=$(realpath "${ENGINE:?ENGINE — путь к loadgen}"); TOOLS=${TOOLS:-$HOME/.cache/import-kit}
W=$(mktemp -d); stand=; bad=0; cd "$ROOT" || exit 2
stop() { [ -z "$stand" ] || { kill "$stand" 2>/dev/null; wait "$stand" 2>/dev/null; stand=; }; }
finish() { r=$?; stop; if [ -n "${KEEP:-}" ]; then echo "файлы: $W"; else rm -rf "$W"; fi; exit $r; }
trap finish EXIT
cli() { bun "$ROOT/cli/cli.ts" "$@"; }
# start shop|echo ПОРТ ЖУРНАЛ [ответы.json]
start() { local kind=$1; shift; node "$KIT/$kind.mjs" "$@" & stand=$!; for _ in $(seq 300); do (exec 3<> "/dev/tcp/127.0.0.1/$1") 2>/dev/null && return; sleep .1; done; echo "стенд не встал"; exit 2; }
need() { [ -e "$TOOLS/$1" ] || { echo "нет $TOOLS/$1: scripts/import-kit/tools.sh"; exit 77; }; }
fail() { echo "ПРОВАЛ $*"; bad=1; }
# все источники папки — на один адрес
targets() { bun -e 'import {parse} from "yaml"; const d=parse(await Bun.file(process.argv[1]+"/scenario.arazzo.yaml").text()); console.log(d.sourceDescriptions.map(s=>`--target ${s.name}=${process.argv[2]}`).join(" "))' "$1" "$2"; }
# секреты импорта в среду; пустым — подставное значение
secrets() { [ -f "$1" ] || return 0; set -a; . "$1"; set +a; for s in $(grep -oE '^[A-Z_0-9]+=$' "$1"); do export "$s$2"; done; }
# blood ПАПКА ПОРТ ЖУРНАЛ [флаги] — прогон по стенду магазина; вывод в $W/out
blood() { local load=$1 port=$2 log=$3 r; shift 3; start "${STAND:-shop}" "$port" "$log"; (secrets "$W/env" "${FILL:-x}"; scripts/blood-run.sh "$load" "$ENGINE" $(targets "$load" "http://127.0.0.1:$port") "$@") > "$W/out" 2>&1; r=$?; stop; [ $r = 0 ] || { tail -5 "$W/out"; fail "прогон: код $r"; }; }
# load ИСХОДНИК [флаги] — импорт в $W/LOAD, секреты в $W/env, check
load() { rm -rf "$W/LOAD" "$W/env"; cli import "$@" --out "$W/LOAD" --secrets-out "$W/env" > "$W/imp" 2>&1 || { cat "$W/imp"; fail "импорт"; }; [ -z "${V:-}" ] || cat "$W/imp"; cli check "$W/LOAD" --engine blood > "$W/check" 2>&1 || { cat "$W/check"; fail "check"; }; }
compare() { bun "$KIT/compare.ts" "$@" || bad=1; }
