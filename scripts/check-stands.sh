#!/bin/sh
# Проверка стендов: каждый — отдельный модуль Go со своим форматом, vet и тестами.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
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
