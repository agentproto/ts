---
"@agentproto/runtime": patch
---

Maintenance reliability. `POST /worktrees/gc` accepts `wait: false` and answers 202 with a `jobId` at once; poll `GET /worktrees/gc/jobs/:id` (same job registry as the `worktree_gc` MCP tool), so a caller with a hard request deadline no longer loses a large repo's run. The maintain workflow's pre-flight probe turn now runs in an empty directory under the review root that the app boundary allows read-only, instead of the bare OS tmp dir, which was refused with `app_boundary_cwd_outside` and failed the whole run. A recurring `command` / `tool` cron job whose slot passed while the daemon was down now fires once after restart instead of skipping to its next slot (window 14 days; the persisted `catchUp` / `catchUpWindowMs` job fields can force or disable it, they are not yet exposed by `cron_create` / `cron_update`).
