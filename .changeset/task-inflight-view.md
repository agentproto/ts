---
"@agentproto/runtime": minor
---

Add a read-only in-flight view of tasks: `task_list` accepts `view: "inflight"` (and `staleDays`), and `GET /tasks/inflight` serves the same report. It groups open tasks into running, to resume (released or orphaned), waiting (approval or hold), blocked, to decide and to confirm (a mentioned PR merged), each capped at the 20 oldest with a total.
