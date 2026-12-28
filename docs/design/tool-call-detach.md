# Tool-call detach: a long tool call becomes a job, the caller is woken with the report

Date: 2026-12-22

Status: **design. Slice 1 landed in three parts (foundation, session state, wrapper and tools). Host default `never`.**
Scope: agentproto daemon (`packages/runtime`), English docs.

**How this was checked.** The "what exists" sections come from reading the
code on `main`, not from running it. Section 11 lists what must be confirmed
by a test before the matching slice merges. AIP citations of the form
`specs/aip-*.mdx` refer to the canonical `agentproto/agentproto` repository.

**Naming.** "Deferred tools" already means tools hidden from `tools/list`
(`packages/runtime/src/tools/deferred-tools.ts`). This design uses **detach**
for the new behaviour and **tool job** for the detached call, so the two never
collide.

---

## 0. The problem

A session that calls a daemon tool is blocked until the tool answers. Three
things follow from that today:

1. **Long work blocks the turn.** An imported MCP call, a review, an app tool
   or a gc run can take minutes. The agent can do nothing else, and the call
   may hit the MCP client timeout (about 60 s) before the work ends.
2. **Waiting is a loop.** `inbox_wait`, `approval_wait` and `session_monitor`
   cap at 45 to 49 s and return `timedOut`. The agent calls again, and again.
   If the approval never comes, the agent spends its turn doing nothing.
3. **Every tool solves it alone.** Six tools share the job registry and have
   a `wait: false` / `waitMs` option with a dedicated `*_status` poll tool
   (`branch_gc`, `worktree_gc`, `session_gc`, `sandbox_checkpoint_gc`,
   `session_wrapup_plan`, `session_wrapup_apply`); `review_run` has its own
   `review_status`. Each new long tool would need
   the same pair, and none of them tells the caller when the work is done.

The target behaviour, for every harness, with no change in the adapters:

> A tool call that is still running after N seconds returns at once with a
> job id. The session keeps working. When the job settles, the daemon wakes
> the session with a short report. A call, a tool or a session can be forced
> to stay synchronous.

This holds for tools that work **and** for tools that wait. An agent that asked
for an approval should be able to move on and be prompted again when the
decision lands, which is the behaviour an operator expects.

## 1. What exists today, and what we reuse

| Mechanism | What it does | Verdict |
|---|---|---|
| **Registration proxies** in `mcpServerFactory` (`packages/runtime/src/index.ts`): `withToolDenyGate` (`tools/tool-deny-gate.ts`), `withDeferredTools`, `withToolSubset`, `withToolExclusion` | `Proxy` around the per-request `McpServer` that intercepts `server.tool` / `server.registerTool`. Only the deny gate wraps the handler, and it only decides before the call. It never sees a duration or a result. | **Reuse the seam.** The detach wrapper is one more proxy of the same shape. It is not folded into the deny gate, which is a security gate and is absent when the caller is unknown. |
| **`withBrowserObservers`** (`browser/observers.ts`) | The only wrapper that measures a call and sees its result, for `browser_*` tools only. | Precedent for an after-call wrapper. Not generalised here. |
| **`docs/design/tool-hooks-enrichers.md`** | Design only. Specifies `withToolHooks` on this same seam, with a module-scope `WeakSet<McpServer>` for install-once. | **Share the seam and the install rule** (section 3.1). Neither design waits for the other. |
| **Background job registry**, `createBackgroundJobRegistry` (`automation/background-jobs.ts`) | Module-scope job map plus result files on disk, a `waitMs` race (`timedOutWaiting`), `backgroundView` / `progressView`. Used by six tools (section 0). Poll only: no caller field, no completion callback, a status union of `running`, `done`, `failed`, results kept 1 h, and running jobs lost on a daemon restart. | **Extend it**, do not fork it: add the caller, a settle callback and a durable "running" record (section 4). |
| **Background-task wake**, `queueBackgroundTaskWake` / `fireBackgroundTaskWake` (`sessions/sessions.ts`), prompt text in `automation/background-task-wake.ts` | When a harness-native background task settles on an idle session, the registry waits a grace window, then calls `enqueuePrompt(..., { source: "background-task", queue: true })`. Private closures, fed by driver events only. | **Reuse the report format and the coalescing idea.** The delivery call is the same one; the trigger is new. |
| **Approval wake**, `wireApprovalWake` (`approvals/wake.ts`) | On `approval:decided`, sends a notice to the requester, when the request was made with `wake: true`. | **Extend** (section 5.2). This already is "the approval arrives later, prompt me again", with three gaps. |
| **`session_follow`** (`orchestration/session-follow.ts`, `session-follow-store.ts`) | Durable standing subscription that sends digests and can revive a dead follower. | **Extend with a one-shot form** for `session_monitor` (section 5.3). |
| **`registry.enqueuePrompt`** (`sessions/sessions.ts`) | Starts a turn on an idle session, queues behind a busy one with `queue: true`, resumes a dead or idle-reaped session, supports `coalesceKey` and `dedupeKey`. | **This is the delivery path.** `sendMessage` is not: it throws on a session that is not running. |
| **MCP Tasks, AIP-78 TURN-TASK** (`mcp-modern/tasks.ts`) | Projects one session turn as an MCP task for `agent_start` / `agent_prompt`, for clients that declared the extension. The client polls. | **Disjoint.** Those two tools are excluded from detach when the call is answered as a task (section 6). |
| **`tools.modes`** (`tool-mode/`) | Per-target approval mode (`auto`, `approve`, `bypass`), keyed by target id. Native tools are not accepted today. | **Reuse the target-id grammar** (`permissions/target-id.ts`), not the record: a mode means approval authority. |

No code, doc or changeset on `main` describes an automatic detach, a soft
timeout or a promote-to-background behaviour.

## 2. Model

### 2.1 The three modes

| Mode | Behaviour |
|---|---|
| `auto` | The call races the tool against `afterMs`. Finished first: the normal result. Still running: the detached result, and the work continues as a tool job. **Default.** |
| `never` | The call is synchronous, as today. |
| `always` | The call returns the detached result at once. |

### 2.2 Resolution

