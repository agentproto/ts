/**
 * `SessionSummary`, the lightweight panel projection of a session
 * descriptor, with `toSessionSummary` and the small row helpers next to it
 * (`isShellOnlyRow`, `stampHarness`).
 * Moved verbatim out of `sessions.ts`, which re-exports the public names.
 */
import type { AgentsMdMode } from "../agents-md.js"
import type { SessionBackgroundTask } from "../automation/background-task-wake.js"
import type { ContextSizeSource } from "../context-window.js"
import { isConversationTerminal } from "../conversations/conversation-store.js"
import type { SessionAppServeInfo } from "../sandbox/app-serve.js"
import type { SessionActivitySummary } from "./activity.js"
import type { SessionAwaitingQuestion } from "./event-bus.js"
import type { SessionWaitRef } from "./status.js"
import { compactOutcome, type OutcomeDetail, type SessionOutcomeCompact } from "../lifecycle/outcome.js"
import type { SessionCurrentPhase, SessionDescriptor, SessionKind, SessionProvisioning, SessionStatus, SessionWatcherInfo } from "./types.js"

/**
 * Lightweight panel projection of SessionDescriptor for the VS Code Sessions
 * webview (and similar read-only list consumers). Excludes large resume /
 * transcript / policy context that the panel never renders:
 *
 *   - resume metadata and restart scheduling (resumeMetadata, resumeAttempts,
 *     lastResumeAt, restartPolicy, restartAttempts, lastRestartAt,
 *     nextRestartAt, recentRestartAts, resumedFrom, resumeVia)
 *   - structured transcript / context continuity (contextContinuity,
 *     contextContinuityHardStopped, checkpointId, pendingResumeContext)
 *   - MCP server list and provider resume hints (mcpServers, adapterSessionId)
 *   - per-session config axes not shown in the row (effort, posture, route,
 *     contextProfile, accessProfile, auth)
 *   - orchestrator internals (notifyParentOnCrash, pendingChildCrashNotices,
 *     callerSessionId, meta)
 *   - crash detail / ended reason (endedReason, lastError, crashedAt,
 *     interrupted)
 *   - PR list (openedPrs)
 *
 * GET /sessions remains unchanged: it still returns the full SessionDescriptor.
 */
