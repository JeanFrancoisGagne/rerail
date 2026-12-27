#!/usr/bin/env bash
set -euo pipefail
bash "$STEP_FILES/verify-source.sh" HEAD
status=0
export PROBE_BUILD='npm run build:js && printf "built\n"'
bash "$STEP_FILES/probe-patch.sh" "$@" || status=$?
bash "$STEP_FILES/verify-source.sh" HEAD
git diff --exit-code HEAD -- test
if [[ $status == 0 ]]; then
  grep -qx built "$STEP_OUT.probe-build.log" && grep -qx built "$STEP_OUT.probe-build.log.after" || exit 3
fi
exit "$status"
