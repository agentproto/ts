---
"@agentproto/runtime": patch
---

Resolve `agent_start` bare agent ids against the daemon workspace catalog when the spawn cwd has no manifest, falling back past an unreadable repo-local manifest to the catalog or a built-in role of the same name.
