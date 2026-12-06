---
"@agentproto/worktree": patch
---

Worktree provisioning: a `copyGlobs` entry without a wildcard (`.env`, `.mcp.json`, `.claude/settings.local.json`) is now resolved with a single stat instead of walking the whole checkout. A bare filename has an empty base directory, so each such entry used to enumerate every file in the repository (about 1.5 million files on a large checkout), which made the `copy` phase take 10 to 20 minutes per worktree and held a provisioning slot the whole time.
