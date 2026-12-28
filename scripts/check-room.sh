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
  for source in *.js *.mjs src/*.mjs; do node --check "$source"; done
  TEST_RELAY="$scratch/relay" node --test test/*.test.js
  npm pack --ignore-scripts --pack-destination "$scratch" --silent
  tar -tzf "$scratch"/dsh-xiaoluo-room-*.tgz >"$scratch/files"
  for file in index.js client.js legacy.js rate.js link.js session.js cordis.patch.yml runtime.js update-room.mjs src/{room,runtime,protocol,facts}.config.json src/{work-scope,facts-tool,fact-query,facts-service,task-facts,meeting-facts,intent,request-repository,write-fence,im-adapter,env,database,room-config,room-config-repository,host,owner,device,scheduler,delivery,features,job-repository,dependency-repository,approval-repository,agent,continuation,results,dependencies,console-view,access,permissions,edit-scope,mac,plugin,control,release,protocol}.mjs; do
    grep -Fxq "package/$file" "$scratch/files"
  done
)
