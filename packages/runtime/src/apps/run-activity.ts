/**
 * What an `app_run` is doing right now: `activity` in `app_status`.
 *
 * `status` (see `run-liveness.ts`) follows the session PROCESSES: an agent
 * session stays open after its turn, so a run that answered still reads
 * "running". `activity` follows the TURNS instead: it says whether the work is
 * over, and how it ended. It is computed on every read and never stored, so a
 * new message to a finished session makes the run "busy" again.
 *
 * One rule, pure ({@link sessionActivity}, {@link runActivity}); the A2A
 * gateway uses it too. When in doubt the answer is "busy".
 */
import { maskSecrets } from "../approvals/mask-secrets.js"
import { resolveSuccessor } from "../automation/session-retirement.js"
import { passiveWaitOf, type SessionStatusInput } from "../sessions/status.js"
import type { AppRun } from "./registry.js"

/**
 * - `busy`: a turn is running, queued or about to start.
 * - `waiting`: idle, but something will resume it (`reason` says what).
 * - `succeeded`: the last turn ended cleanly and nothing is pending.
 * - `error`: the last turn failed, was cut short, or the session was stopped or is gone.
 */
export interface Activity {
  state: "busy" | "waiting" | "succeeded" | "error"
  /** Short machine-readable cause. */
  reason?: string
  /** `error` only: the error the session already exposes, masked and shortened. */
  message?: string
}

/** The descriptor fields the rule reads. A `SessionDescriptor` satisfies it. */
export interface SessionActivityInput
  extends Pick<
    SessionStatusInput,
    | "status" | "busy" | "awaitingInput" | "awaitingPermission" | "childrenBusy" | "pendingBgTasks"
    | "waitingOn" | "turnsCompleted" | "killedMidTurn" | "exitCode" | "lastTurnErroredAt"
    | "processAlive"
  > {
  queuedPrompts?: number
  endedReason?: string
  lastError?: string
  lastTurnReason?: string
  lastTurnErrorMessage?: string
  lastTurnEndedAt?: string
  lastTurnRetryAt?: string
  nextTurnRetryAt?: string
  nextRestartAt?: string
  /** Presence only: the session has an automatic retry or restart policy. */
  turnRetry?: unknown
  restartPolicy?: unknown
  endedAt?: string
  lastActivityAt?: string
  lastOutputAt?: string
}

/** How long after a failure an automatic retry may still be on its way. The
 *  controllers decide on the turn-end event, but switching account or model
 *  first takes a moment during which nothing is scheduled yet. */
const RETRY_GRACE_MS = 10_000

/** Ends that close an idle session without judging its work: the last turn decides. */
const QUIET_ENDS = new Set([
  "idle-reaped", "guard-reaped", "sandbox-expired", "daemon-restart", "policy-cleanup",
  "operator-completed", "steward-completed",
])
/** Turn-end reasons that are neither a success nor an agent error, and the
 *  `reason` each reads as. `interrupted` is someone's own stop, not a breakdown. */
const CUT_SHORT: Readonly<Record<string, string>> = {
  aborted: "interrupted", cancelled: "interrupted", interrupted: "interrupted",
  "watchdog-timeout": "timeout", max_turns: "turn-limit",
}

const MESSAGE_MAX = 200

/** An absolute path: `file://…`, `C:\…`, `~/…`, or `/a/b`, also right after a label (`ENOENT:/a/b`).
 *  A single `/word` stays: it is a command to type (`/login`), and names nothing private.
 *  A network share is masked in both forms (`\\server\share`, `//server/share`).
 *  URLs (`https://…`), `and/or` and relative paths stay too. */
const ABSOLUTE_PATH = (() => {
  const char = "[^\\s\"'`<>|:;,()]"
  return new RegExp(
    `(?<![\\w/.~\\\\])(?:file://${char}+|[A-Za-z]:[\\\\/]${char}+|~[\\w.-]*[\\\\/]${char}+|(?:(?<!\\b(?:https?|wss?):)//|/|\\\\{1,2})[^\\s"'\`<>|:;,()/\\\\]+[\\\\/]${char}*)`,
    "gi",
  )
})()

