---
"@agentproto/worktree": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Maintenance never touches `canary/*` branches: `branch gc` does not list them, `worktree gc` holds a worktree on one (`canary-branch`, at plan and apply time, prunable ones included), and `resolveLeftovers` refuses to park or publish them. The CLI labels the new hold reason. Canary branches and their PRs are read-only evidence for full-main CI runs.
