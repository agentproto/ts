/**
 * In-process pub/sub bus for session lifecycle events, at turn-level
 * granularity. Separate from RuntimeEvents (the global daemon bus).
 * Consumers: EventRing, WebhookNotifier, WorkflowRunner, session_monitor.
 */

import type { CronFailedEvent, CronFiredEvent, CronSucceededEvent, CronUnhealthyEvent } from "../automation/cron-events.js"
export type { CronFailedEvent, CronFiredEvent, CronSucceededEvent, CronUnhealthyEvent } from "../automation/cron-events.js"
import type { ApprovalResponderEvent } from "../approvals/responders/event.js"
import { EventEmitter } from "node:events"
import type { AgentPromptAnswers, AgentPromptField } from "@agentproto/acp"

import type { ActivityRecord } from "../orchestration/activity-projection.js"
import type { AppEventUrgency } from "@agentproto/app"
import type { SessionConfig } from "../config/session-config.js"
import type {
  PrSettledEvent,
  TaskBurstEndedEvent,
  TaskBurstEvent,
  TaskChangedEvent,
  TaskDigestEvent,
} from "./task-events.js"
import type { SessionEndReason } from "../lifecycle/end-reason.js"
import type { SessionErrorDetail } from "../lifecycle/error-detail.js"
import type { SessionTurnStartEvent } from "./turn-start-event.js"
import type { SessionToolFailureEvent } from "./tool-failure-notice.js"
export type { SessionToolFailureEvent, SessionToolFailureStreakEvent, SessionToolFailureStreakClearedEvent } from "./tool-failure-notice.js"

export type { PrSettledEvent, TaskBurstEndedEvent, TaskBurstEvent, TaskChangedEvent, TaskDigestEvent } from "./task-events.js"

export type SessionEventType =
  | "session:turn-start"
  | "session:turn-end"
  | "session:awaiting-input"
  | "session:awaiting-input-flagged"
  | "session:awaiting-question-answered"
  | "session:permission-request"
  | "session:permission-resolved"
  | "session:exited"
  | "session:outcome-recorded"
  | "session:reaped"
  | "session:stalled"
  | "session:stall-cleared"
  | "session:watcher-attached"
  | "session:watcher-detached"
  | "session:bg-tasks-parked"
  | "session:bg-tasks-cleared"
  | "session:bg-task"
  | "session:resumed"
  | "session:spawned"
  | "session:provisioning"
  | "session:command-done"
  | "session:model-changed"
  | "session:config-changed"
  | "session:renamed"
  | "session:pinned-changed"
  | "session:pinned-reordered"
  | "session:artifact-added"
  | "session:artifact-pinned-changed"
  | "session:message"
  | "session:prompt"
  | "agentproto:session-completed"
  | "agentproto:context-compacted"
  | "agentproto:clerk-due"
  | "policy:passed"
  | "policy:failed"
  | "policy:commit-ready"
  | "policy:committed"
  | "cron:fired"
  | "cron:succeeded"
  | "cron:failed"
  | "cron:unhealthy"
  | "activity:changed"
  | "task:changed"
  | "task:digest"
  | "pr:settled"
  | "task:burst"
  | "task:burst-ended"
  | "workflow:gate-report"
  | "workflow:approval-requested"
  | "workflow:suspended"
  | "workflow:suspend-resumed"
  | "session:harness-warning"
  | "session:tool-failure-streak"
  | "session:tool-failure-streak-cleared"
  | "session:turn-retry"
  | "session:fallback"
  | "mcp:degraded"
  | "session:handoff-suggested"
  | "session:context-rescue"
  | "session:lineage-handover"
  | "approval:requested"
  | "approval:decided"
  | "approval:consumed"
  | "approval:expired"
  | "approval:cancelled"
  | "approval:responder"
  | "reach:undelivered"
  | "app:event"
  | "sandbox:unexpected-pause"

/**
 * Fixed severity vocabulary for a judge-gate finding (WP-D). Deliberately
 * small and fixed so `policy_status` output is comparable across different
 * judge gates — but the engine never interprets it as a pass/fail threshold;
 * see `JudgeVerdict`'s doc for why.
 */
export type VerdictSeverity = "info" | "low" | "medium" | "high" | "critical"

/** One finding inside a structured judge verdict — mirrors the shape a real
 *  consumer (the demo-app push gate reviewer) already produces. */
export interface VerdictFinding {
  severity: VerdictSeverity
  file?: string
  note: string
}

/**
 * Structured judge-gate verdict (WP-D), an optional richer alternative to the
 * plain `VERDICT: PASS|FAIL` text line WP7 already parses. `decision` is the
 * SAME single bit the text line always carried: the engine's pass/fail comes
 * directly from `decision`, never computed from `findings`' severities.
 * Severity thresholds are deliberately the CALLER's business — encoded in the
 * judge's own prompt ("FAIL if any finding is high or above"), not baked into
 * this engine, because "what severity blocks" is domain vocabulary that
 * differs per gate (a security review and a style lint don't share a bar).
 * `summary`/`findings` are informational only, persisted so an operator
 * reading a FAILED gate learns WHY it failed, not just THAT it failed.
 */
export interface JudgeVerdict {
  decision: "PASS" | "FAIL"
  summary?: string
  findings?: VerdictFinding[]
}

/**
 * Structured detail on why a session is awaiting input, when derivable.
 * `source: "structured"` — a driver-reported ACP-style prompt (e.g. a tool
 * permission request with real options). `source: "heuristic"` — a
 * best-effort guess from the tail of the transcript (trailing "?" plus
 * an optional enumerated option list) for drivers that don't report
 * structured prompts. Absent entirely when neither could be determined —
 * callers still have the plain `awaitingInput` boolean in that case.
 */
export interface SessionAwaitingQuestion {
  text: string
  options?: string[]
  source: "structured" | "heuristic"
  /**
   * The option the daemon itself recommends, when it has an opinion —
   * mirroring `options[i]` exactly (case-sensitive) so a client can offer
   * one-click answers with a visual "recommended" marker with no own
   * classification logic. Absent when the daemon has no recommendation —
   * clients must render nothing rather than guess one. */
  recommended?: string
  /**
   * WHAT kind of wait this is, set by the daemon writer that raised it:
   * `permission` = a driver-reported tool or action permission request;
   * `context` = the daemon's own context-continuity question; `harness` = a
   * question the harness or the model itself asked (a driver-reported
   * prompt that is not a permission, or the heuristic guess from the
   * transcript tail). Absent = unclassified: a descriptor persisted before
   * this field existed, or an operator override (`session_flag_status`).
   * Context reconciliation uses this kind to retire obsolete context waits. */
  kind?: "permission" | "context" | "harness"
  /**
   * Pending-permission id of the harness question behind this wait, when it
   * is a multi-field question (AIP-45 `question.fields`) parked in the
   * permission inbox. Answer it with `permissions_respond({ id: requestId,
   * answers })`. Absent for heuristic and context questions. */
  requestId?: string
  /**
   * The question's fields (AIP-45 `AgentPromptField`), source of truth when
   * present. `options` then carries the labels of the first `single` field,
   * for clients that only know `options`. */
  fields?: AgentPromptField[]
}

