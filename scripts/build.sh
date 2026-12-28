#!/bin/sh
# Builds the CLI of this computer into dist/ and puts the released engine a local run starts beside it.
# Needs Bun 1.4.
set -eu
cd "$(dirname "$0")/.."
case "$(uname -s)" in Darwin) os=macos ;; Linux) os=linux ;; *) echo "build.sh knows Linux and macOS" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "no build for $(uname -m)" >&2; exit 1 ;; esac
# As install.sh: the musl package puts its loader on a glibc system too, and there ldd names glibc.
libc=
if [ "$os" = linux ] && ls /lib/ld-musl-* >/dev/null 2>&1 &&
  ! ldd --version 2>/dev/null | grep -Eqi 'glibc|gnu'; then libc=-musl; fi
mkdir -p dist
[ "$os-$arch" = macos-x64 ] || sh generator/fetch-engine.sh dist/capacitylab-engine "$([ "$arch" = x64 ] && echo amd64 || echo arm64)" \
  "$([ "$os" = macos ] && echo darwin || echo linux)"
bun --no-env-file cli/build-cli.mjs --binary "$os-$arch$libc" "$PWD/dist/capacitylab-load"
ls dist/capacitylab-*
