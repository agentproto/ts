---
"@agentproto/runtime": patch
"@agentproto/apps": patch
---

Internal reorganisation: the configuration modules of the runtime (config loading, schema and tools, per-domain config readers, spawn and routing defaults) now live in `src/config/`. No behaviour change.
