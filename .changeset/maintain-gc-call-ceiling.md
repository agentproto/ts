---
"@agentproto/apps": patch
"@agentproto/workflow-runtime": patch
---

A tool step's `timeout_ms` is now the host call ceiling of its dispatch: `runTool` receives it and the tightest of it, the tool contract's `timeoutMs` and the driver's override wins, where before the step's value only bounded the step's wall clock and the contract's tighter bound cut the call underneath. That is how the repo-maintenance `maintain` workflow died at `worktreeGcPlan` with "tool 'worktree_gc' timed out after 30000 ms": its passthrough contract is fixed at 30 s. The workflow's `worktree_gc`, `branch_gc` and `sandbox_checkpoint_gc` steps (plans, the verify re-plan, the applies and the leftovers pass) now declare a 570 s ceiling of their own, under the workflow's 600 s run bound, so a `wait: true` plan finishes instead of failing.
