#!/usr/bin/env bash
set -eu
if [ "$1" != --run ]; then
  patch=$1; shift
  rc=0
  PROBE_BUILD=true PROBE_GENERATE=true bash "$STEP_FILES/probe-patch.sh" "$patch" bash "$0" --run "$@" || rc=$?
  bash "$STEP_FILES/verify-source.sh" HEAD
  git diff --exit-code --name-only HEAD -- test
  test ! -e test/support/late-check.probe.ts
  exit "$rc"
fi
shift
export HOLD_MS=$1
want=$2 count=$3 pattern=$4 line=$5; shift 5
raw=0
npx vitest run --maxWorkers="${STEP_JOBS:-2}" --silent=false --reporter=default --reporter=json --outputFile="$STEP_OUT.json" "$@" -t "$pattern" >"$STEP_OUT.vitest.log" 2>&1 || raw=$?
if [ "$count" = skip ]; then
  test "$raw" = 0
  python3 -I -B "$STEP_FILES/skipped.py" "$STEP_OUT.json" "$pattern"
  exit
fi
args=()
if [ "$line" != - ]; then args=(--line "$line"); fi
python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" "$pattern" "$want" "$count" "$raw" "${args[@]}" || {
  grep -aE 'FAIL |Error:|HOLD | ❯ ' "$STEP_OUT.vitest.log" | cut -c1-220
  exit 1
}
if [ "$HOLD_MS" != 0 ]; then
  markers=$(grep -acF "HOLD $HOLD_MS ms" "$STEP_OUT.vitest.log" || true)
  printf '%s cases completed a %s ms hold, expected %s\n' "$markers" "$HOLD_MS" "$count"
  test "$markers" = "$count"
fi
