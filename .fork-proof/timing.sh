#!/bin/bash
set -euo pipefail
cores=$(nproc)
while read -r load _ < /proc/loadavg; do
  printf 'Before Vitest: %s on %s cores at %s\n' "$load" "$cores" "$(date -u +%FT%TZ)"
  if (( ${load%.*} < cores || ( ${load%.*} == cores && 10#${load#*.} == 0 ) )); then break; fi
  (( SECONDS < 240 )) || exit 76
  sleep 15
done
nice -n 19 node_modules/.bin/vitest run --maxWorkers=2 --reporter=default --reporter=json --outputFile.json="$STEP_OUT.json" "$@"
