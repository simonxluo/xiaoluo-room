#!/usr/bin/env bash
# macOS / DSH Desktop. The entire program is parsed before a piped invocation starts.
install_xiaoluo_desktop() (
  set -euo pipefail
  umask 077
  [[ "$(uname -s)" = Darwin && "$(id -u)" != 0 ]] || { echo 'Run as the macOS Desktop user' >&2; exit 1; }
  node -e 'if(+process.versions.node.split(".")[0]<24) process.exit(1)' || { echo 'Node 24+ required' >&2; exit 1; }
  local tag='v2.11.2' expected='BUILD_SHA256'
  local base="https://github.com/simonxluo/xiaoluo-room/releases/download/$tag"
  local home="${DSH_HOME:-$HOME/.dsh}"
  [[ -d "$home/profiles/desktop" && ! -L "$home" && "$home" = /* ]] || { echo 'Desktop profile required' >&2; exit 1; }
  local dest="$home/xiaoluo-releases"
  [[ ! -L "$dest" ]] || exit 1
  mkdir -p "$dest"
  [[ -O "$dest" ]] || exit 1
  local stage
  stage="$(mktemp -d "$dest/$tag.XXXXXXXX")"
  cd "$stage"
  fetch_room_release() {
    curl --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 12 --max-time 90 --retry 2 "$base/$1" -o "$1"
  }
  if [[ "$expected" == BUILD_SHA256 ]]; then
    fetch_room_release SHA256SUMS
    expected="$(awk '$2=="room-desktop.tar.gz"{print $1}' SHA256SUMS)"
  fi
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || exit 1
  if [[ "${1:-}" == --archive ]]; then
    [[ "${2:-}" = /* && -f "$2" && ! -L "$2" ]] || exit 1
    cp "$2" room-desktop.tar.gz
    shift 2
  else
    fetch_room_release room-desktop.tar.gz
  fi
  printf '%s  room-desktop.tar.gz\n' "$expected" | shasum -a 256 -c -
  tar -xzf room-desktop.tar.gz
  node --input-type=module -e 'import {workerVersion} from "./plugin/src/protocol.mjs"; if ("v"+workerVersion!==process.argv[1])process.exit(1)' "$tag"
  echo "Xiaoluo Room $tag staged at $stage"
  node installer/desktop.mjs "$@"
)
install_xiaoluo_desktop "$@"
