/**
 * MCP tools for event-driven orchestration:
 *   - session_events_poll — cheap cursor-based snapshot of session events
 *   - session_monitor     — multiplexed long-poll (1 call for N sessions)
 *
 * These complement the existing per-session waitForTurnEnd inside
 * agent_output. The new tools handle multi-session fan-in
 * and external-client retrigger without burning polling tokens.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { isCompilableJsonSchema } from "@agentproto/workflow-runtime"
import type { SessionsRegistry, SessionWatcherInfo } from "./sessions.js"
import { sessionRefSchema } from "./session-ref.js"
import type {
  SessionEventBus,
  SessionEventType,
  SessionAwaitingQuestion,
} from "./session-event-bus.js"
import type { EventRing } from "./event-ring.js"
import type { WorkflowRunner } from "./workflow-runner.js"
import { MAX_READ_ARTIFACT_BYTES } from "./workflow-runner.js"
import type { CompletionPolicySupervisor, AttachPolicyInput } from "./supervisor.js"
import { withToolSubset } from "./tool-subset.js"
import { jsonTolerant } from "./json-tolerant.js"
import { paginate, pageParamsShape, toolText } from "./tool-envelope.js"
import {
  catchErrors,
  paginated,
  type McpTextResult,
  type PageParams,
  type ToolTransformer,
} from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { collectSubtree } from "./session-tools.js"
import { policyWatchesSession } from "./supervisor.js"
import type { PolicyRunState } from "./supervisor.js"
import type { WorkflowRun } from "./workflow-runner.js"
import type { RoutineStepState } from "@agentproto/run"
import type { ActivityRecord } from "./activity-projection.js"
import type { InboundWatcher } from "./inbound-watcher.js"
import type { McpProxyRegistry } from "./mcp-proxy.js"
import type { TransmitterBindingStore } from "./transmitter-bindings.js"
import type { InboundEndpointStore } from "./inbound-endpoints.js"
import type { InboundEndpoint } from "./inbound-endpoints.js"
import type { WatcherDescriptor } from "./inbound-watcher.js"
import { cronJobHealth, type CronJob } from "./cron-scheduler.js"
import type { RoutineFrontmatter } from "@agentproto/routine"
import { type InboundProvider, INBOUND_PROVIDERS } from "./inbound-adapters.js"
import {
  type OutboundProvider,
  OUTBOUND_PROVIDERS,
  sendOutbound,
  type TelegramBotCredsStore,
} from "./outbound-adapters.js"
import { randomBytes } from "node:crypto"
import type { CronScheduler } from "./cron-scheduler.js"
import { isSelfSchedulingTool } from "./cron-scheduler.js"
import { cronCreatorOf } from "./cron-creator.js"
import { detachedAgentStartSchema } from "./agent-start-schema.js"
import type { RoutineRegistrar } from "./routine-registrar.js"
import type { ActivityProjector } from "./activities.js"
import { registerTaskTools } from "./task-tools.js"
import type { TaskLedger } from "./task-ledger.js"
import { matchesSessionGrant } from "./session-owner.js"
import { ADAPTER_FIELD_DEPRECATION, judgeGateAdapterWarnings } from "./harness-alias.js"
import {
  activityCounts,
  ACTIVITY_KINDS,
  ACTIVITY_SOURCES,
  ACTIVITY_STATES,
  type ActivityListFilter,
} from "./activity-projection.js"

// ── COMPACT projections + legacy-envelope helper (tool-transformer batch) ──
//
// The tools below are migrated onto the AIP contract layer (defineTool +
// implementTool + toMcpTool) with the shared `paginated()` transformer
// applying the pagination/compact/fields concerns at registration. Each
// tool gets a REAL compact projection: rows are slim by default, and
// `full: true` / `compact: false` return the unprojected records exactly
// as before.

/**
 * File-local companion to `paginated()`: the stock transformer always wraps
 * the NON-paginated branch in `{ [itemKey]: rows }`, but this file's legacy
 * list tools have two other default shapes — a bare top-level array
 * (`workflow_list`, `policy_list`) and rows wrapped alongside a sibling
 * `counts` field (`activities_list`). Declared BEFORE `paginated()` in each
 * tool's transformer list (first declared = outermost), it reshapes ONLY the
 * non-paginated branch back to the exact legacy envelope; the paginated
 * `{ items, nextCursor?, total }` envelope branch passes through untouched.
 */
function legacyListEnvelope<TItem extends object>(
  unwrap: (rows: TItem[]) => unknown,
  indent?: number,
): ToolTransformer<unknown, unknown, McpTextResult> {
  return {
    name: "legacyListEnvelope",
    wrapHandler: handler => async input => {
      const params = (input ?? {}) as PageParams
      const result = (await handler(input)) as McpTextResult
      if (params.limit !== undefined || params.cursor !== undefined) return result
      const { items } = JSON.parse(result.content[0]!.text) as { items: TItem[] }
      return { content: [{ type: "text", text: JSON.stringify(unwrap(items), null, indent) }] }
    },
  }
}

/** COMPACT `permissions_list` row — identity + decision fields only. */
const compactPermissionItem = (p: Record<string, unknown>) => ({
  id: p.id,
  sessionId: p.sessionId,
  ...(p.adapter !== undefined ? { adapter: p.adapter } : {}),
  ...(p.sessionLabel !== undefined ? { sessionLabel: p.sessionLabel } : {}),
  ...(p.sessionTitle !== undefined ? { sessionTitle: p.sessionTitle } : {}),
  ...(p.toolName !== undefined ? { toolName: p.toolName } : {}),
  ...(p.rawInput !== undefined ? { rawInput: p.rawInput } : {}),
  // AIP-45 request kind (absent = tool-permission) and, for a question, the
  // question itself: it is the payload an answerer needs to call `permissions_respond`.
  ...(p.request !== undefined ? { request: p.request } : {}),
  ...(p.question !== undefined ? { question: p.question } : {}),
  options: p.options,
  ageMs: p.ageMs,
})

/** COMPACT `workflow_list` row — the run summary; per-stage detail stays behind `full: true`. */
const compactWorkflowRun = (r: WorkflowRun) => ({
  runId: r.runId,
  workflowId: r.workflowId,
  status: r.status,
  startedAt: r.startedAt,
  ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
  ...(r.error !== undefined ? { error: r.error } : {}),
  ...(r.awaitingApproval !== undefined ? { awaitingApproval: r.awaitingApproval } : {}),
  ...(r.awaitingSuspend !== undefined ? { awaitingSuspend: r.awaitingSuspend } : {}),
  ...(r.retryOf !== undefined ? { retryOf: r.retryOf } : {}),
})

/** COMPACT `policy_list` row — the run summary; gate stdout/verdict/commitPlan stay behind `full: true`. */
const compactPolicyRunState = (p: PolicyRunState) => ({
  policyId: p.policyId,
  sessionId: p.sessionId,
  sessionIds: p.sessionIds,
  pending: p.pending,
  status: p.status,
  retries: p.retries,
  startedAt: p.startedAt,
  ...(p.endedAt !== undefined ? { endedAt: p.endedAt } : {}),
  ...(p.commitSha !== undefined ? { commitSha: p.commitSha } : {}),
  ...(p.nextPolicyId !== undefined ? { nextPolicyId: p.nextPolicyId } : {}),
  ...(p.error !== undefined ? { error: p.error } : {}),
})

/** COMPACT `activities_list` row — the read-model summary; `error` detail stays behind `full: true`. */
const compactActivityRecord = (a: ActivityRecord) => ({
  id: a.id,
  kind: a.kind,
  ...(a.sessionId !== undefined ? { sessionId: a.sessionId } : {}),
  ...(a.sessionIds !== undefined ? { sessionIds: a.sessionIds } : {}),
  sourceRef: a.sourceRef,
  source: a.source,
  title: a.title,
  state: a.state,
  ...(a.waitingOn !== undefined ? { waitingOn: a.waitingOn } : {}),
  startedAt: a.startedAt,
  ...(a.endedAt !== undefined ? { endedAt: a.endedAt } : {}),
  ...(a.staleSince !== undefined ? { staleSince: a.staleSince } : {}),
  ...(a.taskId !== undefined ? { taskId: a.taskId } : {}),
})

/**
 * Zod schema for the `gate` field of `policy_attach`.
 * Exported so tests can validate the schema directly.
 *
 * Union of three variants:
 *   • shell  — `{ command, args?, cwd?, timeoutMs? }`
 *   • judge : `{ judge: { harness, model?, prompt, timeoutMs? } }` (WP7;
 *     `adapter` is the deprecated alias of `harness`)
 *   • cost   — `{ costBudget: { maxCostUsd, window, scope }, sessionId? }` (phase 4)
 */
export const gateInputSchema = z.union([
  z.object({
    command: z.string().min(1).describe("Gate command basename (must be allowlisted)."),
    args: z.array(z.string()).optional().describe("Argv passed verbatim."),
    cwd: z.string().optional().describe("Working directory for the gate. Defaults to the session's cwd."),
    timeoutMs: z.number().int().positive().optional().describe("Gate timeout in ms. Default 60 000."),
  }),
  z.object({
    judge: z.object({
      harness: z.string().min(1).optional().describe("Harness slug to spawn the judge with (e.g. \"claude-code\"). Required unless the deprecated `adapter` is given."),
      adapter: z.string().min(1).optional().describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
      model: z.string().optional().describe("Optional model identifier forwarded to the adapter."),
      prompt: z.string().min(1).describe("Rubric / instructions for the judge. The supervisor appends a VERDICT instruction."),
      timeoutMs: z.number().int().positive().optional().describe("Max wall-clock for the judge before kill + FAIL. Default 120 000."),
    }),
  }),
  z.object({
    costBudget: z.object({
      maxCostUsd: z.number().positive().describe("Windowed spend ceiling in USD — trips when priced windowed spend exceeds it."),
      window: z.string().min(1).describe("Rolling window spec (`parseWindow`: \"5h\"/\"7d\"/\"P7D\")."),
      scope: z.enum(["session", "profile"]).describe("Spend surface: the watched session, or every session on its auth profile."),
    }).describe(
      "Windowed cost-budget cap (phase 4). PASSES when the rolling windowed spend " +
        "is within the cap, FAILS (emits policy:failed) when over. Never kills the session.",
    ),
    sessionId: z.string().optional().describe("Session whose spend surface is summed. Defaults to the watched session."),
  }),
])

// ── Shared long-poll service functions ─────────────────────────────
//
// `monitorSessionWait` and `monitorPolicyWait` are the single source of
// truth for the blocking-wait semantics exposed by BOTH the MCP tool
// surface (`session_monitor`, `policy_status` fast-path) AND the REST
// HTTP surface (`GET /sessions/:id/wait`, `GET /policies/:id/wait`).
// Each MCP/REST handler is a thin adapter over these — no duplicated
// long-poll logic between the two transports.

/**
 * Event kind a session wait can target. Mirrors the `session_monitor`
 * `event` parameter. `turn-end` also matches `awaiting-input` (both
 * signal end-of-turn), matching the MCP tool's semantics.
 */
export type SessionWaitEvent = "turn-end" | "awaiting-input" | "exited" | "any"

/**
 * Result of a single-session wait. On a hit, carries the session id, the
 * matched event (ring-bus form, without the `session:` prefix), the
 * session's current status, and whether it's awaiting input. On a
 * timeout, `timedOut: true` and the watched id list.
 */
export interface SessionWaitResult {
  timedOut?: boolean
  sessionId?: string
  event?: string
  source?: "ring" | "state" | "bus"
  awaitingInput?: boolean
  status?: string
  turnsCompleted?: number
  sessionIds?: string[]
  since?: number
  /** Structured awaiting-input question (harness-parity). Surface on
   *  turn-end / awaiting-input matches so callers (MCP session_monitor +
   *  REST /sessions/:id/wait) can read the question without a separate
   *  transcript fetch. Mirrors desc.awaitingQuestion / ev.question. */
  question?: SessionAwaitingQuestion
  /** DERIVED interrupted-turn marker (§4): present and `true` when the watched
   *  session died with a turn in flight under a daemon restart and hasn't yet
   *  completed a fresh turn (`SessionDescriptor.interrupted`). Lets a
   *  supervisor tell a session that came back idle from one that came back with
   *  dropped work that was NOT re-run — the in-place resume never auto-retries.
   *  Absent (not `false`) when the session was not interrupted. */
  interrupted?: boolean
  /** True when the matched turn-end produced ZERO assistant output and
   *  zero tool calls — a silent no-op (see `SessionTurnEndEvent.empty`'s
   *  doc). Surfaced on `event: "turn-end"` matches across all three
   *  branches (ring-replay, sync fast-path via
   *  `SessionDescriptor.lastTurnEmpty`, bus long-poll) so a caller doesn't
   *  mistake a green turn-end for real progress. Absent (not `false`) on a
   *  normal, productive turn. */
  empty?: boolean
  /** The matched turn-end's `SessionTurnEndEvent.reason` (e.g.
   *  `"completed"`, `"error"`, `"aborted"`), when the adapter/daemon
   *  reported one. `"error"` means the adapter reported a failed turn.
   *  Same three-branch coverage as `empty`. */
  reason?: string
  /** The matched turn-end's captured error text — `SessionTurnEndEvent.error`
   *  on the ring-replay/bus branches, `SessionDescriptor.lastTurnErrorMessage`
   *  on the sync fast-path (no event object to read there). Present only
   *  when `reason` is `"error"` AND the adapter emitted an in-band `error`
   *  stream event during the turn. Same three-branch coverage as `empty`/
   *  `reason` — this is the field a waiter (a supervisor session, `sessions
   *  wait`, a webhook) needed to actually learn WHY a turn errored instead
   *  of just that it did. */
  error?: string
}

/**
 * `session_monitor`'s MCP response shape: `SessionWaitResult` plus an
 * optional `hint`, populated only on `timedOut: true` — the moment a
 * caller is polling this tool in a loop — pointing shell-capable callers
 * at the uncapped `agentproto sessions wait` CLI instead. Local to the MCP
 * tool handler; `monitorSessionWait`'s return type (shared with the REST
 * `GET /sessions/:id/wait` route) is unchanged.
 */
interface SessionMonitorResult extends SessionWaitResult {
  hint?: string
}

/**
 * Block until one of the listed sessions fires a matching lifecycle event
 * (turn-end / awaiting-input / exited / any), or until `timeoutMs` elapses.
 *
 * This is the single-session-capable core that the MCP `session_monitor`
 * tool and the REST `GET /sessions/:id/wait` route both call. The MCP tool
 * passes N ids (multiplexed fan-in); the REST route passes exactly one.
 * The semantics are identical: race-free cursor replay → synchronous
 * already-in-target-state check → bus long-poll → timeout.
 *
 * `since` is an EventRing cursor: when provided, already-emitted matching
 * events for the watched sessions that occurred after that cursor are
 * returned immediately (race-free replay) before subscribing to the bus.
 *
 * The synchronous already-in-target-state check for `turn-end` ALSO
 * requires `since` to be present (even `since: 0`) — `turnsCompleted > 0`
 * never resets, so without a cursor to anchor "since when", it can't tell
 * a turn this call should wait for apart from any turn the session ever
 * completed, including ones from long before this call started. A
 * `since`-less `turn-end` wait (e.g. a fresh `agentproto sessions wait`
 * process, which has no persisted cursor) always falls through to the real
 * bus-subscribe long-poll instead.
 */
