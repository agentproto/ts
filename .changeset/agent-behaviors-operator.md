---
"@agentproto/agent": minor
"@agentproto/operator": minor
---

AGENT manifests accept the optional `behaviors` map from the AIP-42 draft (2026-12-11 amendment): a map from the spec id of an AIP that defines a per-agent behaviour to that behaviour's block. An operator carries the field by reference to the AGENT schema, passes it through `defineOperator`, and `resolveOperator` merges it by key over a base agent's, the operator's block winning.
