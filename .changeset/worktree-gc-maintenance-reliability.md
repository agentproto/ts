---
"@agentproto/runtime": patch
---

Maintenance reliability. `POST /worktrees/gc` accepts `wait: false` and answers 202 with a `jobId` at once; poll `GET /worktrees/gc/jobs/:id` (same job registry as the `worktree_gc` MCP tool), so a caller with a hard request deadline no longer loses a large repo's run. The maintain workflow's pre-flight probe turn now runs in an empty directory under the review root that the app boundary allows read-only, instead of the bare OS tmp dir, which was refused with `app_boundary_cwd_outside` and failed the whole run. A recurring `command` / `tool` cron job (or any job with `catchUp: true`) whose slot passed while the daemon was down now fires once after restart instead of skipping to its next slot (`catchUp: false` opts out; window 14 days).
