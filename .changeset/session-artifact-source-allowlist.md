---
"@agentproto/runtime": patch
---

Restrict session artifact `sourcePath` imports to directories configured in `sessions.artifactAllowedDirs` (empty by default), refusing absolute paths and symlink escapes outside the allow-list.
