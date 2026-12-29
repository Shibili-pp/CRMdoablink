#!/bin/bash
# Installs a new backend version that arrives on standard input, and goes back to the old one if it does not start.
# The GitHub deploy key can run only this script.
set -euo pipefail
base="${CRMORBIT_HOME:-/opt/crmorbit}"
health="${CRMORBIT_HEALTH:-http://127.0.0.1:5000/api/v1/health}"
restart="${CRMORBIT_RESTART:-sudo /usr/bin/systemctl restart crmorbit}"
tries="${CRMORBIT_TRIES:-45}"

exec 9>"$base/release.lock"
flock -n 9 || { echo "Another update is running"; exit 1; }

next="$base/releases/$(date -u +%Y%m%d%H%M%S)-$$"
previous="$(readlink "$base/current" 2>/dev/null || true)"
mkdir "$next"
fail() { echo "$1"; rm -rf "$next"; exit 1; }
tar -xzf - -C "$next" || fail "The package could not be opened"
[ -f "$next/backend/package-lock.json" ] || fail "The package is not complete"
(cd "$next/backend" && npm ci --omit=dev --no-audit --no-fund) || fail "The packages could not be installed"

use() { ln -sfn "$1" "$base/current.new" && mv -T "$base/current.new" "$base/current"; }
healthy() {
  for _ in $(seq "$tries"); do
    sleep 1
    curl -fsS -m 5 "$health" >/dev/null 2>&1 && return 0
  done
  return 1
}

use "$next"
if $restart && healthy; then
  echo "The new version is running"
  # Keeps the last three versions.
  ls -1d "$base"/releases/*/ | sort -r | tail -n +4 | while read -r old; do
    [ "${old%/}" = "$next" ] || rm -rf "$old"
  done
  exit 0
fi

echo "The new version did not start"
if [ -n "$previous" ]; then
  use "$previous"
  if $restart && healthy; then echo "The previous version is running again"; else echo "The previous version did not start either"; fi
fi
rm -rf "$next"
exit 1
