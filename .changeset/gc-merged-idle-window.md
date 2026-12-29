---
"@agentproto/worktree": minor
"@agentproto/cli": minor
"@agentproto/runtime": patch
"@agentproto/apps": patch
---

Worktree gc rules accept `mergedIdleHours`: a finished worktree (PR merged, tree clean, no session) can leave after a short idle window while everything else still waits for `minIdleHours`. The maintain report now lists why worktrees are held and flags a pass that removes almost nothing from a large pool.

Gc now backs up machine-local files (`.env*`, `*.local.json`) that differ from the main checkout before it removes a worktree, and keeps the worktree if the backup fails.
