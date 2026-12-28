#!/usr/bin/env bash
set -eu
bash "$STEP_FILES/verify-source.sh" HEAD
mapfile -t files < "$STEP_FILES/importers.txt"
test "${#files[@]}" -gt 0
run=(npx vitest run --maxWorkers="${STEP_JOBS:-2}" --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json")
case "$1" in
  head) "${run[@]}" test/runtime/ test/engine/storage/ test/cli/ "${files[@]}" ;;
  main)
    mapfile -t original < <(grep -vxF test/runtime/runtime/ledger-checkpoint.test.ts "$STEP_FILES/importers.txt")
    code=0
    bash "$STEP_FILES/probe-patch.sh" base.patch "${run[@]}" "${original[@]}" -t '^(?!.*(clears a session checkpoint|lets go of a claim refused|wait for its last icacls))' || code=$?
    bash "$STEP_FILES/verify-source.sh" HEAD
    exit "$code" ;;
  *) exit 2 ;;
esac
