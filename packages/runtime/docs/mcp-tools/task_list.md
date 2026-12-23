# task_list

List tasks on a board. Defaults to the caller's own board (a session's lineage
`tree:<root>`; the operator's `ws:<slug>`) and to OPEN tasks — pass
`includeClosed` (or a closed `status` filter) for done/failed/cancelled.

Every record carries its `rev` (needed by `task_claim`/`task_update`) and, on
done, a `verification` stamp saying HOW it was closed (self-report vs gate vs
human vs evidence from a merged PR / gate / artifact) — read it verbatim. Each
record also carries a derived `readiness` (`ready` | `waiting` |
`prereq-failed`), plus `closedReason`, `hold` and `expiresAt` when set.

COMPACT BY DEFAULT: each task is a slim projection
(taskId/rev/title/status/owner/boardId/blockedBy/hasVerify/timestamps, readiness,
closedReason, hold, verification, releasedAt, expiresAt); pass
`full: true` (or `compact: false`) for the complete record.

`view: "inflight"` swaps the listing for a read-only, per-board report (no
write, no event) of OPEN tasks in `inProgress` (live owner session), `toResume`
(released tasks, `in_progress` whose owner session is gone or retired, or owned
by `operator`/`human` with no update for `staleDays`, default 7), `waiting`
(`awaiting_approval` or a `hold`), `blocked` (`readiness: waiting`), `toDecide`
(`readiness: prereq-failed`) and `toConfirm` (a PR linked by mention has
merged). Each section is `{total, items}` with the 20 oldest items (`taskId`,
`title`, `boardId`, `status`, `since`, `ageSeconds`, `reason`). A task appears
in one section only. Over HTTP: `GET /tasks/inflight?boardId=&staleDays=`.
