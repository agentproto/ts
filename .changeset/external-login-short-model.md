---
"@agentproto/runtime": minor
---

`agent_start` and a live model switch complete a short model name (`claude-sonnet-5-5`) into the `<provider>/<id>` form declared by adapters that read the provider from the id, such as Mastra Code, OpenCode and Pi. It also warns when the named access profile is not the login the harness really uses, because that harness only reads its own.
