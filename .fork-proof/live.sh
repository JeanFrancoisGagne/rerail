set -eu
mkdir -p "$HOME/.cache"
stem="${STEP_OUT:-$STEP_FILES/observed}.$1"
bash "$STEP_FILES/probe-at.sh" 1 "$STEP_FILES/merge-probe.mjs" --root "$PWD" --out "$stem"
bash "$STEP_FILES/probe-at.sh" 2 "$STEP_FILES/merge-probe.mjs" --root "$PWD" --out "$stem.fresh" --scenes merge-one
bash "$STEP_FILES/probe-at.sh" 1 "$STEP_FILES/person-switch.mjs" --root "$PWD" --out "$stem.switch"
node "$STEP_FILES/check-live.mjs" "$1" "$stem"
