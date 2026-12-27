#!/usr/bin/env bash
set -euo pipefail
bash "$STEP_FILES/source.sh" "${1:?side}"
args=()
if [[ ${GITHUB_ACTIONS:-} != true ]]; then args=(--require "$STEP_FILES/offline.cjs"); fi
RERAIL_OMP_EXECUTABLE=$(node "${args[@]}" scripts/host/install-omp-host.mjs)
export RERAIL_OMP_EXECUTABLE
test -x "$RERAIL_OMP_EXECUTABLE"
npm run build:test-host
mapfile -t tests < "$STEP_FILES/integration.txt"
test "${#tests[@]}" -gt 0
exec npx --no-install vitest run --maxWorkers="${STEP_JOBS:-1}" --reporter=json --outputFile="$STEP_OUT.json" "${tests[@]}"
