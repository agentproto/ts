---
"@agentproto/runtime": minor
---

Primary-checkout guard: a spawn that starts in the primary checkout of a git repo (the clone itself, not a linked worktree) with no `worktree` request and no `allowSharedCwd` now returns a warning, because a branch created there leaves the shared checkout off its default branch. The new `worktrees.sharedCheckout` policy (env `AGENTPROTO_WORKTREES_SHARED_CHECKOUT`) can also make the daemon provision a worktree for such a spawn automatically (`isolate`, depth 0 only) or refuse it (`reject`); `allow` restores the silent behaviour. The default is `warn`, so no spawn lands somewhere new.
