---
"@agentproto/runtime": minor
---

Add an `approve` action to `.agentproto/hooks.json` rules. For imported MCP tool calls, a matching rule opens an approval of kind `imported-tool:<alias>/<tool>` pinned to `{alias, toolName, args}`, waits for a human decision, and consumes it against the arguments actually forwarded before the call is sent. Refusal, expiry, timeout, engine errors, changed arguments and replays all refuse the call with nothing sent; without an approvals engine the rule refuses the call. `approve.expiresInMs` sets the request lifetime.
