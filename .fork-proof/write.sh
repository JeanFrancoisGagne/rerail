#!/usr/bin/env bash
set -eu
for kind in events call; do
  node --expose-gc "$STEP_FILES/write.mjs" "$1" "$kind"
done
