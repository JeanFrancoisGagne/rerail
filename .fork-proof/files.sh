#!/usr/bin/env bash
set -euo pipefail
side=${1:?side}
bash "$STEP_FILES/source.sh" "$side"
mapfile -t cases < "$STEP_FILES/importers.txt"
[[ ${#cases[@]} -gt 0 ]]
exec npx --no-install vitest run --maxWorkers="${STEP_JOBS:-1}" --reporter=json --outputFile="$STEP_OUT.json" "${cases[@]}"
