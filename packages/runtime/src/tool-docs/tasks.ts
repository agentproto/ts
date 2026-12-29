import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `task-tools.ts` (every tool claim), `docs/mcp-tools/task_create.md`
 * and `task_update.md`, `docs/cli/verbs/task.md` (CLI), `tool-profiles.ts`.
 */
export const tasksToolDoc = defineToolFamilyDoc({
  family: "tasks",
  title: "Shared task ledger",
  summary:
    "Create, list, claim and update tasks on a shared board, with compare-and-set revisions so two agents never take the same task.",
  whenToUse: [
    "A supervisor splits work into claimable tasks for its executors.",
    "An agent claims a task before working on it and reports done, failed or blocked.",
    "A task must only close when a gate (shell check or judge agent) passes.",
    "Check what the daemon's task steward closed or flagged from linked PRs (`task_steward_status`; dry-run until set to `apply`).",
  ],
  workflow: [
    "Call `task_create` (leave `owner` out to make it claimable); the board defaults to your lineage board.",
    "Call `task_list` and read each task's `rev`; `task_claim` with that `rev` makes you the owner (`in_progress`).",
    "An idle session owner gets one reminder per in_progress revision after 60 minutes. Set task_create meta.idleWakeMinutes to a string from 1 to 1440, or 0 to disable.",
    "Work, then `task_update` with the latest `rev` and `status: done` (or `failed`).",
    "On `{conflict: true, current}`, re-read `current` and retry with its `rev` or pick another task.",
  ],
  cliCommands: [
    {
      verb: "task",
      command: "agentproto task list --include-closed",
      note: "Same ledger from a shell, acting as the operator on the workspace board; `task create|claim|update` mirror the tools.",
    },
  ],
  seeAlso: ["policies", "agent", "ap-tasks"],
  tools: {
    task_create: {
      effect: "write",
      examples: [
        {
          label: "A claimable task",
          args: { title: "Fix the flaky retry test", description: "See packages/core/src/retry.test.ts" },
          outcome: "Returns the task with `taskId`, `rev`, `status: pending`, `boardId`.",
        },
        {
          label: "A task that only closes when the tests pass",
          args: {
            title: "Add pagination to the list endpoint",
            owner: "self",
            verify: { command: "pnpm", args: ["--filter", "@example/api", "test"], timeoutMs: 300000 },
          },
          outcome:
            "A `status: done` report parks as `verifying` until the shell gate exits 0 after your turn ends. A judge gate is `{ judge: { harness, prompt } }`.",
        },
      ],
      returns: "`taskId`, `rev`, `boardId`, `status`; `existing: true` when an open task already had your `idempotencyKey`.",
      pitfalls: [
        "`idempotencyKey` dedupes per board: an open task with that key is returned (`existing: true`); a closed one answers `code: \"idempotency_key_closed\"` with its `taskId` and `status` — use a new key.",
        "`expiresAt` (ISO date) is stored on the task; nothing acts on it yet.",
        "`blockedBy` does not schedule anything; it only feeds the derived `readiness` on reads.",
        "A shell `verify` command must be an allowlisted command basename.",
        "`owner: \"self\"` keeps the task; leave `owner` out for anyone to claim it.",
      ],
    },
    task_list: {
      effect: "read",
      examples: [
        {
          label: "Open tasks on my board",
          args: { limit: 20 },
          outcome: "Compact rows (`taskId`, `rev`, `title`, `status`, `owner`, `blockedBy`, `hasVerify`, `readiness`, `closedReason`, `hold`, `verification`, `prs`, `releasedAt`, `expiresAt`, times) and a `nextCursor`.",
        },
        {
          label: "Failed tasks on a named board",
          args: { boardId: "tree:sess_0196a1b2", status: "failed", full: true },
          outcome: "Full records, including the `verification` stamp saying how each was closed.",
        },
      ],
      returns: "Tasks with the `rev` that `task_claim` and `task_update` need; `nextCursor`. `prs` lists the pull requests linked to a task: `url`, `number`, `linkedBy` (`spawn`: the session was spawned for the task, whether or not it owns it; `claim`: a session linked to the task through an earlier claim, not necessarily its owner now; `closing-word`: the PR says `Closes task_…`; `mention`: it only names the task and never closes it) and, once the forge reports it, `state` (`merged` or `closed`) and `mergedAt`. Links stay after the session that opened the PR is gone.",
      pitfalls: [
        "Closed tasks (done, failed, cancelled) are hidden unless `includeClosed` or a closed `status` is given.",
        "Read `verification` verbatim on a done task: a self-report, a gate, an `evidence` stamp (merged PR, gate or artifact, closed by the daemon) and a human decision are different evidence.",
        "`readiness` is derived from `blockedBy`: `ready`, `waiting` (a prerequisite is not done) or `prereq-failed` (a prerequisite was cancelled). It is not a status.",
        "`closedReason` says why a task was closed without being completed (stale, lineage-ended, duplicate, pr-merged, denied, expired). A task the steward flagged carries `meta.flagged` (`reason`, `since`, `rule`) and shows in the `toResume` section. A task with a `hold` (needs-input or external) is parked: the daemon will not close it for you.",
        "`view: \"inflight\"` returns read-only sections instead of rows: `inProgress`, `toResume`, `waiting`, `blocked`, `toDecide`, `toConfirm`, each `{total, items}` capped at the 20 oldest. `staleDays` (default 7) sets when an `operator`/`human`-owned `in_progress` task counts as dropped.",
      ],
    },
    task_steward_status: {
      effect: "read",
      examples: [
        {
          label: "What did the steward decide lately",
          args: { limit: 10 },
          outcome: "The mode, the last digest, counters per rule and the last 10 journal lines.",
        },
      ],
      returns: "`mode` (`off`, `dry-run` or `apply`), `lastDigest`, `counters` (per rule: `applied`, `dry-run`, `stale`, `skipped`) and `journal`: one line per decision with `rule`, `outcome`, `before`/`after`, `evidence` and `detail`.",
      pitfalls: [
        "Operator only: the journal spans every board. The default mode is `dry-run`: decisions are journaled, no task is written; set `defaults.tasks.steward.mode` to `apply` for writes.",
        "A `stale` line means the task moved between the decision and the write; nothing was written and the steward does not retry on its own.",
        "The steward never writes a task owned by `human`, in `awaiting_approval`, with a `hold`, or on a board listed in `defaults.tasks.steward.excludeBoards`; a daily sweep only journals a `notice` for the first three.",
        "The daily sweep flags a task idle for `staleDays` (pending, no live owner), cancels it `closedReason: stale` or `expired` if nobody writes for `closeAfterFlagDays` after the flag, and cancels the open tasks of a `tree:` board whose lineage ended `treeQuietDays` ago (`lineage-ended`). Any write clears the flag. Never `done`.",
        "Its writes do not wake `task-changed` follows: a follow gets them in the board's `task-digest` event, once per `defaults.tasks.steward.digestWindowMs` (the sweep: once a day, capped, with `counts`).",
      ],
    },
    task_claim: {
      effect: "write",
      examples: [
        {
          label: "Take a task",
          args: { taskId: "task_0196a1b2", rev: 3 },
          outcome: "You become the owner and the task is `in_progress`.",
        },
      ],
      returns: "The updated task, or `{ conflict: true, current }` when someone moved first.",
      pitfalls: ["It only succeeds on a `pending` task with no owner and a matching `rev`. A conflict is not a claim: do not start the work."],
    },
    task_update: {
      effect: "write",
      examples: [
        {
          label: "Report done",
          args: { taskId: "task_0196a1b2", rev: 4, status: "done", note: "Merged in #123" },
          outcome: "With a declared `verify`, returns `verifying: true`; the gate decides after your turn ends.",
        },
        {
          label: "Close off an already-passed policy",
          args: { taskId: "task_0196a1b2", rev: 4, status: "done", evidence: { policyId: "pol_0196c3d4" } },
          outcome: "The passed policy stands in for the gate; nothing re-runs.",
        },
        {
          label: "Release a task you cannot finish",
          args: { taskId: "task_0196a1b2", rev: 4, status: "pending", owner: null },
          outcome: "Back to claimable.",
        },
      ],
      returns: "The updated task, `verifying: true` while a gate runs, or `{ conflict: true, current }`.",
      pitfalls: [
        "`hold: { kind: \"needs-input\" | \"external\", reason }` parks the task without a new status (owner, creator or operator); `hold: null` clears it. Reopening a done task clears `closedReason` and `hold`.",
        "An evidence refusal names the policy ID and leaves the task and revision intact. It reports `unknown` for an unavailable policy or `not_passed` with its status and any gate exit code or error.",
        "The owner sets status and releases itself; only the creator or operator edit fields, reassign, cancel or reopen a done task.",
        "`status: awaiting_approval` needs non-empty `approvalIds` and waits for a human decision.",
        "Moves are one legal step: `pending` → `in_progress` | `cancelled`; `in_progress` → `pending` | `done` | `failed` | `cancelled` | `awaiting_approval`; `awaiting_approval` → `in_progress` | `cancelled`; `done` → `pending` (reopen); `failed` and `cancelled` are terminal. A direct `pending` → `done` is refused with `invalid transition pending → done`: claim the task first (`task_claim`), then mark it done.",
      ],
    },
  },
})