export async function monitorSessionWait(opts: {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
  sessionIds: string[]
  event?: SessionWaitEvent
  timeoutMs?: number
  since?: number
  /**
   * The calling orchestrator's scope, when this wait was initiated by an
   * agent session (the scoped orchestrator sub-gateway stamps
   * `ownerSessionId`). Used ONLY to attribute the watcher attach/detach bus
   * events this wait emits while blocked — an anonymous CLI/HTTP waiter
   * leaves it absent. Never changes the wait's own semantics.
   */
  callerScope?: { ownerSessionId?: string }
}): Promise<SessionWaitResult> {
  const {
    registry,
    sessionEvents,
    eventRing,
    sessionIds,
    timeoutMs = 25_000,
    callerScope,
  } = opts
  const targetEvent: SessionWaitEvent = opts.event ?? "any"

  // Resolve id-or-name → canonical id (mirrors the MCP tool exactly).
  const resolvedIds = sessionIds.map(q => {
    const desc = registry.findByIdOrName(q)
    return desc?.id ?? q
  })

  // Race-free replay: if a cursor is provided, check the event ring for
  // already-emitted matching events before descriptor checks.
  if (opts.since !== undefined) {
    const ringResult = eventRing.since(opts.since, {
      sessionIds: resolvedIds,
    })
    const matchTypes: Set<string> =
      targetEvent === "any"
        ? new Set(["session:turn-end", "session:awaiting-input", "session:exited"])
        : targetEvent === "turn-end"
          ? new Set(["session:turn-end", "session:awaiting-input"])
          : targetEvent === "awaiting-input"
            ? new Set(["session:awaiting-input"])
            : new Set(["session:exited"])
    for (const ev of ringResult.events) {
      if (!matchTypes.has(ev.type)) continue
      // `ev.type` is one of the session:* literals filtered by `matchTypes`
      // above, but `Set.has` isn't a type guard — TS still sees the full
      // `SessionEvent` union (which now also includes sessionId-less
      // `cron:*` members, see session-event-bus.ts), so `sessionId` needs
      // a defensive cast here.
      const evWithSid = ev as { sessionId?: string; type: string }
      const question =
        ev.type === "session:turn-end" || ev.type === "session:awaiting-input"
          ? ev.question
          : undefined
      // `empty`/`reason`/`error` only exist on `session:turn-end` — see
      // `SessionTurnEndEvent`'s doc.
      const empty = ev.type === "session:turn-end" ? ev.empty : undefined
      const reason = ev.type === "session:turn-end" ? ev.reason : undefined
      const error = ev.type === "session:turn-end" ? ev.error : undefined
      const replayDesc = evWithSid.sessionId
        ? registry.get(evWithSid.sessionId)
        : undefined
      return {
        sessionId: evWithSid.sessionId,
        event: ev.type.replace("session:", ""),
        source: "ring",
        since: opts.since,
        ...(question ? { question } : {}),
        ...(replayDesc?.interrupted ? { interrupted: true } : {}),
        ...(empty ? { empty: true } : {}),
        ...(reason ? { reason } : {}),
        ...(error !== undefined ? { error } : {}),
      }
    }
  }

  // Synchronous check: return immediately if a session is already in the
  // target state (same rules as the MCP tool — a fast session can finish
  // its turn before this wait subscribes).
  for (const sid of resolvedIds) {
    const desc = registry.get(sid)
    if (!desc) continue
    if (
      desc.awaitingInput &&
      (targetEvent === "any" || targetEvent === "turn-end" || targetEvent === "awaiting-input")
    ) {
      return {
        sessionId: sid,
        event: "awaiting-input",
        source: "state",
        awaitingInput: true,
        status: desc.status,
        ...(desc.awaitingQuestion ? { question: desc.awaitingQuestion } : {}),
        ...(desc.interrupted ? { interrupted: true } : {}),
      }
    }
    // Already-finished turn: turnsCompleted > 0 && !busy && running.
    //
    // Gated on `opts.since !== undefined` (bug fix, see this function's
    // doc): `turnsCompleted > 0` is true forever after the session's
    // first-ever completed turn — it never resets and isn't scoped to
    // "since this wait call started". Without a `since` anchor there is no
    // way to tell "the turn this caller is waiting for already finished"
    // apart from "some turn, possibly hours ago, finished once" — so a
    // bare `since`-less wait (every fresh `agentproto sessions wait`
    // invocation, since a separate CLI process has no persisted cursor)
    // would instantly "succeed" against stale history instead of waiting
    // for a NEW turn-end. Requiring `since` mirrors the ring-replay branch
    // above, which already requires a cursor to fire; when `since` is
    // omitted this falls through to the real bus-subscribe long-poll below
    // instead of trusting a snapshot with no time correlation.
    if (
      opts.since !== undefined &&
      (desc.turnsCompleted ?? 0) > 0 &&
      !desc.busy &&
      desc.status === "running" &&
      (targetEvent === "any" || targetEvent === "turn-end")
    ) {
      return {
        sessionId: sid,
        event: "turn-end",
        source: "state",
        awaitingInput: false,
        status: desc.status,
        turnsCompleted: desc.turnsCompleted,
        ...(desc.interrupted ? { interrupted: true } : {}),
        ...(desc.lastTurnEmpty ? { empty: true } : {}),
        ...(desc.lastTurnReason !== undefined ? { reason: desc.lastTurnReason } : {}),
        ...(desc.lastTurnErrorMessage !== undefined ? { error: desc.lastTurnErrorMessage } : {}),
      }
    }
    const terminal =
      desc.status === "exited" || desc.status === "killed" || desc.status === "error"
    if (terminal && (targetEvent === "any" || targetEvent === "exited")) {
      return {
        sessionId: sid,
        event: "exited",
        source: "state",
        awaitingInput: false,
        status: desc.status,
        ...(desc.interrupted ? { interrupted: true } : {}),
      }
    }
  }

  // Long-poll: subscribe to the bus, resolve on the first matching event.
  return new Promise<SessionWaitResult>(resolve => {
    const unsubs: Array<() => void> = []
    let settled = false

    // This is the one real blocking path (the ring-replay and
    // already-in-target-state branches above return synchronously without
    // subscribing, so they are NOT waiters). Register each target id as a live
    // watcher for the life of this wait so `session_list`/`GET /sessions`
    // surface "someone is supervising this" (#session-visibility). Balanced in
    // `finish()`, which fires on both a match and the timeout.
    //
    // Each attach/detach also rides the session event bus so a live UI (the
    // transcript panel) can surface "a watcher attached/detached" inside the
    // WATCHED session — not just in the supervisor's own view. `watchers` is
    // the count AFTER the change, read back from the registry (a concurrent
    // waiter may have moved it); `watcherSessionId`/`label` name the
    // supervising session when this wait was initiated by one (absent for an
    // anonymous CLI/HTTP waiter). Detection + signal only — the wait itself is
    // unchanged.
    //
    // The SAME `watcherDetail` object is registered on every id in a
    // multi-id wait (`session_monitor`'s fan-in) and passed BACK by reference
    // to `decWatchers` in `finish()` — reference equality is how the registry
    // removes exactly this waiter from each id's detail list.
    const watcherLabel = callerScope?.ownerSessionId
      ? (registry.get(callerScope.ownerSessionId)?.label ?? registry.get(callerScope.ownerSessionId)?.title)
      : undefined
    const watcherDetail: SessionWatcherInfo = {
      ...(callerScope?.ownerSessionId ? { watcherSessionId: callerScope.ownerSessionId } : {}),
      ...(watcherLabel ? { watcherLabel } : {}),
      event: targetEvent,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      since: new Date().toISOString(),
    }
    for (const id of resolvedIds) {
      registry.incWatchers(id, watcherDetail)
      const watchers = registry.get(id)?.watchers ?? 0
      sessionEvents.emit({
        type: "session:watcher-attached",
        sessionId: id,
        watchers,
        ...(callerScope?.ownerSessionId ? { watcherSessionId: callerScope.ownerSessionId } : {}),
        ...(watcherLabel ? { label: watcherLabel } : {}),
        ts: new Date().toISOString(),
      })
    }

    const finish = (result: SessionWaitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const u of unsubs) u()
      for (const id of resolvedIds) {
        registry.decWatchers(id, watcherDetail)
        const watchers = registry.get(id)?.watchers ?? 0
        sessionEvents.emit({
          type: "session:watcher-detached",
          sessionId: id,
          watchers,
          ...(callerScope?.ownerSessionId ? { watcherSessionId: callerScope.ownerSessionId } : {}),
          ...(watcherLabel ? { label: watcherLabel } : {}),
          ts: new Date().toISOString(),
        })
      }
      resolve(result)
    }

    const relevantTypes: SessionEventType[] =
      targetEvent === "any"
        ? ["session:turn-end", "session:awaiting-input", "session:exited"]
        : targetEvent === "turn-end"
          ? ["session:turn-end", "session:awaiting-input"]
          : targetEvent === "awaiting-input"
            ? ["session:awaiting-input"]
            : ["session:exited"]

    const idSet = new Set(resolvedIds)

    for (const evType of relevantTypes) {
      unsubs.push(
        sessionEvents.on(evType, ev => {
          // Same defensive cast as the ring-replay branch above — `evType`
          // is only known to be one of the session:* literals at the
          // call-site, not narrowed by `on`'s signature, so `ev` is still
          // typed as the full (now cron:*-inclusive) SessionEvent union.
          const sessionId = (ev as { sessionId?: string }).sessionId
          if (!sessionId || !idSet.has(sessionId)) return
          const desc = registry.get(sessionId)
          // `empty`/`reason`/`error` only exist on `session:turn-end` — see
          // `SessionTurnEndEvent`'s doc.
          const evTurnEnd = ev.type === "session:turn-end" ? ev : undefined
          finish({
            sessionId,
            event: ev.type.replace("session:", ""),
            source: "bus",
            awaitingInput: desc?.awaitingInput ?? false,
            status: desc?.status ?? "unknown",
            ...(desc?.awaitingQuestion ? { question: desc.awaitingQuestion } : {}),
            ...(desc?.interrupted ? { interrupted: true } : {}),
            ...(evTurnEnd?.empty ? { empty: true } : {}),
            ...(evTurnEnd?.reason !== undefined ? { reason: evTurnEnd.reason } : {}),
            ...(evTurnEnd?.error !== undefined ? { error: evTurnEnd.error } : {}),
          })
        }),
      )
    }

    const timer = setTimeout(() => {
      finish({ timedOut: true, sessionIds: resolvedIds })
    }, timeoutMs)
  })
}

/**
 * Block until the named policy's status transitions out of the active
 * `watching` / `queued` / `gating` / `nudging` states — i.e. reaches
 * `done`, `blocked`, `awaiting-ack`, or `cancelled` — then return the
 * full PolicyRunState. Returns `{ timedOut: true }` on timeout.
 *
 * Hooks into the supervisor's `onSettle` callback (the single reliable
 * signal — some terminal transitions like `cancel()` / `ack(false)` /
 * single-session-exit emit no SessionEventBus event). The MCP
 * `policy_status` tool and the REST `GET /policies/:id/wait` route both
 * delegate here, so the wait semantics are shared across transports.
 */
export async function monitorPolicyWait(opts: {
  supervisor: CompletionPolicySupervisor
  policyId: string
  timeoutMs?: number
}): Promise<{ timedOut: true } | { timedOut: false; state: PolicyRunState }> {
  const { supervisor, policyId, timeoutMs = 25_000 } = opts

  // Fast path: already settled (done / blocked / cancelled / awaiting-ack).
  const initial = supervisor.getStatus(policyId)
  if (!initial) {
    return { timedOut: false, state: undefined as unknown as PolicyRunState }
  }
  const isSettledStatus = (s: string): boolean =>
    s === "done" || s === "blocked" || s === "cancelled" || s === "awaiting-ack"
  if (isSettledStatus(initial.status)) {
    return { timedOut: false, state: initial }
  }

  return new Promise(resolve => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      unsub()
      resolve({ timedOut: true })
    }, timeoutMs)

    const unsub = supervisor.onSettle(id => {
      if (id !== policyId) return
      const state = supervisor.getStatus(policyId)
      if (!state || !isSettledStatus(state.status)) return
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsub()
      resolve({ timedOut: false, state })
    })
  })
}

export interface RegisterOrchestrationToolsOptions {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
  workflowRunner?: WorkflowRunner
  supervisor?: CompletionPolicySupervisor
  /** When wired, exposes start/stop/list_inbound_watcher tools. */
  inboundWatcher?: InboundWatcher
  /**
   * When wired, exposes cron_create / cron_list / cron_delete / cron_run
   * tools. NOT added to DEFAULT_ORCHESTRATOR_TOOLS — this installs
   * persistent host-level recurring jobs (bigger privilege than session/
   * policy tools). Opt-in via explicit orchestrator.tools allowlist only.
   */
  cronScheduler?: CronScheduler
  /**
   * Session id of a valid session token presented on this request, used to
   * prove the caller of cron_create (passed to decideSpawnProof).
   */
  credentialSessionId?: string
  /**
   * When wired, exposes `routine_trigger` and `routine_reconcile` — fires
   * an AIP-41 `.routines/<id>/ROUTINE.md` routine's target immediately,
   * bypassing its schedule (mirrors `cron_run`), and re-scans
   * `.routines/*` to register/update/remove live cron jobs on demand
   * (mirrors `reconcile()`'s boot-time pass — installs host cron jobs, so
   * like `cronScheduler` above, NOT added to `DEFAULT_ORCHESTRATOR_TOOLS`).
   */
  routineRegistrar?: RoutineRegistrar
  /**
   * When wired, exposes the `activities_list` tool — the unified Activity
   * read-model over policies / turns / routine & workflow steps / opened
   * PRs (`activities.ts`). Same projector instance `GET /activities` reads.
   */
  activityProjector?: ActivityProjector
  /**
   * When wired, backs the `task_create` / `task_list` / `task_claim` /
   * `task_update` tools (`task-tools.ts`) — the multi-party Task ledger.
   * The four names live in DEFAULT_ORCHESTRATOR_TOOLS, so like the policy
   * tools they are registered unconditionally and answer a structured
   * error when the ledger is absent (a subset-declared-but-unregistered
   * tool hangs the MCP handshake). Same ledger instance the `/tasks`
   * routes mutate.
   */
  taskLedger?: TaskLedger
  /** Optional allowlist — when set, only tools whose name is in the
   *  set are registered (the scoped orchestrator sub-gateway, WP2).
   *  Omitted → register everything, today's behaviour. */
  toolSubset?: ReadonlySet<string>
  /**
   * When set, this is the calling orchestrator's scope (WP6 supervisor
   * composition). Enables subtree-scoped policy operations:
   *   - policy_attach may only target sessions in the caller's subtree
   *   - then:"commit" is refused (host commit is an operator gesture)
   *   - policy_status / policy_list / policy_cancel only see
   *     policies whose watched sessions are all within the caller's subtree
   * Absent → operator/root context, no additional restrictions.
   */
  callerScope?: { ownerSessionId?: string }
  /**
   * When wired alongside `bindingStore`, exposes the `transmit_message`
   * tool — sends a message out via an imported agentpush alias and
   * (optionally) binds the contact to a session for inbound routing.
   */
  mcpProxy?: McpProxyRegistry
  /** Paired with `mcpProxy` above — see `transmit_message`. */
  bindingStore?: TransmitterBindingStore
  /** Paired with `mcpProxy` + `bindingStore` above — telegram bot token store for native Telegram sends. */
  telegramCreds?: TelegramBotCredsStore
  /**
   * When wired alongside `bindingStore`, exposes the `inbound_endpoint_create`
   * / `list` / `delete` tools. Each endpoint maps `POST /inbound/<slug>` to a
   * provider dialect (agentpush, telegram, whatsapp, slack, generic) plus a
   * secret for webhook signature verification.
   */
  endpointStore?: InboundEndpointStore
  /** True while the daemon is reachable through a public entry (an active
   *  tunnel). `inbound_endpoint_create` refuses `insecure: true` then. */
  isPublicEntry?: () => boolean
  /** The calling agent session id (from `?callerSessionId=` on the `/mcp`
   *  self-ref URL — same trusted per-request identity `registerBrainTools`
   *  uses). Backs `run_request_input` (AIP-58 §9): the tool is callable
   *  only from inside a workflow-spawned session's own turn, resolved from
   *  this id, never a caller-supplied one. */
  callerSessionId?: string
  /** `config.json`'s `defaults.tasks.operatorDelegates`, resolved for this
   *  request (read per `/mcp` call, same discipline as
   *  `defaults.messaging.*`). Named sessions keep the task ledger's operator
   *  rights while still being attributed under their own id. */
  operatorDelegates?: readonly string[]
}

