---
"@agentproto/runtime": minor
---

The daemon wakes an agent by its identity (the operator-assigned label of a root session, never the mutable label) when a follow-up comes due or a wait is answered, refused or expires unanswered: a live session carrying it is prompted; otherwise the new `followups.launcher` config (an imported-tool call `{ type: "mcp_imported_call", alias, toolName, args? }` or a `{ type: "command", command, args? }`) starts a fresh one and the notice is delivered only once that session carries the identity. With no live session and no launcher the notice stays queued and the record shows the `undelivered` flag. A yes opens, at once, a commitment for the owning agent to act on it (`followups.actOnYesMs`, default 24 h). `approval_request` gains `consumableByAgent`: a later session carrying the same operator-assigned label may `approval_consume` it (recorded as `consumedBy`), never another agent.