export interface SessionSummary {
  id: string
  kind: SessionKind
  workspaceSlug: string
  command: string
  pid: number | null
  status: SessionStatus
  /** Worktree-provisioning progress while `starting` — see
   *  `SessionDescriptor.provisioning`. */
  provisioning?: SessionProvisioning
  worktreePreparation?: SessionDescriptor["worktreePreparation"]
  startedAt: string
  endedAt?: string
  exitCode?: number
  killedMidTurn?: boolean
  /** Compact derived outcome (status + 120-char summary preview) — see
   *  `SessionDescriptor.outcome`; the full record is on GET /sessions/:id. */
  outcome?: SessionOutcomeCompact
  lastOutputAt?: string
  lastActivityAt?: string
  currentPhase?: SessionCurrentPhase
  secondsSinceLastActivity?: number
  toolCallsThisTurn?: number
  processAlive?: boolean
  /** Live supervisor waiter count (#session-visibility) — see
   *  `SessionDescriptor.watchers`. Ephemeral, stamped at read time. */
  watchers?: number
  /** Busy-descendant count (#session-visibility, subtree rollup) — see
   *  `SessionDescriptor.childrenBusy`. Drives the "delegating" row state. */
  childrenBusy?: number
  /** Who is waiting on this session — see `SessionDescriptor.watcherDetails`.
   *  Absent when nobody is. Ephemeral, stamped at read time. */
  watcherDetails?: readonly SessionWatcherInfo[]
  /** Passive waits — see `SessionDescriptor.waitingOn`. Ephemeral, stamped
   *  at read time. */
  waitingOn?: SessionWaitRef[]
  /** Overflow count — see `SessionDescriptor.waitingOnMore`. */
  waitingOnMore?: number
  /** See `SessionDescriptor.waitStateChangedAt`. */
  waitStateChangedAt?: string
  /** Prompt-queue badge count — see `SessionDescriptor.queuedPrompts`. */
  queuedPrompts?: number
  label?: string
  title?: string
  renamedByUser?: boolean
  activitySummary?: SessionActivitySummary
  archived?: boolean
  /** ISO-8601 instant `archiveSession` set `archived: true`; cleared by
   *  `unarchiveSession`. Absent on rows archived before this field existed. */
  archivedAt?: string
  keepAlive?: boolean
  /** Steward wrap-up flag — a blocked/needs-input verdict that deliberately
   *  left the session running; see `SessionDescriptor.wrapupFlag`. */
  wrapupFlag?: { verdict: "blocked" | "needs-input"; note?: string; judgedBy?: string; at: string } & OutcomeDetail
  pinned?: boolean
  /** Ascending position among pinned sessions — see
   *  `SessionDescriptor.pinnedOrder`. */
  pinnedOrder?: number
  pty?: boolean
  name?: string
  /** Unique human handle — see `SessionDescriptor.slug`. Surfaced on the list
   *  projection so a client can address by slug without a full GET. */
  slug?: string
  argv?: readonly string[]
  cwd?: string
  worktreePath?: string
  worktreeId?: string
  mainRepoPath?: string
  /** Resolved AGENTS.md path — see `SessionDescriptor.agentsMd`. */
  agentsMd?: string
  /** Injection mode — see `SessionDescriptor.agentsMdMode`. */
  agentsMdMode?: AgentsMdMode
  /** Resolved workspace RULES.md path — see `SessionDescriptor.rulesMd`. */
  rulesMd?: string
  /** @deprecated Read `harness`; removed in the next major of @agentproto/runtime. */
  adapterSlug?: string
  /** Canonical harness slug: see `SessionDescriptor.harness`. */
  harness?: string
  mode?: string
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  contextSize?: number
  contextUsed?: number
  contextSizeSource?: ContextSizeSource
  usageSource?: import("../accounts/usage.js").UsageSource
  billing?: import("../accounts/usage.js").UsageBilling
  paidCostUsd?: number
  awaitingInput?: boolean
  awaitingQuestion?: SessionAwaitingQuestion
  awaitingPermission?: boolean
  turnsCompleted?: number
  busy?: boolean
  blockedOn?: "subagent" | "command" | "inbox"
  stalledSinceMs?: number
  /** Consecutive same-tool failure streak — see `SessionDescriptor.toolFailureStreak`. */
  toolFailureStreak?: import("./tool-failure-notice.js").SessionToolFailureStreak
  /** Parked-with-background-tasks marker — see
   *  `SessionDescriptor.pendingBgTasks`. Stamped at turn-end, cleared on the
   *  next turn start / exit. */
  pendingBgTasks?: number
  /** Running background tasks — see `SessionDescriptor.backgroundTasks`. */
  backgroundTasks?: SessionBackgroundTask[]
  /** Adapter-reported turn-error marker — see
   *  `SessionDescriptor.lastTurnErroredAt`. Stamped at turn-end, cleared on
   *  the next turn that completes without one. */
  lastTurnErroredAt?: string
  /** `SessionDescriptor.lastError` (spawn/crash cause), capped at 2000 chars
   *  for the list projection. Lets a list view say WHY an errored row died. */
  lastError?: string
  origin?: string
  parentSessionId?: string
  depth?: number
  /**
   * Server-computed Sessions-panel lane verdict, stamped by `listSummaries`
   * against the daemon's FULL in-memory session map (archived and dead
   * parents included) — so a client paging summaries never has to re-derive
   * lineage from whatever happens to be on its current page, and a row's
   * lane cannot flip between page 1 and page N. Absent on shell-only rows
   * (`isShellOnlyRow` — plain-shell PTYs and command rows belong to the
   * Activity panel, not either lane; a conversation terminal DOES get a
   * lane) and on rows from older daemons.
   */
  lane?: "agents" | "auto"
  priorCommandSessionId?: string
  continuedFrom?: string
  /** Separate continue-fresh / revival lineage generation — see
   *  `SessionDescriptor.continuationGeneration` (absent on a base row). */
  continuationGeneration?: number
  continuedTo?: string
  /** See `SessionDescriptor.retiredAt` — with `continuedTo`/`archived`, lets a
   *  client tell a retired row from a merely dead one (and feature-detect the
   *  retire route). */
  retiredAt?: string
  permissionHold?: boolean
  browserAdapterId?: string
  browserPort?: number
  browserBaseUrl?: string
  browserLocation?: "local" | "cloud"
  remote?: boolean
  sandboxId?: string
  /** Device-sandbox identity mapping — see `SessionDescriptor.hostSessionId`. */
  hostSessionId?: string
  /** Device-sandbox identity mapping — see `SessionDescriptor.hostFingerprint`. */
  hostFingerprint?: string
  sandboxTeardown?: "kill" | "pause"
  sandboxPorts?: Record<number, string>
  appServe?: SessionAppServeInfo
  /** Effective adapter confinement — see `SessionDescriptor.commandSandbox`. */
  commandSandbox?: "off" | "workspace" | "strict"
  /** Write scope of that confinement — see `SessionDescriptor.commandSandboxWrites`. */
  commandSandboxWrites?: "workspace"
  /** Closed paths of that confinement — see `CommandSandboxEcho`. */
  commandSandboxUnreadable?: string[]
  /** Read-time projection of the box's ledger liveness verdict — see
   *  `SessionDescriptor.sandboxAlive`. */
  sandboxAlive?: boolean
  sandboxCheckedAt?: string
}

