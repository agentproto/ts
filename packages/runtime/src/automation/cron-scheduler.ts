/**
 * Daemon-native cron scheduler — persisted, survives restarts,
 * fires shell-command, agent-spawn, or session-reprompt jobs on a
 * 5-field cron schedule.
 *
 * Design decisions (see PLAN.md for rationale):
 *
 * ONE TICK LOOP (not one setInterval per job): a single 20-second interval
 * scans all active jobs, fires any whose `nextRunAt` has passed, recomputes
 * `nextRunAt`, and deactivates one-shot jobs after firing. Avoids timer
 * leaks/drift as jobs accumulate.
 *
 * COMMAND ALLOWLIST: `command` action jobs go through the same
 * `loadAllowlist` / basename check that `command_execute` uses — one
 * enforcement path, not two.
 *
 * SKIPPED FIRES: if the daemon was down past a fire time, the skipped
 * executions are NOT backfilled one by one. One-shot jobs that were missed
 * while the daemon was down are fired immediately on the next tick after
 * restart. A recurring `command` / `tool` job (maintenance-style, no agent
 * spawned) that missed its slot by at most {@link DEFAULT_CATCH_UP_WINDOW_MS}
 * is CAUGHT UP: it fires ONCE on the first tick (however many slots were
 * missed), then resumes its normal schedule. Other recurring kinds resume
 * from "now" unless the job sets `catchUp: true`; `catchUp: false` opts any
 * job out. (A machine that merely sleeps never needed this: the process is
 * alive, so the first tick after wake already fires the overdue slot.)
 *
 * PERSISTENCE: `~/.agentproto/cron-jobs.json` and its `.runs.json` ledger,
 * each saved by atomic write-tmp+rename. The ledger retains the last 50
 * completed fires per job. `nextRunAt` is recomputed from now on load when
 * a past fire time is detected.
 *
 * OUTCOME + HEALTH: an agent-spawning action is no longer judged at spawn.
 * After the spawn, the scheduler follows the session's FIRST turn via the
 * injected `observeTurn` (production: `cron-turn-observer.ts`, over
 * `monitorSessionWait`) and records a real `outcome` (`produced` / `empty` /
 * `errored` / `timeout`) with output tokens and duration. N consecutive
 * non-productive runs (default 2, per-job `maxConsecutiveFailures`) pause the
 * job with a `pausedReason`. The spawn lease is released before the
 * observation; a separate `observing` lease stops a re-fire while a previous
 * run is still being followed.
 *
 * EVENTS: `cron:fired`, `cron:succeeded`, `cron:failed`, `cron:unhealthy`
 * emitted on the shared SessionEventBus so outcomes are visible via
 * session_events_poll / session_monitor — no separate notification path.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { planMissedFire } from "../cron/missed-fire.js"
export { DEFAULT_CATCH_UP_WINDOW_MS, shouldCatchUpMissedFire, planMissedFire, type MissedFirePlan } from "../cron/missed-fire.js"
import { randomUUID } from "node:crypto"
import { join, dirname, basename } from "node:path"
import {
  mkdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
} from "node:fs"
import { Cron } from "croner"
import { loadAllowlist, runCommand } from "../command-tools.js"
import { SESSION_ID_ENV, WORKSPACE_SLUG_ENV, mintSessionId, type SessionDescriptor, type SessionsRegistry } from "../sessions/contract.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { AgentAdapterLister, AgentAdapterResolver } from "../http/http-adapter-types.js"
import type { SandboxProviderResolver } from "../sandbox/adapters.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { isRetired, resolveSuccessor } from "./session-retirement.js"
import { toAgentStartCall } from "../spawn/agent-start-schema.js"
import { isCronCreator, type CronCreator } from "./cron-creator.js"
import { createSessionMessage } from "../messaging/session-message.js"
import {
  assertCronActionAllowed,
  assertCronAdapterResolvable,
  CRON_AGENT_TARGET_PREFIX,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_OBSERVE_TIMEOUT_MS,
  isCronNotify,
  mergeCronAction,
  normalizeCronAction,
  normalizeCronNotify,
  parseCronAction,
  summarizeCronOutcome,
  type CronAction,
  type CronActionPatch,
  type CronAdapterCheckDeps,
  type CronNotify,
  type CronRun,
  type CronRunOutcome,
  type CronRunsPage,
  type CronTurnObservation,
} from "./cron-action.js"

export {
  assertCronActionAllowed,
  assertCronAdapterResolvable,
  CRON_AGENT_TARGET_PREFIX,
  cronActionSchema,
  cronJobHealth,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  DEFAULT_OBSERVE_TIMEOUT_MS,
  isCronNotify,
  isSelfSchedulingTool,
  normalizeCronAction,
} from "./cron-action.js"
export type {
  CronAction,
  CronActionPatch,
  CronAdapterCheckDeps,
  CronJobHealth,
  CronNotify,
  CronRun,
  CronRunOutcome,
  CronRunsPage,
  CronTurnObservation,
} from "./cron-action.js"

export type { CronCreator }

// ── Public types ─────────────────────────────────────────────────────

export interface CronJob {
  id: string
  label?: string
  /** 5-field cron expression in local time (minute hour day-of-month month day-of-week). */
  schedule: string
  /** IANA tz database name the schedule is interpreted in. Defaults to host local time. */
  timezone?: string
  /** When false, the job fires once then deactivates (one-shot). Default true. */
  recurring: boolean
  action: CronAction
  /** How loudly this job's success is heard: absent means `always`. Only a
   *  `kind:"command"` job's successful exit uses it. */
  notify?: CronNotify
  createdAt: string
  /** When false, the job will not fire. */
  active: boolean
  /** A one-shot job has fired and will not fire again unless explicitly resumed. */
  finished?: boolean
  nextRunAt?: string
  lastRunAt?: string
  lastResult?: { ok: boolean; summary: string }
  /**
   * Real outcome of the LAST completed run (see {@link CronRunOutcome}),
   * maintained alongside the ledger so `cron_list` can report health without
   * reading run history. Absent on jobs created before this field existed.
   */
  lastOutcome?: CronRunOutcome
  /**
   * Consecutive non-productive runs since the last `produced` one. Reset to 0
   * by a produced run (and on an explicit resume). Absent means 0.
   */
  consecutiveFailures?: number
  /**
   * Set when the health check auto-paused the job; cleared when an operator
   * resumes it. Free-text so the reason survives a daemon restart.
   */
  pausedReason?: string
  /**
   * Health threshold: pause after this many consecutive non-productive runs.
   * Defaults to {@link DEFAULT_MAX_CONSECUTIVE_FAILURES} (2).
   */
  maxConsecutiveFailures?: number
  /**
   * Per-job bound (ms) on how long to follow a spawned session's first turn
   * before recording `timeout`. Defaults to the scheduler's
   * `observeTimeoutMs` (30 min).
   */
  runTimeoutMs?: number
  /**
   * Missed-fire catch-up for a RECURRING job whose slot passed while the
   * daemon was down. Unset: on for `command` / `tool` actions, off for
   * actions that spawn or prompt an agent. `true` / `false` force it.
   * A caught-up job fires once on the first tick after load.
   */
  catchUp?: boolean
  /** Longest lateness (ms) still caught up; defaults to {@link DEFAULT_CATCH_UP_WINDOW_MS}. */
  catchUpWindowMs?: number
  /**
   * Session id the job belongs to — the creating session's
   * `?callerSessionId=` (a cron job a live agent re-arms for itself). The
   * scheduler deactivates (or relinks to the successor of) a job whose owner
   * is retired/gone on the next tick, so a dead owner's re-arms die with it.
   * Absent for operator/root-created jobs, which live until deleted or
   * (if set) `expiresAt`.
   */
  ownedBy?: string
  /**
   * ISO timestamp after which the job stops firing (deactivated on the next
   * tick). Defaulted to `now + DEFAULT_OWNED_JOB_TTL_MS` when `ownedBy` is set
   * and this is omitted, so an owned job can never outlive its owner forever;
   * absent for unowned jobs (which never expire).
   */
  expiresAt?: string
  /**
   * Who created the job and how well that creator was proven (AIP-46
   * §Session principals), recorded once at creation and never changed by
   * `update`, a pause, a resume or a re-arm. Distinct from {@link ownedBy},
   * which governs the job's lifetime and moves to a successor session.
   * Absent on jobs persisted before this field existed ("not recorded").
   * Not yet used to restrict what a fired job may do.
   */
  createdBy?: CronCreator
}

