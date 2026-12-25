#!/usr/bin/env bash
set -uo pipefail
if [ "${1:-}" = --rounds ]; then
  shift
  want=$1 rounds=$2 name=$3 file=$4
  report="$STEP_OUT.json"
  npx vitest run --maxWorkers=1 --repeats="$((rounds - 1))" --reporter=default --reporter=json --outputFile="$report" "$file" -t "$name" > "$STEP_OUT.log" 2>&1
  code=$?
  read -r status failures <<< "$(python3 -I -B "$STEP_FILES/case-status.py" "$report" "$name")"
  read -r load _ < /proc/loadavg
  printf 'ROUND vitest exit %d, case %s, %s of %d rounds failed, load %s\n' "$code" "$status" "$failures" "$rounds" "$load"
  expected=0
  [ "$want" = failed ] && expected=$rounds
  if [ "$status" != "$want" ] || [ "$failures" != "$expected" ]; then
    grep -a -E 'Expected|Received|^\s+[-+] ' "$STEP_OUT.log" | head -30
    echo "CASE want $want in $rounds rounds: exit 1"
    exit 1
  fi
  echo "CASE want $want in $rounds rounds: exit 0"
  exit 0
fi
patch=$1
shift
if [ "$patch" = - ]; then
  bash "$0" --rounds "$@"
else
  bash "$STEP_FILES/probe-patch.sh" "$patch" bash "$0" --rounds "$@"
fi
