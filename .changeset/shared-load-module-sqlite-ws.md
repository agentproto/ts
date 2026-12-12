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

Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.
