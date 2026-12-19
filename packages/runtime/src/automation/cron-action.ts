/**
 * Cron action vocabulary and create-time validation, split out of
 * `cron-scheduler.ts` with no behaviour change:
 *
 * - {@link CronAction} — the action union a job may hold (command / agent /
 *   prompt-session / tool);
 * - {@link CronNotify} and its guard;
 * - {@link normalizeCronAction} (the `agent:<label>` spelling, exactly one
 *   prompt-session target);
 * - {@link isSelfSchedulingTool} / {@link assertCronActionAllowed} (a job may
 *   not schedule cron jobs or mint tools/agents);
 * - {@link assertCronAdapterResolvable} (refuse at create time a job whose
 *   host adapter would only fail at fire time).
 *
 * `cron-scheduler.ts` re-exports every public name below, so existing import
 * paths keep working.
 */

import type { AgentAdapterLister, AgentAdapterResolver } from "../http/http-adapter-types.js"
import { authProfileAsHarnessHint, type AuthProfileLookup } from "../harness-slug-hint.js"
import type { DetachedAgentStartInput } from "../spawn/agent-start-schema.js"

/** How loudly a job's SUCCESS is heard by its followers. Absent means
 *  `always` (the pre-existing behaviour). `onFailure` downgrades a successful
 *  `kind:"command"` run to an fyi digest; a failing command still crashes and
 *  wakes. */
export type CronNotify = "always" | "onFailure"

export function isCronNotify(value: unknown): value is CronNotify {
  return value === "always" || value === "onFailure"
}

export function normalizeCronNotify(value: unknown): CronNotify | undefined {
  if (value === undefined || value === null) return undefined
  if (isCronNotify(value)) return value
  throw new Error(`cron notify must be "always" or "onFailure" (got ${JSON.stringify(value)})`)
}

export type CronAction =
  | {
      kind: "command"
      command: string
      args?: string[]
      cwd?: string
      timeoutMs?: number
    }
  | ({
      // Every `agent_start` field (minus `wait`) — one shared schema, see
      // agent-start-schema.ts. Fired by lowering to an `agent_start` call,
      // so a field added there works here with no extra code. Jobs persisted
      // before this carried only adapter/prompt/cwd/model/mode/
      // permissionHold/options, all still part of the shape.
      kind: "agent"
    } & DetachedAgentStartInput)
  | {
      kind: "prompt-session"
      /**
       * Id of the session to re-prompt. Mutually exclusive with `agent`.
       * A persisted job carrying a plain `sessionId` keeps working exactly
       * as before — the id is followed to its successor / revived in place,
       * as it always was.
       */
      sessionId?: string
      /**
       * Agent-label target: the job re-prompts whichever LIVE session
       * carries this label, resolved at FIRE time (never at create time), so
       * the job survives the target session being relaunched under a new id
       * (a restart / continue-fresh keeps the label, the id changes).
       * Mutually exclusive with `sessionId`.
       */
      agent?: string
      prompt: string
    }
  | {
      // Universal escape hatch: calls ANY daemon MCP tool by name, in-process
      // (see `dispatchTool` below). This is what powers AIP-41 routine
      // `target.tool` (+ the `agent`/`workflow` sugar, which lower to this
      // same kind before reaching the scheduler) — see
      // packages/routine/README.md "Runtime bridge" section.
      kind: "tool"
      /** Registered MCP tool name, e.g. "worktree_gc", "agent_start". */
      tool: string
      inputs?: Record<string, unknown>
    }

/**
 * True for a tool a `kind:"tool"` job must never dispatch: the cron verbs
 * themselves, plus the workspace-authoring verbs (`create_tool` /
 * `delete_tool`, and any `create_*` / `delete_*` authoring verb such as
 * `create_agent`). A job that creates/runs/deletes cron jobs is
 * self-scheduling — one tick can fan out into unbounded persisted jobs — and
 * an unattended job must never mint or remove tools/agents either, so both are
 * refused at create time AND at fire time (a hand-edited cron-jobs.json can't
 * sneak one in). New tools can only be created from a live, gated turn.
 */
export function isSelfSchedulingTool(tool: string): boolean {
  return (
    tool.startsWith("cron_") ||
    tool.startsWith("create_") ||
    tool.startsWith("delete_")
  )
}

/** Throws when `action` is one the scheduler refuses to hold. */
export function assertCronActionAllowed(action: CronAction): void {
  if (action.kind === "tool" && isSelfSchedulingTool(action.tool)) {
    throw new Error(
      `cron action kind "tool" cannot dispatch '${action.tool}': cron jobs may not schedule ` +
        "cron_* (self-scheduling) or create_*/delete_* authoring verbs (unattended tool/agent minting)",
    )
  }
}

/**
 * The CLI/MCP spelling of an agent-label target: `agent:<label>`. Accepted
 * wherever a `prompt-session` target is spelled, and normalized to the
 * action's `agent` field at create time.
 */
export const CRON_AGENT_TARGET_PREFIX = "agent:"