/** One line, no credential, no absolute path, at most {@link MESSAGE_MAX} characters. */
export function activityMessage(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const line = maskSecrets(text.slice(0, 4_000))
    .replace(ABSOLUTE_PATH, "[path]")
    .replace(/\s+/g, " ")
    .trim()
  if (line === "") return undefined
  return line.length > MESSAGE_MAX ? `${line.slice(0, MESSAGE_MAX - 1)}…` : line
}

const failure = (reason: string, text?: string): Activity => {
  const message = activityMessage(text)
  return { state: "error", reason, ...(message !== undefined ? { message } : {}) }
}

const within = (iso: string | undefined, now: number): boolean => {
  const at = Date.parse(iso ?? "")
  return !Number.isNaN(at) && now - at < RETRY_GRACE_MS
}

/** What one session is doing. `undefined`: the daemon no longer knows it. */
export function sessionActivity(s: SessionActivityInput | undefined, now: number = Date.now()): Activity {
  if (s === undefined) return failure("gone")
  if (s.nextTurnRetryAt !== undefined || s.nextRestartAt !== undefined) return { state: "waiting", reason: "retry" }

  // A running row whose process is gone crashed, and its row says so in a moment.
  const crashed = s.status === "running" && s.processAlive === false
  const live = !crashed && (s.status === "running" || s.status === "starting")
  if (!live) {
    if (crashed || s.status === "error" || (s.status === "exited" && (s.exitCode ?? 0) > 0)) {
      // A row still "running" has no end time: its last sign of life bounds the wait.
      const endedAt = s.endedAt ?? (crashed ? s.lastActivityAt ?? s.lastOutputAt ?? s.lastTurnEndedAt : undefined)
      if (s.restartPolicy !== undefined && within(endedAt, now)) return { state: "busy", reason: "retry" }
      return failure("failed", s.lastTurnErrorMessage ?? s.lastError)
    }
    if (s.killedMidTurn === true) return failure("killed-mid-turn")
    const quiet = s.endedReason === undefined ? s.status === "exited" : QUIET_ENDS.has(s.endedReason)
    if (!quiet) return failure("stopped")
    if ((s.turnsCompleted ?? 0) === 0) return failure("no-turn")
  } else {
    if (s.awaitingPermission === true) return { state: "waiting", reason: "permission" }
    if (s.busy === true) return { state: "busy" }
  }

  if ((s.queuedPrompts ?? 0) > 0) return { state: "busy", reason: "queued" }
  if ((s.turnsCompleted ?? 0) === 0) return { state: "busy", reason: "not-started" }
  // A retry was sent and its turn has not ended yet.
  if (s.lastTurnRetryAt !== undefined && s.lastTurnRetryAt > (s.lastTurnEndedAt ?? "")) return { state: "busy", reason: "retry" }
  if (live && s.awaitingInput === true) return { state: "waiting", reason: "question" }
  if ((s.childrenBusy ?? 0) > 0) return { state: "waiting", reason: "subagent" }
  const wait = passiveWaitOf(s)
  if (wait !== undefined) return { state: "waiting", reason: wait.kind }
  if (live && (s.pendingBgTasks ?? 0) > 0) return { state: "waiting", reason: "background-task" }

  // Before the error marker, which an earlier turn may have left behind.
  const cutShort = CUT_SHORT[s.lastTurnReason ?? ""]
  if (cutShort !== undefined) return failure(cutShort)
  if ((s.lastTurnErroredAt ?? "") !== "" || s.lastTurnReason === "error") {
    if (live && s.turnRetry !== undefined && within(s.lastTurnEndedAt, now)) return { state: "busy", reason: "retry" }
    return failure("turn-error", s.lastTurnErrorMessage)
  }
  return { state: "succeeded" }
}

export interface RunActivityInput {
  status: AppRun["status"]
  error?: string
  sessions: readonly Activity[]
  /** Agents of a background sequence not started yet: `pending` while the
   *  sequence is still advancing, `lost` when nothing will start them. */
  remaining?: "pending" | "lost"
  /** Only the workflow runs this app run owns. */
  workflowRuns?: ReadonlyArray<{ workflowId: string; status: string; startedAt: string }>
}

