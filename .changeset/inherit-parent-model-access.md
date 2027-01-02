---
"@agentproto/runtime": patch
---

A session that spawns a child on the same harness and machine, with no model, access, direct key or route given (by the caller, a favorite, a harness default preset, the agent manifest or daemon config), now passes on its model and access profile. A parent without a profile passes on its model only when the harness's own login paid, not a direct key or a route. The spawn response names what was inherited and from which session. The parent is the session the daemon proved (session token or orchestrator scope), never an id from the request; by default only `claude-code` and `hermes` sessions carry a token.
