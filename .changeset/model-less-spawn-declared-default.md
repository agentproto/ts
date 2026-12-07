---
"@agentproto/runtime": patch
"@agentproto/adapter-claude-code": patch
---

A model-less spawn of a fixed-provider adapter now runs the manifest's declared default model instead of whatever the vendor CLI picks for the account. The claude-code manifest default is repointed at the platform-wide Anthropic default (`claude-sonnet-5-5`) instead of the stale `claude-sonnet-5`.
