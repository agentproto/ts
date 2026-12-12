---
"@agentproto/runtime": patch
"@agentproto/workspace-brain": patch
---

Internal: the browser, memory and host-process modules of the runtime move into `browser/`, `memory/` and `host/` folders. Files are moved, imports repointed, behaviour unchanged. The workspace-brain README points at the new runtime paths.
