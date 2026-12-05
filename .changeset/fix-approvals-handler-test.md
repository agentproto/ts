---
"@agentproto/runtime": patch
---

Align the approvals HTTP handler test with the operator cancel: `POST /approvals/:id/cancel` now always passes `operatorOverride: true` to the engine.