/** F30: a compact error is capped here — a tool step's full stderr (KBs)
 *  stays available through `full: true` / `run_events`. */
export const COMPACT_ERROR_MAX_CHARS = 300

function truncateCompactError(error: string): string {
  if (error.length <= COMPACT_ERROR_MAX_CHARS) return error
  const dropped = error.length - COMPACT_ERROR_MAX_CHARS
  return `${error.slice(0, COMPACT_ERROR_MAX_CHARS)}… [${dropped} more chars — pass full: true]`
}

/** Compact `run.output`: a top-level value whose JSON exceeds this is cut (a
 *  string) or replaced by a size marker (anything else) — the maintain
 *  workflow's `branchGcApply` alone is ~150k chars. `full: true` has it all. */
export const COMPACT_OUTPUT_VALUE_MAX_CHARS = 8_000

function compactRunOutput(output: unknown): unknown {
  if (output === null || typeof output !== "object" || Array.isArray(output)) {
    return compactOutputValue(output)
  }
  return Object.fromEntries(Object.entries(output).map(([k, v]) => [k, compactOutputValue(v)]))
}

function compactOutputValue(v: unknown): unknown {
  if (typeof v === "string") {
    if (v.length <= COMPACT_OUTPUT_VALUE_MAX_CHARS) return v
    return `${v.slice(0, COMPACT_OUTPUT_VALUE_MAX_CHARS)}… [${v.length - COMPACT_OUTPUT_VALUE_MAX_CHARS} more chars — pass full: true]`
  }
  const json = v === undefined ? undefined : JSON.stringify(v)
  if (json === undefined || json.length <= COMPACT_OUTPUT_VALUE_MAX_CHARS) return v
  return `[${Array.isArray(v) ? "array" : typeof v}, ${json.length} chars — pass full: true]`
}

/** A compact step row: no `output`, no gate `report` body. A row standing for
 *  a run of consecutive skipped steps that share one `skipReason` carries
 *  `collapsedSteps` (how many) and a `first … last` label. */
export type CompactWorkflowStep = Omit<RoutineStepState, "output" | "gateReport"> & {
  gateReport?: { ok: boolean; exitCode: number; attempt: number; report: undefined }
  collapsedSteps?: number
}

export type CompactWorkflowRunStatus = Omit<WorkflowRun, "artifacts" | "startStages" | "stages"> & {
  artifacts?: { key: string; path: string; size: number }[]
  stages: Array<Omit<WorkflowRun["stages"][number], "steps"> & { steps: CompactWorkflowStep[] }>
}

/** Compact a stage's step rows. A spawn circuit breaker skips every step of
 *  every unstarted fan-out item with the SAME long reason (dogfood: 30 rows ×
 *  ~750 chars) — consecutive skipped rows sharing a reason fold into one row,
 *  and a reason already shown in full is not repeated further down. */
function compactSteps(steps: readonly RoutineStepState[]): CompactWorkflowStep[] {
  const out: CompactWorkflowStep[] = []
  /** skipReason → label of the row that shows it in full. */
  const shownAt = new Map<string, string>()
  let openRun: { row: CompactWorkflowStep; reason: string; firstLabel: string } | undefined
  for (const step of steps) {
    const { output: _output, gateReport, ...rest } = step
    if (rest.status === "skipped" && rest.skipReason !== undefined && openRun?.reason === rest.skipReason) {
      openRun.row.collapsedSteps = (openRun.row.collapsedSteps ?? 1) + 1
      openRun.row.label = `${openRun.firstLabel} … ${rest.label}`
      continue
    }
    const row: CompactWorkflowStep = {
      ...rest,
      ...(rest.error !== undefined ? { error: truncateCompactError(rest.error) } : {}),
      ...(gateReport !== undefined
        ? { gateReport: { ok: gateReport.ok, exitCode: gateReport.exitCode, attempt: gateReport.attempt, report: undefined } }
        : {}),
    }
    if (rest.skipReason !== undefined) {
      const firstLabel = shownAt.get(rest.skipReason)
      row.skipReason = firstLabel !== undefined ? `(same as ${firstLabel})` : truncateCompactError(rest.skipReason)
      if (firstLabel === undefined) shownAt.set(rest.skipReason, rest.label)
    }
    openRun =
      rest.status === "skipped" && rest.skipReason !== undefined
        ? { row, reason: rest.skipReason, firstLabel: rest.label }
        : undefined
    out.push(row)
  }
  return out
}

/**
 * AIP-58 §9 `run.get` compact boundary applied to `workflow_status`'s FULL
 * per-run detail (distinct from `compactWorkflowRun` above, which compacts
 * a `workflow_list` ROW summary): strips each step's raw `output` and a gate
 * step's full `report` body (the "big bodies" a UI polling for status
 * shouldn't pay for on every call), folds runs of identically-skipped steps
 * into one row (see {@link compactSteps}) and caps oversized `run.output`
 * values, while keeping status/timestamps/error (capped, F30)/sessionId/
 * suspend/hint — everything a caller needs to know WHAT happened, without
 * the full payload of what a step produced.
 */
export function compactWorkflowRunStatus(run: WorkflowRun): CompactWorkflowRunStatus {
  // `startStages` is pure internal plumbing (AIP-58 §6 `retry()`'s own
  // source-reconstruction record) — never useful to a caller polling status,
  // and potentially large (every step's full prompt text). Dropped even
  // under `full: true` (that flag skips `compactWorkflowRunStatus`
  // entirely and returns the raw `WorkflowRun`, same as today — this
  // function only governs the COMPACT default).
  const { startStages: _startStages, ...rest } = run
  return {
    ...rest,
    ...(run.error !== undefined ? { error: truncateCompactError(run.error) } : {}),
    ...(run.output !== undefined ? { output: compactRunOutput(run.output) } : {}),
    // AIP-58 §4 — compact projection of Run.artifacts[]: key/path/size only
    // (sha256/contentType/stepId are `full: true` detail).
    ...(run.artifacts !== undefined
      ? { artifacts: run.artifacts.map(a => ({ key: a.key, path: a.path, size: a.size })) }
      : {}),
    stages: run.stages.map(stage => ({ ...stage, steps: compactSteps(stage.steps) })),
  }
}