export interface SessionTurnEndEvent {
  type: "session:turn-end"
  sessionId: string
  awaitingInput: boolean
  label?: string
  ts: string
  question?: SessionAwaitingQuestion
  /**
   * The adapter's stream `turn-end` reason, when the driver reports one
   * (e.g. `"completed"`, `"cancelled"`, `"max_turns"`, `"error"` when the
   * adapter reported a failed turn — e.g. a 401 surfaced as a stopReason
   * `"refusal"` — or `"watchdog-timeout"` when the ACP client's turn-idle
   * watchdog fired
   * because the adapter went silent — see
   * `@agentproto/acp/client`'s `AcpClientOptions.turnIdleTimeoutMs`).
   * Absent for drivers that don't report a reason.
   */
  reason?: string
  /**
   * True when the turn completed normally but produced ZERO assistant
   * output AND zero tool calls (and wasn't awaiting input) — a silent
   * no-op. Grok via hermes/OpenRouter, and any invalid/rejected model id,
   * complete a turn this way: `turnsCompleted` bumps, `$0` cost, empty
   * transcript. Surfaced so an orchestrator can flag it instead of
   * treating a green turn-end as real progress. Absent (not `false`) on
   * a normal, productive turn.
   */
  empty?: boolean
  /**
   * True when the agent explicitly acked its wake as a no-op
   * (`inbox_ack({ noop: true })`) and the turn was otherwise silent: no
   * assistant text, no tool call beyond those noop acks, completed normally,
   * not interrupted or awaiting input, no acked `blocker`/`question`, and not
   * started by a human prompt. The host decides this from recorded ack
   * metadata, never from the final message text. Absent (not `false`) on
   * every other turn.
   */
  silent?: boolean
  /**
   * The in-band `error` stream event's message text observed during this
   * turn, when one occurred (see `SessionDescriptor.lastTurnErrorMessage`'s
   * doc). Present whenever `reason` is `"error"` AND the adapter emitted an
   * `error`-kind event before ending the stream — including the case where
   * the generator simply returned with no explicit turn-end and no thrown
   * exception, which is exactly what left an errored turn indistinguishable
   * from a clean one before this field existed. Absent when the adapter
   * reported `reason:"error"` on its own turn-end without a preceding
   * `error` event, and absent (not empty string) on every non-error turn.
   */
  error?: string
  /**
   * Short, redacted error detail for an errored turn: a closed kind
   * (`quota` | `authentication` | `network` | `model` | `unknown`) plus the
   * provider message (truncated), or the explicit "the harness gave no
   * reason" fallback when the adapter reported `reason:"error"` without a
   * message. Additive to `error`: present on every errored turn, while
   * `error` keeps its existing "in-band error stream event text" meaning.
   */
  errorDetail?: SessionErrorDetail
  /**
   * True when the turn was not started by a prompt: the agent woke on its
   * own (Claude Code's task-notification cycle after a background task
   * settled) and the registry tracked that work as a turn. Absent on an
   * ordinary prompted turn.
   */
  autonomous?: boolean
  /**
   * True when the daemon interrupted this turn (a Stop, an `interrupt: true`
   * prompt, a deliver-now) rather than the turn ending on its own. Absent on
   * a turn that ended by itself. Read by the turn-retry controller, which
   * never retries an interrupted turn.
   */
  interrupted?: boolean
  /**
   * Caller label of the daemon interrupt that cut this turn (`"turn-retry"`,
   * `"enqueuePrompt"`, `"interruptSession"`, a person's Stop, …). Present
   * exactly when `interrupted`, and the only way a consumer can tell an
   * interruption it caused ON PURPOSE from one a person or an agent asked
   * for: the turn-retry controller must not treat its own cut as "the turn
   * recovered", while it must still never retry someone else's Stop.
   */
  interruptedBy?: string
  /**
   * Names of the tool calls this turn made, one entry per call (`""` for a
   * call the adapter never named). Absent when the turn made no tool call.
   * Read by the turn-retry controller to refuse re-running a turn that
   * already did something with possible side effects.
   */
  toolCalls?: string[]; lastMessage?: string // FINAL assistant message, trimmed: text after the last tool call (whole text if none; whole turn on a flattened remote relay)
}

export interface SessionAwaitingInputEvent {
  type: "session:awaiting-input"
  sessionId: string
  label?: string
  ts: string
  question?: SessionAwaitingQuestion
}

/**
 * Emitted by `SessionsRegistry.flagAwaitingInput` (the `session_flag_status`
 * MCP verb) when something EXTERNAL — a human, another agent, the future
 * session watchdog — manually corrects a session's `awaitingInput`/
 * `awaitingQuestion` classification, overriding (or confirming) what the
 * internal heuristic (`deriveHeuristicQuestion`) or a driver-reported
 * `agent-prompt` last set. Distinct from `session:awaiting-input` (which only
 * ever fires when the flag flips TRUE, from the daemon's own turn-end
 * detection): this fires for BOTH directions of a manual override, always
 * carries the mandatory `reason` the caller gave (audit trail — this is the
 * one write path for this field with no automatic sensor behind it), and
 * `awaitingInput` states the value the override just set rather than being
 * implied by the event firing at all. Same bus distribution as every other
 * lifecycle event (`session_events_poll`, the webhook notifier, the routine
 * engine, `session_monitor`).
 */
export interface SessionAwaitingInputFlaggedEvent {
  type: "session:awaiting-input-flagged"
  sessionId: string
  awaitingInput: boolean
  /** Required justification the caller passed to `session_flag_status` —
   *  why this override was made. */
  reason: string
  label?: string
  ts: string
  /** Present only when `awaitingInput:true` and a `question` was attached —
   *  mirrors the descriptor's `awaitingQuestion` after the override, same
   *  shape as every other site that sets it (`source: "structured"`, since a
   *  manual override is at least as authoritative as a driver-reported
   *  prompt). Absent when `awaitingInput:false` (the override always clears
   *  any prior question in that case) or when no `question` was given. */
  question?: SessionAwaitingQuestion
}

/**
 * Emitted when a permission-hold session parks a `session/request_permission`
 * (see the pending-permissions inbox in sessions.ts). `permissionId` is the
 * stable id `permissions_respond` / `POST /permissions/:id` resolve it with.
 */
export interface SessionPermissionRequestEvent {
  type: "session:permission-request"
  sessionId: string
  permissionId: string
  toolName?: string; resolvedToolName?: string; declaredToolName?: string // the title shown to a person / the tool's own name, when the harness established it / the name the request declares (not proved)
  text: string
  label?: string
  ts: string
}

/**
 * Emitted when a client's next prompt text matched one of a structured
 * `awaitingQuestion`'s `options` (case-insensitive, trimmed) and was
 * therefore treated as an answer instead of a normal turn — see
 * `sessions.ts`'s structured-question-answer dispatch. Distinct from
 * `session:awaiting-input-flagged`: that fires for an EXTERNAL manual
 * override of the flag; this fires when the session's own declared options
 * were used as intended, by whichever seam the prompt came through
 * (`agent_prompt`, the HTTP prompt route, or the CLI).
 */
export interface SessionAwaitingQuestionAnsweredEvent {
  type: "session:awaiting-question-answered"
  sessionId: string
  /** The matched option string, verbatim from `question.options`. For a
   *  multi-field question answered through the permission inbox, a readable
   *  summary of `answers`. */
  answer: string
  /** The structured answers, set when a multi-field question
   *  (`question.fields`) was answered with them. */
  answers?: AgentPromptAnswers
  /** The question that was answered. */
  question: SessionAwaitingQuestion
  label?: string
  ts: string
}

/**
 * Emitted when a parked permission is resolved — by an inbox
 * approve/deny, or auto-`cancelled` when the session is torn down while the
 * request is still pending.
 */
