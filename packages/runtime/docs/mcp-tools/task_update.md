# task_update

Update a task (rev-CAS: pass the rev you last read; a mismatch answers
`{conflict:true, current}`). The OWNER sets status and releases itself
(`owner:null`); the CREATOR/operator also edit fields, reassign `owner`, cancel,
and reopen a done task (`status:"pending"`).

Status moves are one legal step at a time:

- `pending` → `in_progress` | `cancelled`
- `in_progress` → `pending` | `done` | `failed` | `cancelled` | `awaiting_approval`
- `awaiting_approval` → `in_progress` | `cancelled`
- `done` → `pending` (reopen, creator/operator only)
- `failed`, `cancelled` — terminal

`pending` → `done` is refused (`invalid transition pending → done`) on purpose:
a task must be claimed before it can be completed. Call `task_claim`, or move
it to `in_progress` (`status:"in_progress"`, or reassign and start it in one
write), then report `status:"done"`. The refusal names the moves allowed from
the current status.

`status:"done"` on a task with a declared `verify` does NOT close it
immediately — the reply says `verifying:true` and the gate decides after your
turn ends (green → done, red → stays `in_progress` with `lastVerifyError`; watch
`task:changed`). `evidence:{policyId}` closes it off an already-passed policy
without re-running anything. `status:"awaiting_approval"` parks the task on one
or more `approvalIds` (must resolve non-empty, in this write or already on the
task) — a human `approval:decided` on any of them then moves it on its own:
approved → `in_progress`, denied → `cancelled` (`closedReason:"denied"`). The
owner is never released while waiting, even across a restart.

Field detail cut from the schema lives here; each schema field description ends
with a pointer like `Details: tool_help {name:"task_update", topic:"artifacts"}`.

## hold

`hold:{kind:"needs-input"|"external", reason}` parks a task without a new
status (`since` is stamped); `hold:null` clears it. Owner, creator or operator
may set it. A held task is left alone by internal system writes; the change is
announced as `task:changed` with `change:"flagged"`.

## evidence

With `status:"done"`: an already-PASSED completion policy standing in for the
gate — `{ policyId }` is stamped verbatim, nothing re-runs.

## artifacts

Replace the evidence trail: session artifacts
(`{ sessionId, key, sha256 }`) and/or approval payload pointers
(`{ approvalId }`). Owner-settable, like `note`.
