---
"@agentproto/runtime": patch
---

`agent_start` refusals are clearer: a missing harness now lists the installed harnesses, and a model the adapter rejects as `model not found` is explained as either a model that requires an access profile (with the eligible profile and harness names), an unknown model, or no usable stored profile — never by exposing credential refs or fingerprints.
