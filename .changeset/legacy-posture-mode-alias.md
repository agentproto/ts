---
"@agentproto/runtime": patch
"@agentproto/harness": patch
"@agentproto/adapter-claude-code": patch
---

A legacy permission id passed as `mode` is honoured again. `agent_start({ mode: "bypass-permissions" })` used to spawn with no posture (the harness dropped the id as a no-op), and the harness spelling `mode: "bypassPermissions"` failed with `unknown_mode`. Legacy route/posture ids now match regardless of case and separators (`canonicalLegacyModeId`, exported from `@agentproto/harness`), and the spawn path lifts a legacy permission mode onto `posture` when the caller gave none; an explicit `posture` still wins. The claude-code manifest doc now lists only the `lean` mode, like the live manifest, and documents `posture` for permissions.
