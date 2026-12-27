#!/usr/bin/env bash
set -euo pipefail
name=${1:?case} expected=${2:?verdict}
file=test/daemon/idle-memory.test.ts
if [[ $# = 3 ]]; then
  bash "$STEP_FILES/source.sh" "$3"
  file=test/cli/daemon/daemon-entry.test.ts
fi
report=${STEP_OUT:?}.json
raw=0
npx --no-install vitest run --maxWorkers=1 "$file" -t "$name" --reporter=json --outputFile="$report" || raw=$?
printf 'Vitest exit %s\n' "$raw"
evidence=()
if [[ $name = 'tolerates a refusal' && $expected = failed ]]; then evidence=(--message 'unsupported option'); fi
if [[ ${3:-} = base ]]; then evidence=(--line "$file:22"); fi
python3 -I -B "$STEP_FILES/vitest-judge.py" "$report" "$name" "$expected" 1 "$raw" "${evidence[@]}"
