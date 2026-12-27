#!/usr/bin/env bash
set -uo pipefail
runs=${1:-}; probe=${2:-}
[[ $runs =~ ^[1-9][0-9]*$ ]] && [ -n "$probe" ] || { echo "probe-at: usage: probe-at.sh <runs> <probe script> [args...]" >&2; exit 2; }
shift 2
case $probe in */*) ;; *) probe=${STEP_FILES:-.}/$probe;; esac
[ -f "$probe" ] || { echo "probe-at: no probe script at $probe" >&2; exit 2; }
missing=0 errors=0
for ((i = 1; i <= runs; i++)); do
  out=$(node "$probe" "$i" "$@" 2>&1)
  grep -aE '^(HOST|SETUP|PROBE) ' <<< "$out"
  probes=$(grep -a '^PROBE ' <<< "$out")
  if [ -z "$probes" ]; then
    missing=$((missing + 1)); tail -8 <<< "$out"
  elif grep -aqE '"step": ?"error"|(^| )error=[^ ]' <<< "$(LC_ALL=C sed -E 's/(^| )error=(none|-)( |$)/\1/g' <<< "$probes")"; then
    errors=$((errors + 1)); echo "probe-at: run $i: a case logged an error step, so it read nothing"
  fi
done
echo "probe-at: $runs runs of ${probe##*/}, $missing without a PROBE line, $errors with a case that logged an error step"
[ "$missing" -eq 0 ] && [ "$errors" -eq 0 ]
