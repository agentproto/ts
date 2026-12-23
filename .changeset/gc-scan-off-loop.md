---
"@agentproto/worktree": patch
---

Worktree gc with an idle window (`minIdleHours`) reads file ages on a worker thread instead of the caller's event loop, which the scan kept about 90% busy. The scan also stops when a worktree's classification deadline fires. A worktree whose file list or files cannot be read is now held instead of being judged on its last commit alone.