export interface SessionPermissionResolvedEvent {
  type: "session:permission-resolved"
  sessionId: string
  permissionId: string
  decision: "approve" | "deny" | "cancelled"
  optionId?: string
  label?: string
  ts: string
}

export interface SessionExitedEvent {
  type: "session:exited"
  sessionId: string
  exitCode?: number
  status: "exited" | "killed" | "error"
  label?: string
  ts: string
  /** Mirrors `SessionDescriptor.endedReason` — see {@link SessionEndReason}
   *  for the full, single-source enum (automatic teardowns like
   *  `"daemon-restart"` / `"idle-reaped"` / `"crashed"` / `"cost-cap-exceeded"`
   *  / `"provider-limit"`, and operator-issued `"operator-completed"` /
   *  `"operator-stopped"`). Lets a watcher (completion-policy supervisor,
   *  `session_monitor`) tell WHY this exit happened rather than just that it
   *  did. Absent for a plain natural exit or an ordinary turn error. */
  reason?: SessionEndReason
}

/**
 * Emitted when a terminal session's Level-2 outcome is written: a steward
 * close (`closeWithOutcome`), an operator/judge resolution on an
 * already-ended row (`resolveOutcome`), or the "mark as completed" / declared
 * outcome paths in `kill`. These writes land AFTER `session:exited` (the row
 * is flipped terminal before its outcome is layered), so this is the trigger
 * that lets `agentproto:session-completed` observe a completion verdict that
 * did not exist yet at exit time. The Level-1 derived outcome recorded by the
 * exit funnel does NOT emit this event; `session:exited` already covers it.
 */
export interface SessionOutcomeRecordedEvent {
  type: "session:outcome-recorded"
  sessionId: string
  /** The row's terminal timestamp, when it has one. */
  endedAt?: string
  ts: string
}

/**
 * Emitted at most once per terminal transition of a session, AFTER
 * `session:exited`, when the session reached a terminal outcome: either its
 * descriptor's outcome says completed or a `policy:passed` event was recorded
 * for it. A completion verdict written after the exit (a steward close, an
 * operator "mark as completed") is picked up via
 * `session:outcome-recorded`. A plain kill, an error exit, an idle reap and an
 * explicit archive do not count on their own; a raw process exit and
 * `turn-end` are not completion. The occurrence id is `exit:<endedAt>`, stable
 * for one terminal transition (AIP-71).
 */
export interface SessionCompletedEvent {
  type: "agentproto:session-completed"
  sessionId: string
  /** `exit:<endedAt>`: stable for one terminal transition, the AIP-71 occurrence id. */
  occurrenceId: string
  /** What established the terminal outcome. */
  basis: "outcome" | "policy"
  endedAt: string
  label?: string
  ts: string
}

/**
 * Emitted when a session's usage frames show its harness compacted the
 * context on its own (Claude Code, Codex), a drop the daemon did not cause:
 * not a `/compact` turn, not the floor rescue. A passive observation from
 * the usage-drop detector (`native-compaction.ts`): no harness event exists
 * for it, and nothing acts on it. One drop, one event: the next frames
 * compare against the new, lower reading.
 */
export interface SessionContextCompactedEvent {
  type: "agentproto:context-compacted"
  sessionId: string
  /** `compact:<ISO ts of the detection>`: one drop, one occurrence (AIP-71). */
  occurrenceId: string
  usedBefore: number
  usedAfter: number
  contextSize?: number
  /** A checkpoint was written for the session within `NATIVE_COMPACTION_GUARD_WINDOW_MS` (120000) before the drop. */
  guarded: boolean
  label?: string
  ts: string
}

/**
 * Emitted by the clerk turn-end controller when a debounce timer fires for a
 * session whose workspace is owned by `defaults.reactions.clerk.workspaces`.
 * The controller has already applied its ignore rules and debounce; this
 * event hands that one firing to the durable reaction path. It is not emitted
 * for legacy-owned workspace slugs and user routines cannot subscribe to it.
 * The occurrence id is `due:<ISO timestamp>`: one timer per session makes it
 * unique and the source event is never replayed.
 */
export interface SessionClerkDueEvent {
  type: "agentproto:clerk-due"
  sessionId: string
  occurrenceId: string
  ts: string
}

/**
 * Emitted when the idle-session reaper (PR-6) retires a long-idle agent-cli
 * session: it SIGTERMs the adapter child to free the process and flips the row
 * to `killed`/`endedReason:"idle-reaped"`, leaving it dead-but-lazy-resumable
 * (a later prompt revives it in place via `maybeResumeAgent`). Distinct from
 * `session:exited` (which also fires, carrying `reason:"idle-reaped"`) in that
 * this event names the reaper as the actor and never fires for an operator
 * kill, a natural exit, or a daemon-restart death — so a monitor can react to
 * "the daemon reclaimed my idle session" specifically. `idleMs` is how long the
 * session had been idle (last-activity → reap) when it was retired. Rides the
 * same bus fan-out as every other lifecycle event (`session_events_poll`, the
 * webhook notifier, the routine engine, `session_monitor`).
 */
export interface SessionReapedEvent {
  type: "session:reaped"
  sessionId: string
  idleMs: number
  label?: string
  ts: string
}

/**
 * Emitted by the turn-liveness watchdog (`runStallWatchdogPass`) when a
 * mid-turn agent-cli session's adapter stream has gone silent past the
 * configured threshold: `busy:true`, not legitimately `blockedOn` a
 * subagent/command, and no `lastActivityAt` traffic since. The target
 * failure mode is a DEAD adapter stream — zero frames mid-turn, e.g. a
 * network drop — that otherwise leaves the row `status:"running"`,
 * `lastError:null`, indistinguishable from healthy long work except by
 * manually comparing `lastActivityAt` to the clock. Detection + signal
 * ONLY: nothing here kills or restarts the session (unlike `session:reaped`
 * / crash-detect's `session:exited`). `stalledSinceMs` is the epoch ms of
 * the last real activity that was observed before the trip — a consumer
 * computes "silent for" as `Date.now() - stalledSinceMs`. Same bus
 * distribution as every other lifecycle event (`session_events_poll`, the
 * webhook notifier, the routine engine, `session_monitor`). Paired with
 * `session:stall-cleared` when the flag is later cleared.
 */
export interface SessionStalledEvent {
  type: "session:stalled"
  sessionId: string
  stalledSinceMs: number
  label?: string
  ts: string
}

/**
 * Emitted when a session's `stalledSinceMs` flag (see {@link
 * SessionStalledEvent}) is cleared — by new adapter activity
 * (`pulseActivity`), the next turn starting, or the turn's own `finally`
 * (busy flips false, so "mid-turn and silent" no longer holds either way).
 * Does NOT imply the earlier trip was a false alarm — recovery from a
 * genuinely dead stream normally happens via the turn eventually erroring
 * out or being killed, not via a resumed stream; a clear immediately
 * followed by fresh `lastActivityAt` traffic is the "it wasn't actually
 * dead" case. Same bus distribution as every other lifecycle event.
 */
export interface SessionStallClearedEvent {
  type: "session:stall-cleared"
  sessionId: string
  label?: string
  ts: string
}

