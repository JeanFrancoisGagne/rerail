#!/usr/bin/env bash
set -eu
for size in 1000 100000 300000; do
  for count in 1 2; do
    node --expose-gc --max-old-space-size=6144 "$STEP_FILES/measure.mjs" "$1" "$size" "$count"
  done
done
