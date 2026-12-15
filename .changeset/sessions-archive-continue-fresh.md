---
"@agentproto/runtime": minor
---

Fix session listing/archive and continuation safety: `agent_sessions_list` now supports `includeArchived`, compact session projections include sandbox fields when present, and `session_continue_fresh` rejects duplicate continuations when a live successor already exists.
