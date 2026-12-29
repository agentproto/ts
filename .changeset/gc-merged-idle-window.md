---
"@agentproto/worktree": minor
"@agentproto/cli": minor
"@agentproto/apps": patch
---

Worktree gc rules accept `mergedIdleHours`: a finished worktree (PR merged, tree clean, no session) can leave after a short idle window while everything else still waits for `minIdleHours`. The maintain report now lists why worktrees are held and flags a pass that removes almost nothing from a large pool.
