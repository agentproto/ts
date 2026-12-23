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
closedReason, hold, verification, prs, releasedAt, expiresAt). `prs` lists the
linked pull requests (`url`, `number`, `linkedBy`, and once settled `state` /
`mergedAt`). Pass `full: true` (or `compact: false`) for the complete record.

`view: "inflight"` swaps the listing for a read-only, per-board report (no
write, no event) of OPEN tasks. Combining it with `status` or `includeClosed`
is refused with an error; `staleDays` without the view is refused; `limit`/`cursor`/`full`/`fields` do not apply. The
reply is `{boardId, inProgress, toResume, waiting, blocked, toDecide,
toConfirm}`; each section is `{total, items}` with the 20 oldest items.

An item always has `taskId`, `title`, `boardId`, `status`, `since` (ISO),
`ageSeconds` and `reason`; `owner` appears on owned tasks, `ownerName` and
`lastActivityAt` on live in-progress ones, `holdKind` on held ones and `prUrl`
on `toConfirm` ones when known.

A task appears in ONE section, first match wins, in this order:
1. `toConfirm`: a PR linked by `mention` (`linkedBy: "mention"`) has merged.
2. `waiting`: `awaiting_approval`, or a `hold` (kind, reason, since).
3. `toDecide`: `readiness: prereq-failed`.
4. `blocked`: `readiness: waiting`.
5. `toResume`: released tasks (owner died, daemon restart, or a manual
   release via `owner: null` or `status: pending`; age from `releasedAt`), `in_progress` with no owner, whose owner
   session is gone or retired, or owned by `operator`/`human` with no update
   for `staleDays` (default 7), or flagged by the task steward (`meta.flagged`,
   reason `flagged: <why>`, age from the flag's `since`).
6. `inProgress`: `in_progress` with a live owner session.

Over HTTP: `GET /tasks/inflight?boardId=&staleDays=`.
