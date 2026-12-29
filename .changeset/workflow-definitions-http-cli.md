---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add read-only `GET /workflow-definitions` and `GET /workflow-definitions/:ref` HTTP routes (the HTTP twins of `workflow_definition_list` / `workflow_definition_get`, sharing their scan and JSON shape) and the `agentproto workflow definitions` / `agentproto workflow definition <ref>` subcommands that call them.
