#!/usr/bin/env bash
set -uo pipefail
name=${1:?name} want=${2:?failed or passed}
STEP_OUT=${STEP_OUT:-$PWD/out}; case $STEP_OUT in /*) out=$STEP_OUT ;; *) out=$PWD/$STEP_OUT ;; esac
case_name="weighs a file from the runs that ran as many of its tests as its newest run did"
npx vitest run test/scripts/unit-test-times.test.mjs -t "$case_name" --reporter=default --reporter=json --outputFile.json="$out.$name.json"
raw=$?
python3 -I -B "$STEP_FILES/vitest-judge.py" "$out.$name.json" "$case_name" "$want" 1 "$raw"
