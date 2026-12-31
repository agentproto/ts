/**
 * `SessionDescriptor`, the persisted and served shape of one session row in
 * the sessions registry.
 * Moved verbatim out of `sessions.ts`, which re-exports it.
 */
import type { PidIdentity } from "./pid-identity.js"
import type { SessionToolRestrictions } from "../tools/session-restrictions/types.js"
import type { AcpMcpServer } from "@agentproto/acp"
import type { SessionConfigOption, SessionMode } from "@agentproto/acp/client"
import type { ClerkHookConfig } from "@agentproto/clerk"
import type { Grant } from "@agentproto/policy"
import type { HookCapabilityView } from "@agentproto/provider-kit"
import type { SandboxProviderChoice } from "@agentproto/sandbox"
import type { UsageDetail } from "../accounts/usage.js"
import type { AgentsMdMode } from "../agents-md.js"
import type { SessionBackgroundTask } from "../automation/background-task-wake.js"
import type { SessionCheckpointRef } from "../lifecycle/checkpoint-resume.js"
import type { ResolvedContextContinuityPolicy } from "../lifecycle/context-continuity.js"
import type { ContextSizeSource } from "../context-window.js"
import type { ModelPolicy } from "../model-policy.js"
import type { SessionPlacement } from "../placement-ladder.js"
import type { SessionAppServeInfo } from "../sandbox/app-serve.js"
import type { SandboxCheckpointConfig, SandboxDeliveryRecord, SandboxDeliveryTarget } from "../sandbox/delivery.js"
import type { SessionActivitySummary } from "./activity.js"
import type { ContextProfile, EffortLevel, Posture, RouteSpec } from "../config/session-config.js"
import type { SessionEndReason } from "../lifecycle/end-reason.js"
import type { SessionErrorDetail } from "../lifecycle/error-detail.js"
import type { SessionAwaitingQuestion } from "./event-bus.js"
import type { SessionWaitRef } from "./status.js"; import type { CostCapFields } from "./cost-cap.js"
import type { SessionMessage } from "../messaging/session-message.js"
import type { OutcomeDetail, SessionOutcome } from "../lifecycle/outcome.js"
import type { ResolvedSessionSkill } from "../skill-imports.js"
import type { TurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { CommandSandboxEcho, OpenedPullRequest, PendingPromptView, QueuedPrompt, RestartPolicy, SandboxReattachRecord, SessionAccessProfileEcho, SessionAuthEcho, SessionCurrentPhase, SessionHandoff, SessionKind, SessionProvisioning, SessionStatus, SessionWatcherInfo } from "./types.js"

export interface SessionDescriptor extends Omit<UsageDetail, "turns">, CommandSandboxEcho, CostCapFields, Pick<import("./types.js").AgentSessionLike, "program"> {
  id: string
  kind: SessionKind
  workspaceSlug: string
  /** What was actually run — quoted joined for display purposes
   *  (`bash -lc "claude --resume xyz"`). */
  command: string
  pid: number | null
  status: SessionStatus
  /** Worktree-provisioning progress of a `starting` row ({@link SessionProvisioning}); absent once it left `starting`. */
  provisioning?: SessionProvisioning
  worktreePreparation?: import("../git/isolation.js").WorktreePreparationState
  /** Unambiguous liveness signal, stamped at read time (list()/get()/
   *  findByIdOrName) — true iff `status` is "running" or "starting", the
   *  same test the daemon uses internally (validateAgentTurn). Ephemeral:
   *  never persisted, always recomputed from the row's status. Exists
   *  because `status` alone is NOT liveness: a terminal row ("killed",
   *  "exited", "error") is a record that exists, and HTTP 200 on
   *  GET /sessions/:id only means the record exists — consumers that
   *  treat res.ok as liveness must read `alive` (or GET /sessions/:id/alive)
   *  instead. */
  alive?: boolean
  /** Stamped on a row the COLD-history fallback served from its on-disk
   *  `index.json` sidecar because the registry does not hold it — see
   *  `cold-list.ts` and `history-snapshot.ts`. Terminal by construction
   *  (`pid` null, `alive` false): the daemon has no process for it, so it
   *  is a record, not a session you can prompt. Additive; absent on every
   *  registered row, and never persisted (cold rows never enter the
   *  registry's map, so `snapshotRows` never sees one). */
  cold?: boolean
  startedAt: string
  endedAt?: string
  exitCode?: number
  /** WHY the session ended — every stable value + its meaning is declared
   *  once, in {@link SessionEndReason} (`session-end-reason.ts`), so a UI can
   *  render a label for each without chasing the call site that set it.
   *  Three families:
   *   - automatic daemon-lifecycle teardown (unchanged, pre-existing):
   *     `"daemon-restart"` (the daemon process it lived in went away out from
   *     under it — a hard crash discovered at next boot, or a graceful
   *     shutdown/restart that force-kills whatever's still busy),
   *     `"idle-reaped"` (the idle-session reaper retired a long-idle row —
   *     deliberately kept lazy-resumable but NEVER eager-resumed on boot,
   *     since the eager pass gates on `endedReason === "daemon-restart"`),
   *     `"crashed"` (the crash-detect sweep found the adapter's OS process
   *     gone between turns with no exit event ever emitted for it — `status`
   *     is `"error"`, not `"killed"`, since nothing targeted it);
   *   - operator-issued kill: `"operator-completed"` / `"operator-stopped"`,
   *     set ONLY by an explicit `POST /sessions/:id/kill` or the `agent_kill`
   *     MCP tool (never by an internal automatic teardown), so it reads as
   *     deliberate rather than random;
   *   - other internal/automatic reasons: `"cost-cap-exceeded"` (the
   *     turn-granular `maxCostUsd` cap tripped), `"context-hard-stop"` (the
   *     context-continuity hard-stop closed a session past `hardStopAtPct`),
   *     `"policy-cleanup"` (a
   *     supervisor gate tore down its own ephemeral judge session),
   *     `"parent-exited"` (an orchestrator's dying subtree reap),
   *     `"provider-limit"` (a driver-reported subscription/usage-cap error,
   *     e.g. Claude Code's "hit your session limit"), `"forgotten"` (a live
   *     session killed as part of an operator `DELETE`), `"steward-completed"` /
   *     `"steward-abandoned"` (the session steward's `closeWithOutcome` —
   *     verdict `"done"` vs. `"abandoned"`; a `"blocked"`/`"needs-input"`
   *     verdict doesn't close at all, see `SessionDescriptor.wrapupFlag`).
   *  `"provider-limit"` may also be stamped on a row that is still live
   *  (`status: "running"`) when an in-band turn failure is explained only by
   *  the turn's own assistant text (see `providerLimitFromTurnText`). It is
   *  cleared once a later turn succeeds — the quota recovered — so until
   *  then a plain kill of that row leaves the cap in place as the reason.
   *  Absent for every terminal path this file doesn't tag (a plain natural
   *  exit, an ordinary turn error) — the session's own fault, or at least
   *  not something worth a special label. A string outside this list is
   *  still valid (a newer/older daemon) — see `isKnownSessionEndReason`. */
  endedReason?: SessionEndReason
  /** Whether a turn was actually in flight the INSTANT `status` flipped to
   *  "killed" — captured before anything else runs, because `busy` itself
   *  cannot be trusted after the fact: `runAgentTurn`'s `finally` is what
   *  clears `busy`, and that `finally` never fires for a generator that's
   *  never resumed (a killed child mid-tool-call, or a dead daemon), so a
   *  post-hoc read of `busy` on a killed session may just be showing you
   *  whatever it froze at. This field exists because `status: "killed"`
   *  alone can't tell a human's Stop mid-turn apart from a supervisor
   *  reaping a child that had already finished — both leave `exitCode:
   *  null`, and `turnsCompleted` alone is too weak (a session killed
   *  mid-SECOND-turn also has `turnsCompleted: 1`). `killedMidTurn: true`
   *  paired with any `turnsCompleted` means interrupted; `false`/absent
   *  alongside `turnsCompleted > 0` means the work was done before the
   *  kill — see activityFor in the vscode package for the read. Set by
   *  `kill()`, `shutdownImpl`'s force-kill, and `loadHistorySnapshot`'s
   *  wasAlive reclassification; absent for every other terminal path. */
  killedMidTurn?: boolean
  /** What this session PRODUCED — the derived outcome (Level 1) the daemon
   *  records once it reaches a terminal status, alongside (never instead of)
   *  the termination fields above: last assistant message, opened PRs, cost,
   *  run/parent links. agent-cli only. Recorded from the one exit funnel
   *  (`emitExited`) and from boot reconcile for rows that died with the
   *  daemon; first write wins unless a later one is for a new death or is
   *  richer (see `shouldReplaceOutcome`). Dropped when an in-place resume
   *  revives the row. Persisted, so it survives restarts and archiving. See
   *  `session-outcome.ts`. */
  outcome?: SessionOutcome
  /** Link to this session's browser recordings, when a server it reached
   *  minted an AIP-59 section 8 sub-session token for it (Bureau, AIP-63 M7).
   *  A link only; the recordings themselves stay on the server. Persisted. */
  browserRecordings?: { url: string }
  /** A steward verdict of `"blocked"` or `"needs-input"` from
   *  `registry.closeWithOutcome` (`session-wrapup.ts` / FIX-9A) — recorded
   *  INSTEAD of closing, since neither verdict means the session is done.
   *  The session stays exactly as alive as it was; this is a signal for a
   *  human/orchestrator to look, not a termination. Persisted; overwritten
   *  (not accumulated) by the next flag, and left stale on the descriptor
   *  until something clears it (nothing here does — a later successful
   *  turn/close is a separate, more informative signal than deleting this). */
  wrapupFlag?: { verdict: "blocked" | "needs-input"; note?: string; judgedBy?: string; at: string } & OutcomeDetail
  /** Last time anything was written to stdout/stderr. Lets the UI
   *  spot stuck sessions ("running for 2h, last output 12min ago"). */
  lastOutputAt?: string
  /** Last time ANY adapter-process activity was observed — ACP
   *  JSON-RPC traffic, protocol-level events, not just ring-buffer
   *  output lines. Stays current during long tool-call chains where
   *  `lastOutputAt` goes stale. Updated on incoming session/update
   *  notifications AND on outbound RPC calls. ISO 8601. */
  lastActivityAt?: string
  /** Read-time projection of what the session is doing now. Tool-call phases
   *  carry the adapter-reported tool name (for example
   *  `tool-call:file_read`). Ephemeral: recomputed by list()/get() and never
   *  persisted. */
  currentPhase?: SessionCurrentPhase
  /** Whole seconds since `lastActivityAt`, computed at read time. Absent until
   *  the adapter has reported activity; never persisted. */
  secondsSinceLastActivity?: number
  /** Number of distinct tool calls observed in the current (or most recently
   *  completed) turn. Reset when the next turn starts. Tool-call enrichment
   *  events sharing an id count only once. Ephemeral and never persisted. */
  toolCallsThisTurn?: number
  /** Absolute path of this session's durable structured transcript
   *  (`events.jsonl`), resolved from the SAME base dir the transcript
   *  writer actually writes to (`sessions.eventsDir` config > the
   *  hardcoded `~/.agentproto/sessions`) — never re-derived by the
   *  caller. Ephemeral, stamped at read time (list/get) and at spawn;
   *  never persisted. Lets an external client (`agent_start`'s spawn
   *  response, Claude desktop sandbox, wait loops) discover WHERE the
   *  transcript lives without guessing. */
  eventsPath?: string
  /** Whether the underlying OS process is still alive: signal 0 on `pid`,
   *  and `pidIdentity` does not prove the pid was reused. Computed at read
   *  time (list()/get()), never persisted. Absent when `pid` is null. */
  processAlive?: boolean
  /** Stamp of the process `pid` named at launch. Persisted; absent on older rows. */
  pidIdentity?: PidIdentity
  /** Summed RSS in bytes of this session's process and all its OS-level
   *  descendants (`processTreeRss`, `process-memory.ts`). Ephemeral,
   *  never persisted — stamped only when a caller opts in (`session_list`'s
   *  `withMemory: true`) since it costs a `ps` spawn; absent otherwise, and
   *  absent for a row with no `pid` or that `ps` didn't report. */
  rssBytes?: number
  /** True when {@link operatorDigest} differs from the current digest a
   *  `session_list` caller supplied for this session's operator. Ephemeral,
   *  never persisted, absent unless the caller supplied a current digest and
   *  the session records one. */
  operatorStale?: boolean
  /** Process-tree resource sample for this session (`process-stats.ts`):
   *  RSS, %CPU, process count, top commands by RSS - plus, at `stats:"full"`,
   *  every process. Ephemeral and opt-in (`session_list`/`agent_sessions_list`
   *  `stats`), never persisted; absent for a row with no live process. */
  stats?: Omit<import("../host/process-stats.js").SessionResourceStats, "sessionId">
  /** Whether the LIVE agent session's transport to its adapter is still
   *  usable — `AgentCliRuntimeSession.isConnected()`, read at the same
   *  points and with the same ephemeral, never-persisted contract as
   *  {@link processAlive}.
   *
   *  This is the second, independent liveness axis, and the one `pid` alone
   *  cannot answer. An ACP adapter's wrapper process routinely OUTLIVES its
   *  own JSON-RPC stream: the stream ends (the wrapper closed stdout, the
   *  child it fronts died, the transport errored), `process.kill(pid, 0)`
   *  still succeeds, and the row keeps reporting `running`/`alive` forever
   *  while every prompt rejects with "ACP connection closed". Observed live
   *  on 2026-09-25 (`sess_950d1251`), 40+ minutes after the connection
   *  died, with UIs still showing "Idle · live".
   *
   *  `false` ⇒ provably dead transport, and the crash-detect sweep's second
   *  ground for marking a row crashed. Absent ⇒ no live binding to ask (a
   *  terminal row, or one whose adapter models no long-lived connection) —
   *  absent is NOT "disconnected", exactly as absent `processAlive` is not
   *  "dead". */
  adapterConnected?: boolean
  /** Count of live supervisors currently blocked waiting on this session —
   *  HTTP `GET /sessions/:id/wait` long-polls and `session_monitor`
   *  subscriptions, both via `monitorSessionWait` (#session-visibility).
   *  Ephemeral, in-memory, stamped at read time (list()/get()) from the
   *  registry's waiter counter — NEVER persisted (a waiter can't survive a
   *  daemon restart). 0/absent ⇒ nothing is watching. Lets a UI mark a
   *  session "supervised — notify on turn-end". */
  watchers?: number
  /** Per-waiter detail behind the {@link watchers} count — who is blocked on
   *  this session and what they're blocked on. Same lifetime/source as
   *  `watchers` (stamped at read time from the registry's live waiter list,
   *  never persisted); empty/absent ⇒ nothing is watching. An anonymous
   *  CLI/HTTP waiter (no `callerScope`) carries no `watcherSessionId` — it
   *  still counts, it just can't be named. Lets a UI answer "who is watching
   *  this, and what are they waiting for" without guessing from the bare
   *  count. */
  watcherDetails?: readonly SessionWatcherInfo[]
  /** Count of DESCENDANT sessions (children, grandchildren, …) currently
   *  mid-turn, derived at read time from the `parentSessionId` lineage
   *  (#session-visibility, subtree rollup). Lets a UI show an idle parent that
   *  is really "delegating" — waiting on its own busy subtree — distinctly
   *  from a genuinely quiet session. Ephemeral, never persisted; 0/absent ⇒ no
   *  busy descendants. NOTE: in-process subagents a harness runs itself are
   *  invisible to the daemon between turns, so they don't count here. */
  childrenBusy?: number
  /** What this session is passively waiting on: a followed session, a
   *  watched pull request, a scheduled prompt, an approval it requested, a
   *  live background task, a busy sub-agent, a scheduled restart, and (in the
   *  reverse direction, kind `supervisor`) who is waiting on it. Ephemeral,
   *  stamped at read time (list()/listSummaries()/get()), never persisted:
   *  same contract as {@link watchers}. Absent when empty. Ordered
   *  deterministically and capped (see `WAITING_ON_CAP`); the overflow count
   *  is {@link waitingOnMore}. Only stored instants and ids, never a value
   *  relative to "now", so the list does not move a strong ETag by itself.
   *  An entry with a `target` or an `until` makes an idle session read
   *  "waiting"; a broad entry (a follow on every session) is display only. */
  waitingOn?: SessionWaitRef[]
  /** Entries dropped from {@link waitingOn} by the cap. Absent when none. */
  waitingOnMore?: number
  /** ISO 8601, the read at which {@link waitingOn}, {@link childrenBusy} or
   *  {@link watchers} was last seen to change. These move without touching
   *  `lastActivityAt`, so `GET /sessions?since=` also re-includes a row whose
   *  value here is at or after `since`. Ephemeral, never persisted; absent
   *  until a change is observed. */
  waitStateChangedAt?: string
  /** Count of prompts currently sitting in this session's
   *  {@link promptQueue} — a cheap, always-present badge signal for
   *  list/table/panel rendering ("N queued"), derived at read time from
   *  the live queue. Ephemeral, never persisted (the queue itself is).
   *  0/absent ⇒ nothing waiting. The full per-item detail (origin,
   *  preview, text, queuedAt, position) lives behind the `session_queue_list`
   *  verb / `GET /sessions/:id/queue` — this is just the scalar badge. */
  queuedPrompts?: number
  /** The queued prompts themselves, with age (`PendingPromptView`) — derived
   *  at read time from {@link promptQueue}, never persisted. Absent when
   *  nothing is waiting. */
  pendingPrompts?: PendingPromptView[]
  /** Short human-readable string describing the most recent automatic
   *  failure — currently only stamped by `markCrashed` (e.g. "adapter
   *  process gone (pid 1234) — session crashed"). Not a stack trace or raw
   *  error, just enough for a UI/log line. Absent unless something set it. */
  lastError?: string
  /** BOOTSTRAP P7b — why the LAST device-mirror sync against this
   *  session's host failed (`device-mirror.ts`), for readers to show
   *  "host unreachable" instead of silently rendering a stale mirrored
   *  transcript. Ephemeral: stamped on the descriptor at read time when a
   *  sync fails, CLEARED by the next successful sync. Absent (never "")
   *  for a session that is not device-mirrored or whose last sync passed.
   */
  mirrorError?: string
  /** ISO 8601 timestamp of the crash-detect sweep that flipped this row to
   *  `endedReason:"crashed"`. Absent for every other terminal path. */
  crashedAt?: string
  /** Epoch ms of the last known-good `lastActivityAt` reading at the moment
   *  the turn-liveness watchdog (`runStallWatchdogPass`) decided this row's
   *  in-flight turn had gone silent for too long: `busy:true`,
   *  `blockedOn` undefined (not legitimately waiting on a subagent/command),
   *  and no adapter traffic since. Distinct from a slow tool call — the
   *  target failure mode is a dead adapter stream that will never emit
   *  another frame (a network drop, a hung child), the case where `status`
   *  stays `"running"`, `lastError` stays null, and nothing else
   *  distinguishes it from healthy long work.
   *
   *  Stamped by `markStalled` (never by `list()`/read time — this is a
   *  discrete trip, not a recomputed projection), and CLEARED by
   *  `clearStalled` the moment ANY new activity is observed — the next
   *  `pulseActivity`, the next turn start, or the turn's own `finally`
   *  (busy flips false, so the mid-turn claim no longer holds). Absent
   *  (never a stale value) whenever the session isn't currently flagged
   *  stalled. Detection + signal only — nothing here kills or restarts the
   *  session. */
  stalledSinceMs?: number
  /** Counted background tool starts in the last turn; the session ended its
   *  turn without a wake-up path — likely parked. Stamped at turn-end when
   *  the turn observed one or more tool-calls whose `arguments` object
   *  carries `run_in_background: true` (how Claude Code's Bash announces a
   *  background task — matched generically on the property, not the tool
   *  name) AND the session is not `awaitingInput`. The harness's own
   *  task-completion notification does NOT trigger a new turn, so the
   *  session sits `busy:false`, `awaitingInput:false`, background tasks
   *  pending — a silent dead end. Detection + signal ONLY (same doctrine
   *  as `stalledSinceMs`): nothing here re-prompts or wakes the session.
   *  Not stamped for an agent that reports its background-task lifecycle
   *  (see `backgroundTasks`) — that one is tracked and woken for real.
   *  Cleared (deleted, never a stale value) on the next turn start and on
   *  session exit. Emits `session:bg-tasks-parked` /
   *  `session:bg-tasks-cleared`. */
  pendingBgTasks?: number
  /** The agent's background tasks that are still running (a backgrounded
   *  Bash command, a monitor, ...), as the agent itself reports them — over
   *  ACP, the AIR `asyncTasks` lifecycle. Unlike `pendingBgTasks` (a
   *  turn-end heuristic) this is the real set: a task is added when it
   *  starts and removed when it settles, so an idle session with a
   *  non-empty list is "waiting on N background tasks", not parked. When
   *  one settles while the session is idle the registry makes sure the
   *  agent is woken (see `SessionsRegistryOptions.backgroundTaskWake`).
   *  Absent when none are running; dropped on exit and on respawn (a new
   *  process owns none of the old one's tasks). */
  backgroundTasks?: SessionBackgroundTask[]
  /** ISO 8601 timestamp of the last turn that ended because the ADAPTER
   *  ITSELF reported a failure — `runAgentTurn` observed a `turn-end` event
   *  with `reason:"error"` (session-event-bus.ts's `SessionTurnEndEvent`,
   *  e.g. a refused/errored ACP `stopReason` — see adapters/mastra-agent's
   *  host) — as opposed to a thrown/rejected adapter stream, which flips
   *  `status` to `"error"` directly (a genuinely terminal row the existing
   *  crash/error handling already catches). This is the twin gap for a
   *  turn that fails IN-BAND while the process stays alive: `status` stays
   *  `"running"`, `lastError` stays unset (still reserved for `markCrashed`
   *  — see `lastTurnErrorMessage` below for the message text this field's
   *  own turn carries), and nothing else distinguishes the session from
   *  one that simply finished a clean turn and is idle. Folded into the
   *  same "stalled" activity/UI treatment a mid-turn stall gets (see
   *  sessionsTree.logic.ts's `activityFor`) rather than a new state, on
   *  the theory that both mean "the last thing this session did needs a
   *  look, not a re-prompt on faith". Stamped at turn-end when
   *  `turnEndReason === "error"` — including the case where the adapter's
   *  stream generator simply returned after emitting an in-band `error`
   *  event with no explicit turn-end and no thrown exception, which
   *  `runAgentTurn`'s P5 synthetic-reason fallback now classifies as
   *  `"error"` rather than defaulting to `"exited"`. Cleared the moment a
   *  LATER turn completes without one (same reset shape as
   *  `resumeAttempts`/`restartAttempts`). Detection + signal only. */
  lastTurnErroredAt?: string
  /** The captured error text for the turn `lastTurnErroredAt` timestamps —
   *  `evt.error.message` off the in-band stream `error` event observed
   *  during that turn (see `runAgentTurn`'s `turnErrorMessage`). Distinct
   *  from `lastError` (reserved for `markCrashed`) and from
   *  `rt.lastErrorMessage` (an internal, cross-turn, never-cleared runtime
   *  field — this one is the public, turn-scoped descriptor projection of
   *  it). Absent when the adapter reported `reason:"error"` on its own
   *  turn-end without a preceding `error`-kind stream event. Stamped and
   *  cleared together with `lastTurnErroredAt`. */
  lastTurnErrorMessage?: string
  /** Short, redacted error detail for the errored turn `lastTurnErroredAt`
   *  timestamps — the same shape carried on `SessionTurnEndEvent.errorDetail`.
   *  Present whenever that turn ended with `reason:"error"`, including the
   *  explicit "the harness gave no reason" fallback when the adapter supplied
   *  no message. Cleared with `lastTurnErroredAt`. */
  lastTurnErrorDetail?: SessionErrorDetail
  /** True when the LAST completed turn produced zero assistant output and
   *  zero tool calls (mirrors `SessionTurnEndEvent.empty` — see that
   *  field's doc). Persisted so `monitorSessionWait`'s synchronous
   *  already-in-target-state fast-path (which has only the descriptor to
   *  read, not the triggering bus event) can surface the same "green
   *  turn-end but nothing actually happened" signal the bus/ring branches
   *  get from the event itself. Stamped every `turnCompleted` turn end
   *  (absent, not `false`, on a productive turn) — never set by the
   *  abnormal (error/abort) turn-end path, matching the bus event. */
  lastTurnEmpty?: boolean
  /** True when the LAST completed turn ended silent: the agent acked its wake
   *  with `inbox_ack({ noop: true })`, made no other tool call, wrote no
   *  assistant text, and was not interrupted, errored, awaiting input, or
   *  started by a human prompt. Mirrors `SessionTurnEndEvent.silent`; see
   *  that field's doc. Stamped every `turnCompleted` turn end (absent, not
   *  `false`, on a turn that was not silent), never set by the abnormal
   *  (error/abort) turn-end path, matching the bus event. */
  lastTurnSilent?: boolean
  /** The LAST completed turn's `SessionTurnEndEvent.reason` (e.g.
   *  `"completed"`, `"error"`, `"aborted"`), when the adapter/daemon
   *  reported one. Twin of `lastTurnEmpty` — same reason for existing:
   *  the sync fast-path branch of `monitorSessionWait` has no event
   *  object to read `.reason` off, only this descriptor. Stamped at every
   *  turn end (normal or abnormal); absent when the turn ended with no
   *  reason to report. */
  lastTurnReason?: string
  /** ISO 8601 instant of the LAST turn that reached a turn-end (normal,
   *  error, aborted, or autonomous). Unlike `lastActivityAt` (which pulses
   *  on every adapter/protocol event and during a long in-flight turn), this
   *  is specifically when the session last became idle after work. The eager
   *  resume-on-boot pass measures how long a `keepAlive` row has been idle
   *  from this stamp (falling back to `lastActivityAt`, then `startedAt`, for
   *  rows persisted before it existed). PERSISTED; absent until the first
   *  turn-end. */
  lastTurnEndedAt?: string
  /** Device-spawn only: true when this session's FIRST turn ended errored or
   *  EMPTY — the field-observed shape where a `device:<fp>` spawn lands on a
   *  host whose adapter rejects the model id and the turn completes with no
   *  assistant output, leaving the controller a healthy-looking `running`
   *  session. Stamped at the first turn-end (`runAgentTurn`) for a remote
   *  session whose `sandboxProvider` is in the `device:` family; the raw
   *  host-side error line is surfaced separately as a `notice` (see
   *  `sandbox-agent-session-proxy.ts`'s `surfaceHostTurnErrors`). Absent for
   *  local/e2b/Box sessions and for a device whose first turn was
   *  productive. */
  firstTurnFailed?: boolean
  /** DERIVED, read-time only (never persisted — stripped by `snapshotRows`,
   *  stamped by `stampInterrupted` in list()/get()/findByIdOrName). True when
   *  this session died with a turn in flight under a daemon restart —
   *  `killedMidTurn && endedReason === "daemon-restart"` — the interrupted-turn
   *  marker (§4 of the session-survivability contract). Surfaces to
   *  `session_list` / `session_monitor` so a human or orchestrator can tell a
   *  session that came back idle from one that came back with dropped work
   *  that was NOT re-run. Cleared on the next successful turn-end (which clears
   *  the underlying `killedMidTurn`/`endedReason`). The in-place resume path
   *  never auto-retries the interrupted prompt. */
  interrupted?: boolean
  /** The `SessionsRegistry.bootId` of the daemon boot that followed the
   *  restart which cut this row's turn off. The graceful shutdown that
   *  interrupts a turn parks `INTERRUPTED_PENDING_BOOT` here; the next boot
   *  reload (`loadHistorySnapshot`) swaps that — or, after an unclean exit, a
   *  row still alive on disk — for its own `bootId`. Nothing else is ever
   *  stamped: an interrupted row carrying no marker was persisted by a daemon
   *  predating it, i.e. by an older restart, and stays stale. Cleared on the
   *  next successful turn-end (with the markers it
   *  qualifies). `interruptedAtBoot === registry.bootId` is how the
   *  continue-interrupted verb and boot pass pick "interrupted by the LAST
   *  restart" apart from a stale interruption nobody picked back up. PERSISTED
   *  (unlike the derived `interrupted`) — the boot that stamped it may not be
   *  the one reading it. */
  interruptedAtBoot?: string
  /** How many automatic continue prompts the daemon has sent this row
   *  (`daemon.continueInterruptedOnBoot`) since its last successful turn-end.
   *  Incremented BEFORE the prompt is sent, so a continue turn that itself
   *  gets cut off by another restart still counts; reset on the next
   *  successful turn-end. The boot pass stops at
   *  `MAX_AUTO_CONTINUE_ATTEMPTS` — the no-loop bound for a turn that keeps
   *  taking the daemon down with it. PERSISTED; absent until the first one. */
  autoContinueAttempts?: number
  /** `bootId` of the boot whose pass last auto-continued this row — the
   *  at-most-one-auto-continue-per-restart guard. Reset with
   *  `autoContinueAttempts`. */
  lastAutoContinueBoot?: string
  /** How many in-place resume attempts have FAILED in a row for this session
   *  (§5 cap/backoff). Incremented on every failed `maybeResumeAgent` attempt —
   *  the resume throws, the adapter rejects the id, or the spawn returns null —
   *  and reset on the next successful turn-end (a resume that then runs a turn
   *  to completion has demonstrably recovered). PERSISTED (unlike the derived
   *  `interrupted`): the counter has to outlive the daemon so a launchd
   *  KeepAlive crash-loop can't re-attempt a broken session past the cap on
   *  each fresh boot — N daemon crashes eager-resume a row at most
   *  `MAX_RESUME_ATTEMPTS` times TOTAL, not N×cap. Once it reaches
   *  `MAX_RESUME_ATTEMPTS` the lazy path stops spawning and fails loud
   *  (`ResumeDisabledError` → "use session_restart"); the eager pass (PR-4)
   *  skips the row via `canResume`. Absent (never `0`) until the first
   *  failure. */
  resumeAttempts?: number
  /** ISO 8601 timestamp of the most recent FAILED in-place resume attempt
   *  (§5). Stamped alongside every `resumeAttempts` increment; cleared with the
   *  counter on a successful turn-end. Lets an operator see how recently the
   *  backoff last tripped. Absent until the first failure. */
  lastResumeAt?: string
  /** Opt-in auto-restart policy (restart-scheduler, PR-2). Absent ⇒ a dead
   *  session only comes back via lazy resume-on-prompt, exactly like today.
   *  See {@link RestartPolicy}'s doc for the full contract. */
  restartPolicy?: RestartPolicy
  /** How many restarts the scheduler has PROACTIVELY fired in a row for this
   *  session since its last sustained healthy turn-end (§ restart-scheduler
   *  PR-2). DISTINCT from `resumeAttempts`: that counter caps consecutive
   *  FAILED in-place revivals; this one feeds the exponential-backoff
   *  exponent for a session that resumes FINE but keeps re-crashing — which
   *  would reset `resumeAttempts` to 0 every time and loop forever without
   *  its own counter. Reset to absent on the next turn that runs to
   *  completion. PERSISTED so the backoff curve survives a daemon restart
   *  mid-sequence. */
  restartAttempts?: number
  /** ISO 8601 timestamp of the most recent restart the scheduler scheduled
   *  (not necessarily executed yet) for this session. Reset alongside
   *  `restartAttempts`. */
  lastRestartAt?: string
  /** ISO 8601 timestamp the restart-scheduler's periodic sweep should next
   *  attempt an in-place resume of this row (the backoff delay's landing
   *  time). Absent ⇒ nothing scheduled. PERSISTED so a daemon restart
   *  mid-backoff still resumes the schedule on the next sweep tick rather
   *  than silently dropping it (eager resume-on-boot only covers
   *  `endedReason:"daemon-restart"`, never `"crashed"`). Cleared once the
   *  sweep executes it (whether the resume succeeds or fails — a failure
   *  path re-schedules via the next `session:exited`) or the scheduler
   *  gives up on the crash-loop cap. */
  nextRestartAt?: string
  /** Set alongside `nextRestartAt` when the scheduled restart is a FRESH-BOX
   *  move (`restartPolicy.on` includes `"sandbox-gone"` and the box is gone)
   *  rather than an in-place resume: the sweep dispatches such a schedule to
   *  `triggerSandboxGoneRestart` (the same `session_restart` fresh-box path)
   *  instead of `triggerResume`. Cleared with `nextRestartAt`. */
  nextRestartFreshBox?: boolean
  /** Rolling window of ISO 8601 timestamps for restarts the scheduler has
   *  fired, trimmed to entries within the policy's `windowMs` of "now" at
   *  each evaluation. Distinct from `restartAttempts` (a single counter
   *  driving the backoff exponent): this is what the crash-loop cap
   *  actually counts against `maxRetries`. Reset alongside `restartAttempts`
   *  on a healthy turn-end. */
  recentRestartAts?: string[]
  /** Opt-in turn-retry policy (`agent_start.turnRetry`). Absent ⇒ a turn that
   *  fails on a transient provider error (429, 5xx, silent no-output stall)
   *  just stops, exactly like before. DISTINCT from `restartPolicy` (which
   *  revives a dead process): this re-prompts a LIVE session with a short
   *  continuation prompt — see `turn-retry.ts`. */
  turnRetry?: TurnRetryPolicy
  /** Index of the `turnRetry.fallback` overlay currently in effect; absent
   *  means the session runs on its base (spawn) config. Monotonic: the
   *  fallback walk never moves back to an earlier step. PERSISTED. */
  fallbackStep?: number
  /** Snapshot of the spawn config the fallback overlays are merged over, so
   *  a later step never compounds an earlier one. Written when the first
   *  fallback step is applied. PERSISTED. */
  fallbackBase?: {
    model?: string
    accessProfileRef?: string
    harness?: string
    routeGateway?: string
  }
  /** User-set model policy (`agent_start.modelPolicy`): model-list ids this
   *  session may (`allow`) or may not (`block`) use. Absent ⇒ any model the
   *  account allows. Checked by `checkModelPolicy` at spawn, `setModel`,
   *  restart and every rotation target. */
  modelPolicy?: ModelPolicy
  /** The AGENT level of the AIP-68 clerk hook (`agent_start.hooks.clerk`,
   *  or the agent manifest's `metadata.hooks.clerk`). Recorded verbatim so
   *  the clerk-turn-end controller can resolve the three-level
   *  configuration (agent > workspace > daemon default) per session - see
   *  `clerk-hook-config.ts`. Absent ⇒ this session contributes no agent
   *  level, and the less specific level applies. */
  clerkHook?: Partial<ClerkHookConfig>
  /** Consecutive continuation prompts the turn-retry controller has SENT
   *  since the last clean turn-end — the retry counter, compared against
   *  `turnRetry.maxRetries`. Reset (deleted) by the next turn that completes
   *  without an error or an interrupt. PERSISTED; absent until the first
   *  retry. */
  turnRetryAttempts?: number
  /** Consecutive box migrations the turn-retry controller has DONE since the
   *  last clean turn-end (`turnRetry.action: "migrate"` on a sandbox session)
   *  — the migration counter, compared against `turnRetry.maxMigrations`.
   *  Independent of {@link turnRetryAttempts}; reset (deleted) by the next
   *  turn that completes without an error or an interrupt. Carried over onto
   *  the migrated session so the cap survives a migration. PERSISTED; absent
   *  until the first migration. */
  turnMigrations?: number
  /** ISO 8601 timestamp of the most recent continuation prompt the
   *  turn-retry controller sent. Reset with `turnRetryAttempts`. */
  lastTurnRetryAt?: string
  /** ISO 8601 landing time of a scheduled-but-not-yet-sent turn retry.
   *  In-memory timer backed: a daemon restart drops the pending retry (the
   *  continue-interrupted path covers that case), and the field is cleared
   *  when the retry fires, is cancelled, or the session exits. */
  nextTurnRetryAt?: string
  /** Free-text label the spawner can attach (e.g. conversation id,
   *  operator name) so the UI can group/filter. */
  label?: string
  /** Correlation key of the work this session does: the task the session was
   *  spawned FOR. A relaunch links itself to the dead session carrying the
   *  same task id (see `checkpoint-resume.ts`) and restores that session's
   *  last checkpoint. Absent on sessions spawned without a task id. */
  taskId?: string
  /** Derived from the session's FIRST prompt — what this conversation is
   *  about, for a UI that would otherwise show the adapter's argv. Distinct
   *  from `label`, which the spawner supplies. A derived `title` now OUTRANKS
   *  a spawn-supplied `label` in the display chain (see `sessionDisplayName`
   *  in session-title.ts) — only a `label` a *human* wrote via `session_rename`
   *  (flagged `renamedByUser`) beats it. */
  title?: string
  /** True only when a HUMAN renamed this session via `session_rename`
   *  (`renameSession`) — never for a spawner-supplied `label`. It's the one
   *  signal that makes a `label` outrank the derived `title` in
   *  `sessionDisplayName`: a spawn slug ("auto-title-precedence-fix") must not
   *  shadow the useful derived title, but a user's deliberate rename must.
   *
   *  Back-compat: sessions persisted before this flag existed carry a `label`
   *  (possibly a stale spawn slug, possibly an old user rename — the pre-flag
   *  rename write-path targeted `label` too, so the two are indistinguishable
   *  on disk) with NO flag. `sessionDisplayName` treats an absent flag on a
   *  labelled session as `true` so those old renames are never lost — only
   *  NEW spawns, which now stamp `renamedByUser: false` explicitly, let the
   *  derived title win over the spawn label. */
  renamedByUser?: boolean
  /** SECONDARY, auto-regenerating "activity" line — what this session is
   *  CURRENTLY doing, distinct from and NEVER a substitute for the frozen
   *  `title`. Recomputed on turn-end (throttled) via the SAME heuristic
   *  `summarize_session` serves the overview panel (`regenerateActivitySummary`
   *  → `summarizeLines` + `deriveSessionState`) — no LLM. Persisted (spread with
   *  every other field into the snapshot) so a client — the VSCode Sessions
   *  tree — can render it as the row's secondary line from `session_list`
   *  alone, WITHOUT opening the session or calling `summarize_session` per row.
   *
   *  Two invariants (see `regenerateActivitySummary`): it NEVER writes `title`,
   *  and it is NEVER regenerated for a session a human renamed (`renamedByUser`)
   *  — that session's activity semantics are frozen. The documented swap point
   *  for an optional LLM summariser is `regenerateActivitySummary`; the default
   *  stays heuristic. Absent until the first turn-end regenerates it. */
  activitySummary?: SessionActivitySummary
  /** Housekeeping-only visibility flag: hides the session from `list()`'s
   *  default view (`session_list`, `GET /sessions`, panels) once set. Never
   *  touches the daemon otherwise — the process is already gone by the time
   *  this is set (see the terminal-status guard on `archiveSession`), the
   *  transcript stays readable by exact ID via `get()`. Snapshot-backed
   *  descriptors also resolve by name. Lists can opt in via `includeArchived`.
   *  Set by `archiveSession`/`unarchiveSession` (session-tools.ts's
   *  `session_archive`/`session_unarchive`), persisted like every other
   *  descriptor field, and round-trips through `loadHistorySnapshot` on
   *  reboot since it's carried by the same `...desc` spread every other
   *  field is. Absent (not `false`) for every descriptor from before this
   *  field existed — treated the same as `false` everywhere it's read. */
  archived?: boolean
  /** ISO-8601 instant `archiveSession` set `archived: true`; cleared by
   *  `unarchiveSession`. Absent on rows archived before this field existed. */
  archivedAt?: string
  /** ISO-8601 instant this row was deliberately retired AFTER it had already
   *  ended (e.g. `kill(id, sig, "operator-stopped")` on a row the idle-reaper
   *  or a crash had already ended, `markOutcomeCompleted`) — `endedReason`
   *  can't always record that, so this stamp is the second half of
   *  {@link isRetired}. Cleared by an explicit (forced) revival. */
  retiredAt?: string
  /** When `true`, the idle-reaper (`isReapable`, `idle-reaper.ts`) never
   *  retires this session regardless of how long it's sat idle. For a
   *  supervisor that legitimately parks — waiting on a child, waiting on a
   *  scheduled wake — idle looks identical to finished, and the reaper would
   *  otherwise pull the rug out from under it. Set at spawn time
   *  (`keepAlive` on `SpawnAgentInput`) or toggled later via
   *  `session_set_keepalive` (`registry.setKeepAlive`). Absent (not `false`)
   *  for every session that hasn't opted in. */
  keepAlive?: boolean
  /** Server-persisted favorite flag, set/cleared via `session_set_pinned`
   *  (`registry.setPinned`) or `POST /sessions/:id/pin`. Pinned sessions sort to
   *  the top of the session list (CLI table, VS Code webview's "Pinned" group)
   *  AND are never idle-reaped (`idle-reaper.ts`: pinned means "never
   *  stopped"). It does not set `keepAlive` (a separate, explicit opt-out), and
   *  only the idle sweep honours it: an operator kill, a crash or the host
   *  guard still end a pinned session. Distinct from the VS Code extension's
   *  client-side-only "watch" eye and from `watchers` (live supervisor wait
   *  count). Absent (not `false`) for every session that hasn't been pinned. */
  pinned?: boolean
  /** Who may drive this session through the daemon MCP drive tools besides
   *  its owner (the session that spawned it, or the operator for a root
   *  spawn): session ids, or the wildcard `"any"` to allow any caller
   *  session. Refusal otherwise — see `checkSessionOwnerGate`
   *  (session-owner.ts). Set at spawn time (`agent_start.allowPromptFrom`)
   *  and via `agent_set_prompt_policy`; only the owner, the session itself,
   *  and the operator may change it there. Absent = owner+operator only. */
  allowPromptFrom?: string[]
  /** The operator-assigned label of a root session: normally set by the
   *  daemon at `agent_start` time when the spawn carried NO caller session
   *  (i.e. the human operator or an operator-side client spawned it), and
   *  carried across restart / continue-fresh. The human operator may also
   *  stamp it directly on a live session via `agent_set_operator_label`
   *  (`registry.setOperatorLabel`), and a session may stamp one on a session
   *  it owns (`checkOperatorLabelStamp`), never on itself. Unlike `label`,
   *  `session_rename` never touches it, and a label on a session with a
   *  parent only addresses it (`label:<x>`): a `label:` grant in
   *  `allowPromptFrom` / `operatorDelegates` / a policy principal matches
   *  root sessions only, see `checkSessionOwnerGate`. */
  operatorLabel?: string
  /** Per-session policy for addressing this session's `operatorLabel` by name
   *  (`label:<x>`): "open" | "tree" | "operator". Unset = the daemon default
   *  `defaults.messaging.labelAddressing` ("tree"). See `LabelAddressing`. */
  labelAddressing?: "open" | "tree" | "operator"
  /** The AIP-9 operator this session runs for, as a canonical AIP-54 ref
   *  (`operator:<slug>[@<owner>/<workspace>]`) - AIP-46 §Operator binding.
   *  Recorded at spawn from `agent_start.operator` once the ref is well formed
   *  and the caller may name it, and copied from this registry onto a
   *  continuation successor (restart, continue-fresh), never from a request.
   *  It binds the session to the operator, grants nothing. Not {@link operatorLabel}. */
  operator?: string
  /** The host's digest of what it resolved for {@link operator} at spawn (opaque to the daemon);
   *  `session_list` and `session_role_refresh` compare it with a current one to flag a stale session. */
  operatorDigest?: string
  /** True only when the launch proved {@link operator}; absent or not `true` is not proved (see `attested-identity.ts`). Daemon-written, copied only by a restart or continuation. */
  operatorProved?: boolean
  /** The AIP-38 `tool:invoke` deny grants of the AGENT manifest's `tools` deny items, computed once at spawn. The `/mcp` gateway and the imported-call guard refuse a denied `<server>/<name>` per call. Copied onto a continuation successor, never taken from a request. */
  toolDenyGrants?: Grant[]
  /** The explicit refusals of the sessions that launched this one, copied when it started so they keep applying once a launcher is gone; carried like {@link toolDenyGrants}. */
  inheritedToolDenyGrants?: Grant[]
  /** The tool names, allowlist and profile the spawn decided for this session; the gateway applies them to every request naming it. */
  toolRestrictions?: SessionToolRestrictions
  /** The tool names the AGENT manifest opted into with
   *  `{kind: mcp, server: agentproto, allow: [...]}`. The `/mcp` gateway
   *  registers an installed app's `write`/`approve` `exposes.tools` for this
   *  session only when its MCP name matches one (a deny grant still wins).
   *  Same provenance as {@link toolDenyGrants}: computed at spawn, copied onto
   *  a continuation successor, never taken from a request. */
  exposedToolOptIn?: string[]
  /** Ascending position among pinned sessions — the stored order behind
   *  the pinned group of the CLI table / VS Code webview list. Set by
   *  `registry.setPinned` (append-at-end) and `registry.reorderPinned`
   *  (manual reorder); deleted when the session is unpinned. Absent on
   *  legacy pinned rows persisted before this field existed — those sort
   *  after every ordered pinned session (by `startedAt` asc, then id).
   *  Pure sort/display state, same as `pinned` — never touches the live
   *  agent, keepAlive, or the idle-reaper. */
  pinnedOrder?: number
  /** True when the session was spawned under a real PTY (node-pty)
   *  instead of `child_process.spawn`. PTY sessions carry raw ANSI
   *  bytes (alt-screen, key bindings, colors); attach goes through
   *  WS /sessions/:id/pty rather than SSE /sessions/:id/stream. */
  pty?: boolean
  /** DEPRECATED, read-only legacy alias for {@link slug}. Pre-`slug`
   *  sessions used this as the terminal-only addressing handle; it is never
   *  written by the daemon anymore (`spawnAgent`/`spawnPty` write `slug`
   *  instead). Kept readable so a legacy row still resolves — see
   *  {@link getSlug} (`slug ?? name`) and the resolver in `session-ref.ts`,
   *  which matches both. */
  name?: string
  /** Human-readable, UNIQUE handle for this session (the addressing `slug`
   *  of the session-addressing plan). Minted through `mintSlug` and
   *  de-duplicated with `-2`, `-3`, … against every session currently held,
   *  falling back to `sess-<shortid>` when the input slugifies to empty:
   *  `spawnAgent` slugs `title || label || adapterSlug || kind`;
   *  `spawnPty` slugs `name || label || adapterSlug || "terminal"` (a
   *  caller-supplied terminal `name` wins, else the display label, else the
   *  classified provider slug); the boot backfill slugs
   *  `name || title || label || adapterSlug || kind`, preferring a legacy
   *  row's existing `name` handle. Overridable via `session_rename`/
   *  `renameSession`. Never empty once a session exists; addressable through
   *  `sessionId`/`idOrName`/`slug` everywhere. `name` is its deprecated alias
   *  (`getSlug(desc)`), never a second source of truth. */
  slug?: string
  /** Argv that was spawned. Persisted so `agentproto sessions restart`
   *  can clone the original shape without re-tokenizing the display
   *  `command` string. Empty for agent-cli sessions (we record
   *  `adapterSlug` separately). */
  argv?: readonly string[]
  /** Working directory the session was spawned in. Cloned by restart. */
  cwd?: string
  /** Root of the git worktree the session was spawned in — the session→
   *  worktree edge, resolved from `cwd` at spawn time
   *  (`resolveWorktreeIdentity`). Distinct from `cwd`, which may be a
   *  subdirectory of it. Absent when `cwd` isn't inside a linked worktree (a
   *  plain checkout, a non-repo dir) and for every session persisted before
   *  this field existed.
   *
   *  Recorded rather than computed at read time because it can't be
   *  recovered later: a worktree removed after the session ran leaves nothing
   *  on disk to re-resolve. */
  worktreePath?: string
  /** Generation id of that worktree, read at spawn from the provision marker
   *  (`agentproto-worktree.json` in the worktree's private gitdir, written by
   *  `worktree.provision`). Absent whenever `worktreePath` is, and also for a
   *  worktree created by a bare `git worktree add` — nothing writes a marker
   *  there. The marker is what distinguishes generations, so a
   *  `worktreePath` without an id identifies a PATH, which a later worktree
   *  may reuse; the pair identifies one specific worktree. */
  worktreeId?: string
  /** Absolute path of the PRIMARY checkout `worktreePath` was cut from (the
   *  repo root a `worktree_status` query targets), read at spawn from the
   *  worktree admin dir's `commondir` file (`resolveWorktreeIdentity`).
   *  Absent whenever `worktreePath` is, when `commondir` was unreadable, and
   *  for every session persisted before this field existed. */
  mainRepoPath?: string
  /** `true` only when `worktreePath` was provisioned by the `worktrees.isolation`
   *  policy WITHOUT an explicit `worktree` request from the caller (see
   *  `decideWorktreeIsolation`'s `WorktreeDecision.provision.implicit` in
   *  `worktree-isolation.ts`) — a worktree the caller never asked to keep.
   *  Gates exit-time auto-reclaim (`emitExited` below, via the injected
   *  `WorktreeAutoReclaimer` port): only an implicit worktree is ever a
   *  candidate for automatic removal on session exit. Absent (never `true`)
   *  for a worktree the caller explicitly requested (`worktree: {...}` on
   *  the spawn), which keeps today's manual-cleanup-only behavior unchanged,
   *  and absent for every session persisted before this field existed. */
  worktreeAutoProvisioned?: boolean
  /** Absolute path of the AGENTS.md the daemon resolved for this session's
   *  spawn `cwd` (walking up, bounded by the repo's git toplevel — see
   *  `agents-md.ts`), whose content or pointer was injected into the initial
   *  prompt. Absent when `agentsMdMode` is `"absent"` and for a session
   *  persisted before this field existed. */
  agentsMd?: string
  /** How the resolved AGENTS.md was injected at spawn: `"inline"` (full
   *  content), `"pointer"` (read-it-first instruction), or `"absent"` (the
   *  walk found none — a real, reported state, a consumer distinguishes it
   *  from the field being missing in an old descriptor shape by checking
   *  `=== "absent"`). The daemon's spawn path (`session-spawn.ts`) ALWAYS
   *  stamps this once resolution ran — it is optional on the type only so
   *  legacy persisted descriptors (pre-WP-R2) and non-AGENTS.md-aware
   *  constructor paths don't have to fabricate a value; a freshly-spawned
   *  session always carries it. */
  agentsMdMode?: AgentsMdMode
  /** Absolute path of the per-workspace `RULES.md` the daemon resolved for
   *  this session's spawn workspace (see `workspace-rules.ts`) — read from
   *  the workspace's state bucket (`~/.agentproto/workspaces/<slug>/
   *  RULES.md`) and injected into the initial prompt of EVERY spawn in the
   *  workspace (root and nested, no depth gate). Present only when a rules
   *  file was actually found and injected; `undefined` means absent (there
   *  is no separate inline/pointer/absent tri-state — the field itself being
   *  undefined already means absent). */
  rulesMd?: string
  /** Pull requests opened while this session was acting on a code host.
   *
   * This is deliberately session provenance rather than workspace state: a
   * session may open more than one PR, and the same workspace can have many
   * independent sessions. It is append-only and persists with the descriptor
   * so a restarted daemon can still show the hand-off / review links. */
  openedPrs?: readonly OpenedPullRequest[]
  /** @deprecated Read {@link SessionDescriptor.harness}: it is always set
   *  wherever this is, and `adapterSlug` will be removed in the next major
   *  of @agentproto/runtime.
   *
   *  Adapter slug for agent-cli sessions: restart uses this with
   *  `/sessions/agent` to spin up a fresh ACP runtime. ALSO stamped on a
   *  conversation-terminal PTY (`isConversationTerminal` — a native
   *  provider TUI launch like `claude`, classified at `spawnPty`), so the
   *  Sessions list, the link probe, and the harness switch know which
   *  provider the terminal is. Undefined for plain-shell PTYs and command
   *  kinds. */
  adapterSlug?: string
  /** Manifest-declared `capabilities.resumable` for this session's adapter
   *  (AIP-45), stamped from {@link AgentAdapterResolver}'s resolved
   *  descriptor at spawn/restart time — see that field's doc for the full
   *  contract. `false` means a captured `adapterSessionId` cannot actually
   *  rehydrate this adapter's conversation, so the resume path
   *  (`resume-strategies.ts`) must never present it as continuity. Omitted
   *  for pty/command kinds and for any row persisted before this field
   *  existed — treated the same as `true`/unknown everywhere it's read, so
   *  a legacy row's behaviour is unchanged. */
  resumable?: boolean
  /**
   * Manifest-declared `capabilities.nativeTerminalResume` for this session's
   * adapter (AIP-45), stamped from {@link AgentAdapterResolver}'s resolved
   * descriptor at spawn/restart time. Governs whether a restart may use the
   * provider's native CLI resume argv as a PTY session (`pty-native`). Only
   * adapters with a verified native TUI resume (e.g. claude-code, hermes)
   * set this; ACP resumability (`resumable`) alone does NOT imply terminal
   * compatibility. Omitted for pty/command kinds and legacy rows — treated
   * as false.
   */
  nativeTerminalResume?: boolean
  /**
   * Manifest-declared `capabilities.hooks` (AIP-71) for this session's
   * harness, stamped from the resolver at spawn/restart time. Metadata only,
   * echoed by `session_capabilities`; ownership resolution is not done here.
   * Omitted when the harness declares none, or for pty/command kinds.
   *
   * This is the native hook capability list, NOT the AIP-68 clerk
   * `hooks` option (`agent_start.hooks.clerk`, recorded separately as
   * {@link SessionDescriptor.clerkHook}).
   */
  nativeHooks?: readonly HookCapabilityView[]
  /**
   * Canonical harness slug for agent-cli sessions (and conversation
   *  terminals): the same identity as the deprecated `adapterSlug`. Always
   *  set on every read surface whenever `adapterSlug` is (`stampHarness`),
   *  including rows persisted before this field existed. Undefined for
   *  plain-shell PTYs and command kinds. */
  harness?: string
  /**
   * How this adapter's spawn ROUTE relates to the chosen model (AIP-45
   * launch-menu drill-down). `"derived-from-model"` means the endpoint falls
   * out of the model id's own vendor prefix; `"free"`/omitted means the route
   * is an independent choice. Recorded at spawn time so a live `setModel` can
   * apply the same wire normalization the spawn path used.
   */
  routeSelection?: "free" | "derived-from-model"
  /**
   * The adapter manifest's provider (`authDescriptor.provider`) — e.g.
   * `"anthropic"` for claude-code, `"openai"` for codex. Recorded at spawn
   * time so a live `setModel` knows when it can safely bare a
   * `vendor/product` direct ref; ignored for derived-from-model adapters.
   * Distinct from `auth.provider`, which is the resolved billing wallet and
   * may name a gateway route.
   */
  adapterProvider?: string
  /**
   * The adapter manifest's `authDescriptor.modelDerivedApiKey` — recorded at
   * spawn time so a live `setModel` applies the SAME wire normalization the
   * spawn path used (`normalizeModelForWire`'s `ModelWireOptions.modelDerivedApiKey`
   * doc): for a `derived-from-model` adapter billed through a gateway/router,
   * this decides whether the wire model needs the router re-added as a
   * literal leading segment (opencode/mastracode/jcode/pi/mastra-agent) or
   * left bare (hermes).
   */
  modelDerivedApiKey?: boolean
  /**
   * AIP-45 mode the session was spawned with (`AgentCliStartOptions.config.
   * mode` — e.g. claude-code's `plan`/`accept-edits`, a gateway preset mode
   * like `moonshot`). Undefined for the adapter's default/native mode.
   * Recorded so a client can tell whether a candidate model switch stays
   * within THIS mode (live-switchable via `setModel`) or needs a different
   * one (`AgentCliModelEntry.mode` on the target) — a mode change is
   * spawn-time env/argv rewiring (e.g. `ANTHROPIC_BASE_URL`), which
   * `POST /sessions/:id/model` cannot perform on a live process; that case
   * is surfaced to clients as `requires-restart`, never silently attempted.
   */
  mode?: string
  /** The model the session was requested to run (echoed back at spawn). */
  model?: string
  /**
   * The model believed to be ACTIVE right now, when it may differ from
   * `model` above (the requested/spawn-time value). Populated by a
   * successful live `setModel` (mirrors `model` — the switch went through
   * this daemon, so both facts agree) or, more importantly, by picking a
   * model-switch acknowledgement out of an ORDINARY prompt turn whose text
   * opened with `/model <id>` (`@agentproto/driver-agent-cli`'s
   * `isModelSwitchAcknowledgement`/`parseModelSwitchCommand` —
   * `applyModelCommand`'s dedicated control turn never runs for that case,
   * since the switch never went through `agent_set_model`).
   *
   * That second source is REPORTED BY THE ADAPTER'S OWN REPLY TEXT, NOT
   * INDEPENDENTLY VERIFIED — a deliberately lax match good enough as a
   * display hint for a UI chip, NEVER a source of billing/cost truth. Never
   * overwrites `model`: losing the spawn-time request would lose the very
   * thing that lets a client show the two facts diverging.
   */
  activeModel?: string
  /**
   * Set when the adapter REJECTED the model requested at spawn/resume: the
   * session is running the adapter's own default (or whatever model the
   * wrapper reports) instead. Records the requested id + the server's reason,
   * so the divergence is visible instead of the descriptor silently claiming
   * a model the adapter never applied. When the adapter reports a model
   * (config-option `currentValue` or a usage frame), `model` is moved to that
   * reported id; this field preserves what was asked for. PERSISTED.
   */
  modelApplyRejection?: { requested: string; reason: string }
  // ── Decomposed per-session config axes (SPEC §3.1/§3.7,
  //    `agentproto-session-config-axes`). Each is the DESCRIPTOR ECHO of one
  //    orthogonal axis, recorded here so a picker chip renders that axis
  //    independently instead of decoding the compound legacy `mode` string
  //    above (SPEC §3.8). All optional and `...desc`-spread-persisted like
  //    every other field, so they round-trip through `loadHistorySnapshot`
  //    and read as "adapter default" when absent on a pre-existing
  //    descriptor (SPEC risk R6). This step adds the SHAPE + round-trip only;
  //    the live-config verbs (`agent_set_effort`/`_posture`) and the
  //    restart-override that WRITE them are later build steps.
  /** Reasoning / compute budget the session resolved to (SPEC §3.1 axis 2).
   *  A LIVE-switchable axis; echoed here so the effort chip re-opens on it. */
  effort?: EffortLevel
  /** What the agent may DO (SPEC §3.1 axis 5) — an agentproto-canonical
   *  posture or a raw `{ harnessModeId }` sourced from the harness's ACP mode
   *  registry (SPEC §3.4a). Follows an agent-caused AIP-45 `mode-changed`
   *  too, so it is the mode the harness is in now (see `postureSource`). */
  posture?: Posture
  /** `"agent"` once the agent itself has moved `posture` (an AIP-45
   *  `mode-changed` with `cause: "agent"`), absent until then (spawn,
   *  `agent_set_posture`). A restart carries it forward while the caller's
   *  pick still owns the ceiling, so the ceiling survives the restart. */
  postureSource?: "agent"
  /** The caller's last posture, snapshotted when the agent first moves the
   *  posture (absent: the caller never set one). The agent may move below it
   *  freely; past it, the daemon warns and a restart clamps back to it
   *  (`restartPosture`, canonical-posture.ts). Carried across restarts with
   *  `postureSource`. */
  postureCeiling?: Posture
  /**
   * Read-surface echo of the live harness's advertised ACP session modes
   * (`SessionModeState.availableModes`, #482) — stamped at READ TIME from the
   * live agent session by `list()`/`get()`, never persisted. A client posture
   * picker resolves the native (enforced, live-switchable) rows from this;
   * absent for arms with no native mode registry (print/proprietary) and for a
   * session whose live runtime handle is gone.
   */
  availableModes?: SessionMode[]
  /**
   * Read-surface echo of the live harness's advertised ACP session CONFIG
   * options (the `session/new` / `session/load_session` response
   * `configOptions`) -- stamped at READ TIME from the live agent session by
   * `list()`/`get()`, never persisted.
   *
   * The `model` entry is what makes a live model switch possible WITHOUT an
   * error: it lists the model values the RUNNING agent accepts for its own
   * model config option, and it rejects anything else ("Invalid value for
   * config option model: <id>"). A client picker therefore offers THESE
   * values for a live switch, and treats a catalog id outside this vocabulary
   * as restart-only -- never as a live switch that would fail.
   *
   * Absent for arms with no config registry (print/proprietary) and for a
   * session whose live runtime handle is gone.
   */
  configOptions?: SessionConfigOption[]
  /**
   * Read-surface echo of the canonical postures the live session's adapter
   * enforces through its isolated spawn config (`spawnEnforcedPostures` on
   * the agent session) — stamped at READ TIME alongside `availableModes`,
   * never persisted. With `availableModes` it is what `postureEnforcement`
   * (canonical-posture.ts) classifies a posture as native / spawn-config /
   * prompt-advisory from.
   */
  spawnEnforcedPostures?: string[]
  /** Endpoint / gateway rail (SPEC §3.1 axis 4). `baseUrl` is carried only
   *  for a custom gateway the catalog can't resolve; `access` is downstream
   *  of this axis (SPEC §1c). */
  route?: RouteSpec
  /** What enters context (SPEC §3.1 axis 5b) — `"lean"` drops bundled skills. */
  contextProfile?: ContextProfile
  /** The `access` axis echo (SPEC §3.6/§3.7): the NAMED auth profile attached
   *  to the session, so the access chip can name the wallet. Distinct from the
   *  `auth` fingerprint echo below, which stays as-is — see
   *  {@link SessionAccessProfileEcho}. NEVER the credential. */
  accessProfile?: SessionAccessProfileEcho
  /** The account slot the session asked for (`slot:<name>` resolved through
   *  config.json `accountSlots`), beside the real profile in `accessProfile`
   *  (which billing keeps reading). Recomputed at each restart: kept only
   *  while the slot still points at the profile the session bills. Absent for
   *  a session that named a profile literally. */
  accessSlot?: string
  /**
   * Deterministic billing-auth mode + a non-secret credential fingerprint,
   * recorded at spawn time for adapters that resolved an explicit
   * credential (adapters declaring `authSubscription` and/or an API-key
   * `provider`). The "verifiability" answer to "what
   * was used": `mode` is the resolved `"subscription" | "api-key"`;
   * `fingerprint` is `credentialFingerprint(mode, credential)` — e.g.
   * `"subscription · sk-ant-oat…3f9c"` — NEVER the raw credential. Absent
   * when no credential resolved (every adapter besides claude-code, in
   * practice) or for a sandboxed spawn (the box's own daemon resolves its
   * own credential independently). Surfaced in `agentproto sessions
   * --watch`'s DETAIL pane and `agent_sessions_list`.
   *
   * Carries the resolver's OBSERVABLE echo (DECISION 9③/10②): `provider`,
   * `credentialSource`, and the `setEnv` actually set — so a verifier checks
   * the RESOLUTION, not the model's self-report. These are optional for
   * back-compat with descriptors persisted before the multi-provider resolver.
   */
  auth?: SessionAuthEcho
  /** Cumulative estimated USD cost of the session — best-effort, refreshed
   *  on each turn-end from the adapter's usage reader (e.g. hermes reads its
   *  state.db). Absent for adapters with no usage source. */
  costUsd?: number
  /** Cumulative input / output token counts (same source + cadence as costUsd). */
  tokensIn?: number
  tokensOut?: number
  /** Whether tokensOut includes reasoning. Claude Code and OpenCode declare
   *  this in their usage readers. Codex declares it in its rollout reader;
   *  the registry sets it for codex-acp output counters. */
  outputIncludesReasoning?: boolean
  /** Context-window size + tokens-in-context from the latest `usage_update`
   *  event (ACP adapters that report a context window). Refreshed live as
   *  usage_update events arrive, not just at turn-end. */
  contextSize?: number
  contextUsed?: number
  /** Where `contextSize` came from — `"adapter"` (a cost-bearing, authoritative
   *  usage_update; sticky), `"catalog"` (model-catalog window for the model),
   *  or `"reported"` (the adapter's own, possibly inferred, frame size). See
   *  `context-window.ts` for the precedence. */
  contextSizeSource?: ContextSizeSource
  /** Where `costUsd` came from — `"adapter"` (adapter's own reader or a
   *  usage_update cost block), `"computed"` (tokens × in-repo catalog price),
   *  `"no-pricing"` (tokens present but the model isn't in the catalog — cost
   *  deliberately left undefined), or `"none"`. Stamped live on each
   *  cost-bearing usage_update / reader read, and re-derived at turn-end. */
  usageSource?: import("../accounts/usage.js").UsageSource
  /** How the session's usage is billed (flat-rate subscription, pay-per-
   *  token API key, free model, unknown). Set for native-TUI terminals from
   *  the harness's own login/provider; see terminal-usage.ts. `costUsd`
   *  stays the VALUE at API price, `paidCostUsd` is what is actually paid
   *  (0 on a subscription or free model, = costUsd on an API key, absent
   *  when billing is unknown). */
  billing?: import("../accounts/usage.js").UsageBilling
  paidCostUsd?: number
  /** Latest known `available_commands_update` payload (see @agentproto/acp's
   *  `StreamEvent`'s `available-commands` kind) — the slash-commands/skills
   *  the agent currently supports. Each notification REPLACES the previous
   *  list wholesale, so this always mirrors the most recent one, not a
   *  merge across notifications. */
  availableCommands?: Array<{
    name: string
    description?: string
    input?: { hint?: string } | null
    _meta?: { scope?: string; path?: string; bareName?: string; qualifiedName?: string }
  }>
  /** ACP-level session id (the adapter's own handle — claude-code's
   *  conversation id, hermes' chat id, …). Set at spawnAgent time
   *  from `agentSession.sessionId`. Survives across daemon restarts
   *  via sessions.json so `restart` can pass it as `resumeSessionId`
   *  and reattach to the prior conversation history. */
  adapterSessionId?: string
  /** Persistent isolated-config dir handed to the adapter at spawn time
   *  (`startSession({ configDir })` → claude-code's `CLAUDE_CONFIG_DIR`).
   *  Keyed by the FIRST session id in a restart lineage
   *  (`adapterConfigDirFor`) and carried forward verbatim across
   *  restarts/lazy resumes — the provider's own conversation store lives
   *  inside it, so reusing the SAME dir is what lets `resumeSessionId`
   *  restore full context after the adapter process died (before this,
   *  each respawn minted a fresh temp dir and native resume always
   *  degraded to the daemon-transcript digest). Absent on legacy rows and
   *  adapters that don't isolate a config dir. */
  adapterConfigDir?: string
  /** MCP servers mounted into the agent's session at spawn time
   *  (orchestrator WP1). Persisted so the resume/re-spawn path can
   *  re-mount the same host-chosen toolset instead of resuming a
   *  capability-stripped agent. An entry CAN carry secrets (`env`,
   *  `headers`, an `/mcp/orchestrator` scope-token in `ref`): every
   *  outward read goes through `publicSessionDescriptor` /
   *  `redactMcpServers` (session-descriptor-public.ts), and this field's
   *  contents must NEVER be logged. */
  mcpServers?: AcpMcpServer[]
  /** Resolved skills list at spawn time — explicit ∪ preset ∪ config
   *  defaults (`resolveSpawnDefaults`'s own merge), recorded regardless of
   *  whether the adapter actually CONSUMES a `skills` spawn option (today
   *  only hermes does — see `normalizeSkillsOption`). Persisted so it
   *  survives restart/resume like `mcpServers`, and so a read surface
   *  (`session_capabilities`) can show what was resolved even for an
   *  adapter (claude-code) that auto-discovers skills on its own and never
   *  reads this list back. */
  skills?: string[]
  /** Resolved imported skills DELIVERED into this session's isolated config
   *  dir at spawn time — the `{alias, path}` pairs `session-spawn.ts` derived
   *  from the skill-imports registry (`resolveSessionSkills`). Persisted so
   *  restart/lazy-resume re-deliver the SAME set instead of reviving an
   *  adapter whose imported skills silently vanished. Distinct from `skills`
   *  (the adapter-facing id list): these name concrete copied folders under
   *  `~/.agentproto/skills/<id>/`. */
  sessionSkills?: ResolvedSessionSkill[]
  /** Extra system-prompt text the spawn asked for (the AIP-42 AGENT.md
   *  body) — recorded verbatim so restart / fresh-continuation re-apply it
   *  (through the adapter's declared channel when one exists, else the same
   *  first-prompt prefix + warning the original spawn used — see
   *  `session-spawn.ts`'s channel decision). Absent ⇒ nothing to re-apply. */
  appendSystemPrompt?: string
  /** Capability bundle ids (`bundle_list`) resolved for this spawn (PLAN D
   *  phase 1) — ids only, never the expanded imported-MCP snapshots (those
   *  live only in `mcpServers` above, as reference-only proxy URLs). Absent
   *  ⇒ no bundle was attached. */
  bundles?: string[]
  /** Provider-specific resume hints sniffed from the session's
   *  output. claude-code prints `claude --resume <uuid>` on exit;
   *  we capture that uuid as `claudeResumeId`. On `restart`, when a
   *  hint is present, agentproto prefers a PTY spawn with the
   *  provider's native resume command (`claude --resume <id>`) over
   *  the ACP-level resume — works wherever the provider persisted
   *  the session, not just when the ACP wrapper did.
   *
   *  Keys are adapter-specific so future adapters can add their own
   *  ("hermesResumeId", etc.) without changing this type. */
  resumeMetadata?: Record<string, string>
  /** Conversation-terminal link probe verdict — `"ambiguous"` when MORE
   *  than one fresh native transcript matched this PTY's cwd + start time,
   *  so the daemon refused to bind any of them (never bind a sibling —
   *  same invariant as the fs-probe's exact-bind rule). Absent while the
   *  probe is still looking, and cleared once an unambiguous link lands
   *  (`adapterSessionId` + `resumeMetadata`). Only ever set on
   *  conversation-terminal rows (`isConversationTerminal`). */
  linkStatus?: "ambiguous"
  /** Extra env this PTY (`kind: "terminal"`) session was spawned with, on
   *  top of `process.env` — e.g. `{ CLAUDE_CONFIG_DIR: "..." }` for a
   *  `pty-native` restart of a claude-code session (see
   *  `ResumeStrategy.configDirEnvVar`, resume-strategies.ts). Once a
   *  restart lands on a bare PTY row, `adapterSlug`/`adapterConfigDir` are
   *  gone (undefined for pty/command kinds, by design — see those fields'
   *  docs), so this is the ONLY way a LATER `pty-plain` restart-of-a-
   *  restart can still know what env the provider's native resume needs —
   *  `session_restart`'s pty-plain branch replays it verbatim, the same way
   *  it already replays `argv`. Absent when the PTY was spawned with no
   *  extra env (a plain `agentproto sessions terminal`, or a `pty-plain`
   *  restart of one). */
  ptyResumeEnv?: Record<string, string>
  /** Set by the orchestration layer when the agent emits an
   *  "awaiting-input" turn-end. Cleared on the next turn start.
   *  Used by `session_monitor` to fast-return without subscribing. */
  awaitingInput?: boolean
  /**
   * Structured detail on WHY the session is awaiting input, when it can be
   * determined — lets an orchestrator distinguish "blocked on a real
   * question" from "just finished a turn" without re-reading raw output.
   * `source: "structured"` comes from a driver-reported ACP-style prompt
   * (`AgentStreamEvent.options`, e.g. a tool permission request);
   * `source: "heuristic"` is a best-effort guess from the tail of the
   * transcript (trailing "?" + an optional enumerated option list) for
   * drivers that don't report structured prompts. Cleared alongside
   * `awaitingInput` on the next turn start. */
  awaitingQuestion?: SessionAwaitingQuestion
  /** True while this session (spawned in permission-hold mode) has at least
   *  one permission request parked in the inbox awaiting a human/orchestrator
   *  decision. Distinct from `awaitingInput` (a conversational question) — a
   *  held permission is resolved via `permissions_respond` / `agentproto
   *  permissions approve|deny`, not a normal prompt. Set when a request is
   *  registered, cleared when the last pending one for this session resolves.
   *  Absent (never `false`) for sessions with no held permissions. */
  awaitingPermission?: boolean
  /** Count of turns that have fully completed (turn-end emitted) on this
   *  session. Lets `session_monitor` fast-return for a session that already
   *  finished its turn before the wait subscribed — a fast turn that ends
   *  in "completed" (not "awaiting-input") leaves no other persisted
   *  signal (status stays "running", busy clears). 0 = never ran a turn,
   *  so a freshly-spawned idle session is NOT mistaken for done. */
  turnsCompleted?: number
  /** True while a turn is actively running (mirror of the internal
   *  runtime `busy` flag). Lets `session_monitor` distinguish "idle after a
   *  finished turn" from "mid-turn" so it doesn't fast-return a stale
   *  turn-end while the NEXT turn is still generating. */
  busy?: boolean
  /** What the in-flight turn is currently blocked on, when classifiable
   *  from the pending tool call: a spawned sub-agent (`agent_start`) or a
   *  shell/terminal command. Deliberately NO "user" variant — waiting on
   *  the user is already covered by `awaitingInput`/`awaitingQuestion`.
   *
   *  Set on tool-call; released (see `releaseBlockedOn`) on the MATCHING
   *  tool-result, on `error` (a failing tool never emits a result), on the
   *  next assistant `text-delta` (the model has the floor, so nothing is
   *  pending), at turn start, and in the turn's finally. A claim about the
   *  present tense — anything that disproves it must clear it. */
  blockedOn?: "subagent" | "command" | "inbox"
  /** toolCallId of the tool-call that set `blockedOn`. A tool-result only
   *  clears `blockedOn` when its toolCallId matches — so a nested or
   *  interleaved tool finishing first can't clear the flag early. */
  pendingToolCallId?: string
  /** Session id of the session that spawned this one, set from the caller
   *  session id the daemon trusts (the scoped orchestrator gateway's token,
   *  or the derived caller the attach policy records on the anonymous
   *  `/mcp` path - see `spawn-attach.ts`). Absent for a root spawn that
   *  names no caller session (the human operator) or that asked for
   *  `attach: false`. Powers the subtree scoping of list/kill and the
   *  per-parent child quota (orchestrator WP4). Persisted so the tree
   *  survives a daemon restart. */
  parentSessionId?: string
  /** `attach: false`: a deliberately detached root, recorded by the daemon so a parentless row can be told apart from one the operator started. Not caller-settable. */
  detached?: boolean
  /** The session the daemon attested started this one (its trusted caller, never the `parentSessionId` hint), kept apart from the lineage so a detached or re-attached spawn does not lose it. */
  launchedBySessionId?: string
  /** A REMOTE parent: this session lives in a BOX daemon's registry while its
   *  parent lives in the HOST daemon's registry (see
   *  `docs/lineage-handover.md`, "Known gap - sessions running INSIDE a box"
   *  and `parent-relay.ts`). The block is forwarded by the host at spawn
   *  time; `message_parent` POSTs the report to the host's relay endpoint
   *  instead of looking the parent up locally. Present ONLY on the box-side
   *  row - the host's own row keeps its ordinary `parentSessionId`.
   *
   *  The relay TOKEN is deliberately NOT here: it is a secret, so it lives
   *  in an in-memory map keyed by the session id (see `parent-relay.ts`'s
   *  `rememberRelayToken`) and never reaches a descriptor - and therefore
   *  never reaches disk. */
  remoteParent?: {
    sessionId: string
    url: string
  }
  /** Resolved at spawn (true for an executor with a parent unless opted out;
   *  absent means off): when this session crashes
   *  (`markCrashed` → `session:exited` with `status:"error"`/
   *  `reason:"crashed"`), the supervisor-notify subscriber
   *  (`supervisor-notify.ts`) delivers a `[child-crashed]` notice to its
   *  `parentSessionId`, if any — dispatched now when the parent is alive
   *  and idle, or parked in its `promptQueue` and drained as its own turn when the parent's current turn ends.
   *  The free external webhook path (`notifyUrl`) already fires regardless of this flag; this
   *  only gates the additional IN-BAND signal into the parent's own session, which a caller that isn't a delegating supervisor doesn't
   *  want.
   *  Threaded like `permissionHold` — set at spawn time, immutable thereafter. */
  notifyParentOnCrash?: boolean
  /** Child lifecycle events that notify the parent (generalizes `notifyParentOnCrash`). */
  notifyParent?: import("./notify-parent.js").NotifyParentEvent[]
  /** Per-spawn opt-out of sentinel auto-link (AIP-60 §6/step 4,
   *  `agent_start.sentinel: false`). `undefined`/`true` = allowed (subject to
   *  `config.sentinel.autoWatchPrs`); `false` = this session's opened PRs are
   *  never auto-watched, no matter the config. Set once at spawn, immutable
   *  thereafter — same threading as `notifyParentOnCrash`. */
  sentinelAutoWatch?: boolean
  /** True when the session was spawned in permission-hold mode. */
  permissionHold?: boolean
  /** Effective OS-level confinement of the adapter's own process
   *  (`agent_start.commandSandbox`, else the workspace's
   *  `.agentproto/command-sandbox.json` `adapterSpawn.mode`), resolved at
   *  spawn with the same precedence the driver applies
   *  (`wrapAgentCliSpawn`). Absent when neither engaged the axis (the spawn
   *  ran unconfined without anyone choosing a mode), for a `sandbox` spawn
   *  (confinement is the box's business), and for sessions persisted before
   *  this field existed. Set at spawn time, immutable thereafter. */
  commandSandbox?: "off" | "workspace" | "strict"
  /** @deprecated Retired — child reports and `[child-crashed]` notices for a
   *  busy session are now queued as their own `promptQueue` items
   *  (`source:"child:<id>"`) instead of being string-prepended onto the next
   *  prompt. Only read once, at boot, by `migratePendingChildNotices`, which
   *  moves any notices a pre-upgrade daemon persisted into `promptQueue` and
   *  deletes this field. Never written. */
  pendingChildCrashNotices?: string[]
  /** True once this session has been taught the `<agentproto-message>`
   *  invariant (`MESSAGE_PREAMBLE`) — sent as a `system-prompt` slice ahead
   *  of the FIRST message turn it receives, never again. */
  messagePreambleSent?: boolean
  /** Durable, bounded inbox of typed messages NOT yet consumed (AIP-46
   *  §Session messages): every accepted message lands here until it's
   *  delivered into a turn (auto-acked), returned by `inbox_wait` with
   *  `ack`, or acked via `inbox_ack`. `fyi` messages only ever live here
   *  (surfaced as a digest). Capped at `INBOX_CAP`, oldest dropped first
   *  (`[inbox] dropped`). Full history lives in the transcript, not here.
   *  New array on every mutation, like `promptQueue`. */
  inbox?: SessionMessage[]
  /** What the live agent session can do, read from its driver at attach
   *  time (spawn / resume) — shown in `session_list` so a sender can predict
   *  a message's delivery tier. `steering`: the agent accepts ACP steering
   *  (`_session/steering`) — a `steer` message can be injected into its
   *  running turn instead of waiting for it to end. `commandsSupported`:
   *  the live agent session is the ACP protocol arm (has a working `steer`
   *  method — only the ACP arm implements it, per `AgentSessionLike`'s own
   *  doc), which is what actually emits `available_commands_update`
   *  notifications; false for the print/proprietary arms regardless of
   *  `steeringSupported`, since a harness can be ACP without advertising
   *  the steering extension. Read by `session_capabilities` to derive its
   *  `arm`/`commandsSupported` fields without re-deriving the signal. */
  capabilities?: { steering: boolean; commandsSupported: boolean }
  /** FIFO of prompts that arrived while this session was mid-turn and
   *  requested queuing or arrived during compaction. Stale operator and
   *  parent instructions move ahead of child wakes. Index 0 is next to
   *  dispatch. A plain queued item is appended to the back; a
   *  `force`-queued one is inserted at the front, jumping everything
   *  already waiting WITHOUT cancelling the live turn (that's `interrupt`).
   *  Drained in this order by `dispatchQueuedPrompt` at the end of every
   *  `runAgentTurn`, never by the queued caller: a same-source run of plain
   *  prompts is ONE turn (`planDrainBatch`), an envelope with its run. Always
   *  replaced with a NEW array reference on every mutation (push, drain,
   *  removal), never mutated in place — the VS Code webview's
   *  `sessionDescriptorsEqual` diff is a shallow `!==` per field, so an
   *  in-place `.shift()` here would silently stop propagating queue
   *  changes to the transcript panel. `[]` (not absent) once anything
   *  has ever been queued. */
  promptQueue?: QueuedPrompt[]
  /** Bounded window of ACCEPTED `enqueuePrompt` `dedupeKey`s, newest last
   *  (`{ key, at }`, ISO `at`), so a retried prompt (an MCP client that
   *  timed out and calls again, or a replayed durable reaction) is delivered
   *  at most once inside `PROMPT_DEDUPE_TTL_MS` (24 hours). Recording first
   *  drops entries older than the TTL, then appends, then evicts the oldest
   *  while the length exceeds `PROMPT_DEDUPE_MAX` (128); a lookup ignores an
   *  entry older than the TTL. Always replaced with a NEW array on every
   *  change, like `promptQueue`, and persisted with the descriptor through
   *  `schedulePersist()`. Removing a waiting item with
   *  `removeQueuedPrompt` does NOT free its key: dropping is an explicit
   *  cancel, and a retry must not resurrect it. Residual: a daemon crash
   *  between recording an idle session's key and its turn actually starting
   *  loses that prompt (same as today without a key); a queued item is
   *  persisted with its key in one step, so it is not lost. */
  promptDedupe?: Array<{ key: string; at: string }>
  /** Best-effort context-handoff digest (Fix D), stashed on a descriptor
   *  whose resume degraded to a BLANK spawn — the adapter's own
   *  conversation store was missing, or the adapter declared `resumable:
   *  false` — built by `buildResumeContextDigest` from the daemon's own
   *  `events.jsonl` transcript, which survives both cases. Flushed and
   *  cleared by prepending it onto the first dispatched turn's message
   *  (`runAgentTurn`), exactly once. Gated strictly on the blank-fallback
   *  flags at the two sites that set it (`session-restart-core.ts`,
   *  `maybeResumeAgent` here) — never set for a resume that actually
   *  restored context, so a real continuation is never double-fed its own
   *  history. Absent when nothing is queued. */
  pendingResumeContext?: string
  /**
   * Resolved context-continuity policy for this session. Stored on the
   * descriptor so status queries and turn-boundary evaluation see the same
   * effective policy.
   */
  contextContinuity?: ResolvedContextContinuityPolicy
  /** True when the session has been hard-stopped by the context-continuity
   *  policy — no new prompt may be admitted. */
  contextContinuityHardStopped?: boolean
  /** The context percentage at which the user last answered "keep-going" to
   *  the `ask`-mode continue-fresh question. `evaluateContextContinuity`
   *  won't re-raise the same question until `contextPct` climbs past this
   *  value again — otherwise the very next turn-boundary check (context
   *  hasn't moved) would immediately re-ask, since the `ask` state covers
   *  the whole `[compactAtPct, hardStopAtPct)` band, not just the instant it
   *  was crossed. The hard-stop threshold is never suppressed by this — it
   *  is checked ahead of `ask` in `contextContinuityStateForPct` and fires regardless of any acknowledgment. */
  contextContinuityAckedAtPct?: number
  autoCompactDisabledReason?: "no-compact-command" | "native-harness-compaction"
  /** Id of the most recent checkpoint created for this session. */
  checkpointId?: string
  /** The source session id when this row continues another one: a
   *  continue-fresh handoff OR a revival (restart / cron / sentinel / inbound
   *  wake / direct resume of the same adapter conversation — also recorded as
   *  `resumedFrom`). Absent on a row that started a conversation. */
  continuedFrom?: string
  /** Separate lineage from `continuedFrom` — how many continue-fresh /
   *  revival hops this generation is away from the lineage's start: the
   *  first continuation of a base session is 1, then +1 per further hop
   *  (a base row has none). Persisted like `continuedFrom`, which always
   *  carries the previous hop's id; a UI can render a "↻ N" badge or walk
   *  the chain via `continuedFrom` without recomputing it. */
  continuationGeneration?: number
  /** The row that continued this one (the inverse of `continuedFrom`); the
   *  latest continuation wins when a row is revived more than once. */
  continuedTo?: string
  /** Lineage handover (see {@link SessionDescriptor.succeededBy}) - the
   *  session this one was DECLARED to succeed: the row whose live children
   *  were re-attached to this session when it was created (an
   *  `agent_start.succeeds` declaration, or a continue-fresh continuation).
   *  Absent on a row that never took over another row's position. */
  succeeds?: string
  /** Lineage handover - the session that TOOK OVER this row's position: its
   *  live children were re-parented to it, so it can drive them and they
   *  report to it (`message_parent`). Set in both directions, persisted; it
   *  authorizes `session_adopt`. */
  succeededBy?: string
  /** Agent identity (`agentIdentityOf`) frozen on this row when `succeededBy` was recorded; kept when a later succession finds no current identity. */
  succeededByAgentId?: string
  /** Set alongside `continuedFrom` on the NEW session — the harness the
   *  checkpoint moved from/to and when. Present on every `continue_fresh`
   *  spawn, not just a cross-harness one, so a same-harness continuation
   *  and a genuine handoff are both traceable the same way. See
   *  {@link SessionHandoff}. */
  handoff?: SessionHandoff
  /** Source label — the channel/harness this session was spawned from
   *  ("codex", "cowork", "vscode", "cron", …). Descriptor-only; groups the
   *  session under a source node in the tree. */
  origin?: string
  /** Id of the session that invoked this one, when the daemon genuinely
   *  knows it (cron's own recordCommand/spawnAgent calls, other
   *  daemon-internal callers holding a real session id). Best-effort: a
   *  `command_execute` call arriving through the shared daemon-wide MCP
   *  server has no per-caller binding, so this is left absent rather than
   *  guessed — see `origin` for the (always-set) coarser provenance label. */
  callerSessionId?: string
  /** Recursion depth in the orchestrator tree: a direct (root) spawn is
   *  depth 0; a session spawned by a depth-d orchestrator is d+1. Used
   *  by the depth-cap guard. Persisted alongside `parentSessionId`.
   *  Treated as 0 when absent (legacy rows / direct spawns that predate
   *  WP4). */
  depth?: number
  /** Id of the most recently-completed `kind: "command"` session spawned
   *  with the same `cwd`, found at spawn time — see `recordCommand` and
   *  `findPriorCommandSessionId`. Deliberately a REFERENCE, not copied
   *  content: a new session's own ring buffer / structured transcript
   *  never gets a prior command_execute's stdout/stderr spliced in, it
   *  just gets told where to look (`command_log_tail({sessionId})` or
   *  `agent_export`/`command_list` resolve the id into the full record).
   *  Set on `spawnAgent`/`spawnPty` when the registry already has a
   *  matching command session; absent otherwise (including for legacy
   *  rows persisted before this field existed). */
  priorCommandSessionId?: string
  /** Id of the prior session this one continues from — set when this
   *  session was spawned by `session_restart` (or the cron scheduler's
   *  `prompt-session` action), even when the resume attempt itself
   *  couldn't establish continuity: a fresh fallback spawn (adapter
   *  rejected the resume id as "not found") is still "restarted from"
   *  the prior session, just without conversation history carried over.
   *  Absent for a session spawned directly (not via restart). Persisted
   *  on the STORED descriptor (not just grafted onto the restart
   *  result's JSON, as it used to be) so it survives a `list()`/`get()`
   *  poll refresh and a daemon restart — see `resumeVia` for how the
   *  continuity was (or wasn't) established. `restartOf` is the row a restart or
   *  a fresh continuation replaced: set once (`restart-link.ts`), never by `agent_start`. */
  resumedFrom?: string; restartOf?: string
  /** Human-readable resume path used to arrive at `resumedFrom` — e.g.
   *  "resumed via claude --resume" (provider-native PTY resume) or
   *  "resumed via ACP" (adapter-level resume), or `""` when no
   *  continuity was established (a fresh fallback spawn — see
   *  `resumedFrom`). Only meaningful alongside `resumedFrom`; absent
   *  (never `""`) for a session that wasn't spawned via restart. */
  resumeVia?: string
  /** Free-form spawn-time hints stamped by the spawner — a small string map,
   *  same shape as `TaskRecord.meta`. Today's only key is `boardId`
   *  (`agent_start.boardId` → the Task ledger's board resolution prefers it
   *  over the `parentSessionId` lineage walk — see task-ledger.ts), but the
   *  field is deliberately generic so future spawn-time hints ride it
   *  without a schema change. Persisted via the same `...desc` spread as
   *  every other field, so it survives a daemon restart. */
  meta?: Record<string, string>
  // ── Browser-session fields (kind="browser") ──────────────────────────────
  /** Adapter id that drives this session (e.g. "camofox", "bureau"). */
  browserAdapterId?: string
  /** Port the browser service listens on. */
  browserPort?: number
  /** Base URL of the browser service (e.g. "http://127.0.0.1:9377"). */
  browserBaseUrl?: string
  /** Execution location — "local" (default) or "cloud". */
  browserLocation?: "local" | "cloud"
  /** `kind: "external"` only: the connecting client's `host` query param
   *  (e.g. `claude-desktop`). */
  externalHost?: string
  /** `kind: "external"` only: the host harness's own session id for this
   *  chat (e.g. Claude's `hostSessionId`), so the daemon row can be matched
   *  back to the client that registered it. */
  externalHostSessionId?: string
  /** `kind: "external"` only: the daemon session that created this host
   *  conversation (`desktop_conversation_create`). It holds the `parent`
   *  messaging relation to it, so it may ask it afterwards without opening
   *  messaging to anyone else. Set once, never rewritten. */
  ownerSessionId?: string
  /** `kind: "external"` only: the host's own entrypoint tag for this chat,
   *  as its registration file reports it (Claude Desktop: `claude-desktop-3p`).
   *  Read-only metadata; nothing in the daemon branches on it. */
  externalEntrypoint?: string
  /** `kind: "external"` only: the permission mode the host's hooks last
   *  reported (Claude's `permission_mode`, e.g. `bypassPermissions`). The
   *  socket wake reads it when the host's registration file carries no mode. */
  externalPermissionMode?: string
  /** `kind: "external"` only: ISO instant of the session's last MCP request
   *  (or inbox poll). The row is alive while `now - lastSeenAt` is inside the
   *  registry's liveness window; `startedAt` is the first sighting. */
  lastSeenAt?: string
  /** True when this agent-cli session is running inside a sandbox (`agent_start.sandbox`)
   *  rather than as a local subprocess — there's no local PID to check, so
   *  `processAlive` never applies (it's already absent whenever `pid` is null). */
  remote?: boolean
  /** Provider-assigned sandbox id (`BootedSandbox.sandboxId`), when `remote` is true. */
  sandboxId?: string
  /**
   * True from the moment a graceful daemon shutdown DETACHED this sandbox
   * session (connection closed, box session + box left running) until the
   * next boot's reattach pass resolves it. Also stamped at load on a row that
   * was alive when the daemon crashed and carries a {@link sandboxReattach}
   * record. A row with this flag is NOT dead: boot defers its
   * `session:exited` and `daemon-restart` resume paths to the reattach pass.
   */
  hostDetached?: boolean
  /**
   * Everything needed to re-attach this session's box session after a host
   * restart. Refreshed on every snapshot while the proxy is attached, so a
   * crash (no graceful detach) still leaves a usable — if slightly stale —
   * cursor. The box itself is found via `sandboxId`/`sandboxProvider`.
   */
  sandboxReattach?: SandboxReattachRecord
  /**
   * The session id on the BOX's own daemon (the sandbox proxy's `sessionId`)
   * — stamped when the proxy is bound and kept for the row's whole life,
   * unlike {@link sandboxReattach} which only exists while the row is live.
   * `session_restart` reads it to stop the prior box session before starting
   * a new one in the same box: a row that ended on a host-side error can
   * leave its box session running, and nothing else remembers its id.
   */
  sandboxRemoteSessionId?: string
  /**
   * BOOTSTRAP P7a — for a `device:<fp|name>` sandbox spawn: the id of the
   * session the HOST's own daemon created (`BootedSandbox`'s inner
   * `agent_start` descriptor.id, i.e. the sandbox proxy's `sessionId`). The
   * conversation with the remote device lives THERE, not under this
   * descriptor's id — `device_prompt` and the read paths use this to bridge
   * the twin daemons (issue #1637: a controller "sess_305be17c" vs host
   * "sess_cf318f00"). Absent for a local/cloud spawn, or when the host
   * failed to return a usable id at spawn time. Persisted via the same
   * descriptor spread as every other field.
   */
  hostSessionId?: string
  /**
   * BOOTSTRAP P7a — for a `device:<fp|name>` sandbox spawn: the paired
   * host's identity as pinned by the spawn's own sandbox spec, resolved by
   * the device provider to the REAL fingerprint when it can (a saved
   * fallback keeps the raw `fp-or-name` target — every consumer matches
   * `HostRegistry.forwardHttp`'s `fingerprint OR name`). Only meaningful
   * alongside {@link hostSessionId}; absent for every other spawn.
   */
  hostFingerprint?: string
  /** Sandbox provider slug (`agent_start.sandbox`'s provider, e.g. `"e2b"`,
   *  `"local"`), when `remote` is true. Identifies WHERE the box lives, not
   *  just THAT one exists — the VS Code panel's sandbox chip names it in its
   *  tooltip alongside `sandboxId`. */
  sandboxProvider?: string
  /** Public egress address of the box, when its provider brokers an address
   *  pool. A throttled turn on this session cools it down in the egress
   *  health ledger. */
  sandboxEgressIp?: string
  /** Egress pool slot id of {@link sandboxEgressIp}. */
  sandboxEgressSlot?: string
  /**
   * How a composite sandbox provider (`auto`) chose the backend recorded in
   * {@link sandboxProvider} — the requested slug, the actual provider, the
   * provider it overflowed from (when any), and a short secret-free reason.
   * Absent for a single-provider spawn, where the requested slug is already
   * the actual provider.
   */
  sandboxProviderChoice?: SandboxProviderChoice
  /**
   * Non-secret sandbox spec config persisted for a later re-attach — the
   * effective boot config minus credentials, always carrying the stable
   * `sessionHolder`. Both `session_restart` and the boot-time reattach pass
   * replay it instead of rebuilding an empty `config: {}`. Never contains a
   * token, auth header, or other secret.
   */
  sandboxConfig?: Record<string, unknown>
  /** What session close does to the box (PR3 lifecycle) — `"kill"` (the
   *  default, ephemeral) or `"pause"` (keeps `sandboxId` reconnectable via
   *  `agent_start.sandbox.reuse`). Only set when `remote` is true. */
  sandboxTeardown?: "kill" | "pause"
  /** The spec's `lifecycle.pause_after_idle` window (ms), when it declared
   *  one. The idle reaper retires an idle sandboxed row after this long when
   *  it is shorter than `daemon.sandboxIdleReapAfterMs`, so a box that asked
   *  to park after 2 min of idleness is not left running (and billed) for the
   *  reaper's 15-minute default. Only set when `remote` is true. */
  sandboxPauseAfterIdleMs?: number
  /** What teardown did with the branch the session worked on inside its box
   *  (`wt/<slug>` push + bundle fallback). Only set for a sandbox session that
   *  was spawned from a workspace `remote` with a `worktree`, once it closes. */
  sandboxDelivery?: SandboxDeliveryRecord
  /** The latest periodic checkpoint of that branch while the session runs
   *  (`mode: "checkpoint"` — branch push, uncommitted-work snapshot pushed to
   *  `agentproto-checkpoint/<branch>`, bundle fallback). What survives a box
   *  that dies outside `close()`. */
  sandboxCheckpoint?: SandboxDeliveryRecord
  /** The LAST checkpoint of this session, as a link the session owns: the ref
   *  of the snapshot on the workspace remote, its sha, the work branch it
   *  belongs to. Written by the daemon when it creates the checkpoint
   *  (`registry.recordSandboxCheckpoint`), so a relaunch can restore THAT
   *  snapshot instead of guessing from the branch name. Absent when no
   *  checkpoint ever reached the remote. */
  lastCheckpoint?: SessionCheckpointRef
  /** Where the session's work branch lives inside its box (checkout dir, branch,
   *  base commit). Persisted so a restart that re-attaches the box can still
   *  deliver the branch at teardown. Same condition as {@link sandboxDelivery}. */
  sandboxDeliveryTarget?: SandboxDeliveryTarget
  /** HOST repo root the sandbox workspace was cloned from. The session's own
   *  `cwd` names a path INSIDE the box (`/home/user/...`), which the host's
   *  checkpoint gc cannot resolve; this is the host-side repo the
   *  `agentproto-checkpoint/*` refs live on. Only set for a sandbox workspace
   *  spawn. */
  sandboxRepoRoot?: string
  /** The spawn's own `agent_start.sandboxCheckpoint` override, persisted so a
   *  restart or a boot-time re-attach re-resolves the same checkpoint policy
   *  (`false` stays off across a daemon restart). Absent ⇒ the global
   *  `defaults.sandbox.checkpoint` alone. */
  sandboxCheckpointOverride?: SandboxCheckpointConfig | false
  /** The spawn's `agent_start.preflight` probe ids (for a ladder spawn, the
   *  ones of the rung that placed it), persisted so a restart or migration
   *  onto a fresh box runs the same probes. Absent ⇒ none. */
  preflight?: string[]
  /** How a `placement.ladder` spawn was placed: the rung it runs on, the
   *  ladder as requested (a restart or migration onto a fresh box re-places
   *  from rung 1) and one attempt per rung tried, so `session_list` shows why
   *  a rung was skipped. Absent for a spawn without `placement`. */
  placement?: SessionPlacement
  /** App ports exposed at boot time (`SandboxSpec.extraPorts`) — maps port
   *  number to its public URL. Only present for sandbox sessions where the
   *  provider resolved `extraPorts` into `BootedSandbox.ports`. */
  sandboxPorts?: Record<number, string>
  /** WP3 — an app UI served from INSIDE this sandbox session's box
   *  (`agent_start.appServe`): the box-installed appId, the in-box dir, the
   *  serve port, and the provider-resolved public URL. See
   *  `sandbox-app-serve.ts`. */
  appServe?: SessionAppServeInfo
  /** Last PROVIDER liveness verdict for this session's box (`sandboxId`'s
   *  ledger row, stamped by `recordSandboxLiveness` — the route / the CLI /
   *  a reconnect-not-found). Ephemeral read-time projection of the sandbox
   *  ledger, same convention as `processAlive`: a remote session has no
   *  local PID, so this is the only box-death signal the descriptor can
   *  carry. Absent when the box was never probed (or the provider can't) —
   *  and absent is NOT "alive". */
  sandboxAlive?: boolean
  /** ISO instant `sandboxAlive` was computed (see its doc). */
  sandboxCheckedAt?: string
}