/**
 * Emitted by the wait long-poll helper (`monitorSessionWait`) the moment a
 * blocking wait actually SUBSCRIBES to this session — a `/sessions/:id/wait`
 * long-poll or a `session_monitor` call that has to park. This is the bus
 * twin of the ephemeral `watchers` descriptor counter (`incWatchers`,
 * #session-visibility): where the counter lets `session_list` surface "N
 * supervisors are blocked on this session", the event lets a LIVE consumer
 * (the transcript panel inside the WATCHED session) react the instant a
 * watcher appears rather than on its next descriptor poll. Detection +
 * signal ONLY — nothing here changes the wait's own semantics. `watchers`
 * is the counter AFTER the attach (read back from the registry, so a
 * concurrent waiter is already reflected). `watcherSessionId` names the
 * supervising session when the wait was initiated by one (the scoped
 * orchestrator's `callerScope.ownerSessionId`); `label` is that session's
 * label/title, resolved once at attach time (a best-effort snapshot, not
 * live). Both absent for an anonymous CLI/HTTP waiter. Same bus distribution
 * as every other lifecycle event (`session_events_poll`, the webhook
 * notifier, the routine engine, `session_monitor`). Paired with
 * `session:watcher-detached` when the wait resolves or times out.
 */
export interface SessionWatcherAttachedEvent {
  type: "session:watcher-attached"
  sessionId: string
  watchers: number
  watcherSessionId?: string
  label?: string
  ts: string
}

/**
 * Emitted when a blocking wait on this session releases its watcher — the
 * wait resolved (a matching lifecycle event landed) or timed out; see
 * {@link SessionWatcherAttachedEvent}. `watchers` is the counter AFTER the
 * detach, so a consumer can tell "the last watcher left" (`0`) from "one of
 * several left". Detection + signal only — a zero count does NOT imply the
 * session is unsupervised in every sense (a completion policy watches via
 * its own mechanism, not this counter); it only means no `monitorSessionWait`
 * long-poll is currently parked on it. Same bus distribution as every other
 * lifecycle event.
 */
export interface SessionWatcherDetachedEvent {
  type: "session:watcher-detached"
  sessionId: string
  watchers: number
  watcherSessionId?: string
  label?: string
  ts: string
}

/**
 * Emitted at turn-end when the turn that just finished started one or more
 * BACKGROUND tool calls (a tool-call whose `arguments` object carries
 * `run_in_background: true` — how Claude Code's Bash announces a
 * `run_in_background` task; matched generically on the property, not the
 * tool name) AND the session is NOT `awaitingInput`. The target failure
 * mode is the turn-END twin of `session:stalled`: the harness's own
 * task-completion notification does NOT trigger a new turn, so the session
 * sits `busy:false`, `awaitingInput:false`, background tasks pending — a
 * silent dead end that looks exactly like a session idle and waiting to be
 * re-prompted. Detection + signal ONLY: nothing here re-prompts or wakes
 * the session (no auto-wake — a wake-up path would have to decide what to
 * say, and that policy belongs to the supervisor, not the daemon). `count`
 * is how many background tool starts the turn observed. Same bus
 * distribution as every other lifecycle event (`session_events_poll`, the
 * webhook notifier, the routine engine, `session_monitor`). Paired with
 * `session:bg-tasks-cleared` when the flag is later cleared.
 */
export interface SessionBgTasksParkedEvent {
  type: "session:bg-tasks-parked"
  sessionId: string
  count: number
  label?: string
  ts: string
}

/**
 * Emitted when a session's `pendingBgTasks` flag (see {@link
 * SessionBgTasksParkedEvent}) is cleared — by the next turn starting (the
 * session was re-prompted, so it is no longer parked: its new turn will see
 * whatever the background tasks produced) or by the session exiting (a dead
 * row carries no live flag). Does NOT imply the background tasks finished
 * or their output was consumed — only that the "ended its turn with
 * background work pending and no wake-up path" condition no longer holds.
 * Same bus distribution as every other lifecycle event.
 */
export interface SessionBgTasksClearedEvent {
  type: "session:bg-tasks-cleared"
  sessionId: string
  label?: string
  ts: string
}

/**
 * One lifecycle edge of an agent's background task (a backgrounded Bash
 * command, a monitor, ...) as the agent itself reported it — over ACP, the
 * AIR `asyncTasks` extension (see @agentproto/acp's `background-task`
 * StreamEvent). Unlike {@link SessionBgTasksParkedEvent} (a turn-end
 * heuristic) this is the real lifecycle: `"started"` when the task is
 * announced, `"settled"` when it reaches a terminal `status`. Mid-life
 * progress updates only refresh `SessionDescriptor.backgroundTasks` and are
 * not emitted. Same bus distribution as every other lifecycle event.
 */
export interface SessionBgTaskEvent {
  type: "session:bg-task"
  sessionId: string
  phase: "started" | "settled"
  taskId: string
  taskKind?: string
  description?: string
  outputFile?: string
  status?: string
  summary?: string
  label?: string
  ts: string
}

/**
 * Emitted when a dead agent-cli row is brought back IN PLACE — same session
 * id, same descriptor — by the lazy resume-on-prompt path (`maybeResumeAgent`)
 * today, and by the future eager resume-on-boot pass (PR-4). Distinct from
 * `session:spawned` (a brand-new id) and from `session:exited` (the death this
 * recovers from): a watcher (completion-policy supervisor, `session_monitor`)
 * uses it to learn the session is promptable again without polling.
 *
 * `interrupted` mirrors the derived interrupted-turn marker (§4): `true` when
 * the session died with a turn in flight (`killedMidTurn`) under a daemon
 * restart, so the consumer can tell "back and idle" from "back with dropped
 * work that was NOT re-run — a re-prompt is required to continue." This path
 * NEVER auto-retries the interrupted prompt (a prompt is not idempotent). See
 * the interrupted-turn contract in the session-survivability plan.
 *
 * `resumedFrom` records what the row was recovering from: `"daemon-restart"`
 * for the lazy/eager prompt-path revival (the only reason an in-place resume
 * fired before PR-2), or `"restarted"` for a PROACTIVE revival the restart-
 * scheduler (PR-2, `restart-scheduler.ts`) drove off an opt-in `restartPolicy`
 * after a `"crashed"`/unexpected `"error"` death — distinct so a watcher can
 * tell "the daemon came back and revived me" from "I crashed and my own
 * policy brought me back". Same bus distribution as every other lifecycle
 * event (`session_events_poll`, the webhook notifier, the routine engine,
 * `session_monitor`).
 *
 * `contextRestored` (resume-honesty fix): `false` when the resumed adapter
 * declared `capabilities.resumable: false` (`SessionDescriptor.resumable`) —
 * the in-place revival got a live process back, but the adapter could NOT
 * rehydrate the prior conversation from `adapterSessionId`, so this is a
 * blank session wearing the old one's id, not a continued one. Omitted
 * (never `false`) when the adapter is resumable (`true`/unknown — the
 * default, unchanged for claude-code and every other happy path), so an
 * existing consumer that ignores this field sees no behaviour change.
 */
export interface SessionResumedEvent {
  type: "session:resumed"
  sessionId: string
  interrupted: boolean
  resumedFrom: "daemon-restart" | "restarted"
  contextRestored?: false
  label?: string
  ts: string
}

/** Emitted when command_execute finishes. commandId matches the id
 *  returned by the command_execute MCP tool. */
export interface SessionCommandDoneEvent {
  type: "session:command-done"
  sessionId: string
  commandId: string
  exitCode: number
  ts: string
}

/**
 * Emitted when `SessionsRegistry.setModel` successfully switches a LIVE
 * agent-cli session's model (`POST /sessions/:id/model`, `session_set_model`
 * MCP tool). Only fires on `applied: true` — a rejected switch changes
 * nothing about the session, so there's nothing to announce. `model` is the
 * new value now reflected on `SessionDescriptor.model` (and therefore on the
 * next `session_list` / SSE `sessionUpdate` a client sees). Consumers:
 * `session_events_poll`, the webhook notifier, and the routine engine —
 * same distribution as every other lifecycle event on this bus.
 */
