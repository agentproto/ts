---
"@agentproto/cli": minor
"@agentproto/runtime": minor
"@agentproto/worktree": minor
---

Regular daemon worktree provisioning now starts sessions as soon as sources are ready and runs dependency installation and `worktree.setup` in the background through `worktreePreparation`. A failed dependency installation leaves `sources: ready`, exposes `deps: failed` with an actionable message, and no longer fails provisioning. Command-guard admission waits release the provisioning scheduler slot and re-acquire it before the guarded command runs.
