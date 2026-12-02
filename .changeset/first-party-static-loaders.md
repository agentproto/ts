---
"@agentproto/tool": minor
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

First-party providers and `ToolError` keep working when their code is bundled into another package instead of installed next to it.

- `@agentproto/runtime`: `registerFirstPartyModules` / `importProviderModule` give every first-party provider a literal `import()` that a bundler can inline. The shared probe cache (sandbox, remote, sentinel and tunnel registries) and the voice and billing registries use a registered loader before falling back to `import(name)`, which stays the path for third-party packages. The runtime registers `@agentproto/sandbox-computer` and `@agentproto/sandbox-e2b`.
- `@agentproto/cli`: registers `@agentproto/sandbox-box` and `@agentproto/sandbox-instabox` at startup.
- `@agentproto/tool`: `ToolError` carries a `Symbol.for("agentproto.tool.ToolError")` brand, and `instanceof ToolError` checks it (new `isToolError`, `TOOL_ERROR_BRAND`), so a tool error thrown through another copy of the package keeps its code instead of being re-wrapped as `internal`. `toToolResult` reads the error's fields instead of calling `toJSON()`.
