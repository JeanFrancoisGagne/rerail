#!/usr/bin/env bash
set -eu
bash "$STEP_FILES/verify-source.sh" HEAD
run=(npx vitest run --maxWorkers="$STEP_JOBS" --reporter=json --outputFile="$STEP_OUT.json")
runtime=test/runtime/runtime/ledger-checkpoint.test.ts
cli=test/cli/scrub-cli.test.ts
baseline() {
  local code=0
  bash "$STEP_FILES/probe-patch.sh" base.patch "${run[@]}" "$@" -t '^(?!.*clears a session checkpoint)' || code=$?
  bash "$STEP_FILES/verify-source.sh" HEAD
  return "$code"
}
case "$1" in
  changed)
    "${run[@]}" "$runtime"
    python3 -I -B "$STEP_FILES/vitest-judge.py" "$STEP_OUT.json" '.' passed 13 0 ;;
  cli)
    "${run[@]}" "$cli"
    python3 -I -B "$STEP_FILES/cost.py" "$STEP_OUT" check-cli ;;
  cli-base) baseline "$cli" ;;
  head|main)
    mapfile -t files < <(grep -vxF "$runtime" "$STEP_FILES/importers.txt")
    test "${#files[@]}" -gt 0
    if [ "$1" = head ]; then
      "${run[@]}" test/runtime/ "${files[@]}"
    else
      baseline "${files[@]}"
    fi ;;
  *) exit 2 ;;
esac
