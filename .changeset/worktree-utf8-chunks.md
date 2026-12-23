---
"@agentproto/worktree": patch
---

Decode child process output as a stream instead of chunk by chunk. A file name with a multi-byte character cut between two chunks came out garbled, so worktree gc could look up a name that does not exist and miss a recent write to that file.