export interface CronUpdate {
  label?: string | null
  schedule?: string
  timezone?: string | null
  recurring?: boolean
  active?: boolean
  action?: CronActionPatch
  /** Set/replace; `null` clears it (back to `always`). */
  notify?: CronNotify | null
  maxConsecutiveFailures?: number
  runTimeoutMs?: number
  /** Force missed-fire catch-up on (`true`) or off (`false`) — see {@link CronJob.catchUp}. */
  catchUp?: boolean
  /** Set/replace the expiry; `null` clears it (the job never expires). */
  expiresAt?: string | null
}

/**
 * Follows a cron-spawned session until its FIRST turn ends (or a bound
 * elapses) and reports the real outcome. Injected into the scheduler so the
 * turn-end / token-usage observation is unit-testable: production wires a
 * `monitorSessionWait`-backed implementation (`cron-turn-observer.ts`),
 * tests pass a stub.
 */
export type CronTurnObserver = (input: {
  sessionId: string
  jobId: string
  /** Hard bound on the wait — the run records `timeout` past it. */
  timeoutMs: number
}) => Promise<CronTurnObservation>

/**
 * Default `expiresAt` window for an `ownedBy` job created without one. A
 * deliberately generous backstop (NOT the sibling loop plan's 24h): the
 * owner-retirement check below is what makes a dead owner's jobs die with it,
 * while this only bounds a job whose owner row lingers. It must comfortably
 * outlive a daily self-renewal (a coach re-arming tomorrow's reminder), so
 * 24h would race the very fire the job exists for.
 */
export const DEFAULT_OWNED_JOB_TTL_MS = 7 * 24 * 60 * 60_000

export interface CronScheduler {
  /**
   * Create and persist a new cron job. Validates the schedule expression and,
   * for an agent-spawning action, that its host adapter resolves
   * (`assertCronAdapterResolvable`) — rejects if either is invalid. Returns
   * the created job.
   */
  create(input: {
    label?: string
    schedule: string
    /** IANA tz database name. Defaults to host local time when omitted. */
    timezone?: string
    recurring?: boolean
    action: CronAction
    /** Omitted means `always`. See {@link CronJob.notify}. */
    notify?: CronNotify
    maxConsecutiveFailures?: number
    runTimeoutMs?: number
    catchUp?: boolean
    /** Creating session id — see {@link CronJob.ownedBy}. Defaults the job's
     *  `expiresAt` to `now + DEFAULT_OWNED_JOB_TTL_MS` unless one is given. */
    ownedBy?: string
    /** ISO expiry — see {@link CronJob.expiresAt}. */
    expiresAt?: string
    /** The creating principal — see {@link CronJob.createdBy}. */
    createdBy?: CronCreator
  }): Promise<CronJob>

  list(): CronJob[]
  get(id: string): CronJob | undefined

  /**
   * Live run state for one job: `running` is true while a spawn or an
   * observation lease is held, and `runningSessionId` is the session the
   * in-flight run acts on: the one it spawned, or the one it re-prompts, as
   * soon as it is known. An unknown id returns
   * `{ running: false }`.
   */
  runState(id: string): { running: boolean; runningSessionId?: string }

  /**
   * Re-point every `prompt-session` job that named `fromSessionId` at
   * `toSessionId`: the cron RE-ARM a session restart needs. A restart
   * retires the old row and continues the same conversation under a NEW id,
   * so a job still naming the old id would fail its next tick with "session
   * not found" instead of following the conversation.
   *
   * Agent-LABEL targets (`action.agent`) are left alone on purpose: they
   * are resolved at FIRE time against whichever live session carries the
   * label, so they already survive a restart.
   *
   * Returns the ids of the jobs that were re-armed (empty when none
   * matched). The change is persisted with the rest of the job file.
   */
  rearmSessionTarget(fromSessionId: string, toSessionId: string): string[]
  update(id: string, patch: CronUpdate): Promise<CronJob>
  runs(input?: { jobId?: string; limit?: number; cursor?: string }): CronRunsPage

  /**
   * Permanently remove a job. Throws if not found.
   */
  delete(id: string): void

  /**
   * Manually fire a job immediately, bypassing its schedule.
   *
   * `wait` defaults to true: resolves once the run is finalized and carries
   * the job's lastResult. With `wait: false` it resolves as soon as the
   * action is dispatched (the spawn lease is released), leaving the
   * observation of the spawned session and the ledger write running in the
   * background.
   *
   * `fired` is false when a spawn or an observation is already in progress
   * for this job: nothing new was started.
   */
  run(id: string, opts?: { wait?: boolean }): Promise<CronRunHandle>

  /** Clean up: stop the tick interval. */
  shutdown(): void
}

/** What a manual `run()` started (or refused), and the outcome when it waited. */
export interface CronRunHandle {
  fired: boolean
  /** The session the action produced, or the one already in flight when
   *  `fired` is false. */
  sessionId?: string
  /** The job's lastResult, only when the caller waited for the run to finish. */
  result?: CronJob["lastResult"]
}

// ── Internal state ───────────────────────────────────────────────────

interface JobState {
  job: CronJob
  /** Live croner instance — kept for nextDate() queries and released when deleted. */
  cronInstance?: Cron
  /**
   * In-memory execution lease. A slow action must not be re-fired by the
   * 20-second tick while its `nextRunAt` still points at the elapsed slot.
   * Deliberately not persisted: after a daemon restart, the normal stale-slot
   * rehydration advances `nextRunAt` to the next scheduled occurrence.
   */
  running?: boolean
  /**
   * Set while a spawned session's first turn is being followed. Distinct from
   * `running`: the spawn lease is released as soon as the action returns so
   * the tick/`update()` aren't blocked for the (up to 30 min) observation —
   * but a job must not re-fire while its previous run is still being
   * observed, so the tick checks this too. Not persisted: an in-flight
   * observation dies with the daemon.
   */
  observing?: boolean
  /**
   * Session the in-flight run acts on (the one it spawned, or the one it
   * re-prompts), surfaced by `runState()` / `cron_get`. Set as soon as the
   * action reports it and cleared when the run is finalized. Not persisted:
   * it dies with the run.
   */
  runningSessionId?: string
}

