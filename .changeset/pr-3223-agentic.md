---
"@agentproto/runtime": patch
---

Add direct unit tests for the approvals HTTP handler (route dispatch, body
validation, web_click and adapter decide gates, link mode, error mapping) and
for the pure helpers of the modern human gate (client elicitation capabilities,
secret guides, flat form schema validation/coercion, approval URL building,
elicit-result parsing, and the subtree / self-approval boundary).
