---
"@agentproto/worktree": patch
---

Worktree gc no longer counts an ignored directory that contains no file as data to keep, so a merged worktree left with only an empty scratch directory can be removed.
