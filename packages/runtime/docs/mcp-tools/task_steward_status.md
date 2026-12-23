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

It reacts to events; no model is called.

| Rule | Event | Effect |
| --- | --- | --- |
| `pr-settled` | a linked PR merged | The task goes `done` (evidence `pr-merged`) only when none of its `spawn`, `claim` or `closing-word` PRs is still open, one is merged and none was closed unmerged. A task linked only by `mention` is never closed. |
| `pr-closed` | a linked PR closed unmerged | The task is flagged, not closed. |
| `session-ended` | a session exited | The task goes `done` only if rule `pr-settled` already holds. Otherwise `meta.reviewNeeded` is set and the task is released. Never `done` on a session end alone. |
| `prereq-done` | a prerequisite is done | A dependent whose last missing prerequisite it was is reported as unblocked. |
| `prereq-failed` | a prerequisite failed or was cancelled | The dependent is flagged, not unblocked. |
| `duplicate-key` | a scan | Of two open tasks with the same `idempotencyKey` on one board, the newer is cancelled with `closedReason: "duplicate"`. |
| `duplicate-probable` | a scan | Same board, creator, title and description, both untouched for 7 days: the newer is flagged, never cancelled. |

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
