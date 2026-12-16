---
"@agentproto/sandbox-e2b": patch
"@agentproto/runtime": patch
---

Resolve the default e2b template and size presets by portable alias (`agentproto-workstation`, `agentproto-workstation-<size>`) instead of account-scoped template ids, add an `AGENTPROTO_E2B_TEMPLATE` override, and explain template-not-found 404s with the missing template name and the account/team cause; the auto provider's overflow parity check now matches recorded template bakes by alias as well as id.
