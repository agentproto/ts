---
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

A session started without naming a model no longer fails when the harness does not serve its declared default (for example OpenCode with no Anthropic key): it starts on the harness's own default, and the session and a warning name the model that runs. A session started in a sandbox without naming a model now also records the model its box runs. A requested model that is unavailable is still refused, and so is the default when a credential, an access profile, a route or a model policy was given. The model catalog now marks OpenCode's free models as runnable without a credential, so pickers can list them.