/**
 * Normalize a `prompt-session` action's target and validate it.
 *
 * - `sessionId: "agent:<label>"` becomes `{ agent: "<label>" }` (the
 *   CLI/MCP spelling of the same thing).
 * - Exactly ONE target must be given: a session id OR an agent label, never
 *   both and never neither.
 *
 * A plain `sessionId` job is returned unchanged (minus surrounding
 * whitespace) so persisted jobs keep working exactly as before.
 */
export function normalizeCronAction(action: CronAction): CronAction {
  if (action.kind !== "prompt-session") return action
  let sessionId = action.sessionId?.trim() || undefined
  let agent = action.agent?.trim() || undefined
  if (sessionId && sessionId.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)) {
    if (agent) {
      throw new Error(
        `cron prompt-session action names two targets: sessionId '${sessionId}' and agent label '${agent}' — give exactly one`,
      )
    }
    agent = sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim() || undefined
    sessionId = undefined
  }
  if (sessionId && agent) {
    throw new Error(
      `cron prompt-session action names two targets: sessionId '${sessionId}' and agent label '${agent}' — give exactly one`,
    )
  }
  if (!sessionId && !agent) {
    throw new Error(
      "cron prompt-session action needs a target: a sessionId or an agent label (agent:<label>)",
    )
  }
  return {
    kind: "prompt-session",
    ...(sessionId ? { sessionId } : {}),
    ...(agent ? { agent } : {}),
    prompt: action.prompt,
  }
}

/**
 * A partial action patch for `cron_update`: only `kind` is required, every
 * other field is optional. Merged onto the stored action by
 * {@link mergeCronAction}, then normalized and validated as a whole.
 */
export type CronActionPatch =
  | {
      kind: "command"
      command?: string
      args?: string[]
      cwd?: string
      timeoutMs?: number
    }
  | ({ kind: "agent" } & Partial<DetachedAgentStartInput>)
  | {
      kind: "prompt-session"
      sessionId?: string
      agent?: string
      prompt?: string
    }
  | {
      kind: "tool"
      tool?: string
      inputs?: Record<string, unknown>
    }

/**
 * Merge an action patch onto the stored action.
 *
 * Same `kind`: a shallow partial update — the keys present in `patch` replace
 * theirs, every other key is kept. Nested objects (e.g. `access`, `sandbox`)
 * are replaced whole, never merged recursively. For a `prompt-session`
 * action, a patch naming one target replaces the target flavour: the
 * counterpart (`sessionId` or `agent`) is cleared, so a job can switch
 * between them in place.
 *
 * Different `kind`: the whole action is replaced by the patch.
 */
export function mergeCronAction(existing: CronAction, patch: CronActionPatch): CronAction {
  if (existing.kind !== patch.kind) return patch as CronAction
  const carried = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  )
  if (existing.kind === "prompt-session" && patch.kind === "prompt-session") {
    const merged = { ...existing, ...carried }
    // A patch naming one target replaces the flavour: clear the counterpart.
    if (patch.sessionId !== undefined && patch.agent === undefined) delete merged.agent
    if (patch.agent !== undefined && patch.sessionId === undefined) delete merged.sessionId
    return merged
  }
  return { ...existing, ...carried } as CronAction
}

/**
 * The host adapter slug an agent-spawning action will resolve when it fires,
 * or undefined when there's nothing to check up front: no explicit
 * `adapter`/`harness` (a `presetId` supplies it), or a `sandbox` spawn (the
 * box resolves its own adapter). Covers both the native `kind:"agent"` shape
 * and `kind:"tool"` → `agent_start` (what a routine's `target.agent` lowers to).
 */
function hostAdapterSlugOf(action: CronAction): string | undefined {
  const fields: Record<string, unknown> | undefined =
    action.kind === "agent"
      ? action
      : action.kind === "tool" && action.tool === "agent_start"
        ? action.inputs
        : undefined
  if (!fields || fields.sandbox !== undefined) return undefined
  const slug = fields.harness ?? fields.adapter
  return typeof slug === "string" && slug.length > 0 ? slug : undefined
}

export interface CronAdapterCheckDeps {
  resolveAgentAdapter?: AgentAdapterResolver
  /** Auth-profile lookup by id — only used to word the error when the slug is a profile id. */
  getAuthProfile?: AuthProfileLookup
  /** Installed-adapter lister — only used to list valid slugs in the error. */
  listAgentAdapters?: AgentAdapterLister
}

/**
 * Throws when an agent-spawning `action` names a host adapter that doesn't
 * resolve — so a job that can only ever fail at fire time is refused at
 * create time instead. No-op when there's no resolver wired, no explicit
 * adapter, or the spawn is sandboxed. Never applied to jobs rehydrated from
 * disk: those keep loading and fail at fire time as before.
 */
