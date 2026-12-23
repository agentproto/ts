---
"@agentproto/worktree": minor
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/apps": patch
---

`maintain --resolve-leftovers` no longer waits a flat 48 h before it settles a worktree. The wait now follows how the last agent session in it ended: 1 h when it was marked completed, 6 h when it was stopped and its parent is closed or it had none, 24 h when it may resume (parent still open, turn cut short, daemon restart, idle reap, crash, usage cap), and 48 h when no agent session is known. It counts from the last change or the session's end, whichever is later. A repo's `gc.minIdleHours` still wins when set. A worktree left alone says which wait applies and why. `@agentproto/worktree` exports `leftoverIdleRule` and `LEFTOVER_IDLE_HOURS` in place of `DEFAULT_LEFTOVER_IDLE_HOURS`.
