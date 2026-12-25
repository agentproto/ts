---
"@agentproto/worktree": patch
---

Creating several worktrees of one repository at the same time no longer fails with "could not lock config file .git/config: File exists". `worktree.provision` now retries for a few seconds when another process holds the lock, never removes that lock, and no longer leaves the new branch behind when it gives up.