export async function assertCronAdapterResolvable(
  action: CronAction,
  deps: CronAdapterCheckDeps,
): Promise<void> {
  const slug = hostAdapterSlugOf(action)
  if (!slug || !deps.resolveAgentAdapter) return
  // `resolveAgentAdapter` collapses failures to null by contract; guard a throw anyway.
  const resolved = await deps.resolveAgentAdapter(slug).catch(() => null)
  if (resolved) return

  let hint = await authProfileAsHarnessHint(slug, deps.getAuthProfile)
  if (!hint) {
    const installed = await deps.listAgentAdapters?.().catch(() => undefined)
    if (installed && installed.length > 0) {
      hint = `Installed harnesses: ${installed.map(a => a.slug).sort().join(", ")}.`
    } else {
      hint = `If it has never been installed, run \`agentproto install ${slug}\` first.`
    }
  }
  throw new Error(
    `cron action harness '${slug}' could not be resolved — refusing to create a job ` +
      `that would fail at fire time. ${hint}`,
  )
}

// ── Run-outcome vocabulary ────────────────────────────────────────────
// Shared by the scheduler, the turn observer and the cron tools; kept
// here so `cron-scheduler.ts` stays under its line limit.

/** Real outcome of a single cron run, as recorded in the ledger. */
export type CronRunOutcome = "produced" | "empty" | "errored" | "timeout"

export interface CronRun {
  runId: string
  jobId: string
  startedAt: string
  endedAt: string
  ok: boolean
  sessionId?: string
  result: string
  error?: string
  /**
   * Real outcome, when the run was observed to completion (or classified from
   * a known action status). Optional so ledger entries written before this
   * field existed still parse.
   */
  outcome?: CronRunOutcome
  /** Output tokens the spawned session produced, when reported. */
  tokensOut?: number
  /** Wall-clock duration of the observed run, when known. */
  durationMs?: number
  /**
   * Why the run ended the way it did, when the observation named it (e.g.
   * `"stopped"` for an operator stop, `"awaiting-input"`). Optional so ledger
   * rows written before this field existed still parse.
   */
  reason?: string
}

export interface CronRunsPage {
  runs: CronRun[]
  nextCursor?: string
}

/**
 * What an observed session's first turn produced. Mirrors the values stored
 * in `CronRun.outcome` / `CronJob.lastOutcome`.
 */
export interface CronTurnObservation {
  outcome: CronRunOutcome
  /** Output tokens the session reported for the turn, when known. */
  tokensOut?: number
  /** The adapter's turn-end `reason` (e.g. `"error"`), when reported. */
  reason?: string
  /** Captured in-band error text, when the turn errored. */
  error?: string
  /** Wall-clock duration of the observed turn, when known. */
  durationMs?: number
}

/** Health view surfaced by `cron_list`. */
export interface CronJobHealth {
  lastOutcome?: CronRunOutcome
  consecutiveFailures: number
  pausedReason?: string
  maxConsecutiveFailures: number
}

/** Pause after this many consecutive non-productive runs unless a job overrides it. */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2

/** Default bound on following a spawned session's first turn (30 min). */
export const DEFAULT_OBSERVE_TIMEOUT_MS = 30 * 60_000

// ── Outcome formatting + health projection ────────────────────────────

/** Metrics suffix for a run summary, e.g. " (120 output tokens, 4210ms)". */
function metricsSuffix(obs: CronTurnObservation, includeTokens: boolean): string {
  const parts: string[] = []
  if (includeTokens && obs.tokensOut !== undefined) parts.push(`${obs.tokensOut} output tokens`)
  if (obs.durationMs !== undefined) parts.push(`${obs.durationMs}ms`)
  return parts.length > 0 ? ` (${parts.join(", ")})` : ""
}

/**
 * Human-readable summary for a completed run's real outcome.
 * `defaultTimeoutMs` is the scheduler's observation bound, used when the
 * observation itself reported no duration.
 */
export function summarizeCronOutcome(
  outcome: CronRunOutcome,
  obs: CronTurnObservation,
  sessionId: string | undefined,
  defaultTimeoutMs: number,
  fallback?: string,
): string {
  const who = sessionId ? `session ${sessionId}` : "run"
  switch (outcome) {
    case "produced":
      return fallback ?? `${who} produced output${metricsSuffix(obs, true)}`
    case "empty":
      return `empty: ${who} produced no output${metricsSuffix(obs, true)}`
    case "timeout":
      return `timeout: ${who} did not finish its first turn within ${obs.durationMs ?? defaultTimeoutMs}ms`
    case "errored":
      return `errored: ${who} ${obs.error ?? obs.reason ?? "turn failed"}`
  }
}

/** The fields `cronJobHealth` reads from a job. */
export interface CronJobHealthInput {
  lastOutcome?: CronRunOutcome
  consecutiveFailures?: number
  pausedReason?: string
  maxConsecutiveFailures?: number
}

/** Project a job's health for `cron_list` / `cron_get` / callers that don't read the ledger. */
export function cronJobHealth(job: CronJobHealthInput): CronJobHealth {
  return {
    ...(job.lastOutcome ? { lastOutcome: job.lastOutcome } : {}),
    consecutiveFailures: job.consecutiveFailures ?? 0,
    ...(job.pausedReason ? { pausedReason: job.pausedReason } : {}),
    maxConsecutiveFailures: job.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES,
  }
}
