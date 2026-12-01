---
"@agentproto/runtime": patch
"@agentproto/skill-pack-agentproto": patch
---

Remove `LEGACY_UNDOCUMENTED_TOOLS` from `@agentproto/runtime/tool-docs` and the "Not yet documented" section of the `ap-tool-index` skill: every daemon tool now has a family doc, and a test requires it.
