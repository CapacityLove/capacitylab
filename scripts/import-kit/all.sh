#!/bin/bash
# all.sh ДВИЖОК [фильтр] — все сверки импорта; строка на сверку, код 1 при провале
[ $# -ge 1 ] || { sed -n '2s/^# //p' "$0"; exit 2; }
export ENGINE=$(realpath "$1"); here=$(cd "$(dirname "$0")" && pwd); bad=0; out=$(mktemp)
"$ENGINE" capabilities | bun -e 'const own=new Set(JSON.parse(await Bun.stdin.text()).capabilities), edge=await Bun.file(process.argv[1]).json(); const odd=[...edge.filter(id=>!own.has(id)).map(id=>`у движка нет ${id}`), ...[...own].filter(id=>!edge.includes(id)).map(id=>`в репозитории нет ${id}`)]; if(odd.length){console.error("движок другой версии:", odd.join(", ")); process.exit(1)}' "$here/../../shared/blood-capabilities.json" || exit 2
for s in curl har postman openapi k6 artillery jmeter replace links auth visit log-quick; do
  echo "$s" | grep -qE "${2:-.}" || continue
  "$here/$s.sh" > "$out" 2>&1; r=$?
  case $r in 0) echo "прошла     $s: $(grep -c '^ok' "$out") ok";; 77) echo "ПРОПУЩЕНА  $s: $(tail -1 "$out")";; *) bad=1; echo "УПАЛА ($r)  $s"; sed 's/^/    /' "$out" | cut -c1-400 | tail -40;; esac
done; rm -f "$out"; exit $bad
