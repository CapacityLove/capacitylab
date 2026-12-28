#!/bin/sh
# Builds what a release holds into dist/release: an archive for every system, SHA256SUMS and install.sh.
#   sh scripts/release.sh [linux-x64 ...]     without names: every system
# The archive has the CLI, the engine a local run starts beside it, and the licences of what is inside.
set -eu
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || set -- linux-x64 linux-x64-musl linux-arm64 linux-arm64-musl macos-x64 macos-arm64
out=dist/release
mkdir -p "$out"
bun --no-env-file scripts/third-party.ts dist/THIRD_PARTY_LICENSES
for target in "$@"; do
  case "$target" in linux-*) os=linux ;; macos-*) os=darwin ;; *) echo "no release for $target" >&2; exit 2 ;; esac
  case "$target" in *-x64*) arch=amd64 ;; *) arch=arm64 ;; esac
  dir="dist/pack-$target"
  mkdir -p "$dir"
  # The engine links no C library: one build for glibc and musl.
  (cd generator/engine && CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags="-s -w" \
    -o "../../$dir/capacitylab-engine" ./cmd/capacitylab-engine)
  bun --no-env-file cli/build-cli.mjs --binary "$target" "$PWD/$dir/capacitylab-load"
  cp LICENSE dist/THIRD_PARTY_LICENSES "$dir/"
  tar -czf "$out/capacitylab-$target.tar.gz" -C "$dir" capacitylab-load capacitylab-engine LICENSE THIRD_PARTY_LICENSES
done
cp install.sh "$out/"
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum ./*.tar.gz; else shasum -a 256 ./*.tar.gz; fi |
  sed 's| \./| |; s| \*\./|  |' > SHA256SUMS
cat SHA256SUMS