export interface SessionModelChangedEvent {
  type: "session:model-changed"
  sessionId: string
  model: string
  /**
   * The model now believed to be ACTIVE — mirrors
   * `SessionDescriptor.activeModel`. Absent only for adapters/paths that
   * predate this field; once populated it's kept in lockstep with `model`
   * (equal when a switch went through this daemon, divergent when learned
   * from an adapter's own reply to a `/model` sent as an ordinary prompt).
   * REPORTED BY THE ADAPTER, NOT INDEPENDENTLY VERIFIED when it diverges
   * from `model` — see `SessionDescriptor.activeModel`'s doc. A display
   * hint, never a source of billing/cost truth.
   */
  activeModel?: string
  label?: string
  ts: string
}

/**
 * The `SessionConfig` axis a `session:config-changed` event reports. Reuses
 * the axis vocabulary of `SessionConfig` itself (`session-config.ts`, SPEC
 * §3.1) so there's a single source of truth for the axis names — model /
 * effort / access / route / posture / contextProfile.
 */
export type SessionConfigAxis = keyof SessionConfig

/**
 * Emitted when a SINGLE `SessionConfig` axis is changed on a session and the
 * change actually took effect (SPEC §7.2 build step 4). This is the shared,
 * axis-generic successor to `session:model-changed`: the live config verbs
 * (`agent_set_effort` / `agent_set_posture`, step 5) and restart-with-override
 * (step 6) all announce their single-axis change through THIS event, carrying
 * which axis moved and the new value now reflected on the descriptor.
 *
 * A model change still ALSO emits `session:model-changed` as a back-compat
 * alias (`sessions.ts` `setModel`) so existing subscribers keep working; new
 * consumers should prefer this event and switch on `axis`.
 *
 * Discriminated by `axis`, with `value` typed to that axis's `SessionConfig`
 * field — a `model` change carries a `string`, an `effort` change an
 * `EffortLevel`, a `route` change a `RouteSpec`, and so on. Same bus
 * distribution as every other lifecycle event (`session_events_poll`, the
 * webhook notifier, the routine engine).
 */
export type SessionConfigChangedEvent = {
  [A in SessionConfigAxis]: {
    type: "session:config-changed"
    sessionId: string
    /** Which `SessionConfig` axis changed. */
    axis: A
    /** The axis's new value, as now reflected on `SessionDescriptor`. */
    value: NonNullable<SessionConfig[A]>
    label?: string
    ts: string
  }
}[SessionConfigAxis]

/**
 * Emitted when an operator sets or clears a session's user-facing name
 * (`PATCH /sessions/:id`, the `session_rename` MCP verb). Unlike
 * `session:config-changed`, a name is NOT a `SessionConfig` axis — it never
 * touches the live agent, only the descriptor's display fields — so it rides
 * its own event. `title`/`label` carry the values now on the descriptor
 * (absent when that field was cleared). Same bus distribution as every other
 * lifecycle event: `session_events_poll`, the webhook notifier, the routine
 * engine — which is how a live UI (the VS Code tree / transcript header/tab)
 * learns to repaint the name without waiting for its next snapshot poll.
 */
export interface SessionRenamedEvent {
  type: "session:renamed"
  sessionId: string
  /** The canonical addressable handle now on the descriptor (absent when
   *  cleared). Lets a live client address the session by its new slug
   *  without a full re-poll. */
  slug?: string
  title?: string
  label?: string
  /** Always `true` — this event only fires from the human-driven rename
   *  write-path. Lets a live client update `renamedByUser` on its cached
   *  descriptor so the label wins the display chain without a full re-poll. */
  renamedByUser?: boolean
  ts: string
}

/**
 * A typed inter-session message (`session-message.ts`) was accepted for
 * `sessionId` (the RECIPIENT) — once at send (no `delivered`) and again when
 * it's delivered into the recipient's context (`delivered` set). Lets
 * `session_monitor` / SSE / the VS Code panel react without polling.
 */
export interface SessionMessageEvent {
  type: "session:message"
  sessionId: string
  messageId: string
  fromSessionId?: string
  /** Proof used to attribute a human sender (device, account link, or operator terminal). */
  via?: "operator" | "paired" | "telegram"
  relation:
    | "child"
    | "parent"
    | "sibling"
    | "granted"
    | "human"
    | "system" | "unknown"
    /** @deprecated legacy value; the daemon emits `granted` for a stored `peer`. */
    | "peer"
  kind: "report" | "question" | "blocker" | "done" | "notice"
  urgency: "fyi" | "next-turn" | "steer" | "interrupt"
  delivered?: { via: "wait" | "steer" | "turn" | "interrupt" | "socket" | "inbox"; at: string; turnSeq?: number }
  ts: string
}

/**
 * Emitted when a drive-tool prompt is ACCEPTED for `sessionId` (`MCP
 * agent_prompt`) — records WHO sent it: `caller` is the calling session's
 * id (the trusted `?callerSessionId=` / scoped-gateway identity), the
 * literal `"operator"` for a proven call with no caller session (CLI/HTTP/UI),
 * or `"unknown"` when the call proved nothing.
 * Lets a session-level audit trail show whose prompts drive the session.
 */
export interface SessionPromptEvent {
  type: "session:prompt"
  sessionId: string
  /** `"operator"` or `"unknown"` when no caller session; otherwise the calling session id. */
  caller: string
  /** True when the prompt was parked behind an in-flight turn. */
  queued: boolean
  ts: string
}

/**
 * Emitted when an operator pins or unpins a session for list visibility
 * (`POST /sessions/:id/pin`, the `session_set_pinned` MCP verb). Like
 * `session:renamed`, this is NOT a `SessionConfig` axis — pinning never
 * touches the live agent, the idle-reaper, or any notification path, it's
 * purely a `SessionDescriptor.pinned` display/sort flag — so it rides its
 * own event rather than `session:config-changed`. `pinned` carries the value
 * now on the descriptor. Same bus distribution as every other lifecycle event
 * (`session_events_poll`, the webhook notifier, the routine engine), which is
 * how a live UI (the VS Code sessions webview) learns to resort its list
 * without waiting for its next snapshot poll.
 */
export interface SessionPinnedEvent {
  type: "session:pinned-changed"
  sessionId: string
  pinned: boolean
  ts: string
}

/** Emitted when the pinned group is manually reordered
 *  (`session_reorder_pinned`, `POST /sessions/pinned/order` →
 *  `registry.reorderPinned`). `ids` is the requested new order — the full
 *  pinned order is a `session_list` / `GET /sessions` call away. Rides the
 *  same bus distribution as every other lifecycle event, which is how a
 *  live UI learns to resort its pinned group without waiting for its next
 *  snapshot poll. */
export interface SessionPinnedReorderedEvent {
  type: "session:pinned-reordered"
  ids: string[]
  ts: string
}

/**
 * Emitted when a new artifact (or a new version of an existing one) is
 * materialized into the session's artifact store (`session_artifact_add`,
 * `POST /sessions/:id/artifacts` — see `session-artifacts.ts`). Carries just
 * enough for a live UI to append/update its inline card and "Artifacts"
 * section without a round trip — the full record (all versions) is a
 * `session_artifact_list` / `GET /sessions/:id/artifacts` call away.
 */
export interface SessionArtifactAddedEvent {
  type: "session:artifact-added"
  sessionId: string
  key: string
  kind: string
  version: number
  label?: string
  ts: string
}

