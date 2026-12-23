---
"@agentproto/runtime": patch
---

`agent_start({ taskId })` no longer makes a session the owner of a task whose board it cannot read: a root session spawned for a task of another `tree:*` board is only linked (`taskClaim: "linked-only"`, `taskClaimReason: "board-unreachable"`). A PR text reader that throws synchronously is now a failed read that is queued again, instead of breaking the retry pass.
