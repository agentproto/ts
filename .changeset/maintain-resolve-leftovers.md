---
"@agentproto/worktree": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/apps": minor
---

`maintain` can now settle the work stopped sessions leave behind, not only report it. With `applyMerged` and the new `resolveLeftovers` (CLI: `--apply-merged --resolve-leftovers`), a worktree idle for 48 h with uncommitted changes or a detached HEAD is committed on a branch, locally, so the next run can review it; a tip the reviewer called `salvage` is pushed, opened as a draft PR (`maxDraftPrs`, default 5 per run) and its worktree removed, branch kept.

Nothing is pushed or committed when it may hold a secret, unpushed work never goes to a public repository, and a PR somebody closed is not reopened. The report gains a "Leftovers" section with what was settled, what waits, and one short "Needs your answer" list. `worktree_gc` exposes the same pass as `leftovers` and `maxNewPrs`; `@agentproto/worktree` exports `resolveLeftovers`. Off by default.