// ── Factory ──────────────────────────────────────────────────────────

const DEFAULT_PERSIST_PATH = (): string =>
  join(agentprotoHome(), "cron-jobs.json")

const TICK_INTERVAL_MS = 20_000

const MAX_RUNS_PER_JOB = 50

function ledgerPath(persistPath: string): string {
  return `${persistPath}.runs.json`
}

function loadRuns(path: string): Map<string, CronRun[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map()
    const runs = new Map<string, CronRun[]>()
    for (const [jobId, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        runs.set(jobId, value.filter((run): run is CronRun =>
          run && typeof run.runId === "string" && run.jobId === jobId &&
          typeof run.startedAt === "string" && typeof run.endedAt === "string" &&
          typeof run.ok === "boolean" && typeof run.result === "string",
        ).slice(-MAX_RUNS_PER_JOB))
      }
    }
    return runs
  } catch {
    return new Map()
  }
}

function saveRuns(runs: Map<string, CronRun[]>, path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(runs), null, 2) + "\n", "utf8")
    renameSync(tmp, path)
  } catch {
    // Match job persistence: a disk failure must not crash the daemon.
  }
}

// ── Persistence helpers ──────────────────────────────────────────────

function loadJobs(persistPath: string): Map<string, JobState> {
  const result = new Map<string, JobState>()
  if (!existsSync(persistPath)) return result
  let raw: string
  try {
    raw = readFileSync(persistPath, "utf8")
  } catch {
    return result
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Malformed — start empty (documented: not an error).
    return result
  }
  if (!Array.isArray(parsed)) return result
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as CronJob).id !== "string" ||
      typeof (item as CronJob).schedule !== "string"
    )
      continue
    const job = item as CronJob
    // Normalize the `prompt-session` target on load too, so a persisted
    // `sessionId: "agent:<label>"` (hand-edited cron-jobs.json) becomes an
    // agent-label target. A malformed action is left as it is — it fails
    // loudly at fire time instead of breaking the boot.
    if (job.action && job.action.kind === "prompt-session") {
      try {
        job.action = normalizeCronAction(job.action)
      } catch {
        // Keep the persisted action; the tick reports the problem.
      }
    }
    // Ensure required fields have defaults for forward-compat.
    job.recurring = job.recurring ?? true
    job.active = job.active ?? true
    // A persisted unknown notify value falls back to the absent (= always)
    // meaning instead of making the whole job file suspect.
    if (job.notify !== undefined && !isCronNotify(job.notify)) job.notify = undefined
    // A malformed persisted creator is dropped (the job reads as "not recorded")
    // rather than making the whole job file suspect.
    if (job.createdBy !== undefined && !isCronCreator(job.createdBy)) delete job.createdBy
    if (job.finished === undefined && !job.recurring && !job.active && !!job.lastRunAt) {
      job.finished = true
    }
    result.set(job.id, { job })
  }
  return result
}

function saveJobs(jobs: Map<string, JobState>, persistPath: string): void {
  try {
    mkdirSync(dirname(persistPath), { recursive: true })
    const payload =
      JSON.stringify(
        Array.from(jobs.values()).map(s => s.job),
        null,
        2,
      ) + "\n"
    const tmp = `${persistPath}.tmp.${process.pid}`
    writeFileSync(tmp, payload, "utf8")
    renameSync(tmp, persistPath)
  } catch {
    // Best-effort — a write failure must not crash the daemon.
  }
}

// ── Croner helpers ───────────────────────────────────────────────────

/**
 * Parse a 5-field cron expression and return a dormant Cron instance
 * (not scheduled — we drive ticks manually for the one-loop pattern).
 * Throws `SyntaxError` if the expression is invalid.
 */
function parseCron(schedule: string, timezone?: string): Cron {
  // Validate by constructing a paused instance.
  // croner throws `SyntaxError` for bad patterns.
  return new Cron(schedule, { paused: true, ...(timezone ? { timezone } : {}) })
}

/** Renders a CallToolResult-shaped value (or anything else) to {ok, summary}. */
function summarizeToolResult(result: unknown): { ok: boolean; summary: string } {
  if (result && typeof result === "object" && "content" in result) {
    const r = result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
    const text = (r.content ?? [])
      .map(c => c.text ?? "")
      .join("\n")
      .trim()
    return { ok: !r.isError, summary: text || (r.isError ? "tool call failed" : "ok") }
  }
  return { ok: true, summary: JSON.stringify(result ?? null) }
}

function nextFireDate(cronInstance: Cron): Date | null {
  return cronInstance.nextRun() ?? null
}

// ── Factory function ─────────────────────────────────────────────────

