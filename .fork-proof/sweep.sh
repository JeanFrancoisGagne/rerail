#!/usr/bin/env bash
set -uo pipefail
runs=$1 file=$2 name=$3
passed=0 failed=0 none=0
for i in $(seq 1 "$runs"); do
  if [ -n "${STEP_RUNNER:-}" ] && ! bash "$STEP_RUNNER" turn "$((i - 1))"; then
    echo "SWEEP: FAILED: the runner's turn before run $i failed (STEP_RUNNER $STEP_RUNNER)"
    exit 3
  fi
  out=$(npx vitest run --reporter=verbose "$file" -t "$name" 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
  code=$?
  tests=$(printf '%s\n' "$out" | grep -aE '^ +Tests +' | head -1 | sed -E 's/^ +//')
  if [ "$code" = 0 ] && printf '%s\n' "$tests" | grep -aqE '^Tests +1 passed'; then
    verdict=passed; passed=$((passed + 1))
  elif printf '%s\n' "$tests" | grep -aqE '^Tests +1 failed'; then
    verdict=failed; failed=$((failed + 1))
  else
    verdict=none; none=$((none + 1))
  fi
  echo "SWEEP run $i of $runs: $verdict (vitest exit $code; $tests)"
  [ "$verdict" = passed ] || printf '%s\n' "$out" | grep -aE 'AssertionError|Error:|^ +[-+] +\[|^ +[-+] +"' | head -30
done
echo "SWEEP: $passed passed, $failed failed, $none ran no case, of $runs runs of '$name' in $file"
[ "$passed" = "$runs" ]
