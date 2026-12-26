#!/usr/bin/env bash
set -uo pipefail
rounds=${1:?rounds}; shift
[ $# -gt 0 ] || { echo "rep30-step: name the test files" >&2; exit 2; }
out=${STEP_OUT:-./rep30}
declare -A failed
for f in "$@"; do failed[$f]=0; done
plain() { sed 's/\x1b\[[0-9;]*m//g' "$1" > "$1.plain"; }   # the log without colour codes, beside it (<log>.plain)
bad=0
for ((i = 1; i <= rounds; i++)); do
  if [ -n "${STEP_RUNNER:-}" ] && ! bash "$STEP_RUNNER" turn "$((i - 1))"; then
    echo "rep30: FAILED: the runner's turn before round $i failed (STEP_RUNNER $STEP_RUNNER); no round runs without it"
    exit 3
  fi
  log=$out.r$i.log
  if ${REP30_VITEST:-npx vitest} run "$@" --maxWorkers="${STEP_JOBS:-4}" > "$log" 2>&1; then rm -f "$log"; echo "round $i passed"; continue; fi
  bad=$((bad + 1)); named=0
  plain "$log"
  for f in "$@"; do
    if grep -aqF -- "FAIL  $f" "$log.plain"; then failed[$f]=$((failed[$f] + 1)); named=1; fi
  done
  if [ "$named" = 0 ]; then for f in "$@"; do failed[$f]=$((failed[$f] + 1)); done; fi
  echo "round $i FAILED"; grep -aE "^ +(×|FAIL) " "$log.plain" | head -8
  rm -f "$log.plain"
done
for f in "$@"; do printf 'REP30\t%s\t%s\t%s\n' "$f" "$((rounds - failed[$f]))" "$rounds"; done
echo "rep30: $bad of $rounds round(s) failed"
[ "$bad" = 0 ]
