#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! command -v go >/dev/null 2>&1; then
  echo "Go >= 1.26 is required" >&2
  exit 1
fi
CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o ws-stand .