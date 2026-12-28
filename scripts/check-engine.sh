#!/bin/sh
# Проверка движка (generator/engine, Go ≥ 1.26): формат, go vet, go test. Входит в bun run check.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo/generator/engine"
if ! command -v go >/dev/null 2>&1; then
  echo "generator/engine needs Go >= 1.26: install it from https://go.dev/dl/" >&2
  exit 1
fi
# Без тихой загрузки другого Go: старый Go называется прямо.
export GOTOOLCHAIN=local
version=$(go env GOVERSION | sed 's/^go//')
major=${version%%.*}
rest=${version#*.}
minor=${rest%%.*}
if [ "$major" -lt 1 ] || { [ "$major" -eq 1 ] && [ "$minor" -lt 26 ]; }; then
  echo "generator/engine needs Go >= 1.26, found go$version: install it from https://go.dev/dl/" >&2
  exit 1
fi
unformatted="$(gofmt -l .)"
if [ -n "$unformatted" ]; then
  echo "gofmt: run gofmt -w on these files:" >&2
  echo "$unformatted" >&2
  exit 1
fi
# Бюджет размера по модулям из BUDGET: строки Go без тестов; пакет вне BUDGET — тоже ошибка.
budget_failed=0
for dir in $(find . -path ./vendor -prune -o -name '*.go' ! -name '*_test.go' -exec dirname {} \; | sed 's|^\./||' | sort -u); do
  if ! grep -v '^#' BUDGET | awk -v d="$dir" '{for (i = 3; i <= NF; i++) if ($i == d) f = 1} END {exit !f}'; then
    echo "BUDGET: package $dir is in no module: add it to generator/engine/BUDGET" >&2
    budget_failed=1
  fi
done
while read -r module limit dirs; do
  case "$module" in '' | '#'*) continue ;; esac
  [ "$limit" = - ] && continue
  # shellcheck disable=SC2086
  lines=$(find $dirs -maxdepth 1 -name '*.go' ! -name '*_test.go' -exec cat {} + | wc -l)
  if [ "$lines" -gt "$limit" ]; then
    echo "BUDGET: module $module has $lines lines of Go, budget $limit (raise it in BUDGET on purpose)" >&2
    budget_failed=1
  fi
done < BUDGET
[ "$budget_failed" -eq 0 ] || exit 1
go vet ./...
go test ./...

# Стенды — отдельные модули Go: свой формат, vet и тесты.
for dir in stand stand/demo stand/voice stand/ws; do
  cd "$repo/$dir"
  unformatted="$(gofmt -l .)"
  if [ -n "$unformatted" ]; then
    echo "gofmt: run gofmt -w on these files of $dir:" >&2
    echo "$unformatted" >&2
    exit 1
  fi
  go vet ./...
  go test ./...
done
