#!/usr/bin/env bash
# Instruction files below the root come from <ref>, like the root ones: a client
# loads them when it opens a file next to them. The ones <ref> does not have are
# removed, and skip-worktree keeps every replaced or removed file out of commits.
# The PR's own version stays readable with `git show HEAD:<path>`.
# `--report` says which of those files were edited since: none of that is committed.
set -euo pipefail
ref=$1
cd "$(git rev-parse --show-toplevel)"
left=$(git rev-parse --git-path default-instructions)
state() { if [ -f "$1" ]; then git hash-object -- "$1"; else echo -; fi; }
if [ "$ref" = --report ]; then
  [ -f "$left" ] || exit 0
  while IFS=$'\t' read -r was path; do
    [ "$(state "$path")" = "$was" ] || echo "NOT DELIVERED (instruction file in a subfolder): $path"
  done <"$left"
  exit 0
fi
git ls-files -z -- ':(glob)**/AGENTS.md' ':(glob)**/CLAUDE.md' ':(glob)**/CLAUDE.local.md' ':(glob)**/.claude' ':(glob)**/.claude/**' |
  while IFS= read -r -d '' path; do
    # The root's own files are REVIEW_CONFIG_PATHS'.
    case "$path" in .claude | .claude/*) continue ;; */*) ;; *) continue ;; esac
    rm -rf -- "$path"
    if [ "$(git cat-file -t "$ref:$path" 2>/dev/null)" = blob ]; then
      mkdir -p -- "$(dirname -- "$path")"
      git show "$ref:$path" >"$path"
    fi
    git update-index --skip-worktree -- "$path"
    printf '%s\t%s\n' "$(state "$path")" "$path"
  done >"$left"
