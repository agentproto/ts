# task_steward_status

Status of the task steward, the daemon's model-free keeper of the task ledger.
Read-only, and operator only (the journal spans every board): a session that is
not an operator delegate gets `{error: "operator only"}`; without a running
steward the tool answers `{error: "task steward not running"}`.

Argument: `limit` (0 to 100, default 20), the number of journal lines returned (0 returns none).

Reply:

- `mode`: `off`, `dry-run` (the default) or `apply`, from
  `defaults.tasks.steward.mode`.
- `lastDigest`: the last `task:digest` this run emitted (`ts`, `boardId` and
  the sizes of `closed`, `flagged`, `unblocked`).
- `counters`: per rule, how many decisions were `applied`, `dry-run`, `stale` or
  `skipped`.
- `journal`: the last decisions of `~/.agentproto/task-steward.jsonl`, oldest
  first. Each line has `ts`, `mode`, `outcome`, `rule`, `effect`, `key`,
  `taskId`, `boardId`, `before`, `after`, `evidence` and `detail`.

## What the steward does

It reacts to events, and sweeps once a day; no model is called.

| Rule | Event | Effect |
| --- | --- | --- |
| `pr-settled` | a linked PR merged | The task goes `done` (evidence `pr-merged`) only when none of its `spawn`, `claim` or `closing-word` PRs is still open, one is merged and none was closed unmerged. A task linked only by `mention` is never closed. |
| `pr-closed` | a linked PR closed unmerged | The task is flagged, not closed. |
| `session-ended` | a session exited | The task goes `done` only if rule `pr-settled` already holds. Otherwise `meta.reviewNeeded` is set and the task is released. Never `done` on a session end alone. |
| `prereq-done` | a prerequisite is done | A dependent whose last missing prerequisite it was is reported as unblocked. |
| `prereq-failed` | a prerequisite failed or was cancelled | The dependent is flagged, not unblocked. |
| `duplicate-key` | a scan | Of two open tasks with the same `idempotencyKey` on one board, the newer is cancelled with `closedReason: "duplicate"`. |
| `duplicate-probable` | a scan | Same board, creator, title and description, both untouched for 7 days: the newer is flagged, never cancelled. |

## The daily sweep

Once a day, and once at startup after the first duplicate scan, serialized with the event passes and subject to the same `mode`:

| Rule | Which tasks | Effect |
| --- | --- | --- |
| `sweep-stale` | `pending`, no live owner, `updatedAt` older than `staleDays` (default 14) | Flagged (`meta.flagged` reason `stale`). If nobody wrote to it for `closeAfterFlagDays` (default 7) after the flag, it is cancelled with `closedReason: "stale"`. Never `done`. |
| `sweep-expired` | `expiresAt` passed, no live owner | Same two steps, reason and `closedReason` `expired`. |
| `sweep-operator` | `in_progress` held by `operator` or `human`, untouched for `staleDays` | Flagged (`operator-held`). Never released or closed. |
| `sweep-lineage` | an open task on `tree:<root>` once the root's whole lineage (descendants and successors) has been finished for `treeQuietDays` (default 3) | Cancelled with `closedReason: "lineage-ended"` when it has no PR trail or verification. With an open PR, a `hold`, `awaiting_approval` or a `human` owner it is flagged `lineage-ended`, and moved to `orphanBoard` when one is configured (only a task the ledger accepts to write). A root replaced by a live successor hands its open tasks to the successor's `tree:` board instead, at once. |

Any write to a flagged task (`updatedAt` moves) clears the flag and restarts the countdown. A lineage is alive, and its board never closed, while any member is running, pinned (`keepAlive`) or idle-reaped and still resumable; a successor is found through `continuedTo`, `succeededBy` or `succeeds`. Any open task with an open PR, stale or expired, is flagged, never cancelled. A `lineage-ended` flag nobody answers is superseded by a stale or expired flag once the task qualifies, with a fresh countdown from that pass. The ledger refuses to write a `human`-owned, held or `awaiting_approval` task, so for those the sweep only journals a `notice` (effect `notice`) and lists it in the digest. Nothing is touched on a board in `excludeBoards`. Without a session registry the `tree:` rules do not run.

In `apply` mode the sweep emits one `task:digest` per board and day (none in `dry-run`, which only journals) with the lists capped to 5 examples and the real counts in `counts` (`closed`, `flagged`, `moved`). Its keys carry the day (`sweep-stale|flag|2026-06-15`), so a restart the same day writes nothing twice. A flag mark does not move `updatedAt`, so it never re-arms the idle wake of an `in_progress` owner.

Config, all read at each pass: `defaults.tasks.steward.staleDays`, `closeAfterFlagDays`, `treeQuietDays`, `orphanBoard` (default: none).

A flag is written on the task as `meta.flagged` (JSON `{reason, since, rule}`),
without changing its status or `updatedAt` (the last real movement; `rev` still moves, being the version), and not rewritten while the
same reason is already there. The `inflight` view lists it under `toResume`.

It never touches a task owned by `human`, in `awaiting_approval`, with a
`hold`, or on a board in `defaults.tasks.steward.excludeBoards`.

## Modes, journal, digest

- `dry-run`: every decision is journaled with outcome `dry-run`; nothing is
  written.
- `apply`: writes go through the ledger's system write path with the `rev`
  seen at decision time. A task that moved meanwhile is journaled `stale` and
  not retried. The same occurrence (task, rule, evidence) is never applied
  twice, including across a daemon restart: applied keys are kept in `task-steward.keys`, next to the journal, which is rotated to `.1` at startup past 8 MB.
- Writes are attributed to the actor `steward` and do not wake `task-changed`
  follows. Moves are grouped per board into one `task:digest` event per
  `defaults.tasks.steward.digestWindowMs` (default 10 minutes), which a follow
  receives as the event kind `task-digest`. A window still open when the daemon stops is emitted at shutdown.

## Trying it on a live ledger

Leave the mode at `dry-run`, let the daemon run, then read this tool or the
journal file. Switch to `apply` with
`config_set defaults.tasks.steward.mode apply` once the decisions look right
(operator only).
