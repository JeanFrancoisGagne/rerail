#!/usr/bin/env bash
# The TLS pipe reader on macOS: the reviewer's socket probe, the head's reader against four FIFO writers, and the pipe
# cases of the unit file. Run from the Rerail checkout at the head after `npm ci`, with this file and
# linux-steps/tls-pipe-reader.mjs in this layout. A pass prints a SOCKET line with "bytes":765 (its "end" is what the
# reviewer's probe saw), READER lines with "same":true for writer-first, late-write and 2-MiB and one for no-writer
# whose error says "is a pipe with no writer" with "named":true, 5 passed unit cases, and
# "Socket probe exit 0; FIFO reader exit 0; FIFO tests exit 0", then exits 0.
set -euo pipefail
want=${PROOF_HEAD:-ec0672459247c45e32399746c65efa864723ac9d}
[[ $(uname -s) == Darwin ]] || { printf 'Run on macOS.\n' >&2; exit 2; }
[[ -x node_modules/.bin/vitest && -f src/runtime/daemon/tls-startup.ts ]] || {
  printf 'Run from the checkout at the reviewed head after npm ci.\n' >&2
  exit 2
}
# On the fork the proof files ride on one commit on top of the head, so the head may be HEAD's first parent.
# The runner's checkout holds one commit, so the parent is read from the commit's own text.
at=$(git rev-parse HEAD); under=$(git cat-file -p HEAD | sed -n 's/^parent //p' | head -1)
[[ $at == "$want" || $under == "$want" ]] || { printf 'The checkout is at %s (on %s), not %s.\n' "$at" "$under" "$want" >&2; exit 2; }
proof=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$HOME/.cache"
TLS_PROOF_CACHE=$(mktemp -d "$HOME/.cache/rerail-macos-tls.XXXXXXXX")
export TLS_PROOF_CACHE TMPDIR="$TLS_PROOF_CACHE"
trap 'rm -rf -- "$TLS_PROOF_CACHE"' EXIT
printf 'Head %s; macOS %s %s; Node %s\n' "$(git rev-parse HEAD)" "$(sw_vers -productVersion)" "$(uname -m)" "$(node --version)"
socket=0 reader=0 cases=0
node --import tsx "$proof/linux-steps/tls-pipe-reader.mjs" socket || socket=$?
node --import tsx "$proof/linux-steps/tls-pipe-reader.mjs" head || reader=$?
node_modules/.bin/vitest run test/runtime/daemon/tls-startup.test.ts -t 'pipe|FIFO' --maxWorkers=2 || cases=$?
printf 'Socket probe exit %s; FIFO reader exit %s; FIFO tests exit %s\n' "$socket" "$reader" "$cases"
(( socket == 0 && reader == 0 && cases == 0 ))
