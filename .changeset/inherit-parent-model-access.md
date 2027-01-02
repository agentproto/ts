---
"@agentproto/runtime": patch
---

A session that spawns a child on the same harness and machine, with no model, access, direct key or route given (by the caller, a favorite, a harness default preset, the agent manifest or daemon config), now passes on its model and access profile, or only its model when it has no profile. The parent is the session the daemon proved (orchestrator scope or session token), never an id from the request.
