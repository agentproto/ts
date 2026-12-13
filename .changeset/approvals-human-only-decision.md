---
"@agentproto/runtime": minor
---

An engine approval is decided by humans only. `permissions_respond` and `workflow_escalation_resolve` (approval form) never sign: an agent session with no delegation gets `not_delegated`, an orchestrator answers inside its own subtree as a delegated answer (the held request is resolved, no signature; once an engine approval is linked to the request it is cancelled with reason `delegated`, and the `approval:cancelled` audit event names the delegate). Every delegated or operator answer leaves an unsigned `approval.delegated-answer` audit line. A delegated workflow approval is ledgered `by: "delegated"` (`who: "delegated:<sessionId>"`), never `human`.. `permissions_respond` leaves the antigravity profile.
