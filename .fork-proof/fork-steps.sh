#!/usr/bin/env bash
# Runs a steps table on a GitHub runner, as fork-ci.py's Linux proof script: the table is steps.tsv beside this file,
# the rows the Linux steps runner takes (id, limit in seconds, the ids it needs or -, command), one after another from
# the checkout's root. A row whose need did not pass is not run. Each row gets STEP_FILES (this folder), STEP_OUT (its
# own path stem in the kept folder) and STEP_JOBS; its output is kept as <id>.log. The last lines name every row's exit
# and time, so the proof's printed tail is the table's result.
# Exit 0 when every row passed, 1 when one did not, 2 when the table holds no row or names a need not above it.
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
table=$here/steps.tsv
out=${RUNNER_TEMP:?}/fork-ci/steps
mkdir -p "$out"
export STEP_FILES=$here STEP_JOBS=${STEP_JOBS:-3}
declare -A code=()
lines=() failed=0
while IFS=$'\t' read -r -u 9 id limit needs command || [ -n "${id:-}" ]; do
  id=${id%$'\r'} command=${command%$'\r'}
  [ -n "$id" ] && [ "${id:0:1}" != '#' ] || continue
  blocked=
  if [ "$needs" != - ]; then
    for need in ${needs//,/ }; do
      [ -n "${code[$need]:-}" ] || { echo "fork-steps: $id needs $need, which no row above it names"; exit 2; }
      [ "${code[$need]}" = 0 ] || blocked=$need
    done
  fi
  if [ -n "$blocked" ]; then
    code[$id]=blocked failed=1 lines+=("step $id: not run, $blocked did not pass")
    continue
  fi
  echo "== $id"
  began=$SECONDS
  STEP_OUT=$out/$id timeout --kill-after=20 "$limit" bash -c "$command" > "$out/$id.log" 2>&1 < /dev/null
  code[$id]=$?
  [ "${code[$id]}" = 0 ] || { failed=1; tail -n 15 "$out/$id.log"; }
  lines+=("step $id: exit=${code[$id]} in $((SECONDS - began)) s")
done 9< "$table"
[ "${#lines[@]}" -gt 0 ] || { echo "fork-steps: $table holds no row"; exit 2; }
printf '%s\n' "${lines[@]}"
exit "$failed"
