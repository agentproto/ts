---
"@agentproto/worktree": minor
"@agentproto/run": minor
"@agentproto/workflow-runtime": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/apps": minor
---

Repo maintenance survives restarts, partial failures and stale clones.

- `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
- `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
- The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
- Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.
