---
"@agentproto/worktree": patch
---

Maintenance never touches `canary/*` branches: `branch gc` does not list them (so it cannot plan or delete them), `worktree gc` holds a worktree on one (`canary-branch`), and `resolveLeftovers` refuses to park or publish them. Canary branches and their PRs are read-only evidence for full-main CI runs.
