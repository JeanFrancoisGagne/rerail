#!/usr/bin/env bash
set -eu
corpus=(test/engine/secret-scrub.test.ts test/engine/storage/secret-scrub-shapes.test.ts)
if [ "$1" = main ] || [ "$1" = head ]; then
  npx vitest run --maxWorkers=1 "${corpus[@]}" --reporter=json --outputFile="$STEP_OUT.$1.json"
  node "$STEP_FILES/scrub.mjs" "$1" "${corpus[@]}" test/cli/scrub-cli.test.ts test/runtime/runtime/ledger-checkpoint.test.ts
  exit 0
fi
bash "$STEP_FILES/verify-source.sh" HEAD
code=0
bash "$STEP_FILES/probe-patch.sh" base.patch bash "$STEP_FILES/scrub.sh" main || code=$?
bash "$STEP_FILES/verify-source.sh" HEAD
if [ "$code" != 0 ]; then exit "$code"; fi
bash "$STEP_FILES/scrub.sh" head