/** Emitted when an artifact's `pinned` flag changes
 *  (`session_artifact_pin`, `POST /sessions/:id/artifacts/:key/pin`). */
export interface SessionArtifactPinnedEvent {
  type: "session:artifact-pinned-changed"
  sessionId: string
  key: string
  pinned: boolean
  ts: string
}

/**
 * Emitted when a session is first registered in the registry (WP-R3) — both
 * the agent-cli spawn path (`spawnAgent`) and the terminal path (`spawnPty`).
 * The lineage-attribution signal a live UI (the VS Code sessions tree) uses to
 * nest a fresh child under its `parentSessionId` node the moment it appears,
 * without waiting for its next full snapshot poll. `depth` is always present
 * (0 for a root/parentless session); `parentSessionId` is absent for a root.
 * Rides the same bus fan-out as every other lifecycle event
 * (`session_events_poll`, the webhook notifier, the routine engine).
 */
export interface SessionSpawnedEvent {
  type: "session:spawned"
  sessionId: string
  parentSessionId?: string
  label?: string
  depth: number
  ts: string
}

/**
 * Emitted as a session's worktree provisioning moves through the daemon-wide
 * provisioning queue: `queued` (waiting for a heavy-phase slot; `position` is
 * the 1-based projected dispatch order), `started` (slot granted, heavy
 * segment running), `phase` (entered another heavy phase), `done` (finished;
 * `outcome` says how). `phase` names the heavy phase concerned. For a
 * synchronous `agent_start` the `sessionId` is the id the session will have
 * once provisioning finishes (no registry row exists before then).
 */
export interface SessionProvisioningEvent {
  type: "session:provisioning"
  sessionId: string
  kind: "queued" | "started" | "phase" | "done"
  phase?: "worktree" | "clone" | "deps" | "copy" | "setup" | "sandbox"
  position?: number
  outcome?: "ok" | "failed" | "cancelled"
  label?: string
  ts: string
}

/** Emitted by the supervisor when a completion policy's gate passes. */
export interface PolicyPassedEvent {
  type: "policy:passed"
  policyId: string
  sessionId: string
  /** The judge's structured verdict (WP-D), when the gate was a judge gate
   *  and the judge emitted a parseable one. Absent for shell/cost gates. */
  verdict?: JudgeVerdict
  ts: string
}

/** Emitted by the supervisor when a completion policy's gate fails. */
export interface PolicyFailedEvent {
  type: "policy:failed"
  policyId: string
  sessionId: string
  exitCode?: number
  /** The judge's structured verdict (WP-D), when the gate was a judge gate
   *  and the judge emitted a parseable one. Absent for shell/cost gates, and
   *  for a judge gate whose reply was unparseable (fail-safe FAIL). */
  verdict?: JudgeVerdict
  ts: string
}

/**
 * Emitted by the supervisor (WP5) when a `then:"commit"` policy's gate passes
 * but `requireHumanAck` is set: the commit is staged-and-ready but NOT yet
 * executed. Carries the exact paths + message that `policy_ack(approve:true)`
 * will commit. The policy sits in `awaiting-ack` until acked.
 */
export interface PolicyCommitReadyEvent {
  type: "policy:commit-ready"
  policyId: string
  sessionId: string
  paths: string[]
  message: string
  ts: string
}

/** Emitted by the supervisor (WP5) when a `then:"commit"` policy has actually
 *  committed — either directly (requireHumanAck:false) or after an approving
 *  `policy_ack`. Carries the resulting commit sha. */
export interface PolicyCommittedEvent {
  type: "policy:committed"
  policyId: string
  sessionId: string
  sha: string
  paths: string[]
  message: string
  ts: string
}

/**
 * Emitted by the activity projector (`activities.ts`) whenever an
 * {@link ActivityRecord}'s state or waitingOn actually changed — the ONE
 * new event the Activity ledger adds. Because EventRing wires via `onAny`,
 * `session_events_poll`, SSE `/events`, and the webhook notifier all carry
 * this for free. The `activity` payload is the freshly-projected record
 * (deterministic id), never a diff.
 */
export interface ActivityChangedEvent {
  type: "activity:changed"
  activity: ActivityRecord
  ts: string
}

/**
 * Emitted by the workflow runner (`workflow-runner.ts`) for every `kind:
 * "gate"` step command attempt — not just the last — carrying that attempt's
 * pass/fail, exit code, and parsed report (AIP-15 P3). Rides the same bus
 * fan-out as every other lifecycle event (`session_events_poll`, the
 * webhook notifier, `session_monitor`), giving a live watcher visibility
 * into a retry-with-reprompt loop as it happens, not just its final state.
 */
export interface WorkflowGateReportEvent {
  type: "workflow:gate-report"
  runId: string
  stepId: string
  ok: boolean
  exitCode: number
  report: unknown
  attempt: number
  ts: string
}

/**
 * Emitted by the workflow runner (`workflow-runner.ts`) when a `kind:
 * "approval"` step parks its run awaiting a human decision — the run's
 * status flips to `awaiting-approval`, `workflow_status` carries
 * `awaitingApproval`, and `workflow_escalation_resolve` (approval form)
 * resolves it. Same bus distribution as every other lifecycle event.
 */
export interface WorkflowApprovalRequestedEvent {
  type: "workflow:approval-requested"
  runId: string
  approvalId: string
  stepId: string
  prompt: string
  approvers: readonly string[]
  artifacts?: readonly string[]
  requestedAt: string
  ts: string
}

/**
 * Emitted by the workflow runner when a parked approval is resolved — by a
 * human (`workflow_escalation_resolve`), a timeout (`who: "timeout"`), or a
 * cancel. The run resumes (or unwinds) right after this fires.
 */
export interface WorkflowApprovalResolvedEvent {
  type: "workflow:approval-resolved"
  runId: string
  approvalId: string
  stepId: string
  approved: boolean
  who: string
  note?: string
  ts: string
}

/**
 * Emitted by the workflow runner (`workflow-runner.ts`) when a `kind:
 * "suspend"` step parks its run awaiting an external event (`on` set, no
 * `reason`) — OR when an agent-backed step signals AIP-58 §3(a)
 * `run.requestInput` (`reason: "input-required"` + `prompt`/`schema?`, no
 * `on`). Either way the run's status flips to `awaiting-input` with a
 * durable `awaitingSuspend` record, and `workflow_escalation_resolve`'s
 * suspend form resumes it. Same bus distribution as every other lifecycle
 * event.
 */
export interface WorkflowSuspendedEvent {
  type: "workflow:suspended"
  runId: string
  stepId: string
  on?: readonly string[]
  reason?: "input-required"
  prompt?: string
  schema?: Record<string, unknown>
  ts: string
}

/**
 * Emitted by the workflow runner when a parked `kind: "suspend"` step is
 * resumed — live (the run continues) or after a daemon restart (the run's
 * execution could not resume and it is marked failed with a clear reason).
 */
export interface WorkflowSuspendResumedEvent {
  type: "workflow:suspend-resumed"
  runId: string
  stepId: string
  ts: string
}

