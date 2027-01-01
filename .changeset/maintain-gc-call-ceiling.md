---
"@agentproto/repo-maintenance": patch
"@agentproto/apps": patch
---

The maintain workflow's gc calls no longer die at the daemon tool contract's 30 s bound on the largest repos. `worktree_gc`, `branch_gc` and `sandbox_checkpoint_gc` steps (plans, the verify re-plan, the applies and the leftovers pass) declare their own `timeout_ms` call ceiling, just under the workflow's 600 s run bound, so a `wait: true` plan finishes instead of failing with "tool 'worktree_gc' timed out after 30000 ms".
