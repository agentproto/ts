# task_list

List tasks on a board. Defaults to the caller's own board (a session's lineage
`tree:<root>`; the operator's `ws:<slug>`) and to OPEN tasks — pass
`includeClosed` (or a closed `status` filter) for done/failed/cancelled.

Every record carries its `rev` (needed by `task_claim`/`task_update`) and, on
done, a `verification` stamp saying HOW it was closed (self-report vs gate vs
human) — read it verbatim.

COMPACT BY DEFAULT: each task is a slim projection
(taskId/rev/title/status/owner/boardId/blockedBy/hasVerify/timestamps); pass
`full: true` (or `compact: false`) for the complete record.
