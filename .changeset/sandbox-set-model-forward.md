---
"@agentproto/runtime": patch
"@agentproto/session-presets": patch
"@agentproto/worktree": patch
---

`agent_set_model` now reaches sandboxed sessions: the host forwards a live model switch to the box daemon's own session (the same channel as `agent_interrupt`) instead of answering `not-supported`, so the next turn in a box runs the new model.
