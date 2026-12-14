---
"@agentproto/runtime": minor
---

An agent can decide an approval by delegation. New engine verb `decideByDelegate(id, caller, verdict, reason?)`, accepted only for a pending request whose `approver` is `agent` or `any` and for which an AIP-38 `approval:decide` grant (principal `operator://<launch operator>`, bounded scope, mandatory `ttl_seconds`; key `approvals.grants`, owner-only and not writable by `config_set`) covers the request's target; the default `session-label://` principal never counts. Refusals are `not_pending`, `human_only`, `not_delegated`. The decision is signed `agent:<operator slug>-<hash>` (`agent_confirm`), audited with `actorKind: "agent"`, recorded on channel `delegate` with `by: "delegated:<operator>"`. New MCP tool `approval_decide_delegated`, exposed only by the opt-in `delegate` profile. `approver: "human"` is unchanged. This changes the AIP-7 rule "Agents never decide"; the spec amendment is agentproto/agentproto#247.
