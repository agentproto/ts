---
name: ap-git-hygiene
description: "Look at, clean up and hand off git work through the agentproto daemon: branch_gc (plan, verdicts, restore), worktree_status/worktree_gc, maintain_run and pr_open. Trigger when asked to find stale or merged branches and worktrees, delete them safely, undo a branch cleanup, run repo maintenance, or open a pull request for a sandbox session's pushed branch."
---

# ap-git-hygiene

## MCP profile

`branch_gc*`, `worktree_gc`, `worktree_gc_status` and `maintain_run` are on the
daemon's `admin` and `full` profiles. `worktree_status` and `pr_open` are also
on `core`. In a session narrowed to a profile that lacks a tool it is not in
`tools/list`, so a call fails before reaching the daemon.

Deleting is the last step, never the first. Every cleanup tool here defaults to
a dry run that changes nothing; only `apply: true` deletes, and the daemon
re-checks each ref or worktree right before touching it.

## Tools

<!-- tools:worktree -->

<!-- tools:branch-gc -->

<!-- tools:maintain -->

<!-- tools:pr -->

## Task: look before you delete

1. `worktree_status` for the picture: which worktrees have an open PR, are
   dirty or have a live session.
2. `worktree_gc` and `branch_gc` as dry runs, with `wait: false` for a big repo.
   Poll `worktree_gc_status` / `branch_gc_status` about every 30 seconds.
3. Read the plan by class. `reclaim` is proven safe, `hold` is never touched,
   `review` (branches) and `salvage` (worktrees) need a decision.
4. Delete only when the task asked for it: `branch_gc` with `apply: true` and
   explicit `scopes`; `worktree_gc` with `apply: true` and the dry run's plan as
   `expectedPlan`. Do not widen the scope to "clean everything".
5. Keep the `restoreLog` path the branch apply returns.

## Task: decide a branch the plan could not

1. `branch_gc_review_worktree` with `action: "add"` gives a detached checkout of
   the tip, so nothing touches the live working tree. Read the diff there.
2. `branch_gc_verdict` records what you found for that exact tip `sha`.
   `gate.agree: true` with evidence says deleting loses nothing. A verdict
   deletes nothing by itself.
3. `branch_gc_review_worktree` with `action: "remove"` cleans up.
4. A tip below the line-coverage guard is deleted only with a human's approval:
   ask the operator to run `agentproto branch gc approve <sha> --by <name>`. An
   agent session cannot record it.

## Task: restore a deleted branch

1. Take the `restoreLog` path of the apply (also in `branch_gc_status`).
2. `branch_gc_restore` with `dryRun: true` first, then without it. Pass `shas`
   to restore only some tips, `localOnly` to get remote refs back as local
   branches.
3. A name that now exists at another sha is refused, never overwritten.

## Task: open a pull request

1. Push the work branch first. For a sandbox session its delivery does it.
2. `pr_open` with the authoring session ref, a `title` and a `body`. It runs the
   host's `gh pr create`, so `gh` must be in the workspace's allowlist; if it is
   not, tell the human to add it.
3. Report the returned `url`. That is where your part ends: review and merge
   belong to the repo's CI and its maintainers.

An agent never enables auto-merge, here or through `gh`. It merges a PR only
when the operator named that PR in an explicit merge request, or when the
repo's own agent instructions (`AGENTS.md` on the base branch) record a standing
go-ahead from the operator and every check they list holds for that PR.

## From the shell

`agentproto worktree ls --status`, `worktree gc`, `branch gc`,
`branch gc restore` and `agentproto maintain` run the same engines. `worktree new` and
`worktree rm`, `branch review-queue` and `branch gc approve` have no MCP tool
(`approve` is the human gesture above).

## Gotchas

- A dry run is the default for `branch_gc`, `worktree_gc` and `maintain_run`.
  An empty `apply` is not a way to "run it for real".
- Branch and worktree job ids are not interchangeable: `bgc_` goes to
  `branch_gc_status`, `wgc_` to `worktree_gc_status`.
- A worktree with an open PR, a live session or a recently written git index
  (60 minutes by default) is `hold` and survives every flag.
- A branch checked out in a worktree is held by `branch_gc`; clean the worktree
  first, or let `maintain_run` queue it for review.
- `maintain_run` returns at once with one `runId` per repo; poll each with
  `workflow_status`. Its reviewers record verdicts and delete nothing unless
  `applyMerged` is set.
- Never `git branch -D`, `git push --delete` or `git worktree remove` by hand
  to skip the plan: those leave no restore log.

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-review: gate a branch with REVIEW.md before the PR.
- ap-workflows: `workflow_status` for `maintain_run` runs.
- `docs/cli/verbs/branch.md`, `worktree.md`, `maintain.md`: flags and classes.