/**
 * Emitted by the turn-retry controller (`turn-retry.ts`) for a session that
 * opted into `agent_start.turnRetry`:
 *   - `scheduled` — a failed turn matched a retry class; a continuation
 *     prompt lands after `delayMs`;
 *   - `rotated` — `turnRetry.rotate` switched the session from `fromModel` to
 *     `toModel` (reason: `errorClass`) just before the continuation prompt;
 *   - `sent` — the continuation prompt was sent (`attempt` is 1-based);
 *   - `cancelled` — a scheduled retry was dropped because the session moved
 *     on first (a new prompt, the stall cleared, exit, kill);
 *   - `exhausted` — `maxRetries` consecutive retries were already spent;
 *   - `skipped` — the failure is deliberately never retried (`skipReason`:
 *     an auth/billing error, a usage cap, an interrupted turn, a turn that
 *     already made a side-effecting tool call, a failed governance policy…);
 *   - `migrated` — `turnRetry.action: "migrate"` moved the sandbox session
 *     onto a fresh box (`migratedTo`: the new session id);
 *   - `migrate-failed` — the box migration could not run (no orchestrator
 *     configured, or `session_migrate` refused/failed) and the failure fell
 *     back to a normal retry (`skipReason` carries why).
 * The same transitions are also stamped as `notice` lines in the session's
 * own transcript, so `session_story` shows them in place.
 */
export type AutomaticAccessKind = "subscription" | "personal-key" | "credits" | "unknown"

export interface AutomaticAccessChange {
  id: string
  approvalTarget?: string
  from: { profileRef?: string; kind: AutomaticAccessKind }
  to: { profileRef?: string; kind: AutomaticAccessKind }
}

export interface SessionTurnRetryEvent {
  accessChange?: AutomaticAccessChange
  type: "session:turn-retry"
  sessionId: string
  phase: "scheduled" | "rotated" | "sent" | "cancelled" | "exhausted" | "skipped" | "migrated" | "migrate-failed" | "access-pending"
  /** The failure class: `rate-limit`, `upstream-5xx`, `no-output-stall`,
   *  `usage-limit` (opt-in; diverted to rotate / fallback / migrate rather
   *  than retried, and otherwise skipped), or `auth` / `other` (skipped). */
  errorClass: string
  /** 1-based number of this retry (`scheduled`/`sent`), or attempts already
   *  spent (`exhausted`). */
  attempt: number
  maxRetries: number
  delayMs?: number
  /** The failed turn's error text (truncated). */
  error?: string
  skipReason?: string
  /** `rotated` only: the model the session was on, and the one it moved to. */
  fromModel?: string
  toModel?: string
  /** `migrated` only: the new session id on the fresh box. */
  migratedTo?: string
  /** The session's `turnRetry.maxMigrations` (0 when the policy has none) —
   *  the migration-cap twin of `maxRetries`. */
  maxMigrations: number
  label?: string
  ts: string
}

/** Config axes carried on a `session:fallback` event (no credentials). */
export interface SessionFallbackConfig {
  model?: string
  harness?: string
  accessProfileRef?: string
}

/**
 * Emitted by the turn-retry controller (`turn-retry.ts`) when same-config
 * retries are exhausted and a `turnRetry.fallback` overlay is applied. It
 * records the config the session moved from and to, the transition used, and
 * the failure that triggered it. Credential material is never included.
 */
export interface SessionFallbackEvent {
  type: "session:fallback"
  sessionId: string
  from: SessionFallbackConfig
  to: SessionFallbackConfig
  transition: "live" | "restart" | "handoff"
  failure: { errorClass: string; error?: string }
  /** `handoff` only: the fresh session id that took over. */
  newSessionId?: string
  label?: string
  ts: string
}

/**
 * Emitted when a `kind: "agent"` step's `harness` block declared a field the
 * spawn couldn't honor (today: `harness.tools` — no adapter exposes a
 * generic per-spawn tool allowlist this runtime can drive; see
 * `AgentHarness.tools`'s doc) — the "never silently ignore" fallback AIP-15
 * P2 requires. Same bus distribution as every other lifecycle event.
 */
export interface SessionHarnessWarningEvent {
  type: "session:harness-warning"
  sessionId: string
  warnings: string[]
  label?: string
  ts: string
}

/**
 * Emitted when a session finished a turn while the harness never loaded the
 * daemon's own `/mcp` tools: `never-listed` (no `tools/list` ever reached the
 * mount), `zero-tools` (it listed an empty set), or `error` (the handshake or
 * `tools/list` failed; `detail` carries the JSON-RPC/HTTP error). `server` is
 * the mount's name in the descriptor's `mcpServers`. Re-emitted only when the
 * (reason, detail) pair changes. Same bus distribution as every other event.
 */
export interface McpDegradedEvent {
  type: "mcp:degraded"
  sessionId: string
  server: string
  reason: "never-listed" | "zero-tools" | "error"
  detail?: string
  label?: string
  ts: string
}

/** Why a handoff is being suggested. */
export type HandoffSuggestionReason = "provider-limit" | "quota-threshold"

/**
 * Emitted when agentproto SUGGESTS moving a session to another harness:
 * the provider reported a usage cap (`provider-limit`) or the remaining
 * quota fell under `contextContinuity.handoffAtQuotaRemaining`
 * (`quota-threshold`). A suggestion only — nothing is spawned, the user
 * runs the `command` (`agentproto sessions handoff <id> --to <harness>`)
 * to switch. `suggestions` lists installed harnesses with usable
 * credentials (never the source harness); the event is not emitted when
 * there are none. Same bus distribution as every other lifecycle event
 * (`session_events_poll`, SSE, webhooks).
 */
export interface SessionHandoffSuggestedEvent {
  type: "session:handoff-suggested"
  sessionId: string
  fromHarness: string
  reason: HandoffSuggestionReason
  suggestions: Array<{ harness: string; command: string }>
  label?: string
  ts: string
}

/** How a context rescue (the runtime acting at `hardStopAtPct`) ended. */
export type ContextRescueOutcome = "compacted" | "continued" | "hard-stopped"

/**
 * Emitted when a session's LIVE CHILDREN are re-attached to a SUCCESSOR
 * session - the "lineage handover" (a persistent orchestrator replaced by a
 * new session: restart, wallet change, continue-fresh).
 *
 * `from` is the replaced session, `to` its successor; `adopted` lists the
 * children whose `parentSessionId` was moved to `to` (their drive rights and
 * their `message_parent` routing follow that pointer). `reason` names what
 * triggered the handover (`continue-fresh`, `succeeds`, `session_adopt`,
 * `restart`),
 * `actor` who asked for it (the operator, or the session id that declared
 * the succession). `skipped` lists the children that were NOT moved
 * (not children of the replaced row, not re-parentable, or dead rows named
 * explicitly via `session_adopt`; the automatic path only considers live
 * children). Same bus distribution as every other lifecycle event.
 */
export interface SessionLineageHandoverEvent {
  type: "session:lineage-handover"
  /** The replaced session - the one that lost its children. */
  sessionId: string
  /** The successor session - the one that inherited them. */
  successorSessionId: string
  /** Ids of the children re-parented to the successor. */
  adopted: string[]
  /** Ids of the children left where they were (see above). */
  skipped: string[]
  reason: string
  /** Who triggered the handover - `"operator"` or a session id. */
  actor: string
  label?: string
  ts: string
}

/**
 * Emitted when a session reached `hardStopAtPct` and the runtime acted on it
 * instead of letting it run into the window: `compacted` (auto-`/compact`
 * brought it back under the floor), `continued` (compaction did not help, a
 * fresh session took over — see `continuedTo` on the descriptor) or
 * `hard-stopped` (neither was possible; the session is ended). Never silent:
 * every outcome is announced here and in the transcript.
 */
export interface SessionContextRescueEvent {
  type: "session:context-rescue"
  sessionId: string
  outcome: ContextRescueOutcome
  pctBefore: number
  pctAfter?: number
  label?: string
  ts: string
}

