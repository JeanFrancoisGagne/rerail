#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
ref=$(git rev-parse --verify --end-of-options "${1:?give the commit to check}^{commit}")
git --no-optional-locks diff --exit-code --name-only "$ref" -- src native ':(exclude,attr:filter=lfs)'
extra=$(git ls-files --others --exclude-standard -- src native)
if [ -n "$extra" ]; then printf 'Untracked source:\n%s\n' "$extra" >&2; exit 1; fi

git ls-files -z --with-tree="$ref" -- ':(attr:filter=lfs)src/' ':(attr:filter=lfs)native/' |
while IFS= read -r -d '' path; do
  want=$(git cat-file blob "$ref:$path" | sed -n 's/^oid sha256:\([0-9a-f]\{64\}\)\r*$/\1/p') || want=
  if [[ ! $want =~ ^[0-9a-f]{64}$ || ! -f $path || -L $path ]] ||
      [ "$(sha256sum < "$path" | cut -c1-64)" != "$want" ]; then
    printf 'Git LFS object %s does not match %s\n' "$path" "$ref" >&2
    exit 1
  fi
done
printf 'Source matches %s in src/ and native/\n' "$ref"
