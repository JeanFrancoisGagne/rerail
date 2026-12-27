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
if [[ $1 = head ]]; then grep -q -- '--memory-saver-mode' dist/cli/daemon-entry.js
else ! grep -q -- '--memory-saver-mode' dist/cli/daemon-entry.js || exit 1; fi