export function registerOrchestrationTools(
  rawServer: McpServer,
  opts: RegisterOrchestrationToolsOptions,
): void {
  // When a subset is requested, every `server.tool(...)` below is
  // filtered through this one guard (ADR §4.2). No subset → raw server.
  const server = opts.toolSubset
    ? withToolSubset(rawServer, opts.toolSubset)
    : rawServer
  const { registry, sessionEvents, eventRing, callerScope, inboundWatcher, mcpProxy, bindingStore, endpointStore, isPublicEntry, telegramCreds, callerSessionId, credentialSessionId } = opts

  /**
   * WP6: check whether ALL watched sessions of a policy fall within the
   * subtree rooted at `ownerId`. Rebuilds the subtree from the live
   * registry on each call so newly-spawned children are visible without
   * any explicit invalidation. The subtree is tiny and the build is O(n)
   * over all sessions — cheap relative to any surrounding I/O.
   */
  const isPolicyInSubtree = (policy: PolicyRunState, ownerId: string): boolean => {
    // includeArchived: true — an archived ancestor must not sever the
    // parent→child graph collectSubtree's BFS walks (see session_list's
    // docblock in session-tools.ts).
    const subtree = collectSubtree(ownerId, registry.list({ includeArchived: true }))
    const ids = policy.sessionIds.length > 0 ? policy.sessionIds : [policy.sessionId]
    return ids.every(id => subtree.has(id))
  }

  /** True when a session is inside the caller's subtree (WP6 scoping). Root/
   *  operator callers (no scope) see every session. */
  const isSessionInScope = (sessionId: string): boolean => {
    if (!callerScope) return true
    if (!callerScope.ownerSessionId) return false
    // includeArchived: true — see isPolicyInSubtree's comment above.
    return collectSubtree(
      callerScope.ownerSessionId,
      registry.list({ includeArchived: true }),
    ).has(sessionId)
  }

  // ── session_events_poll ───────────────────────────────────────────
  server.tool(
    "session_events_poll",
    "Lightweight cursor-based snapshot of session lifecycle events " +
      "(turn-end, awaiting-input, exited). Returns only what changed since " +
      "the last call — cheap, no transcript. Use `session_monitor` to block " +
      "efficiently; use this for a quick status sweep between other work.",
    {
      since: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Opaque cursor from a prior call's `nextCursor`. Omit (or pass 0) " +
            "to start from the current tail — returns events emitted after this call.",
        ),
      sessionIds: z
        .array(z.string())
        .optional()
        .describe("Filter to these session ids. Omit → all sessions."),
      types: z
        .array(z.enum(["turn-end", "awaiting-input", "permission-request", "permission-resolved", "exited", "session:spawned", "command-done", "policy:passed", "policy:failed", "policy:commit-ready", "policy:committed", "cron:fired", "cron:succeeded", "cron:failed", "cron:unhealthy", "activity:changed", "task:changed", "mcp:degraded", "session:turn-retry", "session:fallback"]))
        .optional()
        .describe("Filter to these event types. Omit → all types."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Max events to return. Default 50."),
      full: z
        .boolean()
        .optional()
        .describe(
          "Request verbose per-event detail. Accepted for forward " +
            "compatibility — this build always returns the same compact " +
            "event shape regardless of the flag. Default false.",
        ),
    },
    async input => {
      const cursor = input.since ?? eventRing.since(0).nextCursor
      const { events, nextCursor } = eventRing.since(cursor, {
        sessionIds: input.sessionIds,
        types: input.types as SessionEventType[] | undefined,
        limit: input.limit,
      })
      // WP6 scoping: a scoped child orchestrator only sees events for
      // sessions within its own subtree (mirrors policy_list/policy_attach/
      // policy_cancel). Events without a sessionId (cron/activity/task
      // ledger churn) are not session-attributable and pass through.
      const scoped = callerScope
        ? events.filter(ev => {
            const sid = (ev as { sessionId?: string }).sessionId
            return typeof sid !== "string" || isSessionInScope(sid)
          })
        : events
      return {
        content: [
          { type: "text", text: JSON.stringify({ events: scoped, nextCursor }) },
        ],
      }
    },
  )

  // ── Permission inbox tools ─────────────────────────────────────────
  //
  // Cross-session inbox for permission-hold sessions: each ACP permission
  // request is surfaced + parked (see the pending-permissions registry in
  // sessions.ts) rather than auto-answered, so a human/orchestrator can
  // approve/deny it from one place. Mirrors `policy_ack`'s approve/deny shape.

  const enrichPermission = (
    p: ReturnType<SessionsRegistry["listPendingPermissions"]>[number],
  ): Record<string, unknown> => {
    const desc = registry.get(p.sessionId)
    const ageMs = Date.now() - new Date(p.requestedAt).getTime()
    return {
      ...p,
      ...(desc?.adapterSlug ? { adapter: desc.adapterSlug } : {}),
      ...(desc?.label ? { sessionLabel: desc.label } : {}),
      ...(desc?.command ? { sessionTitle: desc.command } : {}),
      ageMs: ageMs >= 0 ? ageMs : 0,
    }
  }

  const permissionsListSchema = z.object({
    sessionId: z
      .string()
      .optional()
      .describe("Filter to one session's pending permissions. Omit → all sessions."),
    ...pageParamsShape,
  })
  type PermissionsListInput = z.infer<typeof permissionsListSchema>

  registerBuiltinTool<PermissionsListInput, Record<string, unknown>[]>(server, {
    id: "permissions_list",
    description: "List permission requests currently HELD across all permission-hold " +
      "sessions (spawned with `permissionHold`). Each entry: id, sessionId, " +
      "session adapter/title, the tool being requested, its raw input when " +
      "the driver supplied one (e.g. a Bash tool's command string, " +
      "harness-shaped — don't assume a stable schema), the offered options, " +
      "and age. Resolve one with `permissions_respond`. Optionally filter by " +
      "`sessionId`. Empty list = nothing is waiting on a decision. COMPACT " +
      "BY DEFAULT: each entry is a slim projection (id/sessionId/adapter/" +
      "sessionLabel/sessionTitle/toolName/rawInput/request/question/options/ageMs) — the ACP " +
      "`text` line, `_meta` payload, and `toolCallId` echo are behind " +
      "`full: true` / `compact: false`.",
    inputSchema: permissionsListSchema,
    handler: async (input) => registry
        .listPendingPermissions(input.sessionId ? { sessionId: input.sessionId } : undefined)
        .filter(p => isSessionInScope(p.sessionId))
        .map(enrichPermission),
    transformers: [
      catchErrors(),
      paginated({
        project: compactPermissionItem,
        keyOf: p => (typeof p.id === "string" ? p.id : null),
        maxLimit: 200,
        itemKey: "permissions",
      }),
    ],
  })

  server.tool(
    "permissions_respond",
    "Resolve a permission request parked by a permission-hold session " +
      "(see `permissions_list`). `decision:\"approve\"` selects an allow " +
      "option (allow-always when `scope:\"always\"` is offered, else " +
      "allow-once); `decision:\"deny\"` selects a reject option (or cancels " +
      "the request when none is offered). An explicit `optionId` overrides " +
      "the decision→option mapping. Errors clearly on an unknown/already-" +
      "resolved id. The agent's turn unblocks with the chosen outcome. " +
      "A harness question with `question.fields` (radio/checkbox/free text, " +
      "possibly several questions) is answered with `answers` instead, keyed " +
      "by field id: `{selected:[value...]}` for single/multi choice (plus " +
      "`text` for the free-text \"Other\"), `{text}` for a text field, " +
      "`{value}` for boolean/number. `decision:\"deny\"` skips it.",
    {
      id: z.string().describe("Pending permission id from `permissions_list`."),
      decision: z
        .enum(["approve", "deny"])
        .optional()
        .describe(
          "approve → an allow option; deny → a reject option / cancel. Required unless `answers` is given.",
        ),
      answers: z
        .record(
          z.string(),
          z.object({
            selected: z.array(z.string()).optional(),
            text: z.string().optional(),
            value: z.union([z.boolean(), z.number()]).optional(),
          }),
        )
        .optional()
        .describe(
          "Answers to a multi-field question (`question.fields`), keyed by field id. Submits the question.",
        ),
      optionId: z
        .string()
        .optional()
        .describe("Explicit offered optionId — wins over `decision` mapping."),
      scope: z
        .enum(["once", "always"])
        .optional()
        .describe("For approve: prefer allow-always when the request offers it."),
      feedback: z
        .string()
        .optional()
        .describe(
          "Optional free text sent alongside the outcome (e.g. \"reject, but do X " +
            "instead\"). Adapters that support it (mastra-agent suspensions) fold it " +
            "into the tool's resume data.",
        ),
    },
    async input => {
      // WP6 scoping: a scoped child may only resolve permissions for sessions
      // in its own subtree. Report "not found" for anything out of scope (no
      // information leak about a sibling's pending requests).
      const pending = registry.listPendingPermissions().find(p => p.id === input.id)
      if (!pending || !isSessionInScope(pending.sessionId)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "not_found", message: `no pending permission "${input.id}"` }),
            },
          ],
          isError: true,
        }
      }
      if (!input.decision && !input.answers) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "invalid_input", message: "pass `decision` or `answers`" }),
            },
          ],
          isError: true,
        }
      }
      const result = await registry.respondPermission(input.id, {
        decision: input.decision ?? "approve",
        ...(input.answers ? { answers: input.answers } : {}),
        ...(input.optionId ? { optionId: input.optionId } : {}),
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.feedback ? { feedback: input.feedback } : {}),
      })
      if (!result.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                id: input.id,
                sessionId: result.permission.sessionId,
                decision: result.decision,
                ...(result.optionId ? { optionId: result.optionId } : {}),
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // ── Workflow tools (optional — only registered when workflowRunner is provided) ─
  // A workflow is an ordered list of STAGES,
  // each stage a group of steps that run in parallel with an explicit
  // barrier before the next stage starts.
  const { workflowRunner } = opts
  if (workflowRunner) {
    const workflowStepSchema = z.object({
      label: z.string(),
      harness: z.string().optional().describe("Harness slug to spawn a NEW session for this step."),
      adapter: z.string().optional().describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
      prompt: z.string().optional().describe("Prompt to send after spawning/reusing a session."),
      sessionRef: z
        .string()
        .optional()
        .describe(
          "Reuse the session spawned by an earlier step (any prior stage), by that step's `label`. " +
            "Ignored if `harness` is set. Lets a later-stage step act on an earlier stage's output " +
            "(e.g. a 'verify' step reusing a 'produce' step's session).",
        ),
      cacheable: z.boolean().optional().describe("Cache this step's output under the run's cacheKey (opt-in; for idempotent/pure steps only)."),
      sandbox: z
        .union([
          z
            .string()
            .min(1)
            .describe("Sandbox provider slug from `list_sandbox_providers` (e.g. 'local', 'e2b')."),
          z
            .object({ provider: z.string().min(1) })
            .passthrough()
            .describe("Inline AIP-36 SandboxSpec ({ provider, config?, env?, … })."),
        ])
        .optional()
        .describe(
          "Run this step's session inside a sandbox instead of on the host — " +
            "same semantics as `agent_start.sandbox`. Only meaningful with `harness`.",
        ),
      policy: z
        .discriminatedUnion("awaiting", [
          z.object({ awaiting: z.literal("auto-allow"), prompt: z.string() }),
          z.object({
            awaiting: z.literal("escalate"),
            webhookUrl: z.string().url().optional(),
            timeoutMs: z.number().int().positive().optional(),
          }),
          z.object({ awaiting: z.literal("fail") }),
        ])
        .optional()
        .describe("What to do when this step's session asks for input mid-stage."),
    })

    server.tool(
      "workflow_start",
      "Start a workflow — an ordered list of STAGES, each stage a group of steps " +
        "that spawn/reuse agent sessions and run CONCURRENTLY. An explicit barrier " +
        "gates entry into the next stage: stage N+1 does not start until every step " +
        "of stage N has finished (or failed). Returns a runId immediately; the " +
        "workflow executes in the background. Poll with `workflow_status`.",
      {
        workflowId: z.string().describe("Arbitrary label for this workflow type (e.g. 'review-then-fix')."),
        stages: z
          .array(
            z.object({
              label: z.string().optional().describe("Optional label for this stage."),
              steps: z.array(workflowStepSchema).min(1).describe("Steps in this stage — all run in parallel."),
            }),
          )
          .min(1)
          .max(20)
          .describe("Ordered list of stages. Each stage's steps run concurrently; stages run sequentially."),
        workspaceSlug: z.string().optional().describe("Workspace slug passed to each spawned session."),
        cwd: z.string().optional().describe("Working directory for spawned sessions."),
        notifyUrl: z.string().url().optional().describe("Webhook URL to call on run completion or escalation."),
        cacheKey: z.string().optional().describe("Enable journal caching for this run. On a re-invocation with the same cacheKey, cacheable steps whose inputs are unchanged replay their cached output instead of re-spawning."),
        appId: z.string().optional().describe("App provenance — the installed app this run belongs to. Omit to let the runner resolve it from the app registry when the workflow id is owned by exactly one installed app."),
        appRunId: z.string().optional().describe("The app_run this run belongs to, when started through an app."),
        item: z.string().optional().describe("Optional ledger item - stamped as `item` on every app-ledger event this run appends, scoping them to one sub-key inside each stage."),
        supervisorSessionId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Supervising session every spawned step session nests under " +
              "(`parentSessionId`). Descriptor-only lineage: it never relaxes a " +
              "depth/role guard. Omit for anonymous root step sessions.",
          ),
      },
      async input => {
        // `harness` is canonical; the runner still reads `adapter`, so the
        // ONE resolved slug is handed over under that key.
        let usedAdapterAlias = false
        const stages = input.stages.map(stage => ({
          ...stage,
          steps: stage.steps.map(({ harness, ...step }) => {
            if (step.adapter !== undefined) usedAdapterAlias = true
            const slug = harness ?? step.adapter
            return { ...step, ...(slug !== undefined ? { adapter: slug } : {}) }
          }),
        }))
        const run = await workflowRunner.start({ ...input, stages, ...(callerSessionId ? { callerSessionId } : {}) })
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              runId: run.runId,
              status: run.status,
              ...(usedAdapterAlias ? { warnings: [`workflow_start: ${ADAPTER_FIELD_DEPRECATION}`] } : {}),
            }),
          }],
        }
      },
    )

    server.tool(
      "workflow_run_file",
      "Load an AIP-15 WORKFLOW.md (+ optional entry.mjs) via the workflow-loader " +
        "and run it in the background through the same runner as `workflow_start`. " +
        "Poll with `workflow_status`.",
      {
        path: z.string().describe("Absolute or workspace-relative path to a WORKFLOW.md file."),
        input: z.record(z.string(), z.unknown()).optional().describe("Workflow invocation input — bound to `$input` in the compiled workflow."),
        appId: z.string().optional().describe("Owning app id (provenance); omit to infer"),
        cwd: z.string().optional().describe("Working directory for spawned sessions."),
        workspaceSlug: z.string().optional().describe("Workspace slug passed to each spawned session."),
        cacheKey: z.string().optional().describe("Enable journal caching for this run. Cacheable steps replay unchanged outputs on re-invocation with the same key."),
        supervisorSessionId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Supervising session every spawned step session nests under " +
              "(`parentSessionId`) - the parent of the reviewer/fixer children. " +
              "Descriptor-only lineage; omit for anonymous root step sessions.",
          ),
      },
      async input => {
        try {
          const run = await workflowRunner.startFromFile({ ...input, ...(callerSessionId ? { callerSessionId } : {}) })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  runId: run.runId,
                  status: run.status,
                  ...(run.error !== undefined ? { error: run.error } : {}),
                  ...(run.errorCode !== undefined ? { errorCode: run.errorCode } : {}),
                }),
              },
            ],
            // A rejected run (e.g. AIP-58 §3 `invalid-input`) is a
            // conforming terminal result, not a thrown exception — but it
            // must still read as a failure to the caller, never as `done`.
            ...(run.status === "failed" ? { isError: true } : {}),
          }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )

    server.tool(
      "workflow_status",
      "Poll the status of a background workflow run started with `workflow_start` or " +
        "`workflow_run_file`. Each stage reports its REAL steps (every step that " +
        "actually ran — tool/gate/agent, map/pipeline items as `<id>[<index>]`), with " +
        "status/startedAt/endedAt/error/sessionId/suspend (a running agent step whose " +
        "session is still booting carries `phase: \"spawning\"`), so later work can inspect " +
        "what an earlier step produced (e.g. via `agent_output` on that sessionId). " +
        "COMPACT BY DEFAULT (AIP-58 §9): omits each step's raw `output` and a gate " +
        "step's full `report` body — pass `full: true` for everything. A `done` run's " +
        "own final `output` (the workflow's declared result) is always included. " +
        "Stored outputs are bounded: a step/run output over the daemon's ceiling is kept as " +
        "`{truncated, bytes, preview, ref}` and `full: true` resolves it back to the full " +
        "value (or fetch it with `workflow_artifact_get` using the `ref` as the key).",
      {
        runId: z.string().describe("Run id returned by `workflow_start`."),
        full: z.boolean().optional().describe("Include step outputs and full gate-report bodies. Defaults to false (compact)."),
      },
      async input => {
        const run = workflowRunner.status(input.runId, input.full === true ? { resolveOutputs: true } : undefined)
        if (!run) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "run not found", runId: input.runId }) }],
          }
        }
        const payload = input.full === true ? run : compactWorkflowRunStatus(run)
        return { content: [{ type: "text", text: JSON.stringify(payload) }] }
      },
    )

    const MAX_EVENTS_PER_PAGE = 500

    server.tool(
      "run_events",
      "AIP-58 §5/§9 `run.events` — page a workflow run's append-only event log " +
        "(the one true status interface: run.created/started/suspended/resumed/" +
        "succeeded/failed/cancelled, step.started/succeeded/failed/skipped/suspended/" +
        "resumed). Pass `sinceSeq` (the last `seq` you've already seen) to resume " +
        `from where you left off; omit it for the full log so far. Capped at ${MAX_EVENTS_PER_PAGE} events per call — use the returned \`nextSinceSeq\` to page further.`,
      {
        runId: z.string().describe("Run id returned by `workflow_start`/`workflow_run_file`."),
        sinceSeq: z.number().int().nonnegative().optional().describe("Return only events with seq > sinceSeq."),
      },
      async input => {
        const events = workflowRunner.events(input.runId, input.sinceSeq)
        if (events === undefined) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "run not found", runId: input.runId }) }],
          }
        }
        const page = events.slice(0, MAX_EVENTS_PER_PAGE)
        const nextSinceSeq = page.length > 0 ? page[page.length - 1]!.seq : input.sinceSeq
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                events: page,
                ...(nextSinceSeq !== undefined ? { nextSinceSeq } : {}),
                ...(events.length > page.length ? { hasMore: true } : {}),
              }),
            },
          ],
        }
      },
    )

    server.tool(
      "workflow_artifact_get",
      "AIP-58 §4 — fetch a run artifact's file content back (see " +
        "`workflow_status`'s `artifacts[]`: {key, path, size}). Capped at " +
        `${MAX_READ_ARTIFACT_BYTES} bytes — a larger file still resolves ` +
        "(`truncated: true`) with its first bytes; read the full file directly " +
        "off `run.workspace + '/' + path` (`full: true` on `workflow_status`) " +
        "for everything.",
      {
        runId: z.string().describe("Run id from `workflow_start`/`workflow_run_file`."),
        key: z.string().describe("Artifact key, from `workflow_status`'s `artifacts[].key`."),
      },
      async input => {
        const result = await workflowRunner.readArtifact(input.runId, input.key)
        if (!result.ok) {
          return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true }
        }
        const isText = result.entry.contentType?.startsWith("text/") || result.entry.contentType === "application/json"
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                entry: result.entry,
                truncated: result.truncated,
                ...(isText
                  ? { text: result.content.toString("utf8") }
                  : { base64: result.content.toString("base64") }),
              }),
            },
          ],
        }
      },
    )

    server.tool(
      "workflow_publish",
      "AIP-58 §4/§9 `run.publish` — copy a SUCCEEDED run's recorded artifact " +
        "out of its own workspace to a shared destination. Refused unless the " +
        "run has already finished successfully (never implicit at run end — " +
        "publishing mid-run or after a failure/cancel would resurrect the " +
        "exact 'two runs overwrite each other's files' race this verb exists " +
        "to close). `to` defaults to the workflow's declared " +
        "`outputsFiles.<key>.path` (with `<runId>`/`<workflowId>`/`<isoDate>` " +
        "interpolated), resolved relative to the run's own cwd.",
      {
        runId: z.string().describe("Run id from `workflow_start`/`workflow_run_file`."),
        artifactKey: z.string().describe("Artifact key, from `workflow_status`'s `artifacts[].key`."),
        to: z.string().optional().describe("Override destination path. Omit to use the declared outputsFiles.<key>.path."),
      },
      async input => {
        const result = await workflowRunner.publish(input.runId, { artifactKey: input.artifactKey, to: input.to })
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          ...(result.ok ? {} : { isError: true }),
        }
      },
    )

    server.tool(
      "workflow_cancel",
      "Cancel a running workflow. No further step is dispatched after this — " +
        "not a later stage, and not a sibling still queued in the same stage " +
        "or `map`/`pipeline` fan-out. A step already in flight is aborted: an " +
        "agent step's session is killed, a tool step's child process is " +
        "killed. Every step that didn't finish is marked terminal — `cancelled` " +
        "if it was running, `skipped` if it never started — never left " +
        "`running`. A step that was interrupted mid-flight is NOT recorded as " +
        "succeeded, so `workflow_retry` re-executes it rather than replaying " +
        "a partial result from the journal.",
      {
        runId: z.string().describe("Run id to cancel."),
      },
      async input => {
        workflowRunner.cancel(input.runId)
        const run = workflowRunner.status(input.runId)
        return { content: [{ type: "text", text: JSON.stringify({ runId: input.runId, status: run?.status ?? "not_found" }) }] }
      },
    )

    server.tool(
      "workflow_retry",
      "AIP-58 §6 `run.retry` — given a `failed` or `cancelled` runId, starts a NEW " +
        "run (its own runId + AIP-58 §4 workspace, `retryOf` pointing at the " +
        "original) that replays every step the original run already completed " +
        "from its own journal — no re-spawn, no re-execution — and re-executes " +
        "only from the first step that never succeeded onward. Works even when " +
        "the original run never passed a `cacheKey`: every run journals its own " +
        "steps internally for exactly this purpose. Refused on a `done` " +
        "(succeeded) or still in-flight run — there's nothing to retry FROM. " +
        "The new workspace starts as a copy of the original run's `scratch/` and " +
        "`artifacts/`, so files the replayed steps wrote are there — and so is any " +
        "fix you made in the original workspace after the failure (fix a file, retry). " +
        "An `input` override re-resolves every step against it; a step whose " +
        "resolved input changes as a result naturally misses the journal and " +
        "re-executes (same as any other downstream step it feeds).",
      {
        runId: z.string().describe("A failed or cancelled run id to retry, from `workflow_start`/`workflow_run_file`/`workflow_status`."),
        input: z.record(z.string(), z.unknown()).optional().describe("Override the workflow's `$input` binding for the new run (startFromFile-originated runs only). Omit to reuse the original run's input verbatim."),
      },
      async input => {
        // `retry()` itself never throws for a documented refusal (a moved/
        // broken WORKFLOW.md source surfaces as `not_retryable`) — this
        // try/catch is defense in depth for anything else, mirroring
        // `workflow_run_file`'s own handler above.
        try {
          const result = await workflowRunner.retry(input.runId, input.input !== undefined ? { input: input.input } : undefined)
          if (!result.ok) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
              isError: true,
            }
          }
          return {
            content: [
              { type: "text", text: JSON.stringify({ runId: result.run.runId, status: result.run.status, retryOf: input.runId }) },
            ],
          }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "not_retryable", message: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )

    server.tool(
      "workflow_escalation_resolve",
        "Provide an external answer to a workflow step that escalated because a " +
        "session asked for human input (policy=escalate), OR resolve a " +
        "workflow run's parked human APPROVAL (`kind: \"approval\"` step): " +
        "pass `approvalId` (from `workflow_status`'s `awaitingApproval`) plus " +
        "`approved` + `who` (+ optional `note`) — the run resumes on the " +
        "approve/reject branch and the decision is ledgered. OR resume a run " +
        "parked at a `kind: \"suspend\"` step: pass `payload` (from " +
        "`workflow_status`'s `awaitingSuspend`).",
      {
        runId: z.string().describe("Run id."),
        stageIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Stage index containing the escalated step (0-based). Legacy escalate form."),
        stepIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Step index within the stage to resolve (0-based). Legacy escalate form."),
        response: z
          .string()
          .optional()
          .describe("The answer to inject into the awaiting session. Legacy escalate form."),
        approvalId: z
          .string()
          .optional()
          .describe("Parked approval id from `workflow_status`'s `awaitingApproval.approvalId`. Presence selects the approval form."),
        approved: z
          .boolean()
          .optional()
          .describe("Approval form: true → the step's onApprove branch; false → onReject."),
        who: z
          .string()
          .optional()
          .describe("Approval form: who decided (recorded on the run + app ledger). Defaults to \"human\"."),
        note: z.string().optional().describe("Approval form: optional free-text note recorded with the decision."),
        // Optional: the approval and escalate forms carry no payload. A
        // required `z.any()` made the SDK reject them with "-32602 ...
        // expected nonoptional at payload" before this handler ran.
        payload: z
          .any()
          .optional()
          .describe("Suspend form: resume payload supplied to the parked `kind: \"suspend\"` step. Presence (not undefined) selects the suspend form; omit it for the approval and escalate forms."),
      },
      async input => {
        const approvalForm =
          input.approvalId !== undefined ||
          input.approved !== undefined ||
          input.note !== undefined
        const suspendForm = input.payload !== undefined
        if (suspendForm && !approvalForm) {
          const result = workflowRunner.resumeSuspend(input.runId, {
            payload: input.payload,
          })
          if (!result.ok) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
              isError: true,
            }
          }
          const run = workflowRunner.status(input.runId)
          return {
            content: [
              { type: "text", text: JSON.stringify({ ok: true, runId: input.runId, status: run?.status }) },
            ],
          }
        }
        if (approvalForm) {
          if (input.approved === undefined) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: "missing_approved",
                    message: "the approval form requires boolean `approved`",
                  }),
                },
              ],
              isError: true,
            }
          }
          const result = workflowRunner.resolveApproval(input.runId, {
            ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
            approved: input.approved,
            who: input.who ?? "human",
            ...(input.note !== undefined ? { note: input.note } : {}),
          })
          if (!result.ok) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
              isError: true,
            }
          }
          const run = workflowRunner.status(input.runId)
          return {
            content: [
              { type: "text", text: JSON.stringify({ ok: true, runId: input.runId, status: run?.status }) },
            ],
          }
        }
        if (input.stageIndex === undefined || input.stepIndex === undefined || input.response === undefined) {
          // A run parked at a `kind: "suspend"` step can only resume with a
          // payload: say so instead of listing the escalate form's fields.
          if (workflowRunner.status(input.runId)?.awaitingSuspend !== undefined) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: "missing_payload",
                    message:
                      "this run is parked at a `kind: \"suspend\"` step: resume it with `payload` (from `workflow_status`'s `awaitingSuspend`); pass `payload: null` to resume with no data",
                  }),
                },
              ],
              isError: true,
            }
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "missing_fields",
                  message:
                    "escalate form requires `stageIndex` + `stepIndex` + `response`; approval form requires `approved` (+ `approvalId`); suspend form requires `payload`",
                }),
              },
            ],
            isError: true,
          }
        }
        workflowRunner.resolve(input.runId, input.stageIndex, input.stepIndex, input.response)
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }
      },
    )

    server.tool(
      "run_request_input",
      "AIP-58 §9 `run.requestInput` — called by an agent-backed workflow " +
        "step's OWN session, mid-turn, to explicitly signal that it needs " +
        "input it doesn't have. This is one of only two signals (the other " +
        "is a protocol-level awaiting-input event) that suspends the step " +
        "as `input-required`; the turn simply ending, or its final message " +
        "merely reading like a question, does NOT suspend it (AIP-58 §3 " +
        "Outcome rule — a heuristic read of the turn's text may only " +
        "annotate a `hint`, never suspend). Does NOT end the turn — call " +
        "it, then finish your reply normally. Only callable from inside a " +
        "session a currently-running workflow step spawned; called from " +
        "anywhere else, this is a tool error with no side effect. Resumed " +
        "with `workflow_escalation_resolve { runId, payload }` once " +
        "`workflow_status` shows the run `awaiting-input`.",
      {
        prompt: z.string().min(1).describe("What input is needed, in a form the resuming caller can act on."),
        schema: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("JSON Schema the eventual run.resume payload must validate against before the run transitions out of suspended."),
        stepId: z.string().optional().describe("Informational only — the step is resolved from the calling session itself, never from this field."),
      },
      async input => {
        if (!workflowRunner) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "workflow_runner_unavailable" }) }],
            isError: true,
          }
        }
        if (!callerSessionId) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "no_caller_session",
                  message: "run_request_input must be called from inside a session a workflow step spawned",
                }),
              },
            ],
            isError: true,
          }
        }
        if (input.schema !== undefined && !isCompilableJsonSchema(input.schema)) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ error: "invalid_schema", message: "schema must be a valid JSON Schema object" }) },
            ],
            isError: true,
          }
        }
        const result = workflowRunner.recordInputRequest(callerSessionId, {
          prompt: input.prompt,
          ...(input.schema !== undefined ? { schema: input.schema } : {}),
        })
        if (!result.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: result.error }) }],
            isError: true,
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, runId: result.runId, stepId: result.stepId }) }],
        }
      },
    )

    const workflowListSchema = z.object({ ...pageParamsShape })
    type WorkflowListInput = z.infer<typeof workflowListSchema>

    registerBuiltinTool<WorkflowListInput, WorkflowRun[]>(server, {
      id: "workflow_list",
      description: "List workflow runs (running, done, failed, cancelled) — active runs plus the " +
        "newest finished ones (older history is reachable by runId through `workflow_status`). " +
        "COMPACT BY DEFAULT: each entry is a slim projection (runId/" +
        "workflowId/status/startedAt/endedAt/error/awaitingApproval) — the " +
        "full per-stage step detail is behind `full: true` / `compact: false`.",
      inputSchema: workflowListSchema,
      handler: async () => workflowRunner.list(),
      transformers: [
        catchErrors(),
        legacyListEnvelope(rows => rows),
        paginated({ project: compactWorkflowRun, keyOf: r => r.runId, maxLimit: 200 }),
      ],
    })
  }

  // ── Supervisor tools ─────────────────────────────────────────────────────────
  // policy_attach / policy_status / policy_list / policy_cancel are
  // registered UNCONDITIONALLY because they appear in DEFAULT_ORCHESTRATOR_TOOLS
  // and therefore in every scoped subset. A tool declared in the subset but not
  // registered on the server causes the MCP handshake to hang indefinitely
  // (empirically verified). When no supervisor is wired the handlers return a
  // structured error instead of a live result — clean fail, no hang.
  const { supervisor } = opts

  // Base shape of a completion policy (shared by policy_attach and, via
  // z.lazy, the recursive `next` DAG chain — WP6).
  {
    const policyShapeBase = {
      sessionId: z
        .string()
        .optional()
        .describe(
          "Session id to watch (single-session form). Provide this OR " +
            "`sessionIds`. Equivalent to `sessionIds: [sessionId]`.",
        ),
      sessionIds: jsonTolerant(
        z.array(z.string()).min(1),
      )
        .optional()
        .describe(
          "Fan-in group: the gate runs once, only after EVERY listed session " +
            "has finished its turn (turn-end or exit). Supersedes `sessionId`.",
        ),
      gate: jsonTolerant(gateInputSchema)
        .optional()
        .describe(
          "Gate: shell (exit 0 = pass) or judge-agent (WP7 — `{ judge: { adapter, prompt } }`). " +
            "Absent → always passes immediately after turn-end.",
        ),
      then: z
        .enum(["emit", "commit"])
        .describe(
          "Action on a GREEN gate. 'emit' → emits policy:passed. 'commit' → " +
            "stages the explicit `commit.paths` and commits on the host " +
            "(requires `commit`; git must be allowlisted).",
        ),
      commit: jsonTolerant(
        z.object({
          paths: z
            .array(z.string().min(1))
            .min(1)
            .describe(
              "Explicit literal paths to stage (workspace-relative). Staged " +
                "via `git add -- <paths>` — never `-A`, never a glob.",
            ),
          message: z.string().min(1).describe("Commit message (passed as argv, no shell)."),
          requireHumanAck: z
            .boolean()
            .optional()
            .describe(
              "Default TRUE. When true, the green gate parks in awaiting-ack " +
                "and emits policy:commit-ready; the commit runs only on " +
                "policy_ack(approve:true). When false, commits directly. " +
                "Never pushes, never --force.",
            ),
        }),
      )
        .optional()
        .describe("Required when then === 'commit' (WP5)."),
      onFail: jsonTolerant(
        z.object({
          nudge: z
            .string()
            .optional()
            .describe(
              "Message sent to the session when the gate fails. " +
                "Use {code} as a placeholder for the exit code. " +
                "Default: built-in message in French.",
            ),
          maxRetries: z
            .number()
            .int()
            .min(1)
            .max(10)
            .optional()
            .describe(
              "Maximum consecutive gate failures before blocking. Default: 2.",
            ),
        }),
      )
        .optional()
        .describe(
          "What to do when the gate fails (WP2). Absent → immediately blocked. " +
            "Present → re-prompt the session up to maxRetries times then block. " +
            "The session must still be running to receive a nudge.",
        ),
    }

    // WP6: a policy may declare `next` — a full (recursive) completion policy
    // attached automatically when this policy reaches `done`. Chains over
    // already-running sessions named in the child's own spec.
    const policyInputSchema: z.ZodTypeAny = z.lazy(() =>
      z.object({
        ...policyShapeBase,
        next: jsonTolerant(policyInputSchema).optional(),
      }),
    )
    const nextField = {
      next: jsonTolerant(policyInputSchema)
        .optional()
        .describe(
          "DAG chaining (WP6): a full completion policy (recursive) attached " +
            "automatically when THIS policy reaches done. It watches the " +
            "session(s) named in its own spec. Chains policies over existing " +
            "sessions — does not spawn new sessions.",
        ),
    }

    server.tool(
      "policy_attach",
      "Attach a completion policy to a running session (or a fan-in group). When " +
        "the watched session emits turn-end — or, for a group, once EVERY member " +
        "has finished its turn — an optional shell gate runs (exit 0 = pass). The " +
        "result is emitted as `policy:passed` or `policy:failed` on the event bus " +
        "(readable via session_events_poll). A policy may declare `next` to chain another " +
        "policy when it completes (WP6 DAG). Returns the policyId immediately.",
      {
        ...policyShapeBase,
        ...nextField,
      },
      async input => {
        if (!supervisor) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "supervisor not available" }) }] }
        }
        if (!input.sessionId && !(input.sessionIds && input.sessionIds.length > 0)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "policy_attach requires sessionId or a non-empty sessionIds" }),
              },
            ],
          }
        }
        if (input.then === "commit" && !input.commit) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: 'then:"commit" requires a commit spec' }),
              },
            ],
          }
        }
        // WP6 scoping: a child orchestrator may only attach policies on
        // sessions within its own subtree, and may not request a commit
        // action (host commits are an operator/human gesture).
        if (callerScope) {
          if (input.then === "commit") {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: 'then:"commit" is not permitted from a child orchestrator scope; use then:"emit" and let the operator or human ack the commit',
                  }),
                },
              ],
            }
          }
          if (!callerScope.ownerSessionId) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ error: "scope is not yet bound to a session; cannot attach policy" }),
                },
              ],
            }
          }
          const targetIds =
            input.sessionIds && input.sessionIds.length > 0
              ? input.sessionIds
              : input.sessionId
                ? [input.sessionId]
                : []
          // includeArchived: true — see isPolicyInSubtree's comment above.
          const subtree = collectSubtree(
            callerScope.ownerSessionId,
            registry.list({ includeArchived: true }),
          )
          const outside = targetIds.filter(id => !subtree.has(id))
          if (outside.length > 0) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    error: `policy_attach denied: sessions not in caller subtree: ${outside.join(", ")}`,
                    forbidden: outside,
                  }),
                },
              ],
            }
          }
        }
        try {
          const state = supervisor.attach({
            sessionId: input.sessionId,
            sessionIds: input.sessionIds,
            gate: input.gate,
            then: input.then,
            commit: input.commit,
            onFail: input.onFail,
            next: input.next as AttachPolicyInput["next"],
          })
          const warnings = judgeGateAdapterWarnings(input, "policy_attach")
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                policyId: state.policyId,
                status: state.status,
                ...(warnings.length > 0 ? { warnings } : {}),
              }),
            }],
          }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
          }
        }
      },
    )

    server.tool(
      "policy_status",
      "Get the current status of a completion policy attached with `policy_attach`. " +
        "Includes `awaitingQuestions` for any watched session currently blocked on " +
        "input, so a caller can distinguish \"still legitimately running\" from " +
        "\"stuck, needs a human/orchestrator answer\" without a separate call.",
      {
        policyId: z.string().describe("Policy id returned by `policy_attach`."),
      },
      async input => {
        if (!supervisor) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "supervisor not available" }) }] }
        }
        const state = supervisor.getStatus(input.policyId)
        if (!state) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "policy not found", policyId: input.policyId }) }],
          }
        }
        // WP6 scoping: only reveal policies whose watched sessions are all
        // within the caller's subtree. Return "not found" for out-of-scope
        // policies (no information leak about existence).
        if (callerScope) {
          if (!callerScope.ownerSessionId || !isPolicyInSubtree(state, callerScope.ownerSessionId)) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: "policy not found", policyId: input.policyId }) }],
            }
          }
        }
        // Read-only enrichment: cross-reference the watched sessions' live
        // awaitingQuestion (set by sessions.ts, structured or heuristic) —
        // does not touch the policy state machine itself.
        const awaitingQuestions = state.sessionIds
          .map(id => ({ sessionId: id, desc: registry.get(id) }))
          .filter((s): s is { sessionId: string; desc: NonNullable<ReturnType<typeof registry.get>> } => !!s.desc?.awaitingInput)
          .map(s => ({ sessionId: s.sessionId, question: s.desc.awaitingQuestion }))
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                awaitingQuestions.length > 0 ? { ...state, awaitingQuestions } : state,
                null,
                2,
              ),
            },
          ],
        }
      },
    )

    server.tool(
      "policy_cancel",
      "Cancel a watching or gating completion policy. No-op on done/blocked policies.",
      {
        policyId: z.string().describe("Policy id to cancel."),
      },
      async input => {
        if (!supervisor) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "supervisor not available" }) }] }
        }
        // WP6 scoping: a child may only cancel policies on its own subtree.
        if (callerScope) {
          const state = supervisor.getStatus(input.policyId)
          if (!state || !callerScope.ownerSessionId || !isPolicyInSubtree(state, callerScope.ownerSessionId)) {
            return {
              content: [{ type: "text", text: JSON.stringify({ error: "policy_cancel denied: policy not found or outside caller subtree", policyId: input.policyId }) }],
            }
          }
        }
        supervisor.cancel(input.policyId)
        const state = supervisor.getStatus(input.policyId)
        return {
          content: [{ type: "text", text: JSON.stringify({ policyId: input.policyId, status: state?.status ?? "not_found" }) }],
        }
      },
    )

    // policy_ack is intentionally absent from DEFAULT_ORCHESTRATOR_TOOLS (host
    // commits are an operator gesture, not a child-orchestrator one — WP6).
    // Register it only when a supervisor is present, consistent with the
    // declared ≡ registered invariant.
    if (supervisor) {
    server.tool(
      "policy_ack",
      "Acknowledge a `then:\"commit\"` policy parked in `awaiting-ack` (WP5). " +
        "`approve:true` runs the prepared host commit (git add <paths> + git " +
        "commit; never -A/push/--force) → emits policy:committed (+sha) → done. " +
        "`approve:false` cancels it (no commit). No-op on any other state.",
      {
        policyId: z.string().describe("Policy id returned by `policy_attach`."),
        approve: z
          .boolean()
          .describe("true → run the commit; false → cancel without committing."),
      },
      async input => {
        const state = await supervisor.ack(input.policyId, input.approve)
        if (!state) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "policy not found", policyId: input.policyId }) }],
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  policyId: state.policyId,
                  status: state.status,
                  ...(state.commitSha ? { sha: state.commitSha } : {}),
                  ...(state.error ? { error: state.error } : {}),
                },
                null,
                2,
              ),
            },
          ],
        }
      },
    )
    } // end if (supervisor) for policy_ack

    const policyListSchema = z.object({
      sessionId: z
        .string()
        .optional()
        .describe(
          "Only list policies watching this session — matches its single " +
            "`sessionId` or any member of its fan-in `sessionIds` group. " +
            "Omit to list everything in scope.",
        ),
      ...pageParamsShape,
    })
    type PolicyListInput = z.infer<typeof policyListSchema>

    registerBuiltinTool<PolicyListInput, PolicyRunState[]>(server, {
      id: "policy_list",
      description: "List completion policies (watching, gating, done, blocked, cancelled). " +
        "Pass `sessionId` to answer the reverse question — which policies are " +
        "attached to this session — instead of scanning the whole list. " +
        "COMPACT BY DEFAULT: each entry is a slim projection (policyId/" +
        "sessionId/sessionIds/pending/status/retries/startedAt/endedAt/" +
        "commitSha/nextPolicyId/error) — gate stdout/stderr, judge verdicts, " +
        "and the full commitPlan are behind `full: true` / `compact: false`.",
      inputSchema: policyListSchema,
      handler: async (input) => {
        if (!supervisor) {
          // With no supervisor wired the tool answers a structured error
          // instead of a live result (see the registration note above);
          // `catchErrors()` renders the throw as the canonical error result.
          throw new Error("supervisor not available")
        }
        let policies = supervisor.list()
        // WP6 scoping: a child orchestrator only sees policies whose watched
        // sessions are all within its own subtree. An unbound scope (no
        // ownerSessionId yet) sees nothing — safe default.
        if (callerScope) {
          if (!callerScope.ownerSessionId) {
            policies = []
          } else {
            const ownerId = callerScope.ownerSessionId
            policies = policies.filter(p => isPolicyInSubtree(p, ownerId))
          }
        }
        // Narrowing only, and applied AFTER the subtree scoping above — the
        // filter never widens what a scoped caller can see.
        if (input.sessionId !== undefined) {
          const wanted = input.sessionId
          policies = policies.filter(p => policyWatchesSession(p, wanted))
        }
        return policies
      },
      transformers: [
        catchErrors(),
        legacyListEnvelope(rows => rows),
        paginated({ project: compactPolicyRunState, keyOf: p => p.policyId, maxLimit: 200 }),
      ],
    })
  }

  // ── Task ledger tools (task_create / task_list / task_claim / task_update) ─
  // Registered UNCONDITIONALLY — the four names are in
  // DEFAULT_ORCHESTRATOR_TOOLS, so like the policy tools above they must
  // exist on every scoped subset or the MCP handshake hangs; without a
  // ledger they answer a structured error. `server` is already
  // subset-wrapped here, so the scope's allowlist applies; the caller's
  // scope identity drives ACL + the default board inside task-tools.ts.
  const operatorDelegates = opts.operatorDelegates ?? []
  registerTaskTools(server, {
    ...(opts.taskLedger ? { ledger: opts.taskLedger } : {}),
    ...(callerScope ? { callerScope } : {}),
    ...(callerSessionId ? { callerSessionId } : {}),
    ...(callerSessionId || callerScope
      ? {
          isOperatorDelegate: (sessionId: string) =>
            matchesSessionGrant(
              operatorDelegates,
              sessionId,
              id => registry.get(id)?.operatorLabel,
              id => registry.get(id)?.parentSessionId,
            ),
          // A session spawned (at any depth) by an operator delegate may
          // write the operator's ws board, nothing wider.
          isDelegateDescendant: (sessionId: string) => {
            const seen = new Set<string>([sessionId])
            let cur = registry.get(sessionId)?.parentSessionId
            while (cur && !seen.has(cur)) {
              seen.add(cur)
              if (
                matchesSessionGrant(
                  operatorDelegates,
                  cur,
                  id => registry.get(id)?.operatorLabel,
                  id => registry.get(id)?.parentSessionId,
                )
              ) {
                return true
              }
              cur = registry.get(cur)?.parentSessionId
            }
            return false
          },
        }
      : {}),
  })

  // ── activities_list (optional — only when an activity projector is wired) ─
  //
  // The unified Activity read-model (activity-projection.ts / activities.ts):
  // one flat list of `active` vs `pending` (vs terminal) records across
  // completion policies, in-flight turns, routine/workflow steps, and opened
  // PRs. Recomputed from the owners on every call — a projection, never a
  // registry. Mirrors `GET /activities` (same projector, same filter, same
  // shape).
  const { activityProjector } = opts
  if (activityProjector) {
    const activitiesListSchema = z.object({
      sessionId: z
        .string()
        .optional()
        .describe(
          "Only activities on this session — matches a record's `sessionId` " +
            "or any member of its fan-in `sessionIds`. Omit for all sessions.",
        ),
      state: z
        .enum(ACTIVITY_STATES)
        .optional()
        .describe("Filter to one state. A terminal state implies `includeTerminal`."),
      kind: z.enum(ACTIVITY_KINDS).optional().describe("Filter to one activity kind."),
      source: z
        .enum(ACTIVITY_SOURCES)
        .optional()
        .describe("Filter to one owning subsystem."),
      includeTerminal: z
        .boolean()
        .optional()
        .describe("Include done/failed/cancelled records. Default false."),
      ...pageParamsShape,
    })
    type ActivitiesListInput = z.infer<typeof activitiesListSchema>

    registerBuiltinTool<ActivitiesListInput, ActivityRecord[]>(server, {
      id: "activities_list",
      description: "List activities — the unified read-model of what is ACTIVE (the daemon " +
        "is consuming compute now) vs PENDING (blocked on an external signal: " +
        "another session's turn, a human ack, a forge, a cap slot) across " +
        "completion policies, session turns, routine/workflow steps, and " +
        "opened PRs. Each pending record carries `waitingOn` naming the " +
        "blocker. Default non-terminal; pass `includeTerminal` (or a terminal " +
        "`state` filter) for done/failed/cancelled records. Subscribe to " +
        "`activity:changed` via `session_events_poll` for live transitions. " +
        "COMPACT BY DEFAULT: each record is a slim projection (id/kind/" +
        "sessionId/sourceRef/source/title/state/waitingOn/startedAt/endedAt/" +
        "staleSince/taskId) — the `error` detail is behind `full: true` / " +
        "`compact: false`.",
      inputSchema: activitiesListSchema,
      handler: async (input) => {
        const filter: ActivityListFilter = {
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(input.state !== undefined ? { state: input.state } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.includeTerminal !== undefined
            ? { includeTerminal: input.includeTerminal }
            : {}),
        }
        return activityProjector.list(filter)
      },
      transformers: [
        catchErrors(),
        legacyListEnvelope<ActivityRecord>(
          rows => ({ activities: rows, counts: activityCounts(rows) }),
          2,
        ),
        paginated({ project: compactActivityRecord, keyOf: a => a.id, maxLimit: 200 }),
      ],
    })
  }

  // ── session_monitor ──────────────────────────────────────────────
  server.tool(
    "session_monitor",
    "Multiplexed long-poll: block until ANY of the listed sessions fires a " +
      "lifecycle event. Returns immediately when a session is already in the " +
      "target state. Eliminates polling in multi-session fan-in orchestration — " +
      "one call replaces N concurrent waitForTurnEnd calls. " +
      "If you have shell access, prefer `agentproto sessions wait <id> " +
      "[--until <event>]` instead of polling this tool in a loop — it's a " +
      "scriptable blocking wait with no 49s cap. (No shell? Keep using this tool.)",
    {
      // Accept the natural shapes an agent already has on hand: a single id
      // (the `id` agent_start returns, or `sessionId` from the drive tools),
      // or the fan-in array. `sessionIds` additionally tolerates a bare
      // string (not just an array) so a one-session monitor doesn't force
      // array-wrapping. All three coalesce into the watched-id list below.
      sessionIds: jsonTolerant(z.union([z.string(), z.array(z.string())]))
        .optional()
        .describe(
          "Session ids (or names) to watch — an array for fan-in, or a single " +
            "id. Returns on the first hit. Provide this OR `sessionId`/`id`.",
        ),
      ...sessionRefSchema(z),
      id: z
        .string()
        .optional()
        .describe("Alias for `sessionId` — the `id` returned by agent_start."),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(49_000)
        .optional()
        .describe("Max wait in ms. Default 25 000. Stays under MCP request timeout."),
      event: z
        .enum(["turn-end", "awaiting-input", "exited", "any"])
        .optional()
        .describe(
          "Event type to wait for. Default 'any'. 'turn-end' also matches " +
            "'awaiting-input' (both signal end-of-turn).",
        ),
      since: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Event-ring cursor (from a prior session_events_poll nextCursor). When set, an already-emitted matching event for a watched session is returned immediately — race-free — before long-polling."
        ),
    },
    async input => {
      const timeout = input.timeoutMs ?? 25_000
      const targetEvent = input.event ?? "any"

      // Coalesce the accepted arg shapes into the watched-id list.
      const fromSessionIds =
        input.sessionIds === undefined
          ? []
          : Array.isArray(input.sessionIds)
            ? input.sessionIds
            : [input.sessionIds]
      const singular = input.sessionId ?? input.idOrName ?? input.slug ?? input.id
      const sessionIds = [...fromSessionIds, ...(singular ? [singular] : [])]
      if (sessionIds.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error:
                  "session_monitor: no sessions to watch — pass `sessionIds` (array or single id) or `sessionId`/`id`.",
              }),
            },
          ],
          isError: true,
        }
      }
      if (sessionIds.length > 20) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session_monitor: too many sessions (${sessionIds.length}); max 20 per call.`,
              }),
            },
          ],
          isError: true,
        }
      }

      const result = await monitorSessionWait({
        registry,
        sessionEvents,
        eventRing,
        sessionIds,
        event: targetEvent,
        timeoutMs: timeout,
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(callerScope ? { callerScope } : {}),
      })

      // The MCP tool's contract: a ring-replay hit echoes back the cursor
      // (so callers can chain); the state/bus hit returns the event shape.
      // monitorSessionWait returns the same fields — forward verbatim,
      // including the `question` field (harness-parity) when present.
      const payload: SessionMonitorResult = { ...result }
      if (result.source === "ring" && input.since !== undefined) {
        payload.since = input.since
      }
      // A timeout is exactly the moment a polling loop is grinding away —
      // nudge shell-capable callers toward the uncapped CLI wait right when
      // it'd help. Bash-less MCP clients just ignore the extra field.
      if (result.timedOut) {
        payload.hint =
          "If you have shell access, prefer `agentproto sessions wait <id> " +
          "[--until <event>]` instead of polling this tool in a loop — it's " +
          "a scriptable blocking wait with no 49s cap."
      }
      // Fail loud on a silent no-op turn — same precedent as
      // sessions-registry-agent-host.ts's `waitTurnEnd` (used by the
      // workflow runner against the same bus event): a caller treating a
      // bare "turn-end: success" as real progress is exactly the gap that
      // let a bad auth/model config go unnoticed. `isError: true` so an
      // agent reading the tool result sees a real failure, not a green
      // check with a field it may not think to inspect.
      if (result.empty === true) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...payload,
                error:
                  `session ${result.sessionId} produced an empty turn — no assistant output or ` +
                  `tool call (commonly an auth failure or an invalid model id)`,
              }),
            },
          ],
          isError: true,
        }
      }
      if (result.reason === "error") {
        // `result.error` (when present) is the adapter's own captured
        // message — fold it into the diagnostic text instead of letting
        // the generic message below clobber it under the same JSON key.
        const detail = result.error ? `: ${result.error}` : " (commonly an auth failure)"
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...payload,
                error:
                  `session ${result.sessionId} ended its turn with reason 'error' — the ` +
                  `adapter reported a failed turn${detail}`,
              }),
            },
          ],
          isError: true,
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      }
    },
  )

  // ── inbound_watcher_start ────────────────────────────────────────
  if (inboundWatcher) {
    server.tool(
      "inbound_watcher_start",
      "Start a background poller that watches an agentpush source for new inbound " +
        "messages and spawns one agent per contact_ref. The agent receives the " +
        "inbound events inline via the prompt template. Returns a watcherId you " +
        "can pass to inbound_watcher_stop or inbound_watcher_list.",
      {
        alias: z
          .string()
          .min(1)
          .describe(
            "Imported MCP alias for the agentpush server (e.g. 'agentpush'). " +
              "Import it first with mcp_import.",
          ),
        source: z
          .string()
          .min(1)
          .describe(
            "Contact ref / channel to poll — forwarded as `source` to poll_inbound " +
              "(e.g. a phone number '+33612345678' or a webhook channel name).",
          ),
        harness: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Harness slug to spawn when new messages arrive (e.g. 'claude-code'). " +
              "Required unless the deprecated `adapter` is given.",
          ),
        adapter: z
          .string()
          .min(1)
          .optional()
          .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
        promptTemplate: z
          .string()
          .min(1)
          .describe(
            "Prompt sent to the spawned agent. Placeholders: " +
              "{{source}} (watched source), {{contact_ref}} (sender), " +
              "{{messages_json}} (JSON array of new events), {{count}} (message count).",
          ),
        pollIntervalMs: z
          .number()
          .int()
          .min(1_000)
          .max(60_000)
          .optional()
          .describe("Poll interval in ms. Default 5 000."),
        cwd: z
          .string()
          .optional()
          .describe(
            "Working directory for spawned agents. Defaults to the daemon's cwd.",
          ),
        label: z
          .string()
          .optional()
          .describe("Optional label suffix on spawned session names."),
        mcpServersForChild: jsonTolerant(
          z.array(
            z.object({
              name: z.string(),
              transport: z.enum(["stdio", "http", "sse"]),
              ref: z.string().optional(),
            }),
          ),
        )
          .optional()
          .describe(
            "MCP servers to mount in each spawned agent. Pass the agentpush entry " +
              "here (e.g. [{name:'agentpush',transport:'http',ref:'http://localhost:8080/mcp'}]) " +
              "so the agent can call dispatch_request to reply.",
          ),
        mode: z
          .enum(["spawn", "route", "route-or-spawn"])
          .optional()
          .describe(
            "Routing mode for new inbound messages. \"spawn\" (default) always " +
              "spawns a fresh agent. \"route\" delivers into an already-bound " +
              "session (resurrecting it if dead) and skips unbound contacts. " +
              "\"route-or-spawn\" routes bound contacts and spawns unbound ones.",
          ),
      },
      async input => {
        const { harness, adapter, ...rest } = input
        const slug = harness ?? adapter
        if (!slug) {
          return {
            content: [{ type: "text", text: "inbound_watcher_start: `harness` is required." }],
            isError: true,
          }
        }
        const desc = inboundWatcher.start({ ...rest, adapter: slug })
        return {
          content: [{
            type: "text",
            text: JSON.stringify(adapter !== undefined
              ? { ...desc, warnings: [`inbound_watcher_start: ${ADAPTER_FIELD_DEPRECATION}`] }
              : desc),
          }],
        }
      },
    )

    server.tool(
      "inbound_watcher_stop",
      "Stop a running inbound watcher. The watcher's cursor position is preserved " +
        "in memory (and flushed to disk on daemon shutdown) so a new watcher " +
        "started later can pick up where it left off.",
      {
        watcherId: z
          .string()
          .min(1)
          .describe("Watcher id returned by inbound_watcher_start."),
      },
      async input => {
        const ok = inboundWatcher.stop(input.watcherId)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                ok
                  ? { ok: true, watcherId: input.watcherId, status: "stopped" }
                  : {
                      ok: false,
                      error: `watcher "${input.watcherId}" not found`,
                    },
                null,
                2,
              ),
            },
          ],
          ...(ok ? {} : { isError: true }),
        }
      },
    )

    // Migrated onto the AIP contract layer (defineTool + implementTool +
    // toMcpTool) so pagination/compact/fields are applied by the
    // `paginated()` transformer instead of hand-rolled in the handler.
    const watcherListSchema = z.object({})
    type WatcherListInput = z.infer<typeof watcherListSchema>
    const projectWatcherCompact = (w: WatcherDescriptor) => ({
      watcherId: w.watcherId,
      alias: w.alias,
      source: w.source,
      adapter: w.adapter,
      status: w.status,
      spawned: w.spawned,
    })
    registerBuiltinTool<WatcherListInput, WatcherDescriptor[]>(server, {
      id: "inbound_watcher_list",
      description: "List all inbound watchers (running and stopped) with their cursor position, " +
          "last poll time, last fire time, and total spawned session count. " +
          "COMPACT BY DEFAULT: each entry is a slim projection (watcherId/alias/" +
          "source/adapter/status/spawned); pass `full: true` (or `compact: false`) " +
          "for the complete watcher descriptor including cursor/lastPollAt/lastFireAt.",
      inputSchema: watcherListSchema,
      handler: async () => inboundWatcher.list(),
      transformers: [
        catchErrors(),
        paginated({
          project: projectWatcherCompact,
          keyOf: w => w.watcherId,
          maxLimit: 200,
          itemKey: "watchers",
        }),
      ],
    })
  }

  // ── transmit_message ────────────────────────────────────────────
  // Only registered when BOTH mcpProxy and bindingStore are wired (mirrors
  // the inboundWatcher guard above).
  if (mcpProxy && bindingStore) {
    const outboundProviderSchema = z.enum([
      "agentpush",
      "telegram",
      "whatsapp",
      "slack",
      "generic",
      "native",
    ] as [OutboundProvider, ...OutboundProvider[]])

    server.tool(
      "transmit_message",
      "Send a message out through a provider-specific outbound channel and, " +
        "by default, bind the contact to a session so future inbound replies " +
        "from them route into it (mode \"route-or-spawn\") instead of spawning " +
        "a fresh agent.",
      {
        provider: outboundProviderSchema
          .optional()
          .describe('Outbound provider; default "agentpush".'),
        alias: z
          .string()
          .optional()
          .describe(
            "Imported MCP alias (agentpush) or bot token alias (telegram). " +
              'Required for agentpush; defaults to "default" for telegram.',
          ),
        source: z
          .string()
          .min(1)
          .describe("Channel/phone the message is sent from — same `source` shape as poll_inbound."),
        contact_ref: z
          .string()
          .min(1)
          .describe("Recipient contact_ref (agentpush sender id) or chat id (telegram)."),
        text: z
          .string()
          .optional()
          .describe("Message text to send. Required unless attachments are provided."),
        attachments: z
          .array(
            z.object({
              type: z.enum(["photo", "document", "video", "audio"]),
              path: z.string().min(1).describe("Absolute or relative path to the local file."),
              caption: z.string().optional().describe("Caption for this attachment."),
            }),
          )
          .optional()
          .describe("Local file attachments to send as media."),
        sessionId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Session to bind as the reply target for this contact. Required when " +
              "`bind` is true (the default); optional for a fire-and-forget send " +
              "with `bind: false`.",
          ),
        bind: z
          .boolean()
          .optional()
          .describe(
            "Upsert a contactRef→sessionId binding (mode \"route-or-spawn\") after a " +
              "successful send. Default true.",
          ),
      },
      async input => {
        const provider = (input.provider ?? "agentpush") as OutboundProvider

        if (provider === "agentpush" && !input.alias) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ sent: false, bound: false, error: "alias required for agentpush provider" }) },
            ],
            isError: true,
          }
        }

        const text = input.text ?? ""
        if (text.length === 0 && (!input.attachments || input.attachments.length === 0)) {
          return {
            content: [
              { type: "text", text: JSON.stringify({ sent: false, bound: false, error: "text or attachments required" }) },
            ],
            isError: true,
          }
        }

        if (input.bind !== false && !input.sessionId) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ sent: false, bound: false, error: "sessionId required to bind; pass bind:false to send without binding" }),
              },
            ],
            isError: true,
          }
        }

        const caller = callerScope?.ownerSessionId ?? callerSessionId
        const out = await sendOutbound(
          provider,
          {
            alias: input.alias,
            source: input.source,
            contactRef: input.contact_ref,
            text,
            attachments: input.attachments,
          },
          { mcpProxy, telegramCreds, ...(caller ? { callerSessionId: caller } : {}) },
        )

        if (!out.ok) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  sent: false,
                  bound: false,
                  error: out.error,
                  ...(out.blockedReason ? { blocked_reason: out.blockedReason } : {}),
                  ...(out.suggestion ? { suggestion: out.suggestion } : {}),
                }),
              },
            ],
            isError: true,
          }
        }

        const bound = input.bind !== false
        // A revived session keeps replying with its ancestor's id (the one
        // in its prompt/transcript). Re-pointing the binding at that dead
        // ancestor would make the next inbound resurrect yet another copy, so
        // an ancestor id never overrides a binding already on its descendant.
        const existing = bound
          ? bindingStore.get(input.alias ?? "default", input.source, input.contact_ref)
          : undefined
        const isAncestorOfExisting = (): boolean => {
          let id = existing?.sessionId
          for (let hops = 0; id && hops < 32; hops++) {
            id = registry.get(id)?.continuedFrom
            if (id === input.sessionId) return true
          }
          return false
        }
        if (bound && !isAncestorOfExisting()) {
          bindingStore.upsert({
            alias: input.alias ?? "default",
            source: input.source,
            contactRef: input.contact_ref,
            sessionId: input.sessionId!,
            mode: "route-or-spawn",
            provider,
          })
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                sent: true,
                bound,
                ...(out.providerMessageId ? { message_id: out.providerMessageId } : {}),
              }),
            },
          ],
        }
      },
    )
  }

  // ── inbound_endpoint_* ──────────────────────────────────────────
  // Registered when endpointStore is wired (mirrors transmit_message guard).
  if (endpointStore) {
    const inboundProviderSchema = z.enum(["agentpush", "telegram", "whatsapp", "slack", "generic", "native"])
    const inboundModeSchema = z.enum(["spawn", "route", "route-or-spawn"]).optional()

    server.tool(
      "inbound_endpoint_create",
      "Create or update a provider-agnostic inbound push endpoint. POSTs to " +
        "`/inbound/<slug>` are normalized from the provider's webhook dialect and " +
        "signature-verified. A signed-dialect endpoint needs a secret (generated when omitted) " +
        "or an explicit `insecure: true`; an unsigned endpoint is never served through the public entry.",
      {
        slug: z.string().min(1).describe("URL path segment: POST /inbound/<slug>."),
        provider: inboundProviderSchema.describe("Inbound webhook dialect/provider."),
        alias: z.string().min(1).describe("Imported MCP alias — MUST match what transmit_message wrote."),
        source: z.string().optional().describe("Force the binding source; default = provider channel."),
        mode: inboundModeSchema.describe('Routing mode; default "route-or-spawn".'),
        secret: z.string().optional().describe("Webhook signing secret. Omit to auto-generate one."),
        enabled: z.boolean().optional().describe("Whether the endpoint is active; default true."),
        insecure: z
          .boolean()
          .optional()
          .describe(
            "Create the endpoint WITHOUT signature verification (no secret). Explicit opt-out, " +
              "served only when the request does not come through the public entry, and refused while a public entry (tunnel) is active.",
          ),
      },
      async input => {
        const existing = endpointStore.get(input.slug)
        if (input.insecure && input.secret) {
          return {
            isError: true,
            content: [{ type: "text", text: "pass either a secret or insecure: true, not both" }],
          }
        }
        if (input.insecure && input.provider !== "native" && isPublicEntry?.()) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "insecure endpoints are refused while a public entry is active: set a secret instead",
              },
            ],
          }
        }
        const generatedSecret =
          input.insecure || (input.secret === undefined && existing?.secret)
            ? undefined
            : input.secret === undefined
              ? randomBytes(32).toString("hex")
              : undefined

        const endpoint = endpointStore.upsert({
          slug: input.slug,
          provider: input.provider,
          alias: input.alias,
          source: input.source,
          secret: input.insecure ? undefined : (input.secret ?? generatedSecret ?? existing?.secret),
          ...(input.insecure ? { insecure: true } : {}),
          mode: input.mode,
          enabled: input.enabled,
          createdTs: existing?.createdTs,
        })

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                slug: endpoint.slug,
                provider: endpoint.provider,
                alias: endpoint.alias,
                source: endpoint.source,
                mode: endpoint.mode,
                enabled: endpoint.enabled,
                has_secret: !!endpoint.secret,
                ...(endpoint.insecure ? { insecure: true } : {}),
                ...(generatedSecret ? { secret: generatedSecret } : {}),
              }),
            },
          ],
        }
      },
    )

    // Migrated onto the AIP contract layer (defineTool + implementTool +
    // toMcpTool) so pagination/compact/fields are applied by the
    // `paginated()` transformer instead of hand-rolled in the handler.
    // The handler still strips `secret` (never emitted — only `has_secret`),
    // so `full: true` returns the sanitized record, not the raw endpoint.
    const projectEndpointFull = (e: InboundEndpoint) => ({
      slug: e.slug,
      provider: e.provider,
      alias: e.alias,
      source: e.source,
      mode: e.mode,
      enabled: e.enabled,
      createdTs: e.createdTs,
      lastSeenTs: e.lastSeenTs,
      has_secret: !!e.secret,
      ...(e.insecure ? { insecure: true } : {}),
    })
    type EndpointFull = ReturnType<typeof projectEndpointFull>
    const endpointListSchema = z.object({})
    type EndpointListInput = z.infer<typeof endpointListSchema>
    const projectEndpointCompact = (e: EndpointFull) => ({
      slug: e.slug,
      provider: e.provider,
      alias: e.alias,
      mode: e.mode,
      enabled: e.enabled,
      ...(e.insecure ? { insecure: true } : {}),
    })
    registerBuiltinTool<EndpointListInput, EndpointFull[]>(server, {
      id: "inbound_endpoint_list",
      description: "List all provider-agnostic inbound push endpoints. Secrets are never emitted. " +
          "COMPACT BY DEFAULT: each entry is a slim projection (slug/provider/alias/" +
          "mode/enabled, plus `insecure` when set); pass `full: true` (or `compact: false`) for the sanitized " +
          "record including source/createdTs/lastSeenTs/has_secret/insecure.",
      inputSchema: endpointListSchema,
      handler: async () => endpointStore.list().map(projectEndpointFull),
      transformers: [
        catchErrors(),
        paginated({
          project: projectEndpointCompact,
          keyOf: e => e.slug,
          maxLimit: 200,
          itemKey: "endpoints",
        }),
      ],
    })

    server.tool(
      "inbound_endpoint_delete",
      "Delete a provider-agnostic inbound push endpoint by slug.",
      {
        slug: z.string().min(1).describe("URL path segment of the endpoint to delete."),
      },
      async input => {
        const existed = endpointStore.remove(input.slug)
        return {
          content: [{ type: "text", text: JSON.stringify({ deleted: existed }) }],
        }
      },
    )
  }

  // ── Cron scheduler tools (optional — only registered when cronScheduler is provided) ──
  // NOT in DEFAULT_ORCHESTRATOR_TOOLS: installing host-level recurring jobs is a
  // materially bigger privilege than session/policy tools. Opt-in only via explicit
  // orchestrator.tools allowlist.
  const { cronScheduler } = opts
  if (cronScheduler) {
    const cronActionSchema = z.union([
      z.object({
        kind: z.literal("command"),
        command: z.string().min(1).describe("Executable basename (must be allowlisted in .agentproto/allowed-commands.json)."),
        args: z.array(z.string()).optional().describe("Argv array passed verbatim."),
        cwd: z.string().optional().describe("Working directory. Defaults to workspace root."),
        timeoutMs: z.number().int().positive().optional().describe("Hard kill timeout in ms. Default 60 000."),
      }),
      // The full `agent_start` shape (minus `wait`), shared with the tool
      // itself and routine `target.agent` — the job fires as a real
      // `agent_start` call, so any field agent_start gains works here too.
      detachedAgentStartSchema.extend({ kind: z.literal("agent") }),
      z.object({
        kind: z.literal("prompt-session"),
        sessionId: z.string().min(1).optional().describe(
          "Id of an existing, already-running session (from agent_start or agent_sessions_list) to re-prompt. " +
            "Mutually exclusive with `agent`. The spelling 'agent:<label>' is accepted here too and is " +
            "normalized to the `agent` field.",
        ),
        agent: z.string().min(1).optional().describe(
          "Agent label to re-prompt, resolved at FIRE time to the live session carrying that label " +
            "(exact, case-insensitive; the newest live one wins). Use this instead of `sessionId` " +
            "when the target agent gets relaunched under a new id — the label survives the relaunch. " +
            "Mutually exclusive with `sessionId`.",
        ),
        prompt: z.string().min(1).describe("Prompt to send to the existing session."),
      }).refine(a => (a.sessionId ? 1 : 0) + (a.agent ? 1 : 0) === 1, {
        message: "a prompt-session action needs exactly one target: `sessionId` or `agent` (agent:<label>)",
      }),
      z.object({
        kind: z.literal("tool"),
        tool: z.string().min(1)
          .refine(t => !isSelfSchedulingTool(t), {
            message:
              "cron jobs may not dispatch cron_* (self-scheduling) or create_*/delete_* authoring tools (unattended tool/agent minting)",
          })
          .describe(
            "Registered daemon MCP tool name to call in-process, e.g. 'worktree_gc'. cron_* (self-scheduling) and create_*/delete_* (authoring) tools are refused.",
          ),
        inputs: z.record(z.string(), z.unknown()).optional().describe("Arguments passed to the tool verbatim."),
      }),
    ])

    server.tool(
      "cron_create",
      "Schedule a recurring or one-shot cron job on the daemon. " +
        "Accepts a 5-field cron expression (minute hour day-of-month month day-of-week, local time) " +
        "and a command, agent-spawn, session-reprompt, or daemon-tool action. " +
        "A session-reprompt action may target a session id OR an agent label ('agent:<label>'), " +
        "which is resolved to the live session carrying that label when the job fires — so the job " +
        "survives the agent being relaunched under a new id. " +
        "Returns the created job id and nextRunAt. " +
        "WARNING: this installs a persistent host-level job that survives daemon restarts.",
      {
        schedule: z.string().min(1).describe(
          "5-field cron expression in local time. e.g. '0 9 * * 1-5' (weekdays at 9am). " +
          "Fields: minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7,0=Sun).",
        ),
        recurring: z.boolean().optional().describe(
          "When false, fires once then deactivates. Default true.",
        ),
        label: z.string().optional().describe("Human-readable label for the job."),
        timezone: z.string().optional().describe("IANA timezone for interpreting the schedule. Defaults to host local time."),
        action: cronActionSchema.describe(
          "What to do when the job fires. 'command' runs an allowlisted shell command; " +
          "'agent' spawns a brand-new agent session and takes every agent_start field " +
          "(access.profileRef, role, worktree, …; not `wait`); 'prompt-session' re-prompts an " +
          "existing, already-running session in place (for durable check-in jobs) — targeted by " +
          "`sessionId`, or by `agent` (the 'agent:<label>' spelling), which is resolved to the live " +
          "session carrying that label AT FIRE TIME so the job survives the agent being relaunched " +
          "under a new id; " +
          "'tool' calls a registered daemon MCP tool in-process (cron_* refused).",
        ),
        notify: z.enum(["always", "onFailure"]).optional().describe(
          "How loudly a successful `kind:\"command\"` run is heard by followers. " +
            "`always` (default) wakes them; `onFailure` lands the success in the inbox as fyi and only " +
            "a non-zero exit wakes them.",
        ),
        maxConsecutiveFailures: z.number().int().min(1).optional().describe(
          "Health threshold: pause the job after this many consecutive non-productive runs. Default 2.",
        ),
        runTimeoutMs: z.number().int().positive().optional().describe(
          "Bound (ms) on following a spawned session's first turn before recording `timeout`. Default 30 min.",
        ),
        expiresAt: z.iso.datetime().optional().describe(
          "ISO timestamp after which the job stops firing (deactivated on the next tick). " +
          "A job created from a session is `ownedBy` that session and defaults to 7 days; " +
          "an operator job never expires unless this is set.",
        ),
      },
      async input => {
        try {
          // A scoped server (toolSubset) must not reach tools outside its
          // own subset by scheduling them: the fire runs on the daemon's
          // unscoped internal server.
          if (input.action.kind === "tool" && opts.toolSubset && !opts.toolSubset.has(input.action.tool)) {
            throw new Error(
              `cron action kind "tool" cannot dispatch '${input.action.tool}': not in this server's tool subset`,
            )
          }
          const createdBy = cronCreatorOf({
            callerSessionId: opts.callerSessionId,
            callerScopeOwnerId: callerScope?.ownerSessionId,
            credentialSessionId,
            registry,
          })
          const job = await cronScheduler.create({
            label: input.label,
            schedule: input.schedule,
            timezone: input.timezone,
            recurring: input.recurring ?? true,
            action: input.action,
            ...(input.notify !== undefined ? { notify: input.notify } : {}),
            ...(input.maxConsecutiveFailures !== undefined
              ? { maxConsecutiveFailures: input.maxConsecutiveFailures }
              : {}),
            ...(input.runTimeoutMs !== undefined ? { runTimeoutMs: input.runTimeoutMs } : {}),
            // The job belongs to the calling session (from `?callerSessionId=`),
            // so a dead owner's re-arms are retired with it — absent for a
            // human/root call, whose jobs live until deleted or expired.
            ...(opts.callerSessionId ? { ownedBy: opts.callerSessionId } : {}),
            ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
            createdBy,
          })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  jobId: job.id,
                  schedule: job.schedule,
                  recurring: job.recurring,
                  nextRunAt: job.nextRunAt,
                  active: job.active,
                  ownedBy: job.ownedBy,
                  expiresAt: job.expiresAt,
                  createdBy: job.createdBy,
                }),
              },
            ],
          }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )

    // Migrated onto the AIP contract layer (defineTool + implementTool +
    // toMcpTool) so pagination/compact/fields are applied by the
    // `paginated()` transformer instead of hand-rolled in the handler.
    const cronListSchema = z.object({})
    type CronListInput = z.infer<typeof cronListSchema>
    const projectCronJobCompact = (j: CronJob) => ({
      id: j.id,
      label: j.label,
      schedule: j.schedule,
      recurring: j.recurring,
      active: j.active,
      notify: j.notify ?? "always",
      finished: j.finished ?? false,
      nextRunAt: j.nextRunAt,
      lastRunAt: j.lastRunAt,
      // Ownership/expiry are the self-scheduling lifetime guards — visible
      // without `full: true` (a job that silently expired must not look live).
      ownedBy: j.ownedBy,
      expiresAt: j.expiresAt,
      createdBy: j.createdBy,
      // A failed last run must be visible without `full: true`.
      lastOk: j.lastResult?.ok,
      // Real-run health: last outcome, consecutive non-productive count, and
      // (when auto-paused) the reason — see `CronJobHealth`.
      health: cronJobHealth(j),
    })
    registerBuiltinTool<CronListInput, CronJob[]>(server, {
      id: "cron_list",
      description: "List all cron jobs (active and inactive) with their schedule, last result, and next fire time. " +
          "COMPACT BY DEFAULT: each entry is a slim projection (id/label/schedule/" +
          "recurring/active/finished/nextRunAt/lastRunAt/lastOk/health); pass `full: true` (or `compact: false`) " +
          "for the complete job record including action/createdAt/lastResult. `health` carries the last real " +
          "run outcome (produced/empty/errored/timeout), the consecutiveFailures count, and pausedReason.",
      inputSchema: cronListSchema,
      // `health` is a computed projection, not persisted on the job — attach it
      // here so `full: true` surfaces it too.
      handler: async () => cronScheduler.list().map(j => ({ ...j, health: cronJobHealth(j) })),
      transformers: [
        catchErrors(),
        paginated({
          project: projectCronJobCompact,
          keyOf: j => j.id,
          maxLimit: 200,
          itemKey: "jobs",
        }),
      ],
    })

    server.tool(
      "cron_update",
      "Edit a cron job's schedule, label, timezone, recurrence, action, or active state. Set active false to pause and true to resume.",
      {
        jobId: z.string().min(1),
        schedule: z.string().min(1).optional(),
        label: z.string().nullable().optional(),
        timezone: z.string().nullable().optional(),
        recurring: z.boolean().optional(),
        active: z.boolean().optional(),
        action: cronActionSchema.optional(),
        notify: z.enum(["always", "onFailure"]).nullable().optional().describe(
          "How loudly a successful command run is heard: `always`, `onFailure`, or `null` to clear it.",
        ),
        maxConsecutiveFailures: z.number().int().min(1).optional().describe(
          "Health threshold: pause after this many consecutive non-productive runs. Default 2.",
        ),
        runTimeoutMs: z.number().int().positive().optional().describe(
          "Bound (ms) on following a spawned session's first turn before recording `timeout`.",
        ),
        expiresAt: z.iso.datetime().nullable().optional().describe(
          "Set/replace the job's expiry (deactivated on the next tick); `null` clears it (never expires).",
        ),
      },
      async input => {
        try {
          if (input.action?.kind === "tool" && opts.toolSubset && !opts.toolSubset.has(input.action.tool)) {
            throw new Error(`cron action kind "tool" cannot dispatch '${input.action.tool}': not in this server's tool subset`)
          }
          const { jobId, ...patch } = input
          const job = await cronScheduler.update(jobId, patch)
          return { content: [{ type: "text", text: JSON.stringify(job) }] }
        } catch (err) {
          return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true }
        }
      },
    )

    server.tool(
      "cron_runs",
      "Read cron fire history, newest first. Use nextCursor for the next page.",
      {
        jobId: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().min(1).optional(),
      },
      async input => {
        try {
          return { content: [{ type: "text", text: JSON.stringify(cronScheduler.runs(input)) }] }
        } catch (err) {
          return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true }
        }
      },
    )

    server.tool(
      "cron_delete",
      "Permanently remove a cron job. Throws if the job is not found.",
      {
        jobId: z.string().min(1).describe("Job id returned by cron_create or cron_list."),
      },
      async input => {
        try {
          cronScheduler.delete(input.jobId)
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, jobId: input.jobId }) }] }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )

    server.tool(
      "cron_run",
      "Manually fire a cron job immediately, bypassing its schedule. " +
        "Useful for testing and debugging. Returns the job's lastResult.",
      {
        jobId: z.string().min(1).describe("Job id returned by cron_create or cron_list."),
      },
      async input => {
        try {
          const result = await cronScheduler.run(input.jobId)
          return { content: [{ type: "text", text: JSON.stringify({ jobId: input.jobId, result }) }] }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )
  }

  // ── AIP-41 routine trigger (optional — only registered when routineRegistrar is provided) ──
  // Mirrors `cron_run`: fires a `.routines/<id>/ROUTINE.md` routine's target
  // immediately, bypassing both its schedule and its `enabled` flag, without
  // requiring `reconcile()` to have registered a cron job for it first.
  const { routineRegistrar } = opts
  if (routineRegistrar) {
    // Migrated onto the AIP contract layer (defineTool + implementTool +
    // toMcpTool) so pagination/compact/fields are applied by the
    // `paginated()` transformer instead of hand-rolled in the handler.
    const routineListSchema = z.object({})
    type RoutineListInput = z.infer<typeof routineListSchema>
    const projectRoutineCompact = (r: RoutineFrontmatter) => ({
      id: r.id,
      description: r.description,
      version: r.version,
      schedule: r.schedule,
      enabled: r.enabled,
      tags: r.tags,
    })
    registerBuiltinTool<RoutineListInput, RoutineFrontmatter[]>(server, {
      id: "routine_list",
      description: "List all AIP-41 routine DEFINITIONS known from `.routines/*` (id, " +
          "schedule, target, enabled). See `workflow_list` / `activities_list` " +
          "for run history. COMPACT BY DEFAULT: each entry is a slim projection " +
          "(id/description/version/schedule/enabled/tags); pass `full: true` " +
          "(or `compact: false`) for the complete frontmatter including " +
          "target/retry/on_failure/metadata.",
      inputSchema: routineListSchema,
      handler: async () => routineRegistrar.list(),
      transformers: [
        catchErrors(),
        paginated({
          project: projectRoutineCompact,
          keyOf: r => r.id,
          maxLimit: 200,
          itemKey: "routines",
        }),
      ],
    })

    server.tool(
      "routine_trigger",
      "Fire an AIP-41 routine's target immediately, bypassing its schedule — " +
        "for testing/debugging a `.routines/<id>/ROUTINE.md` manifest without " +
        "waiting for its cron schedule. Works even when the routine is " +
        "`enabled: false` or hasn't been registered as a live cron job yet.",
      {
        routineId: z.string().min(1).describe("The routine's `id` field (matches `.routines/<id>/ROUTINE.md`)."),
      },
      async input => {
        try {
          const result = await routineRegistrar.trigger(input.routineId)
          return { content: [{ type: "text", text: JSON.stringify({ routineId: input.routineId, ...result }) }] }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )

    // An app's own routines register disabled; this is how a person turns one on or off.
    // It installs or removes a host cron job, so like `routine_reconcile` it stays out of
    // DEFAULT_ORCHESTRATOR_TOOLS.
    server.tool(
      "routine_set_enabled",
      "Turn an installed app's routine on or off. `ref` is `<appId>/<id>` as listed by " +
        "`routine_list`. App routines are registered disabled; enabling one schedules its cron " +
        "job, disabling removes it. The choice is kept with the installed app, so it survives a " +
        "restart and goes away when the app is uninstalled.",
      {
        ref: z.string().min(1).describe("The app routine's host id, `<appId>/<id>`."),
        enabled: z.boolean().describe("true to schedule it, false to remove its job."),
      },
      async input => {
        try {
          const result = await routineRegistrar.setAppRoutineEnabled(input.ref, input.enabled)
          return { content: [{ type: "text", text: JSON.stringify({ ref: input.ref, enabled: input.enabled, ...result }) }] }
        } catch (err) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
            isError: true,
          }
        }
      },
    )

    // AIP-41 routine reconcile — re-runs the same scan `index.ts` does once
    // at boot, so a `.routines/<id>/ROUTINE.md` dropped (or edited, or
    // removed) after the daemon started gets its cron job registered,
    // updated, or torn down WITHOUT a restart. Installs/removes host cron
    // jobs — same privilege class as `cron_create`/`cron_delete` — so, like
    // `routine_trigger`, this is deliberately NOT in DEFAULT_ORCHESTRATOR_TOOLS.
    server.tool(
      "routine_reconcile",
      "Re-scan `.routines/*/ROUTINE.md` and register/update/remove live cron " +
        "jobs to match — the same pass `index.ts` runs once at boot, callable " +
        "on demand so a newly-dropped or edited routine schedules without a " +
        "daemon restart. Safe to call repeatedly (idempotent when nothing " +
        "changed).",
      {},
      async () => {
        try {
          const result = await routineRegistrar.reconcile()
          return { content: [{ type: "text", text: JSON.stringify(result) }] }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          }
        }
      },
    )
  }
}
