#!/usr/bin/env bash
# Instruction files below the root come from <ref>, like the root ones: a client
# loads them when it opens a file next to them. The ones <ref> does not have are
# removed, and skip-worktree keeps every replaced or removed file out of commits.
# The PR's own version stays readable with `git show HEAD:<path>`.
# `--report` says which of those files were edited since, and drops the ones created
# since (staged or not): none of that is committed.
set -euo pipefail
ref=$1
cd "$(git rev-parse --show-toplevel)"
left=$(git rev-parse --git-path default-instructions)
globs=(':(glob)**/AGENTS.md' ':(glob)**/CLAUDE.md' ':(glob)**/CLAUDE.local.md' ':(glob)**/.claude' ':(glob)**/.claude/**')
# The root's own files are REVIEW_CONFIG_PATHS'.
nested() { case "$1" in .claude | .claude/*) return 1 ;; */*) ;; *) return 1 ;; esac; }
# One line per file, so a name cannot add one of its own to the log.
refused() { echo "${GITHUB_ACTIONS:+::warning::}NOT DELIVERED (instruction file in a subfolder): ${1//$'\n'/ }"; }
state() { if [ -f "$1" ]; then git hash-object -- "$1"; else echo -; fi; }
if [ "$ref" = --report ]; then
  [ -f "$left" ] || exit 0
  while IFS=$'\t' read -r was path; do
    [ "$(state "$path")" = "$was" ] || refused "$path"
  done <"$left"
  git ls-files -z --cached --others --exclude-standard -- "${globs[@]}" |
    while IFS= read -r -d '' path; do
      if ! nested "$path" || git cat-file -e "HEAD:$path" 2>/dev/null; then continue; fi
      # `git rm` leaves a skip-worktree entry in the index and says nothing.
      git update-index --no-skip-worktree -- "$path" 2>/dev/null || true
      git --literal-pathspecs rm --cached --quiet --force --ignore-unmatch -- "$path"
      if [ -n "$(git --literal-pathspecs ls-files -- "$path")" ]; then
        echo "could not remove from the index: $path" >&2
        exit 1
      fi
      rm -f -- "$path"
      refused "$path"
    done
  exit 0
fi
git ls-files -z -- "${globs[@]}" |
  while IFS= read -r -d '' path; do
    nested "$path" || continue
    rm -rf -- "$path"
    if [ "$(git cat-file -t "$ref:$path" 2>/dev/null)" = blob ]; then
      mkdir -p -- "$(dirname -- "$path")"
      git show "$ref:$path" >"$path"
    fi
    git update-index --skip-worktree -- "$path"
    printf '%s\t%s\n' "$(state "$path")" "$path"
  done >"$left"
