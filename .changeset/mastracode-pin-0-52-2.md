---
"@agentproto/adapter-mastracode": patch
---

Bump the pinned mastracode harness to 0.52.2. The 0.52.1 release shipped a mismatched @mastra/libsql/@mastra/core pair (missing `TABLE_VAULT_GRANTS` export), which broke fresh installs and the mastracode conformance lane.
