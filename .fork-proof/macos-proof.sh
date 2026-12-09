#!/usr/bin/env bash
# Run from the Rerail checkout with this file and linux-steps/tls-pipe-reader.mjs in their original layout.
set -euo pipefail
[[ $(uname -s) == Darwin ]] || { printf 'Run on macOS.\n' >&2; exit 2; }
[[ -x node_modules/.bin/vitest && -f src/runtime/daemon/tls-startup.ts ]] || {
  printf 'Run from the checkout at the reviewed head after npm ci.\n' >&2
  exit 2
}
proof=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$HOME/.cache"
TLS_PROOF_CACHE=$(mktemp -d "$HOME/.cache/rerail-macos-tls.XXXXXXXX")
export TLS_PROOF_CACHE TMPDIR="$TLS_PROOF_CACHE"
trap 'rmdir "$TLS_PROOF_CACHE" 2>/dev/null || rm -rf -- "$TLS_PROOF_CACHE"' EXIT
printf 'Head %s; macOS %s %s; Node %s\n' "$(git rev-parse HEAD)" "$(sw_vers -productVersion)" "$(uname -m)" "$(node --version)"
socket=0 reader=0 cases=0
node --import tsx "$proof/linux-steps/tls-pipe-reader.mjs" socket || socket=$?
node --import tsx "$proof/linux-steps/tls-pipe-reader.mjs" head || reader=$?
node_modules/.bin/vitest run test/runtime/daemon/tls-startup.test.ts -t 'pipe|FIFO' --maxWorkers=2 || cases=$?
printf 'Socket probe exit %s; FIFO reader exit %s; FIFO tests exit %s\n' "$socket" "$reader" "$cases"
(( socket == 0 && reader == 0 && cases == 0 ))
