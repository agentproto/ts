---
"@agentproto/runtime": minor
---

An engine approval is decided by humans only. `permissions_respond` and `workflow_escalation_resolve` (approval form) never sign: an agent session with no delegation gets `not_delegated`, an orchestrator answers inside its own subtree as a delegated answer (the held request is resolved, any linked engine approval is cancelled with reason `delegated`, the `approval:cancelled` audit event names the delegate, no signature). `permissions_respond` leaves the antigravity profile.
