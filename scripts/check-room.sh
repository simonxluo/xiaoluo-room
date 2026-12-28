#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
(cd installer && npm ci --ignore-scripts --no-audit --no-fund)
(cd maintenance && npm ci --ignore-scripts --no-audit --no-fund)
for source in maintenance/*.mjs; do node --check "$source"; done
node --test maintenance/transport.test.mjs
node scripts/sync-version.mjs
bash -n install.sh
node --test test/*.test.mjs
(
  cd relay
  go vet ./...
  go test -race ./...
  go build -trimpath -o "$scratch/relay" .
)
(
  cd plugin
  npm ci --ignore-scripts --no-audit --no-fund
  for source in *.js *.mjs; do node --check "$source"; done
  find src -type f \( -name '*.mjs' -o -name '*.config.json' \) -print0 >"$scratch/runtime"
  while IFS= read -r -d '' source; do
    if [[ "$source" == *.mjs ]]; then node --check "$source"; fi
  done <"$scratch/runtime"
  TEST_RELAY="$scratch/relay" node --test test/*.test.js
  npm pack --ignore-scripts --pack-destination "$scratch" --silent
  tar -tzf "$scratch"/dsh-xiaoluo-room-*.tgz >"$scratch/files"
  printf '%s\0' index.js client.js legacy.js rate.js link.js session.js cordis.patch.yml runtime.js update-room.mjs >>"$scratch/runtime"
  while IFS= read -r -d '' file; do
    grep -Fxq "package/$file" "$scratch/files" || { echo "Missing from package: $file" >&2; exit 1; }
  done <"$scratch/runtime"
)
