---
"@agentproto/runtime": patch
---

Split the body of the session spawn into ordered steps sharing one explicit context object, living under `session-spawn/`. No behaviour change; existing exports are re-exported from the same path.
