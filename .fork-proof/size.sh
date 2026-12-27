#!/usr/bin/env bash
set -uo pipefail
[ ! -d .rerail ] || chmod 700 .rerail
name=$1 bytes=$2 kinds=$3
WT_FILE_BYTES=$bytes WT_SETTLE_S=120 bash "$STEP_FILES/run.sh" "$name" 0 0 0 "11000:1" "$kinds"
code=$?
rm -rf -- "$HOME/.cache/fl-fl1-$name"
echo "$name: exit $code"
exit "$code"
