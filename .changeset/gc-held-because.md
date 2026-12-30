---
"@agentproto/worktree": minor
"@agentproto/apps": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

`worktree gc` now says why it keeps each worktree. Every held plan entry and apply outcome carries `heldBecause` (open PR, uncommitted changes, commits beyond the merged PR, unmerged commits, and so on), where most used to be a bare `held`. A worktree locked with `git worktree lock` is now held as `locked`, with the reason given to git, instead of ending as `failed`; the reviewed and leftover passes leave it alone too.
