---
"@agentproto/runtime": patch
---

Internal reorganisation: the Model Context Protocol modules of the runtime (client pool, config, discovery, imports and import resolution, OAuth, proxy, app hosts and adapters, events surface, session observer) now live in `src/mcp/`. No behaviour or public export change.
