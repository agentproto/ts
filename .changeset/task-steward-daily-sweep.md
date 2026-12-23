---
"@agentproto/runtime": minor
---

The task steward now sweeps once a day, and once at startup. A `pending` task with no live owner that nobody touched for `defaults.tasks.steward.staleDays` (14) is flagged, and cancelled (`closedReason: "stale"`) if nobody writes to it for `closeAfterFlagDays` (7) after the flag; an expired task follows the same two steps. An `operator` or `human`-held `in_progress` task is only flagged. When the whole session lineage of a `tree:<root>` board has been finished for `treeQuietDays` (3), its open tasks are cancelled (`lineage-ended`), or handed to the live successor's board when the root was replaced; tasks with an open PR, a hold, awaiting approval or a human owner are flagged and, with `orphanBoard` set, moved there. The sweep honours `mode` (dry-run writes nothing) and emits, in `apply` mode, one capped `task:digest` per board and day, with `counts`. `human`-owned, held and `awaiting_approval` tasks are only journaled as notices.
