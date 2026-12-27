#!/usr/bin/env bash
set -euo pipefail
read -r avg _ < /proc/loadavg
cores=$(nproc)
printf 'one-minute load %s, %s cores\n' "$avg" "$cores"
LC_ALL=C awk -v avg="$avg" -v cores="$cores" 'BEGIN { exit !(avg + 0 <= cores + 0) }'
STEP_JOBS=1 bash "$STEP_FILES/judge.sh" changed
