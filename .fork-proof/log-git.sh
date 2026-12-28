#!/bin/bash
kind=service
if [[ ${GIT_AUTHOR_EMAIL-} == alex@example.com && ${GIT_CONFIG_GLOBAL-} == /dev/null ]]; then kind=fixture; fi
printf '%s\t%s\t%s\t%s\n' "$kind" "$PPID" "$PWD" "$*" >> "${0%/*}/calls.tsv"
if [[ "$*" == *'rev-parse --symbolic-full-name mine@{upstream}' ]]; then
  answer=$(/usr/bin/git "$@")
  rc=$?
  printf '%s\t%s\t%s\n' "$*" "$rc" "$answer" >> "${0%/*}/upstream.tsv"
  if [[ -n $answer ]]; then printf '%s\n' "$answer"; fi
  exit "$rc"
fi
exec /usr/bin/git "$@"
