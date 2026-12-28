#!/usr/bin/env bash
set -euo pipefail
RERAIL_OMP_EXECUTABLE=$(node scripts/host/install-omp-host.mjs)
test -x "$RERAIL_OMP_EXECUTABLE"
export RERAIL_OMP_EXECUTABLE
npm run build:test-host
mapfile -t files < "$STEP_FILES/integ.txt"
npx vitest run --maxWorkers=2 "${files[@]}" --reporter=default --reporter=json --outputFile="$STEP_OUT.json"