/**
 * Emitted by the approvals engine (`approvals/engine.ts`) when an
 * `approval_request` (MCP or `POST /approvals`) raises a new pending
 * approval. `taskId` is present when the request is linked to a task —
 * the task ledger uses it for nothing (linking already happened
 * synchronously at request time via `TaskLedger.linkApproval`); it rides
 * here purely for a listener's convenience.
 */
export interface ApprovalRequestedEvent {
  type: "approval:requested"
  approvalId: string
  kind: string
  taskId?: string
  ts: string
}

/**
 * Emitted once a human decides a pending approval through a declared
 * channel (`web_click`, `ui_card`, `telegram`) — never for anything else.
 * The task ledger subscribes to this: a task in `awaiting_approval` whose
 * `approvalIds` contains `approvalId` moves to `in_progress` on
 * `decision:"approved"`, or `cancelled` (`closedReason:"denied"`) on
 * `decision:"denied"`.
 */
export interface ApprovalDecidedEvent {
  type: "approval:decided"
  approvalId: string
  decision: "approved" | "denied"
  channel: string
  /** The decider's verified user id on the deciding surface (an approval
   *  link's verified user, a chat adapter's verified member). */
  actorId?: string
  taskId?: string
  ts: string
}

/** Emitted when `approval_consume` (or its HTTP twin) atomically consumes
 *  an approved approval — the gated action is now cleared to run exactly
 *  once. */
export interface ApprovalConsumedEvent {
  type: "approval:consumed"
  approvalId: string
  taskId?: string
  ts: string
}

/** Emitted when a pending approval's `expiresAt` (or its owning task's end)
 *  lapses before a human decided. */
export interface ApprovalExpiredEvent {
  type: "approval:expired"
  approvalId: string
  taskId?: string
  ts: string
}

/** Emitted when the producer cancels its own pending approval
 *  (`pending -> cancelled`, AIP-7 reach amendment). Not a decision: no
 *  signature, and the approval can never be consumed. `supersedeBy` is the
 *  replacement request's id, when one was named. */
export interface ApprovalCancelledEvent {
  type: "approval:cancelled"
  approvalId: string
  supersedeBy?: string
  /** Why it was cancelled, when the cancel said. */
  reason?: string
  taskId?: string
  ts: string
}

/**
 * Emitted by the REACH router (`reach/router.ts`) when no adapter of the
 * owner's route acknowledged an `ask` (neither `delivered`, `deferred` nor
 * `deduped`): on the `approval:requested` pass (`trigger: "route"`) or when
 * the watchdog's floor failed too (`trigger: "watchdog"`). The REACH floor
 * rule: an ask is never dropped silently. `attempts` carries each adapter's
 * status and reason, never a URL or a secret.
 */
export interface ReachUndeliveredEvent {
  type: "reach:undelivered"
  approvalId: string
  dedupeKey: string
  trigger: "route" | "watchdog"
  attempts: Array<{ adapterId: string; status: string; reason?: string }>
  ts: string
}

/**
 * An event an installed app declared in APP.md `events:` and its imported MCP
 * server emitted. Addressed as `app:<appId>/<name>` by `resume.on` and reactions.
 */
export interface AppEvent {
  type: "app:event"
  appId: string
  name: string
  /** The emitter's `eventId` (AIP-76 envelope); the router refuses an event without one. */
  eventId: string
  /** The declaring app's `urgency` for this event (default `next-turn`). */
  urgency: AppEventUrgency
  data: unknown
  ts: string
}

export type SessionEvent =
  | SessionTurnStartEvent
  | SessionTurnEndEvent
  | SessionAwaitingInputEvent
  | SessionAwaitingInputFlaggedEvent
  | SessionAwaitingQuestionAnsweredEvent
  | SessionPermissionRequestEvent
  | SessionPermissionResolvedEvent
  | SessionExitedEvent
  | SessionOutcomeRecordedEvent
  | SessionCompletedEvent
  | SessionContextCompactedEvent
  | SessionClerkDueEvent
  | SessionReapedEvent
  | SessionStalledEvent
  | SessionStallClearedEvent
  | SessionHandoffSuggestedEvent
  | SessionContextRescueEvent
  | SessionLineageHandoverEvent
  | SessionWatcherAttachedEvent
  | SessionWatcherDetachedEvent
  | SessionBgTasksParkedEvent
  | SessionBgTasksClearedEvent
  | SessionBgTaskEvent
  | SessionResumedEvent
  | SessionSpawnedEvent
  | SessionProvisioningEvent
  | SessionCommandDoneEvent
  | SessionModelChangedEvent
  | SessionConfigChangedEvent
  | SessionRenamedEvent
  | SessionPinnedEvent
  | SessionPinnedReorderedEvent
  | SessionArtifactAddedEvent
  | SessionArtifactPinnedEvent
  | SessionMessageEvent
  | SessionPromptEvent
  | PolicyPassedEvent
  | PolicyFailedEvent
  | PolicyCommitReadyEvent
  | PolicyCommittedEvent
  | CronFiredEvent
  | CronSucceededEvent
  | CronFailedEvent
  | CronUnhealthyEvent
  | ActivityChangedEvent
  | TaskChangedEvent
  | TaskDigestEvent
  | PrSettledEvent
  | TaskBurstEvent
  | TaskBurstEndedEvent
  | WorkflowGateReportEvent
  | WorkflowApprovalRequestedEvent
  | WorkflowApprovalResolvedEvent
  | WorkflowSuspendedEvent
  | WorkflowSuspendResumedEvent
  | SessionHarnessWarningEvent
  | SessionToolFailureEvent
  | SessionTurnRetryEvent
  | SessionFallbackEvent
  | McpDegradedEvent
  | ApprovalRequestedEvent
  | ApprovalDecidedEvent
  | ApprovalConsumedEvent
  | ApprovalExpiredEvent
  | ApprovalResponderEvent
  | ApprovalCancelledEvent
  | ReachUndeliveredEvent
  | AppEvent
  | SandboxUnexpectedPauseEvent

/** A `keepAlive` box the provider reports paused or stopped although the
 *  daemon expects it up (see `sandbox/keepalive.ts`). `resumed: false` carries
 *  the resume failure in `error`. */
export interface SandboxUnexpectedPauseEvent {
  type: "sandbox:unexpected-pause"
  sandboxId: string
  provider: string
  status: "running" | "paused" | "stopped" | "failed" | "gone"
  resumed: boolean
  error?: string
  /** The session that booted the box, when the ledger knows it. */
  originSessionId?: string
  ts: string
}

export interface SessionEventBus {
  emit(ev: SessionEvent): void
  /** Subscribe to a specific event type. Returns an unsubscribe fn. */
  on<E extends SessionEventType>(
    type: E,
    handler: (ev: Extract<SessionEvent, { type: E }>) => void,
  ): () => void
  /** Subscribe to all event types. Returns an unsubscribe fn. */
  onAny(handler: (ev: SessionEvent) => void): () => void
}

export function createSessionEventBus(): SessionEventBus {
  const ee = new EventEmitter()
  ee.setMaxListeners(100)

  return {
    emit(ev) {
      ee.emit("event", ev)
    },
    on(type, handler) {
      const wrapped = (ev: SessionEvent) => {
        if (ev.type === type) handler(ev as Extract<SessionEvent, { type: typeof type }>)
      }
      ee.on("event", wrapped)
      return () => ee.off("event", wrapped)
    },
    onAny(handler) {
      ee.on("event", handler)
      return () => ee.off("event", handler)
    },
  }
}