export function createCronScheduler(opts: {
  sessionEvents: SessionEventBus
  registry: SessionsRegistry
  resolveAgentAdapter?: AgentAdapterResolver
  /** Resolves the sandbox provider when a `prompt-session` cron job revives
   *  a dead sandbox session (same seam as `RestartAgentSessionOptions`). */
  resolveSandboxProvider?: SandboxProviderResolver
  /** Daemon's own `/mcp` base URL — threaded into `restartAgentSession` for
   *  the `prompt-session` action's auto-resume of a dead session, so the
   *  revived session's `mcpServers` re-stamps `callerSessionId` with its OWN
   *  fresh id instead of the dead session's — see
   *  `RestartAgentSessionOptions.daemonMcpUrl`'s doc (session-restart-core.ts). */
  daemonMcpUrl?: string
  /**
   * In-process caller for ANY registered daemon MCP tool by name — powers
   * `kind:"tool"` actions. See `dispatchTool` in `index.ts` (reaches into
   * an internal `McpServer`'s `_registeredTools` map; same cast as
   * `tools/__tests__/tool-subset.test.ts`). Omitted → `kind:"tool"` jobs fail
   * clearly at fire time rather than silently no-op'ing.
   */
  dispatchTool?: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
  /** Wording-only helpers for the create-time adapter check — see `assertCronAdapterResolvable`. */
  getAuthProfile?: CronAdapterCheckDeps["getAuthProfile"]
  listAgentAdapters?: AgentAdapterLister
  /** Workspace dir — used for the command allowlist. */
  workspace: string
  /** Absolute path for the persistence file. Defaults to ~/.agentproto/cron-jobs.json */
  persistPath?: string
  /**
   * Enable filesystem persistence. Defaults to `true` when `persistPath` is
   * explicitly supplied, `false` otherwise. Production code passes persist:true.
   */
  persist?: boolean
  /**
   * Follow a spawned session's first turn to a real outcome. Omitted → a
   * successful spawn is recorded as `produced` (the pre-health-check
   * behaviour), which keeps unit tests and any caller that doesn't wire the
   * daemon's turn observer working unchanged.
   */
  observeTurn?: CronTurnObserver
  /** Default bound (ms) on the turn observation. Defaults to 30 min. */
  observeTimeoutMs?: number
}): CronScheduler {
  const { sessionEvents, registry, resolveAgentAdapter, resolveSandboxProvider, daemonMcpUrl, dispatchTool, workspace } = opts
  const observeTurn = opts.observeTurn
  const observeTimeoutMs = opts.observeTimeoutMs ?? DEFAULT_OBSERVE_TIMEOUT_MS
  const persistPath = opts.persistPath ?? DEFAULT_PERSIST_PATH()
  const shouldPersist = opts.persist ?? (opts.persistPath !== undefined)

  const jobs = shouldPersist ? loadJobs(persistPath) : new Map<string, JobState>()
  const runHistory = shouldPersist ? loadRuns(ledgerPath(persistPath)) : new Map<string, CronRun[]>()
  const appendRun = (run: CronRun): void => {
    const history = runHistory.get(run.jobId) ?? []
    history.push(run)
    if (history.length > MAX_RUNS_PER_JOB) history.splice(0, history.length - MAX_RUNS_PER_JOB)
    runHistory.set(run.jobId, history)
    if (shouldPersist) saveRuns(runHistory, ledgerPath(persistPath))
  }

  // Rehydrate cronInstance for every loaded job and recompute nextRunAt if stale.
  for (const state of jobs.values()) {
    if (!state.job.active) continue
    try {
      const inst = parseCron(state.job.schedule, state.job.timezone)
      state.cronInstance = inst
      // If the stored nextRunAt is in the past (daemon was down), recompute
      // from the cron schedule — this gives the next scheduled occurrence
      // *after now*, not an immediate fire. Skipped executions during
      // downtime are intentionally not backfilled (documented behaviour).
      const storedNext = state.job.nextRunAt ? new Date(state.job.nextRunAt) : null
      const loadedAt = new Date()
      if (storedNext && storedNext <= loadedAt) {
        const plan = planMissedFire(state.job, storedNext, loadedAt)
        if (plan.action === "fire") {
          // Keep the overdue slot: the first tick fires it once, `fireJob`
          // then advances `nextRunAt` (recurring) or retires it (one-shot).
        } else if (plan.action === "advance") {
          state.job.nextRunAt = nextFireDate(inst)?.toISOString()
        } else {
          state.job.active = false
          state.job.finished = true
          state.job.pausedReason = plan.reason
          state.job.nextRunAt = undefined
          state.cronInstance?.stop()
          state.cronInstance = undefined
        }
      } else if (!storedNext) {
        state.job.nextRunAt = nextFireDate(inst)?.toISOString()
      }
    } catch {
      // Bad stored schedule — deactivate the job so it doesn't block boot.
      state.job.active = false
    }
  }
  if (shouldPersist) saveJobs(jobs, persistPath)

  const persistNow = (): void => {
    if (shouldPersist) saveJobs(jobs, persistPath)
  }

  /**
   * Why an active job should be retired before it fires again, or undefined.
   * Expiry is a plain cap. Ownership mirrors the `prompt-session` successor
   * path: a retired owner's jobs relink to a live successor, otherwise the
   * owner is gone and its re-arms die with it.
   */
  const ownerRetirement = (state: JobState): string | undefined => {
    const { job } = state
    if (job.expiresAt && Date.parse(job.expiresAt) <= Date.now()) {
      return `expired at ${job.expiresAt}`
    }
    const owner = job.ownedBy
    if (!owner) return undefined
    const desc = registry.get(owner)
    if (!desc) return `owner session '${owner}' is gone`
    if (!isRetired(desc)) return undefined
    const successorId = resolveSuccessor(id => registry.get(id), desc.id)
    const successor = successorId ? registry.get(successorId) : undefined
    if (
      successorId &&
      successor &&
      (successor.status === "running" || successor.status === "starting")
    ) {
      job.ownedBy = successorId
      persistNow()
      return undefined
    }
    return `owner session '${owner}' retired with no live successor`
  }

  /** Deactivate a job the scheduler no longer holds (expired / orphaned). */
  const retire = (state: JobState, reason: string): void => {
    state.job.active = false
    state.job.pausedReason = reason
    state.cronInstance?.stop()
    state.cronInstance = undefined
    persistNow()
  }

  // ── Agent-label target resolution (fire time) ─────────────────────

  /**
   * True when a session carries the given agent label. The mutable spawn
   * `label` (the field the registry's own dedupe-by-label check keys on) and
   * the daemon-stamped immutable `operatorLabel` both count — the operator's
   * handle for an agent is either of them. Exact match, case-insensitive.
   */
  const labelMatches = (desc: SessionDescriptor, want: string): boolean => {
    const w = want.trim().toLowerCase()
    if (!w) return false
    const label = desc.label?.trim().toLowerCase()
    const operator = desc.operatorLabel?.trim().toLowerCase()
    return label === w || operator === w
  }

  /** Newest first — the registry's own "most recently started" ordering. */
  const byStartedDesc = (a: SessionDescriptor, b: SessionDescriptor): number =>
    (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id)

  const isLive = (desc: SessionDescriptor | undefined): desc is SessionDescriptor =>
    !!desc && !isRetired(desc) && (desc.status === "running" || desc.status === "starting")

  /** Every session (archived ones included) carrying the given label. */
  const sessionsWithLabel = (label: string): SessionDescriptor[] => {
    if (typeof registry.list !== "function") return []
    const all = registry.list({ includeArchived: true })
    return all.filter(d => labelMatches(d, label)).sort(byStartedDesc)
  }

  type LabelTarget =
    | { kind: "live"; desc: SessionDescriptor }
    | { kind: "successor"; desc: SessionDescriptor; from: SessionDescriptor }
    | { kind: "restart"; desc: SessionDescriptor }

  /**
   * Resolve an agent label to the session the job should prompt, at FIRE
   * time:
   *
   *   1. the newest LIVE session with that label (a relaunched agent keeps
   *      its label and gets a new id — this is what makes the job survive
   *      the relaunch);
   *   2. otherwise, a retired session's live successor (the successor chain
   *      the id path already follows);
   *   3. otherwise, an ENDED (not retired) session — revived through the
   *      same restart path the id path uses for a dead process;
   *   4. otherwise the tick fails, naming the label.
   */
  const resolveLabelTarget = (label: string, jobId: string): LabelTarget => {
    const candidates = sessionsWithLabel(label)
    const live = candidates.find(d => isLive(d))
    if (live) return { kind: "live", desc: live }

    for (const d of candidates) {
      if (!isRetired(d)) continue
      const successorId = resolveSuccessor(id => registry.get(id), d.id)
      const successor = successorId ? registry.get(successorId) : undefined
      if (isLive(successor)) {
        return { kind: "successor", desc: successor, from: d }
      }
    }

    const dead = candidates.find(d => !isRetired(d) && d.processAlive === false)
    if (dead) return { kind: "restart", desc: dead }

    throw new Error(
      `cron job '${jobId}': no session matches agent label '${label}'` +
        (candidates.length > 0
          ? ` (${candidates.length} session(s) carry it, none alive)`
          : " (no session carries that label)"),
    )
  }

  // ── Action executor ───────────────────────────────────────────────

  /**
   * A tick that lands on a session that is mid-turn is parked in that
   * session's prompt queue and delivered when the turn ends, instead of
   * being dropped. The dedupe key is the job id plus the slot the tick was
   * scheduled for (`nextRunAt` is only advanced after the spawn), so two
   * ticks of the same slot never queue twice. Returns the run summary.
   */
  const queueBusyTick = async (job: CronJob, sessionId: string, prompt: string): Promise<string> => {
    const res = await registry.enqueuePrompt(sessionId, prompt, {
      queue: true,
      source: "cron",
      origin: job.id,
      dedupeKey: `cron:${job.id}:${job.nextRunAt ?? job.lastRunAt ?? "now"}`,
    })
    if (res.duplicate || res.delivery === "duplicate") {
      return `session ${sessionId} busy (mid-turn), tick already queued`
    }
    if (res.queued) return `session ${sessionId} busy (mid-turn), tick queued`
    return `re-prompted session ${sessionId}`
  }

  /**
   * Sends the prompt, but when two ticks target the same session within the
   * same few milliseconds the busy flag the caller read can be stale: the
   * first tick has already started its turn while the flag is not yet set.
   * `sendPrompt` then refuses with a "mid-turn" error. That is the same
   * situation as a busy session, so park the tick in the queue instead of
   * failing the job. Returns the queued summary, or undefined when the
   * prompt was sent directly.
   */
  const sendPromptOrQueue = async (
    job: CronJob,
    sessionId: string,
    prompt: string,
  ): Promise<string | undefined> => {
    try {
      await registry.sendPrompt(sessionId, prompt, { source: "cron" })
      return undefined
    } catch (err) {
      if (err instanceof Error && /is mid-turn/.test(err.message)) {
        return await queueBusyTick(job, sessionId, prompt)
      }
      throw err
    }
  }

  const executeAction = async (
    job: CronJob,
  ): Promise<{ ok: boolean; summary: string; sessionId?: string; observe?: boolean }> => {
    const action = job.action

    if (action.kind === "command") {
      const allowlist = await loadAllowlist(workspace)
      const baseName = basename(action.command)
      if (!allowlist.has(baseName)) {
        const allowed = [...allowlist].sort().join(", ") || "(empty)"
        throw new Error(
          `cron job '${job.id}': command '${baseName}' is not in the allowlist. ` +
            `Add it to ${workspace}/.agentproto/allowed-commands.json. Currently allowed: ${allowed}.`,
        )
      }
      const cwd = action.cwd ?? workspace
      // Minted BEFORE the spawn — same rule as command_execute
      // (command-tools.ts) — so it can be injected as AGENTPROTO_SESSION_ID
      // into the command's own env and re-used (not re-minted) below.
      const commandSessionId = mintSessionId()
      const result = await runCommand({
        command: action.command,
        args: action.args ?? [],
        cwd,
        timeoutMs: action.timeoutMs ?? 60_000,
        env: {
          [SESSION_ID_ENV]: commandSessionId,
          [WORKSPACE_SLUG_ENV]: "default",
        },
      })
      // Same session-based record as command_execute — cron "command" jobs
      // already share its allowlist + runCommand ("one enforcement path,
      // not two"), so they share its `kind:"command"` audit trail too:
      // the fired job gets its own session row in command_list/session_list,
      // not just a line in `job.lastResult`.
      registry.recordCommand({
        id: commandSessionId,
        workspaceSlug: "default",
        cwd,
        command: action.command,
        args: action.args ?? [],
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.truncated ? { truncated: true } : {}),
        label: `cron:${job.id}`,
        // Same origin the agent-action branch below already stamps. No
        // `callerSessionId`: a cron tick is a daemon timer callback, not
        // itself a SessionDescriptor — there's no real session id to
        // attribute this to, and `job.id` (already in `label`) isn't one.
        origin: "cron",
      })
      if (result.exitCode !== 0) {
        throw new Error(
          `command exited with code ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || "(no output)"}`,
        )
      }
      const summary = result.stdout.trim() || `exit 0 (${result.durationMs}ms)`
      return { ok: true, summary }
    }

    if (action.kind === "prompt-session") {
      // ── Agent-label target (`agent:<label>`) ──────────────────────
      // Resolved at FIRE time, so the job survives the target session
      // being relaunched under a new id: the label rides along, the id
      // does not. The label comes from the action's `agent` field, or from
      // the `agent:<label>` spelling in `sessionId` (a hand-edited
      // cron-jobs.json, say).
      const labelTarget =
        action.agent ??
        (action.sessionId && action.sessionId.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)
          ? action.sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim()
          : undefined)
      if (labelTarget) {
        const label = labelTarget
        const target = resolveLabelTarget(label, job.id)
        if (target.kind === "restart") {
          // Same restart path the id path uses for a dead process: the
          // agent is revived (agent-cli resume, never a PTY-native one —
          // the job needs `sendPrompt` on the result) and re-prompted.
          if (!resolveAgentAdapter) {
            throw new Error(
              `cron job '${job.id}': agent label '${label}' resolves to session ` +
                `'${target.desc.id}', which is not alive, and agent restart is not ` +
                "enabled (no resolveAgentAdapter)",
            )
          }
          const restarted = await restartAgentSession(
            registry,
            resolveAgentAdapter,
            target.desc,
            {
              forceAgentResume: true,
              ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
              ...(daemonMcpUrl ? { daemonMcpUrl } : {}),
            },
          )
          await registry.sendPrompt(restarted.desc.id, action.prompt, { source: "cron" })
          return {
            ok: true,
            sessionId: restarted.desc.id,
            // A re-prompt is not a spawned session's first turn — don't
            // hand it to the turn observer.
            observe: false,
            summary:
              `agent label '${label}' → session '${target.desc.id}' was gone — ` +
              `resumed as '${restarted.desc.id}' ` +
              `(${restarted.resumeVia || "fresh spawn, no continuity"}) and re-prompted`,
          }
        }
        if (target.desc.busy) {
          const queued = await queueBusyTick(job, target.desc.id, action.prompt)
          return {
            ok: true,
            sessionId: target.desc.id,
            observe: false,
            summary: `agent label '${label}' → ${queued}`,
          }
        }
        const queuedLate = await sendPromptOrQueue(job, target.desc.id, action.prompt)
        if (queuedLate) {
          return {
            ok: true,
            sessionId: target.desc.id,
            observe: false,
            summary: `agent label '${label}' → ${queuedLate}`,
          }
        }
        return {
          ok: true,
          sessionId: target.desc.id,
          observe: false,
          summary:
            target.kind === "successor"
              ? `agent label '${label}' → session '${target.from.id}' is retired — ` +
                  `re-prompted its successor '${target.desc.id}'`
              : `agent label '${label}' → re-prompted session ${target.desc.id}`,
        }
      }

      // ── Session-id target (unchanged) ────────────────────────────
      const desc = registry.get(action.sessionId!)
      if (!desc) {
        throw new Error(
          `cron job '${job.id}': session '${action.sessionId}' not found`,
        )
      }
      if (desc.status !== "running" && desc.status !== "starting" && isRetired(desc)) {
        // A retired session is never revived — in place or under a new id.
        // Follow its successor when it is alive; otherwise fail the tick.
        const successorId = resolveSuccessor(sid => registry.get(sid), desc.id)
        const successor = successorId ? registry.get(successorId) : undefined
        if (
          successorId &&
          successor &&
          (successor.status === "running" || successor.status === "starting")
        ) {
          action.sessionId = successorId
          await registry.sendPrompt(successorId, action.prompt, { source: "cron" })
          return {
            ok: true,
            summary: `session '${desc.id}' is retired — re-prompted its successor '${successorId}'`,
          }
        }
        throw new Error(
          `cron job '${job.id}': session '${desc.id}' is retired and was not revived` +
            (successorId ? ` (continued as '${successorId}', which is not alive)` : ""),
        )
      }
      if (desc.processAlive === false) {
        if (!resolveAgentAdapter) {
          throw new Error(
            `cron job '${job.id}': session '${action.sessionId}' is not alive and agent ` +
              "restart is not enabled (no resolveAgentAdapter)",
          )
        }
        const restarted = await restartAgentSession(
          registry,
          resolveAgentAdapter,
          desc,
          // A cron `prompt-session` job needs `sendPrompt` on the
          // result, which only an agent-cli session has — never let
          // decideRestartStrategy hand back a PTY-native resume (e.g.
          // claude-code's `claude --resume`) here.
          {
            forceAgentResume: true,
            ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
            ...(daemonMcpUrl ? { daemonMcpUrl } : {}),
          },
        )
        action.sessionId = restarted.desc.id
        await registry.sendPrompt(restarted.desc.id, action.prompt, { source: "cron" })
        return {
          ok: true,
          summary:
            `session '${desc.id}' was gone — resumed as '${restarted.desc.id}' ` +
            `(${restarted.resumeVia || "fresh spawn, no continuity"}) and re-prompted`,
        }
      }
      if (desc.busy) {
        return {
          ok: true,
          summary: await queueBusyTick(job, action.sessionId!, action.prompt),
        }
      }
      // Same underlying call as the agent_prompt MCP tool / POST
      // /sessions/:id/prompt — re-prompts the existing session in place
      // rather than spawning a new one.
      const queuedLate = await sendPromptOrQueue(job, action.sessionId!, action.prompt)
      if (queuedLate) return { ok: true, summary: queuedLate }
      return {
        ok: true,
        summary: `re-prompted session ${action.sessionId}`,
      }
    }

    if (action.kind === "tool") {
      if (!dispatchTool) {
        throw new Error(
          `cron job '${job.id}': tool action requires dispatchTool to be wired`,
        )
      }
      assertCronActionAllowed(action)
      const result = await dispatchTool(action.tool, action.inputs ?? {})
      const { ok, summary } = summarizeToolResult(result)
      if (!ok) {
        throw new Error(`cron job '${job.id}': tool '${action.tool}' failed: ${summary}`)
      }
      let sessionId: string | undefined
      if (action.tool === "agent_start") {
        try {
          const body = JSON.parse(summary) as { id?: unknown }
          if (typeof body.id === "string") sessionId = body.id
        } catch { /* The tool result may be plain text. */ }
      }
      return { ok: true, summary: `tool '${action.tool}': ${summary}`, sessionId }
    }

    // action.kind === "agent" — lowered to the real `agent_start` handler
    // (auth profile, role, worktree, dedupe, validation) exactly like a live
    // call, rather than a parallel spawn path here.
    if (!dispatchTool) {
      throw new Error(
        `cron job '${job.id}': agent action requires dispatchTool to be wired`,
      )
    }
    const { kind: _kind, ...fields } = action
    // Same default cwd the scheduler has always used, unless the job names
    // its own location (cwd, workspaceSlug, or a preset that may pin one).
    if (!fields.cwd && !fields.workspaceSlug && !fields.presetId) fields.cwd = workspace
    const call = toAgentStartCall(fields, { origin: `cron:${job.id}`, context: `cron job '${job.id}'` })
    const result = await dispatchTool(call.tool, call.inputs)
    const { ok, summary } = summarizeToolResult(result)
    if (!ok) {
      throw new Error(`cron job '${job.id}': agent_start failed: ${summary}`)
    }
    let sessionId: string | undefined
    try {
      const body = JSON.parse(summary) as { id?: unknown }
      if (typeof body.id === "string") sessionId = body.id
    } catch {
      // Non-JSON body — fall through to the raw summary.
    }
    return {
      ok: true,
      sessionId,
      summary: sessionId
        ? `spawned session ${sessionId} (harness=${action.harness ?? action.adapter ?? "preset"})`
        : `agent_start: ${summary}`,
    }
  }

  // ── Fire a job ────────────────────────────────────────────────────

  /**
   * Tell the job's own session that it was auto-paused, once per pause (the
   * caller sits inside the `active -> paused` transition). The addressee is
   * the owner session, else a session creator; a job made by the operator or
   * the system has no session to tell and is surfaced by `daemon_health`
   * (`cron.pausedJobs`) and the `cron:unhealthy` webhook instead. `fyi`
   * urgency: it lands in the inbox without waking anything. Best effort, a
   * delivery failure never affects the run ledger.
   */
  const promptTargetSessionId = (job: CronJob): string | undefined => {
    const action = job.action
    if (action.kind !== "prompt-session") return undefined
    const label =
      action.agent ??
      (action.sessionId && action.sessionId.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)
        ? action.sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim()
        : undefined)
    if (!label) return action.sessionId
    try {
      const target = resolveLabelTarget(label, job.id)
      return target.kind === "restart" ? undefined : target.desc.id
    } catch {
      return undefined
    }
  }

  const notifyAutoPause = (job: CronJob, reason: string): void => {
    // A job made by an operator or a service has no owner session: fall back
    // to the session its prompt targets, so a pause is never silent.
    const to =
      job.ownedBy ??
      (job.createdBy?.kind === "session" ? job.createdBy.sessionId : undefined) ??
      promptTargetSessionId(job)
    if (!to) return
    try {
      const msg = createSessionMessage({
        to,
        from: { relation: "system" },
        kind: "notice",
        urgency: "fyi",
        correlationId: `cron-paused:${job.id}`,
        text: `Cron job ${job.label ?? job.id} was auto-paused and will not fire again until resumed (cron_update active:true): ${reason}`,
        data: { jobId: job.id, ...(job.label ? { label: job.label } : {}), pausedReason: reason },
      })
      void registry.sendMessage(msg, { source: "cron", origin: job.id }).catch(() => {})
    } catch {
      /* oversized data / bad message: best effort */
    }
  }

  /**
   * Record a finished run in the ledger, emit its outcome event, and apply the
   * health check (consecutive-failure counter → auto-pause + `cron:unhealthy`).
   * One place for both the observed and unobserved paths.
   */
  const finalizeRun = (
    state: JobState,
    startedAt: string,
    endedAt: string,
    obs: CronTurnObservation,
    sessionId: string | undefined,
    spawnError: string | undefined,
    fallbackSummary?: string,
  ): void => {
    // The run is over: nothing in flight for `runState()` to report anymore.
    state.runningSessionId = undefined
    const { job } = state
    const outcome = obs.outcome
    const productive = outcome === "produced"
    const summary = summarizeCronOutcome(
      outcome,
      obs,
      sessionId,
      observeTimeoutMs,
      productive ? fallbackSummary : undefined,
    )
    const runError = outcome === "errored" ? (obs.error ?? spawnError ?? summary) : undefined
    appendRun({
      runId: `run_${randomUUID()}`,
      jobId: job.id,
      startedAt,
      endedAt,
      ok: productive,
      ...(sessionId ? { sessionId } : {}),
      result: summary,
      outcome,
      ...(obs.tokensOut !== undefined ? { tokensOut: obs.tokensOut } : {}),
      ...(obs.durationMs !== undefined ? { durationMs: obs.durationMs } : {}),
      ...(obs.reason ? { reason: obs.reason } : {}),
      ...(runError ? { error: runError } : {}),
    })
    // An operator stop is deliberate: it is still recorded below, but it is
    // not reported as a job failure (no `cron:failed` event), and it neither
    // increments the counter nor can trip the auto-pause.
    const stopped = obs.reason === "stopped"
    if (productive) {
      sessionEvents.emit({ type: "cron:succeeded", jobId: job.id, label: job.label, summary, ts: endedAt })
    } else if (!stopped) {
      sessionEvents.emit({ type: "cron:failed", jobId: job.id, label: job.label, error: runError ?? summary, ts: endedAt })
    }
    job.lastResult = { ok: productive, summary }
    job.lastOutcome = outcome

    const max = job.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
    if (productive) {
      job.consecutiveFailures = 0
    } else if (!stopped) {
      job.consecutiveFailures = (job.consecutiveFailures ?? 0) + 1
      if (job.active && job.consecutiveFailures >= max) {
        job.active = false
        job.pausedReason = `auto-paused after ${job.consecutiveFailures} consecutive non-productive runs (last outcome: ${outcome})`
        state.cronInstance?.stop()
        state.cronInstance = undefined
        sessionEvents.emit({
          type: "cron:unhealthy",
          jobId: job.id,
          label: job.label,
          consecutiveFailures: job.consecutiveFailures,
          lastOutcome: outcome,
          reason: job.pausedReason,
          ts: endedAt,
        })
        notifyAutoPause(job, job.pausedReason)
      }
    }
    persistNow()
  }

  /**
   * Spawn phase of one run: takes the leases, executes the action, advances
   * the schedule and starts the observation. Resolves once the action has
   * been dispatched (or refused); `done` settles when the run is finalized.
   */
  const startRun = async (
    state: JobState,
  ): Promise<{ fired: boolean; sessionId?: string; done: Promise<void> }> => {
    // `tick()` intentionally does not await the whole run. Without the spawn
    // lease, a slow agent start leaves nextRunAt in the past and every
    // subsequent tick starts another identical agent before the first one
    // completes. The `observing` lease additionally holds off a re-fire while
    // a previous run is still being followed to its first turn-end.
    if (state.running || state.observing) return { fired: false, done: Promise.resolve() }
    state.running = true

    const { job } = state
    const startedAt = new Date().toISOString()
    job.lastRunAt = startedAt
    sessionEvents.emit({ type: "cron:fired", jobId: job.id, label: job.label, ts: startedAt })

    let result: { ok: boolean; summary: string; sessionId?: string; observe?: boolean }
    let error: string | undefined
    try {
      result = await executeAction(job)
      // Known as soon as the spawn returns; `cron_get` reads it while the
      // observation below is still in flight.
      if (result.sessionId) state.runningSessionId = result.sessionId
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      result = { ok: false, summary: error }
    } finally {
      // The spawn is done — release the execution lease so neither the tick
      // nor `update()` is held for the (potentially long) observation below.
      state.running = false
    }

    // Advance the schedule / deactivate a one-shot right after the spawn, not
    // after the observation: a 30-min observation must not postpone the next
    // scheduled slot. The `observing` lease is what prevents a re-fire.
    if (!job.recurring) {
      job.active = false
      job.finished = true
      job.nextRunAt = undefined
      state.cronInstance?.stop()
      state.cronInstance = undefined
    } else if (state.cronInstance) {
      const next = nextFireDate(state.cronInstance)
      job.nextRunAt = next?.toISOString()
    }
    persistNow()

    const sessionId = result.sessionId
    // `observe: false` (a re-prompt of an existing session) is recorded in
    // the ledger but NOT followed by the turn observer — that observer is
    // for a SPAWNED session's first turn.
    const observe = result.observe ?? true
    if (!error && sessionId && observeTurn && observe) {
      state.observing = true
      const done = (async (): Promise<void> => {
        let obs: CronTurnObservation
        try {
          obs = await observeTurn({
            sessionId,
            jobId: job.id,
            timeoutMs: job.runTimeoutMs ?? observeTimeoutMs,
          })
        } catch (err) {
          obs = { outcome: "errored", error: err instanceof Error ? err.message : String(err) }
        } finally {
          state.observing = false
        }
        finalizeRun(state, startedAt, new Date().toISOString(), obs, sessionId, error)
      })()
      return { fired: true, sessionId, done }
    }

    // No observer wired (or nothing to follow): the action's own success or
    // failure is the outcome. A known `failed` status (command non-zero exit,
    // a tool that reported an error) therefore counts as non-productive too.
    const outcome: CronRunOutcome = error ? "errored" : "produced"
    finalizeRun(
      state,
      startedAt,
      new Date().toISOString(),
      { outcome, ...(error ? { error } : {}) },
      sessionId,
      error,
      result.summary,
    )
    return { fired: true, ...(sessionId ? { sessionId } : {}), done: Promise.resolve() }
  }

  /** One complete run, awaited end to end: the tick's fire path. */
  const fireJob = async (state: JobState): Promise<void> => {
    await (await startRun(state)).done
  }

  // ── Tick loop ─────────────────────────────────────────────────────

  const tick = (): void => {
    const now = new Date()
    for (const state of jobs.values()) {
      if (!state.job.active) continue
      // Retire an expired/orphaned job before it can fire — an owner that is
      // gone (or whose expiry passed) must not keep re-arming reminders.
      const retired = ownerRetirement(state)
      if (retired) {
        retire(state, retired)
        continue
      }
      if (!state.job.nextRunAt) continue
      const fireAt = new Date(state.job.nextRunAt)
      if (fireAt <= now) {
        // Fire asynchronously — tick must not block.
        void fireJob(state).catch(() => {
          // fireJob already handles errors internally; this catch covers
          // the rare case where fireJob itself throws synchronously.
        })
      }
    }
  }

  const tickTimer = setInterval(tick, TICK_INTERVAL_MS)
  tickTimer.unref() // don't keep the process alive on its own

  // ── Public interface ──────────────────────────────────────────────

  return {
    async create({ label, schedule, timezone, recurring = true, action: rawAction, notify: rawNotify, maxConsecutiveFailures, runTimeoutMs, catchUp, ownedBy, expiresAt, createdBy }) {
      assertCronActionAllowed(rawAction)
      const notify = normalizeCronNotify(rawNotify)
      // Normalizes the `agent:<label>` spelling into the action's `agent`
      // field, refuses an action that names two (or zero) targets, and
      // requires every field the action's kind needs (the HTTP create route
      // casts a body, so the check cannot rely on the MCP schema alone).
      const action = parseCronAction(normalizeCronAction(rawAction))
      // Validate schedule — throws SyntaxError if invalid.
      const cronInstance = parseCron(schedule, timezone)
      await assertCronAdapterResolvable(action, {
        resolveAgentAdapter,
        getAuthProfile: opts.getAuthProfile,
        listAgentAdapters: opts.listAgentAdapters,
      })
      const id = `cron_${randomUUID()}`
      const next = nextFireDate(cronInstance)
      const createdAt = new Date()
      // An owned job with no explicit expiry gets a default backstop; an
      // operator/root job (no owner) never expires unless one is given.
      const effectiveExpiresAt =
        expiresAt ??
        (ownedBy
          ? new Date(createdAt.getTime() + DEFAULT_OWNED_JOB_TTL_MS).toISOString()
          : undefined)
      const job: CronJob = {
        id,
        ...(label ? { label } : {}),
        schedule,
        ...(timezone ? { timezone } : {}),
        recurring,
        action,
        ...(notify ? { notify } : {}),
        createdAt: createdAt.toISOString(),
        active: true,
        finished: false,
        nextRunAt: next?.toISOString(),
        ...(maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures } : {}),
        ...(runTimeoutMs !== undefined ? { runTimeoutMs } : {}),
        ...(catchUp !== undefined ? { catchUp } : {}),
        ...(ownedBy ? { ownedBy } : {}),
        ...(effectiveExpiresAt ? { expiresAt: effectiveExpiresAt } : {}),
        ...(createdBy !== undefined ? { createdBy } : {}),
      }
      jobs.set(id, { job, cronInstance })
      persistNow()
      return job
    },

    list() {
      return Array.from(jobs.values()).map(s => s.job)
    },

    get(id) {
      return jobs.get(id)?.job
    },

    runState(id) {
      const state = jobs.get(id)
      if (!state) return { running: false }
      return {
        // Either lease means a run is in flight: the spawn itself, or the
        // observation that follows it.
        running: state.running === true || state.observing === true,
        ...(state.runningSessionId ? { runningSessionId: state.runningSessionId } : {}),
      }
    },

    rearmSessionTarget(fromSessionId, toSessionId) {
      if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return []
      const rearmed: string[] = []
      for (const [id, state] of jobs) {
        const action = state.job.action
        if (!action || action.kind !== "prompt-session") continue
        // A label target rides along with the label, not with an id.
        if (action.agent) continue
        if (action.sessionId !== fromSessionId) continue
        state.job.action = { ...action, sessionId: toSessionId }
        rearmed.push(id)
      }
      if (rearmed.length > 0) persistNow()
      return rearmed
    },

    async update(id, patch) {
      const state = jobs.get(id)
      if (!state) throw new Error(`cron job not found: ${id}`)
      if (state.running) throw new Error(`cron job is running: ${id}`)
      const job = state.job
      const notify =
        patch.notify === undefined ? job.notify : (normalizeCronNotify(patch.notify) ?? undefined)
      const schedule = patch.schedule ?? job.schedule
      const timezone = patch.timezone === null ? undefined : (patch.timezone ?? job.timezone)
      // Merge first (a same-kind patch is partial; a different kind replaces
      // the action), then normalize and require a COMPLETE action: a kind
      // switch carries no fields from the new variant, so it must supply them
      // all. The HTTP PATCH route goes through here too.
      const action = parseCronAction(
        normalizeCronAction(patch.action ? mergeCronAction(job.action, patch.action) : job.action),
      )
      if (!schedule) throw new Error("cron schedule must not be empty")
      assertCronActionAllowed(action)
      const cronInstance = parseCron(schedule, timezone)
      await assertCronAdapterResolvable(action, {
        resolveAgentAdapter,
        getAuthProfile: opts.getAuthProfile,
        listAgentAdapters: opts.listAgentAdapters,
      })
      const active = patch.active ?? job.active
      const next = active ? nextFireDate(cronInstance) : null
      state.cronInstance?.stop()
      state.cronInstance = active ? cronInstance : undefined
      job.schedule = schedule
      job.timezone = timezone
      job.action = action
      job.notify = notify
      job.recurring = patch.recurring ?? job.recurring
      if (patch.label !== undefined) job.label = patch.label === null ? undefined : patch.label
      if (patch.maxConsecutiveFailures !== undefined) job.maxConsecutiveFailures = patch.maxConsecutiveFailures
      if (patch.runTimeoutMs !== undefined) job.runTimeoutMs = patch.runTimeoutMs
      if (patch.catchUp !== undefined) job.catchUp = patch.catchUp
      if (patch.expiresAt !== undefined)
        job.expiresAt = patch.expiresAt === null ? undefined : patch.expiresAt
      job.active = active
      if (active) {
        job.finished = false
        if (patch.active === true) {
          // An explicit resume clears the auto-pause state so a stale failure
          // counter from before the pause can't immediately re-pause the job.
          job.pausedReason = undefined
          job.consecutiveFailures = 0
        }
      }
      job.nextRunAt = next?.toISOString()
      persistNow()
      return job
    },

    runs({ jobId, limit = 20, cursor }: { jobId?: string; limit?: number; cursor?: string } = {}) {
      if (jobId && !jobs.has(jobId)) throw new Error(`cron job not found: ${jobId}`)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new Error("limit must be an integer from 1 to 200")
      }
      const all = (jobId
        ? runHistory.get(jobId) ?? []
        : Array.from(runHistory.values()).flat()
      ).slice().sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
      const start = cursor ? all.findIndex(run => run.runId === cursor) + 1 : 0
      if (cursor && start === 0) throw new Error("invalid cron runs cursor")
      const runs = all.slice(start, start + limit)
      return { runs, ...(start + limit < all.length ? { nextCursor: runs[runs.length - 1]?.runId } : {}) }
    },

    delete(id) {
      const state = jobs.get(id)
      if (!state) throw new Error(`cron job not found: ${id}`)
      state.cronInstance?.stop()
      jobs.delete(id)
      runHistory.delete(id)
      if (shouldPersist) saveRuns(runHistory, ledgerPath(persistPath))
      persistNow()
    },

    async run(id, runOpts) {
      const state = jobs.get(id)
      if (!state) throw new Error(`cron job not found: ${id}`)
      const wait = runOpts?.wait ?? true
      const started = await startRun(state)
      if (!started.fired) {
        // A spawn or an observation is already in progress: no second run is
        // started. The in-flight session is reported, and the caller keeps
        // today's lastResult when it waits.
        return {
          fired: false,
          ...(state.runningSessionId ? { sessionId: state.runningSessionId } : {}),
          ...(wait && state.job.lastResult ? { result: state.job.lastResult } : {}),
        }
      }
      if (!wait) {
        // The observation and the ledger write continue in the background;
        // the outcome is read later with `cron_get` or `cron_runs`.
        void started.done.catch(() => {})
        return { fired: true, ...(started.sessionId ? { sessionId: started.sessionId } : {}) }
      }
      await started.done
      return {
        fired: true,
        ...(started.sessionId ? { sessionId: started.sessionId } : {}),
        ...(state.job.lastResult ? { result: state.job.lastResult } : {}),
      }
    },

    shutdown() {
      clearInterval(tickTimer)
      for (const state of jobs.values()) {
        state.cronInstance?.stop()
      }
    },
  }
}
