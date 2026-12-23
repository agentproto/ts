---
"@agentproto/runtime": minor
---

Add an event-driven task steward, model-free and in dry-run by default. From `pr:settled`, `session:exited` and `task:changed` it closes a task (`done`, evidence `pr-merged`) only when every PR linked by `spawn`, `claim` or `closing-word` is settled and at least one merged; flags a task whose linked PR was closed unmerged or whose prerequisite failed; reports dependents a done prerequisite unblocked; ends a session's tasks without ever closing them on the session end alone (`meta.reviewNeeded`, released); and cancels a same-`idempotencyKey` duplicate or flags a probable one. It never touches `human`-owned tasks, `awaiting_approval`, a `hold` or an excluded board.

Every decision is journaled to `task-steward.jsonl` in the daemon home (applied, dry-run, stale or skipped); an occurrence is never applied twice, even across a restart. Its writes carry the actor id `steward`, do not wake `task-changed` follows, and arrive as one `task:digest` event per board per window, which a follow receives with the new event kind `task-digest`.

New config `defaults.tasks.steward.{mode, excludeBoards, digestWindowMs}` (operator-only, `mode` defaults to `dry-run`) and the read-only operator tool `task_steward_status`. The ledger gains the in-process `applySystemNote` write.
