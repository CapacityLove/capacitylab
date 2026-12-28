#!/bin/sh
# Installs or updates the CapacityLab CLI: one file, without Bun, Node or sudo.
#   curl -fsSL https://capacitylab.dev/install.sh | sh
#   curl -fsSL https://capacitylab.dev/install.sh | sh -s -- --version 1.8.2 --dir /opt/bin
# The version below is the current one; the deploy (scripts/deploy-release.sh) sets it.
set -eu
VERSION=0.38.1
# The release key (landing/site/cli-release.pub, scripts/cli-signature.ts) signs SHA256SUMS of every version.
PUBLIC_KEY=RWRWjFBJDRSLNZk8zYXHTVWR1bLMU+tUtCcZOp/B97dBfT2TxC61zBnw
BASE=https://capacitylab.dev/cli

fail() {
  echo "$1" >&2
  exit "${2:-1}"
}

fetch() {
  curl -fsSL -o "$2" "$1" || fail "Not downloaded: $1. Nothing was installed."
}

sum_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# In a function, so a download cut short runs nothing.
main() {
  version="$VERSION"
  dir="${HOME:-}/.local/bin"
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || fail "usage: install.sh [--version x.y.z] [--dir <folder>]" 2
    case "$1" in
      --version) version="$2" ;;
      --dir) dir="$2" ;;
      *) fail "usage: install.sh [--version x.y.z] [--dir <folder>]" 2 ;;
    esac
    shift 2
  done
  printf '%s\n' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || fail "--version $version: a version such as 1.8.2." 2

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) fail "No program for $(uname -s) here; for Windows see https://capacitylab.dev/docs/access.md#the-cli" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "No program for the processor $(uname -m)." ;;
  esac
  # A shell under Rosetta calls an Apple processor x86_64.
  if [ "$os" = macos ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  # The musl package puts its loader on a glibc system too: there ldd names glibc.
  libc=
  if [ "$os" = linux ] && ls /lib/ld-musl-* >/dev/null 2>&1 &&
    ! ldd --version 2>/dev/null | grep -Eqi 'glibc|gnu'; then libc=-musl; fi
  name="capacitylab-load-${version}-${os}-${arch}${libc}"

  mkdir -p "$dir"
  # Beside the target, so the last step is a rename: the installed program works until then.
  tmp="$(mktemp -d "$dir/.capacitylab-load.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  fetch "$BASE/$version/SHA256SUMS" "$tmp/SHA256SUMS"
  if command -v minisign >/dev/null 2>&1; then
    fetch "$BASE/$version/SHA256SUMS.minisig" "$tmp/SHA256SUMS.minisig"
    minisign -Vqm "$tmp/SHA256SUMS" -P "$PUBLIC_KEY" >&2 ||
      fail "The signature of capacitylab-load $version does not hold: nothing was installed. Tell support@capacitylab.dev."
    checked="signature and sum checked"
  else
    checked="sum checked; the signature was not: minisign is not installed"
  fi
  # The names in the signed list carry the version, so the list of an older version has no such file.
  wanted="$(awk -v name="$name" '$2 == name { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$wanted" ] || fail "capacitylab-load $version has no file $name. Nothing was installed."
  fetch "$BASE/$version/$name" "$tmp/capacitylab-load"
  [ "$(sum_of "$tmp/capacitylab-load")" = "$wanted" ] ||
    fail "$name is not the published file: its sum differs. Nothing was installed."
  chmod 755 "$tmp/capacitylab-load"
  if ! "$tmp/capacitylab-load" version --json >"$tmp/out" 2>&1; then
    head -3 "$tmp/out" >&2
    [ -z "$libc" ] || echo "On Alpine it needs: apk add libstdc++ libgcc" >&2
    fail "$name does not start here. Nothing was installed."
  fi
  mv -f "$tmp/capacitylab-load" "$dir/capacitylab-load"
  echo "Installed capacitylab-load $version in $dir ($checked). Next: https://capacitylab.dev/llms.txt"
  found="$(command -v capacitylab-load 2>/dev/null || true)"
  if [ -z "$found" ]; then
    echo "Add $dir to PATH to run it as capacitylab-load."
  elif [ "$found" != "$dir/capacitylab-load" ]; then
    echo "Another capacitylab-load comes first in PATH: $found. Remove it or put $dir before it."
  fi
}
main "$@"
