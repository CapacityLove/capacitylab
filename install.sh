#!/bin/sh
# Installs or updates CapacityLab: the CLI and the engine beside it, without Bun or sudo.
#   curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/CapacityLove/capacitylab/releases/latest/download/install.sh | sh -s -- --version 0.40.0 --dir /opt/bin
set -eu
# Where the releases are; a mirror inside a closed network keeps the same paths.
BASE="${CAPACITYLAB_RELEASES:-https://github.com/CapacityLove/capacitylab/releases}"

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
  version=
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
  from="$BASE/latest/download"
  if [ -n "$version" ]; then
    printf '%s\n' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || fail "--version $version: a version such as 0.40.0." 2
    from="$BASE/download/v$version"
  fi

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=macos ;;
    *) fail "No program for $(uname -s) yet: Linux and macOS only. On Windows use WSL." ;;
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
  name="capacitylab-${os}-${arch}${libc}.tar.gz"

  mkdir -p "$dir"
  # Beside the target, so the last step is a rename: the installed program works until then.
  tmp="$(mktemp -d "$dir/.capacitylab.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  fetch "$from/SHA256SUMS" "$tmp/SHA256SUMS"
  wanted="$(awk -v name="$name" '$2 == name { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$wanted" ] || fail "This release has no file $name. Nothing was installed."
  fetch "$from/$name" "$tmp/$name"
  [ "$(sum_of "$tmp/$name")" = "$wanted" ] ||
    fail "$name is not the published file: its sum differs. Nothing was installed."
  tar -xzf "$tmp/$name" -C "$tmp"
  # --json: without it the CLI asks the cloud for the latest version.
  engine="$tmp/capacitylab-engine"
  if { [ -f "$engine" ] && ! "$engine" version >"$tmp/out" 2>&1; } || ! "$tmp/capacitylab-load" version --json >"$tmp/out" 2>&1; then
    head -3 "$tmp/out" >&2
    [ -z "$libc" ] || echo "On Alpine it needs: apk add libstdc++ libgcc" >&2
    fail "The programs of $name do not start here. Nothing was installed."
  fi
  installed="$(sed -n 's/.*"version":"\([0-9.]*\)".*/\1/p' "$tmp/out")"
  # Without an engine for this system the one of an older release must not stay beside the new CLI.
  if [ -f "$engine" ]; then mv -f "$engine" "$dir/capacitylab-engine"; else rm -f "$dir/capacitylab-engine"; fi
  mv -f "$tmp/capacitylab-load" "$dir/capacitylab-load"
  if [ -f "$dir/capacitylab-engine" ]; then
    echo "Installed in $dir: capacitylab-load $installed and its engine (sum checked)."
  else
    echo "Installed in $dir: capacitylab-load $installed (sum checked). Runs go from the cloud: local runs work on Linux and on a Mac with Apple silicon."
  fi
  found="$(command -v capacitylab-load 2>/dev/null || true)"
  if [ -z "$found" ]; then
    echo "Add $dir to PATH: export PATH=\"$dir:\$PATH\""
  elif [ "$found" != "$dir/capacitylab-load" ]; then
    echo "Another capacitylab-load comes first in PATH: $found. Remove it or put $dir before it."
  fi
}
main "$@"
