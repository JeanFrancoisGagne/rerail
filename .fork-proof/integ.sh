set -eu
RERAIL_OMP_EXECUTABLE=$(node scripts/host/install-omp-host.mjs)
export RERAIL_OMP_EXECUTABLE
test -x "$RERAIL_OMP_EXECUTABLE"
mapfile -t tests < "$STEP_FILES/integration.txt"
test "${#tests[@]}" -gt 0
exec node node_modules/vitest/vitest.mjs run --maxWorkers="${STEP_JOBS:-2}" "${tests[@]}"
