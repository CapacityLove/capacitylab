#!/bin/sh
# Движок Blood из выпуска CapacityLove/blood-loadgen: один файл, сверенный по sha256.
# fetch-engine.sh КУДА [amd64|arm64] [linux|darwin]. Новая версия: поменять VERSION и суммы из SHA256SUMS выпуска.
set -eu
VERSION=0.1.2
into=$1 build=${3:-linux}-${2:-amd64}
case "$build" in
  linux-amd64) sum=8913595daf87a00d28ab372edaeb0b1452276a5ddb2d61be10b20ac2253eb1a0 ;;
  linux-arm64) sum=10b1a79e72162fd1e0cb770c156c5f88d462c0e190d2a66bfe925bdfbc6decb4 ;;
  darwin-arm64) sum=b9b71f15cc015e8b74502a2a90b5089c72f7f508381e86818e9aa89d31716ce8 ;;
  *) echo "fetch-engine: no build for $build" >&2; exit 2 ;;
esac
curl -fsSL --retry 3 -o "$into" "https://github.com/CapacityLove/blood-loadgen/releases/download/v$VERSION/loadgen-$VERSION-$build"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$into"; else shasum -a 256 "$into"; fi | grep -q "^$sum " ||
  { echo "fetch-engine: the sum of $build differs" >&2; exit 1; }
chmod 0755 "$into"
