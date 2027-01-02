---
"@agentproto/runtime": minor
---

Sandbox providers now declare `wake`, `timeoutAction` and `maxSessionMs`.
`list_sandbox_providers` returns them with the other capabilities, and the
`setup_sandbox_provider` hint states them.
