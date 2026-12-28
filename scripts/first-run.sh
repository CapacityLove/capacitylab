#!/bin/sh
# What a new person does, with the archives of dist/release: install, make a scenario, run it, open the report.
#   sh scripts/first-run.sh [folder of the release]
set -eu
release="$(cd "${1:-dist/release}" && pwd)"
work="$(mktemp -d)"
trap 'kill "$echo_pid" 2>/dev/null || true; rm -rf "$work"' EXIT
echo_pid=
mkdir -p "$work/releases/latest" "$work/home"
cp -R "$release" "$work/releases/latest/download"
cd "$work"
export HOME="$work/home" CAPACITYLAB_RELEASES="file://$work/releases"
unset CAPACITYLAB_KEY CAPACITYLAB_ENGINE_BIN || true
sh "$release/install.sh"
export PATH="$HOME/.local/bin:$PATH"
capacitylab-load echo --port 8099 >/dev/null 2>&1 &
echo_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do curl -fs http://127.0.0.1:8099/ >/dev/null && break; sleep 1; done
capacitylab-load init LOAD >/dev/null
if [ "$(uname -sm)" = "Darwin x86_64" ]; then
  # No engine for an Intel Mac: a local run must say so and name the cloud.
  if capacitylab-load local run LOAD --target http://127.0.0.1:8099 --rps 20 --duration 10s >out 2>&1; then exit 1; fi
  cat out
  grep -q "capacitylab-load login" out
  echo "first run: ok, local runs are refused in plain words"
  exit 0
fi
capacitylab-load local run LOAD --target http://127.0.0.1:8099 --rps 20 --duration 10s --report report.html >out 2>&1 || true
cat out
# A busy shared machine may miss the exact pace, and the program then says NOT DELIVERED instead of PASS: both are honest
# here. Every request must have been sent and answered.
grep -Eq "^Verdict: (PASS|NOT DELIVERED)$" out
grep -q "^Done: 200 reqs.* errors=0.00%" out
grep -q "<html" report.html
echo "first run: ok"
