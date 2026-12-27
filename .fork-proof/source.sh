#!/usr/bin/env bash
set -euo pipefail
read -r base base_src head head_src native < "$STEP_FILES/trees.txt"
[[ $(git rev-parse HEAD:native) = "$native" ]]
case ${1:?side} in
  head) ref=$head; src=$head_src; bash "$STEP_FILES/verify-source.sh" HEAD ;;
  base) ref=$base; src=$base_src
    if git cat-file -e "$base^{commit}" 2>/dev/null; then bash "$STEP_FILES/verify-source.sh" "$base"; fi ;;
  *) exit 2 ;;
esac
idx=$(mktemp -d)
trap 'rm -rf -- "$idx"' EXIT
export GIT_INDEX_FILE=$idx/index
git read-tree HEAD
git add -A -- src
tree=$(git write-tree)
actual=$(git rev-parse "$tree:src")
printf 'Checking %s %s: src %s, native %s\n' "$1" "$ref" "$actual" "$native"
[[ $actual = "$src" ]]
git diff --quiet HEAD -- native ':(exclude,attr:filter=lfs)'
[[ -z $(git ls-files --others --exclude-standard -- native) ]]
entry=dist/cli/daemon-entry.js
if [[ $1 = head ]]; then
  grep -qF -- '--memory-saver-mode' "$entry"
  grep -qF -- '--no-memory-saver-mode' "$entry"
  grep -qF 'http.server.request.start' "$entry"
else
  ! grep -qF 'memory-saver-mode' "$entry" || exit 1
fi
