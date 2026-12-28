#!/usr/bin/env bash
set -eu
bash "$STEP_FILES/verify-source.sh" HEAD
code=0
bash "$STEP_FILES/probe-patch.sh" "$1" npx vitest run --maxWorkers=1 test/runtime/engine-service/engine-service-runtimes.test.ts -t 'leaves the owner.s scans queued' --reporter=verbose --reporter=json --outputFile.json="$STEP_OUT.json" || code=$?
bash "$STEP_FILES/verify-source.sh" HEAD
exit "$code"
