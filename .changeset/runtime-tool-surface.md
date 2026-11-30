---
"@agentproto/runtime": minor
---

Add `bootToolSurface()` (new `@agentproto/runtime/tool-surface` subpath): boots the full gateway and returns every tool's name, description, input JSON schema and MCP profiles, plus `validate()` to check args against a tool's real zod schema without running it. The build now writes a byte-stable `dist/tool-surface.json` (exported as `@agentproto/runtime/tool-surface.json`) and fails if the gateway does not boot. `GatewayHandle` gains an internal `internalMcpServer()` accessor and the package entry re-exports `registerLlmEndpointTools`.
