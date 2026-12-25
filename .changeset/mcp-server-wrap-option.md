---
"@agentproto/mcp-server": patch
"@agentproto/runtime": patch
---

`createMcpServer` takes a `wrap` option: it wraps the server before any tool is registered, and the wrapped server is the one returned. The daemon puts its tool deny gate and its reserved-act counting there, so the spec tools and `self_inspect` go through them like every other tool (they were registered before the wrapper existed). A link session verified and bound to its own app can call that app's `POST /apps/:id/tool-call` while reads are closed.
