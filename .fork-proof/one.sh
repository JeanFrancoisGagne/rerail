#!/usr/bin/env bash
set -uo pipefail
bash "$STEP_FILES/probe-patch.sh" "$1" npx vitest run test/runtime/runtime/ledger-checkpoint.test.ts -t 'cannot replace the checkpoint' --maxWorkers=1 --reporter=default
code=$?
[ "$code" = 1 ] && exit 0
[ "$code" = 0 ] && { echo "SURVIVED: $1"; exit 1; }
exit "$code"
