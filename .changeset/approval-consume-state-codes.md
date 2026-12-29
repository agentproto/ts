---
"@agentproto/runtime": minor
"@agentproto/skill-pack-agentproto": patch
---

`approval_consume` now refuses each non-approved state with its own stable error code: `approval_pending`, `approval_denied` and `approval_cancelled` (alongside the existing `approval_expired` and `approval_already_consumed`). `approval_not_approved` remains for an approved request whose answer was marked `not_applied`, and the sudo path keeps its human-decision check. The approval state machine (`pending -> approved | denied | expired | cancelled`, then `approved -> consumed`) is documented in the tool docs, AIP-7 guide, schema and skill.
