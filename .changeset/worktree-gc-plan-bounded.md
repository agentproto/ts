---
"@agentproto/worktree": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

`worktree_gc` plans finish on large repos. The precious-ignored mtime walk no longer follows symlinks, skips artifact directories and caps the entries it visits; `planGc` classifies each worktree under a deadline (`worktreeTimeoutMs`, default 180 s) that kills its git/gh children, and a worktree that times out or errors is planned `hold` with `holdReason: "classify-failed"` and the reason in `holdDetail`. `gh` calls, GitHub REST requests and PR-head fetches now time out. `worktree_gc_status` and `GET /worktrees/gc/jobs/:id` report `progress` (`done`/`total`) while a job runs.