/**
 * Rows that belong ONLY to the Activity panel — raw command executions and
 * plain-shell PTYs. A conversation terminal (`isConversationTerminal`: a
 * native provider TUI like `claude`/`hermes`/`grok` in a PTY) is NOT
 * shell-only: it is a trackable session in the Agents/Auto lanes, while
 * Activity → Terminals keeps listing every PTY regardless.
 */
export function isShellOnlyRow(
  desc: Pick<SessionDescriptor, "kind" | "adapterSlug" | "argv" | "resumeMetadata">,
): boolean {
  return desc.kind === "command" || (desc.kind === "terminal" && !isConversationTerminal(desc))
}

/** Project a full SessionDescriptor down to the panel summary shape. */
/**
 * Make `harness` the always-present canonical slug: a descriptor that only
 * carries the deprecated `adapterSlug` (a row persisted before `harness`
 * existed, a restart path that only copied `adapterSlug`) gets `harness`
 * stamped from it. Never overwrites an explicit `harness`.
 */
export function stampHarness(desc: Pick<SessionDescriptor, "adapterSlug" | "harness">): void {
  if (desc.harness === undefined && desc.adapterSlug) desc.harness = desc.adapterSlug
}

export function toSessionSummary(desc: SessionDescriptor): SessionSummary {
  return {
    id: desc.id,
    kind: desc.kind,
    workspaceSlug: desc.workspaceSlug,
    command: desc.command,
    pid: desc.pid,
    status: desc.status,
    ...(desc.provisioning ? { provisioning: { ...desc.provisioning } } : {}),
    ...(desc.worktreePreparation ? { worktreePreparation: { ...desc.worktreePreparation } } : {}),
    startedAt: desc.startedAt,
    endedAt: desc.endedAt,
    exitCode: desc.exitCode,
    killedMidTurn: desc.killedMidTurn,
    ...(desc.outcome ? { outcome: compactOutcome(desc.outcome) } : {}),
    lastOutputAt: desc.lastOutputAt,
    lastActivityAt: desc.lastActivityAt,
    currentPhase: desc.currentPhase,
    secondsSinceLastActivity: desc.secondsSinceLastActivity,
    toolCallsThisTurn: desc.toolCallsThisTurn,
    processAlive: desc.processAlive,
    watchers: desc.watchers,
    childrenBusy: desc.childrenBusy,
    ...(desc.watcherDetails?.length ? { watcherDetails: desc.watcherDetails } : {}),
    ...(desc.waitingOn ? { waitingOn: desc.waitingOn } : {}),
    ...(desc.waitingOnMore ? { waitingOnMore: desc.waitingOnMore } : {}),
    ...(desc.waitStateChangedAt ? { waitStateChangedAt: desc.waitStateChangedAt } : {}),
    queuedPrompts: desc.queuedPrompts,
    label: desc.label,
    title: desc.title,
    renamedByUser: desc.renamedByUser,
    activitySummary: desc.activitySummary,
    archived: desc.archived,
    archivedAt: desc.archivedAt,
    keepAlive: desc.keepAlive,
    pinned: desc.pinned,
    pinnedOrder: desc.pinnedOrder,
    pty: desc.pty,
    name: desc.name,
    slug: desc.slug,
    argv: desc.argv,
    cwd: desc.cwd,
    worktreePath: desc.worktreePath,
    worktreeId: desc.worktreeId,
    mainRepoPath: desc.mainRepoPath,
    agentsMd: desc.agentsMd,
    agentsMdMode: desc.agentsMdMode,
    rulesMd: desc.rulesMd,
    adapterSlug: desc.adapterSlug,
    harness: desc.harness ?? desc.adapterSlug,
    mode: desc.mode,
    model: desc.model,
    costUsd: desc.costUsd,
    tokensIn: desc.tokensIn,
    tokensOut: desc.tokensOut,
    contextSize: desc.contextSize,
    contextUsed: desc.contextUsed,
    contextSizeSource: desc.contextSizeSource,
    usageSource: desc.usageSource,
    billing: desc.billing,
    paidCostUsd: desc.paidCostUsd,
    awaitingInput: desc.awaitingInput,
    awaitingQuestion: desc.awaitingQuestion,
    awaitingPermission: desc.awaitingPermission,
    turnsCompleted: desc.turnsCompleted,
    busy: desc.busy,
    blockedOn: desc.blockedOn,
    stalledSinceMs: desc.stalledSinceMs,
    toolFailureStreak: desc.toolFailureStreak,
    pendingBgTasks: desc.pendingBgTasks,
    ...(desc.wrapupFlag ? { wrapupFlag: desc.wrapupFlag } : {}),
    backgroundTasks: desc.backgroundTasks,
    lastTurnErroredAt: desc.lastTurnErroredAt,
    ...(desc.lastError ? { lastError: desc.lastError.slice(0, 2000) } : {}),
    origin: desc.origin,
    parentSessionId: desc.parentSessionId,
    depth: desc.depth,
    priorCommandSessionId: desc.priorCommandSessionId,
    continuedFrom: desc.continuedFrom,
    ...(desc.continuationGeneration !== undefined
      ? { continuationGeneration: desc.continuationGeneration }
      : {}),
    continuedTo: desc.continuedTo,
    ...(desc.retiredAt ? { retiredAt: desc.retiredAt } : {}),
    permissionHold: desc.permissionHold,
    browserAdapterId: desc.browserAdapterId,
    browserPort: desc.browserPort,
    browserBaseUrl: desc.browserBaseUrl,
    browserLocation: desc.browserLocation,
    remote: desc.remote,
    sandboxId: desc.sandboxId,
    hostSessionId: desc.hostSessionId,
    hostFingerprint: desc.hostFingerprint,
    sandboxTeardown: desc.sandboxTeardown,
    sandboxPorts: desc.sandboxPorts,
    appServe: desc.appServe,
    commandSandbox: desc.commandSandbox,
    commandSandboxWrites: desc.commandSandboxWrites,
    commandSandboxUnreadable: desc.commandSandboxUnreadable,
    sandboxAlive: desc.sandboxAlive,
    sandboxCheckedAt: desc.sandboxCheckedAt,
  }
}
