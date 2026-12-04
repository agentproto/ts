---
"@agentproto/runtime": major
---

The MCP Skills extension now filters by caller, using the AIP-53 access classes. An imported skill carries an optional `access` (`read`, `write` or `approve`, set with `skill_import {access}` or in `imported-skills.json`). On `/mcp`, `skills/list`, `skills/get` and `resources/read` of `skill://` files serve a `read` skill to every caller, and a `write` or `approve` skill only to a session whose AGENT.md lists `skill.<name>` in the `allow` of its `agentproto` tools item. A skill the caller may not see is absent from the list, and get/read answer as for an unknown name. `createSkillsCatalog` takes `caller` and `callerFilter` options; `registerServedSkills` defaults to `aip53SkillFilter`.

Behaviour change: an imported skill with no `access` is no longer served on `/mcp` (nothing is listed without opt-in). Re-import it with `access: "read"` to keep serving it to every caller. Skills delivered to sessions at spawn are unaffected.
