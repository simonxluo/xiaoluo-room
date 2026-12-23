#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git rev-parse HEAD > "$stage/commit.txt"
mkdir -p "$stage/installer" "$stage/plugin"
cp installer/{desktop.mjs,manager.mjs,package.json,package-lock.json} "$stage/installer/"
tar -xzf room-plugin.tar.gz -C "$stage/plugin"
for dir in installer plugin; do
  (cd "$stage/$dir" && npm ci --omit=dev --no-bin-links --ignore-scripts --no-audit --no-fund)
done
tag="v$(node -p 'require("./plugin/package.json").version')"
grep -Fq "tag='$tag'" install.sh
(cd "$stage" && node --input-type=module -e 'import "./installer/desktop.mjs"; import "./plugin/index.js"')
export COPYFILE_DISABLE=1
tar -czf room-desktop.tar.gz -C "$stage" installer plugin commit.txt
digest=$(shasum -a 256 room-desktop.tar.gz | cut -c1-64)
mkdir -p dist
sed "s/expected='BUILD_SHA256'/expected='$digest'/" install.sh > dist/install.sh
bash -n dist/install.sh
mv room-desktop.tar.gz dist/
(cd dist && shasum -a 256 room-desktop.tar.gz install.sh > SHA256SUMS)
