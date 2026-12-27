#!/usr/bin/env bash
set -euo pipefail
side=${1:?side}
size=${2:-1200} files=${3:-4000}
STEP_OUT="$STEP_OUT-steady" bash "$STEP_FILES/measure.sh" "$side" steady "$size"
STEP_OUT="$STEP_OUT-switch" bash "$STEP_FILES/measure.sh" "$side" switch "$files"