/** What the whole run is doing: anything still moving wins, then any failure.
 *  A stopped run waits for nothing: only a new turn makes it move again. A
 *  `failed` one can still be waiting: the sweep closes a run as soon as its
 *  session crashes, while that session's automatic restart is on its way. */
export function runActivity(run: RunActivityInput): Activity {
  const first = (state: Activity["state"]): Activity | undefined => run.sessions.find(a => a.state === state)
  const busy = first("busy")
  if (busy) return busy
  if (run.remaining === "pending" && run.status === "running") return { state: "busy", reason: "sequence" }
  if (run.status === "cancelled") return failure("stopped")
  const waiting = first("waiting")
  if (waiting) return waiting
  const workflowRuns = run.workflowRuns ?? []
  if (workflowRuns.some(w => !["done", "failed", "cancelled"].includes(w.status))) return { state: "waiting", reason: "workflow" }

  const errored = first("error")
  if (errored) return errored
  if (run.status === "failed") return failure("failed", run.error)
  if (run.remaining !== undefined) return failure("sequence-interrupted")
  if (run.sessions.length === 0) return failure("no-session")
  // The latest run of each workflow decides, so a workflow run again after a failure counts as repaired.
  const latest = new Map<string, { status: string; startedAt: string }>()
  for (const w of workflowRuns) {
    const known = latest.get(w.workflowId)
    if (known === undefined || w.startedAt >= known.startedAt) latest.set(w.workflowId, w)
  }
  if ([...latest.values()].some(w => w.status !== "done")) return failure("workflow")
  return { state: "succeeded" }
}

/** Background sequences this process is still advancing. */
const advancing = new Set<string>()

/** Remember that `work` is advancing the sequence of `appRunId` until it settles. */
export async function trackSequence(appRunId: string, work: Promise<void>): Promise<void> {
  advancing.add(appRunId)
  try {
    await work
  } finally {
    advancing.delete(appRunId)
  }
}

type SessionRow = SessionActivityInput & { id: string; parentSessionId?: string; continuedTo?: string }

export interface ActivitySessions {
  get(id: string): SessionRow | undefined
  list?(): readonly SessionRow[]
}

/** Read the live sessions of `run` and apply the rule. `sessions` is in the order of `run.sessions`.
 *  Follows a session to its successor, which `status` does not: after a restart
 *  or a migration `status` can be final while `activity` is still `busy`. */
export function readRunActivity(
  run: Pick<AppRun, "appRunId" | "status" | "error" | "sessions" | "sequence">,
  registry: ActivitySessions,
  workflowRuns: NonNullable<RunActivityInput["workflowRuns"]>,
): { run: Activity; sessions: Activity[] } {
  let rows: readonly SessionRow[] | undefined
  /** `childrenBusy` counts sub-agents in a turn; one that is queued, retrying or
   *  itself waiting is still going to report to its parent. */
  const hasActiveChild = (id: string, seen: Set<string>): boolean => {
    rows ??= registry.list?.() ?? []
    return rows.some(child => {
      if (child.parentSessionId !== id || seen.has(child.id)) return false
      seen.add(child.id)
      const { state } = sessionActivity(child)
      return state === "busy" || state === "waiting" || hasActiveChild(child.id, seen)
    })
  }
  const sessions = run.sessions.map(({ sessionId }) => {
    // A session moved by a restart or a migration goes on under another id.
    const id = resolveSuccessor(sid => registry.get(sid), sessionId) ?? sessionId
    const activity = sessionActivity(registry.get(id))
    const settled = activity.state === "succeeded" || activity.reason === "turn-error"
    return settled && hasActiveChild(id, new Set([id])) ? { state: "waiting", reason: "subagent" } as const : activity
  })
  const remaining = run.sequence !== undefined && run.sessions.length < run.sequence.length
    ? (advancing.has(run.appRunId) ? "pending" as const : "lost" as const)
    : undefined
  return {
    sessions,
    run: runActivity({
      status: run.status,
      ...(run.error !== undefined ? { error: run.error } : {}),
      sessions,
      ...(remaining !== undefined ? { remaining } : {}),
      workflowRuns,
    }),
  }
}
