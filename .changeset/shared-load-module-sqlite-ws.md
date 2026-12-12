---
"@agentproto/provider-kit": minor
"@agentproto/adapter-hermes": patch
"@agentproto/adapter-opencode": patch
"@agentproto/adapter-knowledge-files": patch
"@agentproto/acp": patch
"@agentproto/pairing": patch
"@agentproto/pairing-host": patch
"@agentproto/cli": patch
---

`@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.
