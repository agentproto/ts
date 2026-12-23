---
"@agentproto/adapter-pi": minor
---

Pi no longer needs every daemon tool schema on every turn. When a server lists `tool_search`, the bridge adds `mcp__<server>__tool_call`, which calls any tool found there by name, and the adapter declares `deferredToolDiscovery`. An executor session, or one started with `deferredTools: true`, now sends about 13k input tokens for a one-word turn instead of 213k. A supervisor keeps the full list unless `defaults.mcp.deferredTools` is on.
