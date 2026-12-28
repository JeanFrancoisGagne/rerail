#!/usr/bin/env bash
set -u
TREE=$PWD HERE=$(cd "$(dirname "$0")" && pwd) BYTES=${1:-12000000000}
mkdir -p "$HOME/.cache"
W=$(mktemp -d "$HOME/.cache/first-start.XXXX")
H=$W/home R=$W/repo
trap '(HOME=$H node "$TREE/dist/cli/cli.js" daemon stop > /dev/null 2>&1); rm -rf "$W"' EXIT
mkdir -p "$H" "$R/pkg"
unset RERAIL_HOME CLAUDE_PROJECT_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME
export HOME=$H RERAIL_UPDATE_CHECK=0 BROWSER=none GIT_CONFIG_NOSYSTEM=1 RERAIL_CONTENT_STORE_PATH=$H/store/content.sqlite
git config --global user.name person; git config --global user.email person@example.invalid
printf 'def f(x):\n    return x\n' > "$R/pkg/m.py"
git -C "$R" init -q -b main && git -C "$R" add -A && git -C "$R" commit -qm init
node "$HERE/first-start.mjs" "$TREE" "$R" "$BYTES" || exit 1
ms() { date +%s%3N; }
hook() {
  local t0 out
  t0=$(ms)
  out=$(cd "$R" && printf '%s' "$1" | CLAUDE_PROJECT_DIR=$R node "$TREE/dist/hosts/claude/claude-hook.js" 2>&1)
  echo "$(printf '%s' "$1" | grep -o '"hook_event_name":"[A-Za-z]*"' | cut -d'"' -f4) at=$((t0 - T0)) ms=$(( $(ms) - t0 )) answer=$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-160)"
}
S='"session_id":"00000000-0000-4000-8000-000000000001","cwd":"'$R'","transcript_path":"'$W'/t.jsonl","permission_mode":"default"'
T0=$(ms)
hook '{"hook_event_name":"SessionStart",'"$S"',"source":"startup"}' &
until [ -s "$H/.rerail/daemon.json" ]; do sleep 0.1; done
hook '{"hook_event_name":"UserPromptSubmit",'"$S"',"prompt_id":"p1","prompt":"Please list the package"}'
wait
grep -E 'listening at|event loop was blocked|took [0-9]+ ms in the daemon' "$H/.rerail/daemon.log" | cut -c1-220
cut -c1-200 "$H/.rerail/hook-failures.jsonl" 2>/dev/null
find "$H/.rerail/backups" -name rerail.sqlite -printf 'backup %s bytes: ~/.rerail/backups/%P\n' 2>/dev/null
echo "rerail.sqlite $(stat -c %s "$H/.rerail/rerail.sqlite") bytes; rules.json $([ -e "$H/.rerail/rules.json" ] && echo now there || echo absent)"
