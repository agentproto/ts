---
"@agentproto/skill-pack-agentproto": minor
---

New `mail` skill: the capability skill for a mailbox that this daemon does not serve itself. It starts from `capability_discover { query: "mail" }` instead of guessing a provider tool, reads the finding's `access` level and server state, spawns the session that carries the bundle, and drafts for a person to send. It also covers the case where nothing is connected: what to say, and the discovery → `mcp_import` → `bundle_create` with `provides` path that connects a provider and labels it so the next caller finds it.