**First, the floor.** The hard `never` set of section 6 is evaluated before
anything else. A call that falls in it is synchronous, and no argument,
session option or config entry can change that.

For every other call, the most specific setting wins:

1. **The call**: an optional `detach` argument (section 2.4).
2. **The session**: `detach` in the spawn options, stored on the descriptor.
   **Not populated in slice 1**: no spawn option exists yet, so this layer
   is always empty and the resolver skips it.
3. **The tool**: `tools.detach` in `config.json`, keyed by target id.
4. **The built-in defaults**: a small table in code that gives a starting
   mode and threshold to the long-work list and the wait family. It only
   holds defaults, never a prohibition. A third table, the run family
   (`BUILTIN_DETACH_RUN_TOOLS`, one entry per run tool, added by that tool's PR),
   keys a tool name to a setting and a predicate `waits(args)`. Its setting
   applies only to a call for which the predicate is true (a throwing
   predicate counts as false). A call of such a tool that does not wait stays
   synchronous whatever the session, `tools.detach` or the host default says,
   because its fast answer carries an id the caller needs (resolution layer
   `run-no-wait`). This is not a floor: the call's own `detach` argument or
   `_meta` still overrides it. The resolver stays pure: it receives the call
   arguments in `DetachResolveInput.args` and runs the predicate itself.
5. **The host default**: `tools.detachDefault`, `{ mode: "auto", afterMs: 15000 }`.

```jsonc
{
  "tools": {
    "detachDefault": { "mode": "auto", "afterMs": 15000 },
    "detach": {
      "agentproto/approval_wait": { "mode": "auto", "afterMs": 10000 },
      "agentproto/inbox_wait": { "mode": "auto", "afterMs": 10000 },
      "agentproto/command_execute": { "mode": "auto", "afterMs": 30000 },
      "browser/*": { "mode": "never" }
    }
  }
}
```

Keys follow the existing target-id grammar: `agentproto/<name>` for a native
tool, `<alias>/<tool>` for an imported one, `app:<id>/<tool>` for an app tool,
with a trailing `*` for a whole namespace. The record is read on every call
and applies hot, like `tools.modes`.

`afterMs` is bounded to 1000 to 45000. The upper bound keeps the detached
result inside an MCP client's own timeout.

### 2.3 The detached result

```jsonc
{
  "detached": true,
  "jobId": "tj_9f3a1c2e",
  "tool": "mcp_imported_call",
  "startedAt": "2026-12-22T10:04:11.000Z",
  "hint": "Still running. You will be prompted with the result when it settles. Keep working; do not poll. tool_job_get reads it on demand."
}
```

The shape is the same for every tool, so a harness or a skill learns it once.
A detached result always means the caller will be prompted: a call with no
caller session is never detached (section 6).

### 2.4 The per-call override

A model can only set tool arguments, never request `_meta`. The wrapper
therefore adds one optional argument, `detach: "auto" | "never" | "always"`,
to the input schema of the tools it may detach, at registration time. A tool
in the floor of section 6 gets no such argument.

To keep `tools/list` small, slice 1 injects the argument only on the tools of
the built-in defaults table (the long-work list and the wait family). A
client that identified its session can also send
`_meta["io.agentproto/detach"]`, which works on any tool outside the floor.
Everything else is steered per tool or per session.

Exposed app tools (`<prefix>_<name>`, section 7) detach by default through the
`app:*` built-in but get **no** `detach` argument: steer them per tool with a
`tools.detach` key `app:<appId>/<tool>`.

### 2.5 The report

When a job settles, the caller is prompted once:

```text
[tool job tj_9f3a1c2e completed] mcp_imported_call (alias "crm", tool "export_contacts"), 3 min 12 s.
Result (first 2 000 characters):
...
Full result: tool_job_get { "jobId": "tj_9f3a1c2e" }
```

- Delivery is `registry.enqueuePrompt(callerSessionId, text, { queue: true, source: "tool-job:<id>", coalesceKey: "tool-job:<sessionId>", merge })`.
- **Batching is done in two places**, because `coalesceKey` alone replaces
  the waiting item (newest wins) and only acts on the queue arm:
  - the report module holds settled jobs of one session for a short window
    (2 s) and sends one prompt for the batch, so an idle session does not
    start one turn per job;
  - the `merge` callback concatenates the report blocks when a batch arrives
    while an earlier one is still queued behind a busy turn.
- **Idle** session: a turn starts. **Busy** session: the report waits in the
  prompt queue and is delivered at turn end.
- **Dead or idle-reaped** session: `enqueuePrompt` resumes it. This is the
  reason the report does not go through `sendMessage`.
- The source is added to `AUTOMATED_SOURCE_RE`
  (`automation/session-retirement.ts`), so a retired session with a successor
  is not revived as if a person had written to it.
- A session that is **awaiting an answer** to a structured question needs two
  new protections; neither exists today. The `tool-job:` source gets the
  exemption `child:` sources have (`isChildPromptSource`,
  `sessions/prompt-queue.ts`), so the report is never matched as the answer.
  That exemption alone is not enough: the prompt would still start a turn,
  which clears the pending question. The report module therefore **holds**
  the batch while the session has a pending question and sends it once the
  question is answered or dropped.
- Failure and cancellation use the same block with `failed` or `cancelled`
  and the error text.

## 3. The wrapper

### 3.1 Where it installs

In `mcpServerFactory`, as a sibling proxy applied on top of the gated server:

```text
SDK  <-  denyGate( detach( handler ) )
```

A refusal is therefore immediate and never becomes a job. The wrapper is
installed only when the request carries a trusted `callerSessionId`: without a
caller there is nobody to wake. That single rule also keeps the in-process
`dispatchTool` path (cron, routines, workflow tool steps, `app_tool_call`)
synchronous, because it builds its server without a caller and expects a
result, not a job id.

Like the planned `withToolHooks`, the proxy keeps a module-scope
`WeakSet<McpServer>` and refuses to wrap a server twice. When both designs are
implemented, the order is `denyGate(detach(hooks(handler)))`: a hook observes
the real result, whether it reached the caller inline or through a job.

### 3.2 What it does on a call

1. Resolve the mode (section 2.2). `never`: call the handler and return.
2. Start the handler inside the job registry, with the caller, the tool name
   and the redacted arguments.
3. Race the handler against `afterMs` (0 for `always`) and against the
   request's abort signal.
4. Handler first: return its result untouched. The job entry is dropped, so a
   short call leaves nothing on disk (the tool-job registry runs in the
   `lazyFile` mode; the six existing tools still write a file for every run).
5. Timer first: write the durable "running" record (`markDetached` is async and resolves once the file is on disk), mark the session as
   waiting on the job, return the detached result.
6. On settle: store the result, send the report, clear the waiting mark.

The handler keeps the `extra` object it was given. After a detach, its abort
signal no longer follows the request: it is replaced by a signal owned by the
job, which fires on `tool_job_cancel` and on session kill.

### 3.3 Inner timeouts

A detached call is still subject to the tool's own hard limit. An imported
call with no configured timeout stops at the MCP SDK default of 60 s, and
`command_execute` stops at its `timeoutMs` (600 s at most). Detach does not
lift these. Slice 1 raises the imported-call default when the resolved mode
is not `never`, and the family docs say which limit applies.

## 4. Tool jobs

One registry for all tools, at module scope, built on
`createBackgroundJobRegistry` with three additions:

- **Caller**: `callerSessionId`, tool name, target id and redacted arguments
  on the job.
- **Settle callback**: used by the wrapper to send the report.
- **Durable running record**: `<agentprotoHome>/tool-jobs/<id>.json` is
  written at detach time, not only at the end. At boot, a record still marked
  running is settled as `failed` with reason `host-restart` and reported to
  its caller. This mirrors the `host-restart` outcome of AIP-78.

Three tools, one family doc (`tool-docs/tool-jobs.ts`):

| Tool | Effect |
|---|---|
| `tool_job_get` | Status, progress and, once settled, the full result. A caller reads only its own jobs and those of its descendants; `tool_job_get` also reads the jobs of a session it succeeds (`continuedTo` chain). |
| `tool_job_list` | The caller's open and recent jobs. |
| `tool_job_cancel` | Aborts the job's signal and settles it as `cancelled`. |

Results are kept 24 h. That is a change: today's retention is 1 h
(`JOB_RETENTION_MS`). The sweep mechanism is reused, with the longer window
for this registry only. A session may hold at most 16 open jobs; past that,
the call stays synchronous and says why.

**Cancel.** `tool_job_cancel` aborts the job's signal and settles the job
`cancelled`, then waits up to 3 s to see whether the handler really ended. The
answer carries `stopped`: `true`, or `false` with a note when the tool ignores
its abort signal and may still be running (the job record gets the same
`stopped` field). `command_execute` kills its process group on abort,
`mcp_imported_call` passes the signal to the upstream call.

**Several daemons on one home.** Each running record carries `ownerPid`; the
boot sweep skips a record whose owner is another live process. A reused pid
can protect a stale record from the sweep; that is accepted.

**Statuses.** `BackgroundJob.status` is `running | done | failed` today. This
design adds `cancelled` (section 4, `tool_job_cancel`) and `timed-out`
(section 5), so the registry and its view types are extended for both.

**Session state.** An open job is a new `waitingOn` kind, `tool-job`
(`sessions/waiting-on.ts`), so the session lists and status views show what a
quiet session is waiting for. `hasSessionWait` (`automation/idle-reaper.ts`)
counts it, so the idle reaper spares the session. Without this change a
session that returned early could be reaped before its report: today the
reaper ignores follows, the inbox and, outside sandboxes, background tasks.

## 5. The wait family

For a tool whose whole job is to wait, keeping the handler alive is the wrong
implementation: its timeout is capped below a minute, and an orphaned
`inbox_wait` waiter **consumes** the message it was waiting for. For these
tools the detach step converts the wait into a subscription, and the existing
event path does the waking. The caller sees the same detached result and gets
a report of the same shape.

Each tool of the family registers a small adapter next to its handler
(`tool-jobs/wait-adapters.ts`, `registerWaitAdapter(tool, adapter)`):

```ts
interface ToolJobHandle {
  readonly jobId: string
  readonly callerSessionId: string
  readonly signal: AbortSignal // fires on cancel, session kill and expiry
  settle(result: unknown): void // job `done`; the first call wins
  fail(error: unknown): void // job `failed`
  timeOut(reason?: string): void // job `timed-out`
}
interface WaitDetachAdapter<Args> {
  /** Called at the threshold: arm the wake. The wrapper releases the blocking wait right after. */
  subscribe(args: Args, job: ToolJobHandle): Promise<void>
  /** Called once when the job ends, whatever the way. */
  unsubscribe(job: ToolJobHandle): Promise<void>
}
```

The rules, which the code relies on:

1. **Process-level only.** One MCP server is built per connection, so a tool's
   registration runs again and again, and the last adapter registered serves
   every connection (re-registering replaces; the returned function removes
   only its own registration). An adapter uses only process-level
   dependencies and takes the caller from `job.callerSessionId`, never from
   the closure of its registration.
2. **Armed synchronously.** `subscribe` arms its subscription before its first
   `await`. The wrapper marks the job detached, calls `subscribe` and releases
   the handler in the same synchronous step, so no event falls between the two.
3. **Release.** The wrapper aborts the handler's `extra.signal` with a
   `WaitReleasedError` (`isWaitRelease(signal)` tests for it). A handler
   released with nothing to return throws the signal's reason, and that
   rejection is ignored. A value it returns instead is a genuine result (the
   event won the race): it settles the job and the subscription is dropped.
   That is how a message already consumed by the waiter is never lost. Any
   other rejection fails the job. After conversion the job's `run` promise
   settles through the handle or through a genuine handler result, whichever
   comes first (one flag across `settle`, `fail`, `timeOut` and the handler's
   result). A late return of a handler that ignored its signal is ignored only
   once the job has ended; while the job runs, it is a genuine result.
4. **Unsubscribe exactly once** per `subscribe` call (successful or not), on
   every way the job ends except the daemon stopping: settled by the adapter, a
   genuine handler result, cancel, session kill, expiry. It is idempotent and
   must not throw.
5. **Arm everything before the first `await`, nothing after it.**
   `unsubscribe` does not wait for the promise of `subscribe` (which may be
   slow or never settle), so it may already have run when `subscribe` resumes.
   A `settle` or `timeOut` called inside `subscribe` leads to `unsubscribe`
   after the synchronous part of `subscribe` returned.
6. **`canDetach` (optional).** `canDetach(args, callerSessionId)` is asked by
   the wrapper at the threshold (also for `always`), just before the
   conversion and in the same synchronous step. Absent or true: convert. False
   means nothing will ever wake the caller, so the call stays synchronous:
   the handler is not released, no job is left and nothing is subscribed (like
   the cap branch), but it keeps following the request abort and there is no
   cap note. A throw counts as false. It is not asked for a call
   that returns before the threshold.

A `subscribe` that rejects or throws settles the job `failed` with that error,
and it is reported. A job at the cap of section 4 stays on the synchronous
path. A job that already settled when the threshold fires is not converted: the
call returns the detached result and the job is reported as already settled. `tool_job_cancel` answers
`stopped: true` for a converted wait whose handler ended on the release.

**Restart.** The boot sweep adds nothing for these jobs: a job found running at
boot is reported as `host-restart`, as for any tool. A subscription kept on
disk (an approval's wake target, a one-shot follow) survives the restart and
then delivers by its own path.

**Superseded caller.** When the caller's row is replaced by a successor (a restart,
a migrate, a continue-fresh: the registry's `continued` retirement event, raised
synchronously when the successor is adopted and before any kill of the old row),
its open jobs move to the successor: `callerSessionId`, the per-caller open count
and the durable record change, and the reports still waiting in the batch (open
window, held for a question, retry, or in flight) are re-keyed to it. What moves is
what had already detached, plus reports waiting or in flight. A call that had not
detached yet ends with its request: a real restart closes the old request, and an
aborted request before the threshold ends the call as for any tool (the job is
dropped, nothing is left open). The registry still changes the caller of such a job
whose request survives, so it never reports to a retired row, and the cap and
`canDetach` then read that current caller. The kill that follows finds nothing to cancel or drop, and a sandbox
restart (the old row is never killed) is covered by the same event. Rule 7 of the
wait family: read the caller live (`job.callerSessionId`); a store kept outside the
process under the caller's id is re-pointed by the adapter's optional
`retarget(job, fromSessionId)`. An operator "retire with successor" kills first
(`operator-stopped`, `automation/session-retirement.ts:137`) and only then calls
`markRetired` with `cause: "killed"` and a `continuedTo` (line 138), so its jobs are
cancelled before any event and the hand-over, which reacts to `cause: "continued"`
only, would not fire anyway: not covered, on purpose, the operator asked to stop it.
Two limits, accepted. The cap of 16 open jobs is not re-checked on a move: a
successor can hold more until its count drops (new calls then stay synchronous with
the cap note). The move is made in memory first and the record is rewritten after: a
daemon stop between the two leaves the record under the old id, and the boot sweep
reports that job to a row that no longer exists, so that report reaches nobody.
Settled jobs that were already reported stay under the old id; `tool_job_get`
(not `cancel`, not `list`) lets a successor read them by following `continuedTo` from
the job's caller row (bounded, cycle-safe): a resumed transcript may carry a cut
report that points at `tool_job_get`. A caller row no longer in the registry gives
`not_found`; labels, cwd and parent are never used for this.

### 5.1 `inbox_wait`

At the threshold the waiter is released without consuming anything (the
handler throws the release reason, or returns the message the waiter had
already taken, which is a genuine result). A message that arrives later takes
its normal path: a turn, or the queue. Implemented in
`messaging/inbox-wait-adapter.ts`:

- `subscribe` listens to `session:message` on the session event bus for
  `job.callerSessionId`, reads the message with `findReceivedMessage` (the bus
  event carries no `correlationId`), applies the tool's own filter
  (`matchesMessageFilter`) and settles the job on the first match;
- the report names the message (id, sender, kind, correlation id, a short
  excerpt) and `pendingChildren`. It does not consume or ack anything: the
  message is delivered separately by its own path, and the report says so. The
  report is the single prompt this feature adds; the message keeps its own
  delivery (a turn, a steer, or the inbox);
- the bus emits `session:message` at arrival for a message handed to a waiter,
  parked in an inbox or queued behind a busy turn, and at delivery for a steer
  (stamped `delivered`, emitted once). The adapter reacts to the first edge it
  sees and the job settles once;
- an optional `wakeAfterMs` (1000 to 86400000), counted from the moment the
  call detaches: the job settles as `timed-out` and the report lists the
  pending children (or says there are none). Without it a detached wait has
  no time limit. No effect on a call that returns synchronously. The timer is
  cleared on unsubscribe;
- a second blocking `inbox_wait` by the same caller while a job is open takes
  the message as before (the live waiter goes first); the open job sees the
  arrival edge too and settles, so its report may name a message that call
  already returned. One report, nothing lost;
- messages already in the inbox are still returned synchronously, also with
  `detach: "always"`.

`fyi` messages never wake a detached wait, whatever the filter. This differs
from the blocking wait, which does take a matching `fyi`. `timeoutMs` bounds
only the blocking part: below the threshold the call keeps the synchronous
answer, and at exactly the threshold (10 000 ms by default) which one wins is
not guaranteed.

A coalesced notice (`enqueuePrompt` with `merge`) emits the merged envelope on
the bus (`sessions.ts`, coalesce-in-place), so a `kind`, `from` or
`correlationId` filter is applied to that merged envelope, not to the notice
that was folded into it. Two open jobs of one caller whose filters overlap
both settle on the same message; their reports are two blocks, batched in one
prompt.

### 5.2 `approval_wait`

The wake of `approvals/wake.ts` is the right mechanism. Three gaps close:

1. **Late subscription.** `engine.addLateWake` adds a wake target to an
   existing pending record, `engine.removeLateWake` removes it. The target is
   stored in `lateWake`, apart from `wake` (which only the requester sets and
   which is never overwritten): one per session, carrying the tool job id, and
   only that job removes it. A record that is not pending refuses it. The field
   is on the record, not in the pinned payload, so the signed digest does not
   move.
2. **Every terminal state.** The wake fires on `approval:expired` and
   `approval:cancelled` as well as `approval:decided`, with a notice that names
   the real outcome. Targets are `wake` plus the late targets, resolved to live
   sessions and deduplicated: one session gets one prompt. A late target whose
   job is still open settles the job (`wait-adapter.ts#settleApprovalWaitJobs`,
   called by the wake) and gets no notice. A requester that cancels its own
   approval is not told about its own act: the record carries `cancelledBySession`,
   and the woken session that is that session is skipped (an operator's cancel
   skips nobody); its open job still settles. A delegated answer
   (`recordDelegatedAnswer`, which sets the record's own `delegatedAnswer` field,
   never read from the free-text cancel reason) withdraws the approvals
   linked to a permission or workflow step that WAS answered, and the requester
   learns the answer by its own path (the permission answer, the workflow
   resuming): its `wake` gets no notice. A session that joined by `approval_wait`
   and has no open job gets a notice that says the request was handled by a
   delegated answer; an open job always settles with the record.
3. **Expiry needs a timer.** The engine arms a timer at request time and, for
   restored pending records, at boot, so an approval nobody reads still emits
   `approval:expired`. It is cleared on every terminal transition, clamped to
   the 32-bit `setTimeout` limit (it re-arms), unref'd. A record already past its
   expiry at boot expires on the next tick, after the host wired the wake. The
   lazy check on read stays: exactly one `approval:expired` per record. An
   `expiresAt` that does not parse is expired on read, so its timer fires at
   once. The host defers the boot timers (`deferBootTimers`) and arms them with
   `armBootTimers()` after the reach router, the chat bridge, the follow-up
   projection and the bureau bridge subscribed: at the first boot each
   already lapsed pending record gets its expiry event, and a `wake` target its
   one notice.

The notice of a late waiter names the approval id and the outcome, not the
title (written by whoever raised the approval, sent as the system); the
`wake` notice is unchanged. Every read of the engine (`get`, `list`, the
results of decide, cancel and consume, so the tools and the HTTP routes) leaves
`lateWake` out, since it names other sessions and jobs; `getLateWake` reads it.
What lands while a decision is being signed (a target removed, a consume) is
kept: the tail re-reads the record and adds only the signature. A decision whose
signing fails ends the open detached waits as failed (`onFinishError`).

The adapter registers in `registerApprovalTools`. `subscribe` adds the late
target and keeps the job in a process-level table, synchronously; a record no
longer pending at `subscribe` settles the job at once. `unsubscribe` removes
the target of that job. `engine.wait` takes an abort signal, so the release
frees its waiter; a released handler that already holds a decided record returns
it, one that holds a still pending record throws the signal's reason.

A daemon restart ends the job (boot sweep, `host-restart`) but not the persisted target:
the decision then reaches the session as a plain notice. A restart of the SESSION moves the job
and `retarget` re-points the persisted late target to the successor, so the job report is its one prompt. Calling the wait again
replaces the target of that session, so there is never more than one.

Result: an agent calls `approval_wait`, gets the detached result after ten
seconds, continues, and is prompted on approval, refusal, cancel or expiry.

### 5.3 `session_monitor`

At the threshold (10 s) the call first asks `canDetach`: it is true when at
least one watched session other than the caller is still expected to do
something, i.e. its status is `starting`, or it is alive and busy, or alive
with a non-empty prompt queue, or alive and holding an open tool job (a
supervisor that detached its own wait looks idle but will be woken), or the
event is `exited` and the session is alive. Otherwise (a child whose turn
ended just before the call, dead or unknown sessions, only the caller) nothing
could ever wake the caller, so the call stays a short blocking wait and answers
exactly as today (`timedOut`, which the agent can act on) instead of detaching
for up to the follow's lifetime. The two `job.fail` guards stay as a second
line of defence. When it is true the call registers a **one-shot follow** for
the caller: the follow store gains `once: true` (persisted, absent on old records,
not an argument of `session_follow`). The follow watches the resolved ids
(children of the caller included: `excludeFollowerChildren: false`), with
`batchMs: 0`, `skipEmptyTurns: false` and the events that match the tool's
`event` argument exactly (`turn-end` is turn-end and awaiting-input; `exited`
is exited and crashed). Its key is derived from the event, the watched set and
the job id, so two open monitors of one session both settle; a one-shot follow
left on disk by a previous daemon for the same event and set is replaced when
the wait is called again.

When the follow fires, the follow engine first asks `session-follow-once.ts`
whether a job holds it: a `skip` (the job waits for another event kind) leaves
the follow armed. For any other answer the engine removes the follow
synchronously (`consumeOnce`), before any delivery. If a job holds it the job settles with the payload a blocking
`session_monitor` returns on a bus hit (`session-monitor-result.ts` is the one
copy, including the `isError` treatment of an empty or failed turn) and no
digest is sent. If not (daemon restart: the follow survived, the job did not)
the ordinary digest goes out through the path that revives a dead follower. A
job that already ended (cancelled, killed) but whose `unsubscribe` has not run
yet swallows the event: no digest. A one-shot follow neither claims an event
from a standing follow of the same follower nor loses it to one (so a standing
follow on the same event is a second prompt, by design), is never merged with
one, has its own digest batch (never collapsed into a standing follow's, never
held back by its window), and triage never drops or downgrades it.

The job settles only on an event the blocking wait would have returned on: a
`session:turn-end` that also left the session awaiting input matches the
follow as `awaiting-input`, but for `event: "awaiting-input"` the job keeps
waiting for the real `session:awaiting-input` event; for `turn-end` and `any`
the first of the two settles it, once, with that event's type.

A restart of a watched session spawns the successor first (`linkContinuedTo`
stamps `continuedTo` and `retargetSelectedSession` points the follow at it)
and kills the old row afterwards, so the old row's exit finds the follow
already retargeted: the monitor goes on with the successor. Only a kill with
no successor ends the watch. A caller that is superseded hands the job to its
successor together with the follow (section 5, "Superseded caller"), so the
claim finds a live caller, settles the job and keeps the digest back: the
successor gets one prompt, the job report. (The digest branch stays for a caller
superseded without the hand-over, for example by an operator retire.) The watcher count of a watched session drops to
zero when the wait detaches (the blocking part is released), so `status.ts`
no longer shows it as `parked` and `waitingOn` loses its "Watched by" entry;
both are display only (nothing reaps, archives or notifies from `watchers`).
The caller shows the open job instead.

The blocking part gets an abort signal (`monitorSessionWait({ signal })`): a
release removes its bus listeners and watcher counts at once and rejects with
the signal's reason; an event that hit before the release is a genuine result.
The follow uses the store's default lifetime (7 days). At `expiresAt` the job
settles `timed-out` (the timer is clamped to the 32-bit limit and re-armed). A
follow removed by another path while its job is open (operator, sweep, retired
follower, or `untilExit` once every watched session ended) fails the job. No
known session among the ids, or only the caller itself: the job fails with a
message instead of staying open. A watched session that is restarted is
followed through `retargetSelectedSession`. `timeoutMs` bounds only the blocking
part.

### 5.4 Other blocking calls

| Call | Today | Slice |
|---|---|---|
| `review_run` (waits by default), `cron_run` (waits by default), `app_call`, `task_update` with a verify gate | Block until the run settles. No notice to the caller, or a notice that does not wake. | Not in slice 1 (see section 7); opt in per tool with `tools.detach`. Outside the wrapper `cron_run` answers after 45 s with `running: true`, and the run goes on. |
| `agent_start` with `wait: true` | Blocks for the child's whole first turn. Nothing tells the caller when it ends. | 3, **done**: a run table entry (`auto`, only for a call with `wait: true` and a non-empty `prompt`), as a plain job. See below. |
| `conversation_run` / `jury_run` with `wait: true` | Block for a whole run. Nothing tells the caller when it ends. | 3, **done**: one run table entry each (`auto`, only for a call with `wait: true`), as plain jobs. See below. |
| `device_prompt` with `wait: true`, `app_run` with a `sequence` | Block for a whole remote turn or a whole sequence. Nothing tells the caller when it ends. | 3, **done**: one run table entry each (`auto`, only for a call that waits), as plain jobs. See below. |
| `workflow_start` | Already returns at once. Its outcome notice was `fyi`, so it never woke the caller. | 3 (done): the outcome notice (succeeded, failed) is `next-turn` when a session asked for the run (`callerSessionId`); approval and input pauses stay `fyi`. |

`agent_start` is a plain job, with no wait adapter, on purpose. A wait adapter
converts a blocking handler into a subscription and releases the handler; here the
handler only holds an in-memory promise on the child's first turn (nothing polls),
the session id is not known from the arguments (so there is nothing to subscribe to
before the spawn answers), and `spawn/session-spawn.ts` kills the child when its
first `sendPrompt` rejects, so releasing the handler would kill the work. The
handler therefore keeps running after the threshold and the job settles with the
normal answer (`id`, `output`).

- After the threshold the call returns a job id; the report brings the session id
  and the output. Meanwhile the child is in `session_list` with `parentSessionId` set
  to the caller.
- A call with `wait: false` is never detached, even under a host default `auto`: its
  fast answer carries the session id the caller needs (`run-no-wait`). A spawn that
  fails after the threshold is reported with its error text.
- `tool_job_cancel` aborts the handler's signal, which `agent_start` does not
  observe: the child keeps running and the answer says `stopped: false`. `agent_kill`
  stops the child.
- A mount outside the wrapper still blocks. Checked: only the per-request server of
  `index.ts` goes through `detachServer`; the scoped orchestrator gateway
  (`orchestration/orchestrator-gateway.ts`) builds its own server without it, so an
  `agent_start` with `wait: true` through that mount blocks as before.
- The run table predicate is `wait === true` and any truthy `prompt` (a string, a content
  block or a block array), which is what the handler tests. `effectivePrompt` is built
  only from the call's own `prompt`: no preset, role or AGENT.md manifest can supply one,
  so nothing that decides the wait is hidden from the arguments.
- The job record of an `agent_start` (`tool-jobs/<id>.json`, and `tool_job_get`) stores an
  allowlist of its arguments: scalar `harness`, `adapter`, `model`, `mode`, `effort`,
  `label`, `cwd`, `workspaceSlug`, `role`, `agent`, `agentId`, `presetId`,
  `parentSessionId`, `wait`, `idempotencyKey`, scrubbed like any string. `prompt` and
  `promptAppend` become a length marker (the child session holds the prompt), and every
  other field present (`mcpServers`, `options`, `notifyUrl`, `hooks`, a field added
  later...) is listed by name only in `omitted`.
- `notifyParent: ["turn-end"]` on the child stays an explicit second prompt to the
  parent. Nothing prompts the parent at the child's TURN END by default
  (`orchestration/supervisor-notify.ts` reads the child's `notifyParent`). The set is
  not empty by default, though: `resolveNotifyParent` gives an `executor` child that has
  a parent `["exited"]`. So a child that dies unexpectedly (status `error` or reason
  `crashed`) in its detached first turn can send its crash notice to a live parent
  besides the job's own error report.
- The job file keeps the answer the caller asked for (`full: true` and `fields` can
  return descriptor fields such as `mcpServers` args, `appendSystemPrompt` or
  `ptyResumeEnv`) for 24 h, owner-only (0600). `id` and `output` lead the serialized
  answer of a `wait: true` call, so the report (cut at 2 000 characters) keeps them
  whatever the size of the descriptor; a very long `output` is still cut and the report
  points to `tool_job_get`.

`conversation_run` and `jury_run` (a call with `wait: true`) are plain jobs, with no
wait adapter, on purpose: `runner.wait` is an in-memory promise that nothing polls,
and the run id is created inside the handler, so an adapter could not find the run
from the call's arguments. `tool_job_cancel` ends the job, not the run: the run is
durable, costs money and has its own `conversation_cancel` / `jury_cancel`, so the
handler ignores the abort and the answer is `stopped: false`. After a daemon restart
the job is reported `host-restart` and the run reads `interrupted` (resume it with
`resume`). The run id is in the report; before it, call `conversation_status` /
`jury_status` with no id and take the newest row with `status: "running"`.
The job record keeps a second copy of the request and of the report for 24 h, private
subject included, owner-only (0600) like every job file.

`device_prompt` (with `wait: true`) and `app_run` (with an array `sequence` and `wait` not `false`) are plain jobs, with no wait adapter. The device wait polls a remote daemon and has no local event to subscribe to. The sequence spawns the next agent itself, so its handler does work and is not a mere wait. Both read the job's abort signal from the detach context (and only there, so a plain call is unchanged). Only a cancel of the job counts (the detach context carries a `jobSignal`); a request abort before the call detaches changes nothing. For `device_prompt`, a cancel ends the poll at once; the job is settled as `cancelled` first, so the caller reads the `tool_job_cancel` answer (`stopped: "unknown"`) and the cancelled job, not a result body. The prompt was already sent and the remote turn goes on. For `app_run`, an abort spawns no further agent, leaves the running session alone and records the run as `cancelled`. A sequence still waits at most 60 polls of 2 s per agent, so an agent that outlives that cap lets the next one spawn, as it does for a synchronous call.

## 6. What stays synchronous

This is the floor of section 2.2: always synchronous, whatever the call, the
session or the config says.

- **A caller the daemon cannot wake** (floor reason `unwakeable-caller`): the
  report is a prompt, and `enqueuePrompt` accepts only a session row of kind
  `agent-cli` (an idle or dead one is resumed). So a call detaches only when,
  at call time, a row exists for the caller and its kind is `agent-cli`.
  External rows (a desktop client, `cc:<id>`, `codex:<id>`), terminals,
  command sessions and unknown ids stay synchronous. A report that cannot be
  delivered is logged with its job ids and the session id, and the job stays
  readable with `tool_job_get`; it is never dropped silently.
- **A mount that does not expose `tool_job_get` to the caller** (floor reason
  `no-job-tools`): a job id nobody can read is useless. The wrapper detaches
  only when `tool_job_get` was registered through it (a profile, `allowTools`
  or `denyTools` that drops it never lets it reach the wrapper) and the
  caller's deny grants do not refuse it. The profiles that contain the
  long-work tools also contain `tool_job_get`.
- **A call with no caller session**: `dispatchTool`, cron, routines, workflow
  tool steps, and any client that did not identify a session. The wrapper is
  not installed for them (section 3.1), so no argument or `_meta` key can
  detach such a call. A poll-only detach for these clients is left out: it
  would need the wrapper on the caller-less path, where the in-process
  dispatcher expects a result.
- **`agent_start` / `agent_prompt` answered as an MCP task** (AIP-78): the
  result is rewritten by the task layer.
- **A call answered by the human gate** with an `InputRequiredResult`.
- **A tool whose result carries a UI resource** (`_meta.ui`): the panel needs
  the real result. A tool that declares `_meta.ui` at registration is never
  wrapped, with one exception: a tool of the run table (section 2.2) that
  declares `_meta.ui` (such as `agent_start`) is wrapped. Its immediate
  results and its non-waiting calls are untouched, so the panel still gets
  the real result there; only a detached call has no panel, and only a
  wakeable `agent-cli` caller ever detaches. An `outputSchema` still bypasses
  always. For `mcp_imported_call` the imported tool's listed `_meta.ui` is
  checked before the call (a lookup that does not answer in 3 s counts as "may
  have a UI"), and such a call stays synchronous. A UI result that still
  comes out of a detached call is stored like any result: the report says a
  UI result is available through `tool_job_get`, and the panel is not
  rendered.
- **A call forced synchronous by the 16-job cap** runs normally and its result
  carries `_meta["io.agentproto/detach"]: { detached: false, reason: "job-cap", message }`.
- **`approval_consume`, `permissions_respond`** and the `tool_job_*` tools.
- **Job launchers that answer at once with an id** (`batch_submit`, floor reason `job-submit`): they return quickly, so they are never detached.
- **A tool declaring an `outputSchema`**, until the detached shape is part of
  its schema.

Out of scope for slice 1, each to be covered or excluded explicitly later:
the orchestrator gateway (`/mcp/orchestrator`), the per-import MCP mounts,
the tools registered inside `createMcpServer` before any proxy, the served
skills, and the REST route `POST /apps/:id/tool-call`.

**Not reachable from the daemon:** a harness's own native tools (its shell,
its file tools). A long native shell command blocks the turn whatever this
design does. The existing answer stays the same: route long commands through
`command_execute` or `terminal_start`, which pass through the wrapper.

## 7. Rollout

Order is fixed by dependency: the report path and the reaper fix must exist
before anything is allowed to return early.

1. **Wrapper, tool jobs, report, session state, config**, enabled for the
   long-work list: `mcp_imported_call`, `app_tool_call`, `command_execute`
   and exposed app tools (the `app:*` pattern). The tools that already have
   their own `wait` / `waitMs` / `*_status` contract or return a run id
   (`review_run`, `cron_run`, `app_call`, `branch_gc`, `worktree_gc`,
   `session_gc`, `sandbox_checkpoint_gc`, `session_wrapup_plan`,
   `session_wrapup_apply`) are **not** in the built-in list in slice 1: a
   caller that waits on them keeps today's blocking contract. They can be
   opted in per tool with `tools.detach`. Making `*_status` an alias of
   `tool_job_get` moves to a later slice. Host default is `never` in this
   slice; the list is `auto`.
2. **Wait family**: `approval_wait` with the three approval fixes, then
   `inbox_wait`, then `session_monitor` with the one-shot follow.
3. **Runs that tell nobody**: jury, conversation, `app_run`, `device_prompt`,
   the workflow notice tier.
4. **Flip the host default to `auto`**, deprecate the dedicated `*_status`
   tools, widen the per-call argument if the cost in `tools/list` is
   acceptable.

Slice 1 already changes behaviour for an unconfigured host: the built-in list
is `auto` at 15 s, so a wakeable agent session that calls `command_execute`,
`mcp_imported_call`, `app_tool_call` or an exposed app tool and waits past the
threshold gets a job id and a later report, even with the host default at
`never`. Callers the daemon cannot wake (external, terminal, command rows,
unknown ids) and mounts without `tool_job_get` keep today's blocking call.
Slice 4 flips the host default for every other tool, and comes last so the first
three can be measured on the tools opted in.

Slice 1 also keeps these records, on purpose: a `stopped` field on a cancelled job
(`true`, `false`, or `"unknown"` for an imported call, where the upstream server only
gets an advisory cancel); one retry of a failed report delivery after 10 s; job files
and the jobs directory are owner-only (0600 / 0700) and job arguments are redacted;
a stored result over 1 000 000 characters is cut and flagged `resultTruncated`;
`tool_job_list` also reads the settled records on disk, so it survives a restart;
pending reports of a killed session are dropped (those of a superseded session move to its successor).

## 8. Does this need an AIP?

Checked against the canonical prose: no AIP covers it. AIP-78 projects a
session **turn** as a task and names only `agent_start` and `agent_prompt`.
AIP-46 defines the session lifecycle, the prompt queue and the message tiers,
which this design uses as they are. AIP-39 notes long-running actions as
covered by `fires_events`, with no result contract.

- **Slices 1 to 3 need none.** They are host behaviour behind a config key,
  and they add no field to an existing doctype.
- **Slice 4 does.** Once detach is the default, three things become a
  contract other hosts and every harness rely on: the detached result shape,
  the report block, and the `detach` argument. That is a wire format, and it
  belongs in the registry.

Recommended form: a short new AIP, sibling of AIP-78 ("TOOL-JOB: projecting a
long tool call as a job"), drafted in `agentproto/agentproto` after slice 1
has run on real sessions, so the shape is specified from use and not from
this page. It states how the two relate: a client that declared the MCP Tasks
extension could later receive a `CreateTaskResult` for any detached call,
with the tool job as the backing record. Section 2.3 and 2.5 are written to
be ported.

## 9. Implementation sketch

`packages/runtime/src` is frozen for new flat files, so everything new sits
in a subfolder.

**New**

| File | Contents |
|---|---|
| `tool-jobs/detach-config.ts` | Types, the floor, resolution order, built-in defaults (`BUILTIN_DETACH_NATIVE_TOOLS`, and `BUILTIN_DETACH_WAIT_TOOLS` for the wait family, one line per tool with its own `afterMs`, and `BUILTIN_DETACH_RUN_TOOLS` for the run family: setting plus `waits(args)`). Pure. |
| `tool-jobs/with-tool-detach.ts` | The proxy: schema injection, race, detached result. |
| `tool-jobs/registry.ts` | The shared registry: caller, settle callback, durable running record, boot sweep. |
| `tool-jobs/report.ts` | Report text and the `enqueuePrompt` call. Pure text builder plus one delivery function. |
| `tool-jobs/tools.ts` | `tool_job_get`, `tool_job_list`, `tool_job_cancel`. |
| `tool-jobs/wait-adapters.ts` | `WaitDetachAdapter`, `ToolJobHandle`, `WaitReleasedError` and the module-scope registration map. |
| `tool-docs/tool-jobs.ts` | Family doc. |

**Modified**

| File | Change |
|---|---|
| `index.ts` | Install the proxy in `mcpServerFactory`; boot sweep. |
| `automation/background-jobs.ts` | Caller field, settle callback, `cancelled` / `timed-out` statuses, per-registry retention, and an opt-in `lazyFile` mode: no result file for a call that never detached. The six existing tools keep the eager file (their `wait: false` and `waitMs`-timeout paths hand out a jobId that a later `*_status` poll reads). |
| `config/config-schema.ts` | `tools.detach`, `tools.detachDefault`. |
| `sessions/waiting-on.ts`, `automation/idle-reaper.ts` | The `tool-job` kind; `hasSessionWait` counts it, so the reaper spares the session. |
| `automation/session-retirement.ts` | `tool-job:` in `AUTOMATED_SOURCE_RE`. |
| `approvals/engine.ts`, `approvals/wake.ts`, `approvals/wait-adapter.ts`, `approvals/tools.ts` | Late wake target, wake on every terminal state, expiry timer, `approval_wait` adapter (slice 2). |
| `orchestration/session-follow-store.ts`, `session-follow.ts` | `once`, `consumeOnce`, `onRemoved`; the engine fires a one-shot follow before any delivery, triage never touches it (slice 2). |
| `orchestration/session-monitor-adapter.ts`, `session-follow-once.ts`, `session-monitor-result.ts` | `session_monitor` adapter, the claim a job holds on its one-shot follow, the shared result payload (slice 2). New files. |
| `orchestration/orchestration-tools.ts` | `monitorSessionWait({ signal })`, the adapter registration (slice 2). |
| `messaging/message-tools.ts`, `messaging/inbox-wait-adapter.ts` | `inbox_wait` release, adapter, `wakeAfterMs` (slice 2). |

## 10. Tests

Each one must fail on the code before its slice.

- A handler that resolves before `afterMs` returns the identical result with
  the wrapper on and off, and leaves no file.
- A handler that resolves after `afterMs`: the call returns the detached
  shape, the handler is not aborted, the caller receives exactly one report.
- Two jobs settling inside the batch window produce one prompt on an idle
  session, and one merged prompt when queued behind a busy turn.
- A refused call (deny grant) never creates a job.
- A call with no caller session stays synchronous under `auto`.
- A session with an open job is not reaped; it is once the job settles.
- A running record found at boot is reported as `failed` / `host-restart`.
- The report is neither matched as the answer of a pending structured
  question nor delivered before that question is answered.
- A config entry cannot detach a call that is in the floor of section 6.
- Slice 2: an `inbox_wait` detached then cancelled does not swallow the next
  message; an approval that expires with nobody reading it wakes the waiter.

## 11. To confirm before the matching slice merges

Read in the code, not executed:

- After the handler's request has been answered, the SDK no longer aborts its
  signal when the connection closes. The wrapper swaps the signal anyway
  (section 3.2), but the test in section 10 must prove the handler survives.
- Each harness's own MCP client timeout, and whether the stdio bridge adds
  one. The 45 s bound on `afterMs` assumes about 60 s.
- Whether a prompt queue restored at boot drains without a new prompt. The
  boot-sweep report depends on it.
- The timeout behaviour inside `created_tool_call` and `mcp_app_tool_call`.
- Whether any registered tool declares an `outputSchema` today.
- The live value of the idle-reap threshold on a typical host, to size the
  job retention against it.
