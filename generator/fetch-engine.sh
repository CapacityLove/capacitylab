#!/bin/sh
# Движок Blood из выпуска CapacityLove/blood-loadgen: один статический файл, сверенный по sha256.
# fetch-engine.sh КУДА [amd64|arm64]. Новая версия: поменять VERSION и обе суммы из SHA256SUMS выпуска.
set -eu
VERSION=0.1.1
into=$1 arch=${2:-amd64}
case "$arch" in
  amd64) sum=a7e321db0ba81c3a8bed6925cb2203e908a0fdf0ef6791eb903b0c5588fde415 ;;
  arm64) sum=a99a1ba1244392ab2a962c6e26a5cdecac367155dd8acdb10e8045619cdb20e5 ;;
  *) echo "fetch-engine: no build for $arch" >&2; exit 2 ;;
esac
curl -fsSL --retry 3 -o "$into" "https://github.com/CapacityLove/blood-loadgen/releases/download/v$VERSION/loadgen-$VERSION-linux-$arch"
echo "$sum  $into" | sha256sum -c -
chmod 0755 "$into"
