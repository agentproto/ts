---
"@agentproto/runtime": minor
---

The MCP Skills extension now filters by caller, using the AIP-53 access classes. An imported skill carries an optional `access` (`read`, `write` or `approve`, set with `skill_import {access}` or in `imported-skills.json`); no `access` means `read`, so skills already imported keep being served to every caller. On `/mcp`, `skills/list`, `skills/get` and `resources/read` of `skill://` files serve a `write` or `approve` skill only to a session whose AGENT.md lists `skill.<name>` in the `allow` of its `agentproto` tools item. A session deny grant on `agentproto/skill.<name>` hides the skill whatever its class. A skill the caller may not see is absent from the list, and get/read answer as for an unknown name. `createSkillsCatalog` takes `caller` and `callerFilter` options; `registerServedSkills` defaults to `aip53SkillFilter`.
