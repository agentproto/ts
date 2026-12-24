---
"@agentproto/runtime": minor
---

Two read-only routes give the operator the views `permissions_explain` already gives it: `GET /approvals/rules` (every agent's sealed rules, one row per rule, with what the seal says) and `GET /approvals/rules/preview?agent=&target=` (what the gate would say for an agent and a target; optional `matchString`, `shell`, `category`, `toolInput`). The caller must prove it is the operator: a session, an app call token, a paired device, a claimed or anonymous call and an approval link are refused. Nothing is written.
