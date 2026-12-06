---
"@agentproto/apps": patch
"@agentproto/runtime": patch
---

Maintenance reliability (follow-up to the worktree-gc / maintain-workflow / cron catch-up change): the repo-maintenance app's maintain workflow entry now runs its pre-flight probe turn from the review-root probe directory, so the app package is bumped alongside `@agentproto/runtime`.
