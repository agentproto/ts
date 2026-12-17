import { resolveContextWindow } from "@agentproto/model-catalog/llm"

/**
 * Autocompact: an ABSOLUTE token threshold that compacts a session's
 * context while it is idle, plus the short resume prompt that puts the
 * session back on its mission afterwards.
 *
 * Why an absolute threshold at all: the percent-based continuity policy
 * (`contextContinuity.warnAtPct` / `compactAtPct` / …) never fires on a
 * session with a very large context window. A 1M-token window that has
 * grown to 558k tokens is "55% full" (the warn band, not the compact
 * band), while every single call re-reads ~330k cached tokens. The percent
 * ladder cannot see that, so nothing compacts and the bill grows. An
 * absolute token threshold is window-independent: 150k tokens of context is
 * 150k tokens of context whether the window is 200k or 1M.
 *
 * The rules this module encodes (all pure, all testable):
 *
 *   - The threshold is clamped to `[AUTO_COMPACT_MIN_TOKENS,
 *     AUTO_COMPACT_MAX_TOKENS]`. A value above the maximum is clamped down
 *     (never rejected), a value of `0` disables autocompact, and an absent
 *     value resolves to {@link AUTO_COMPACT_DEFAULT_TOKENS}.
 *   - Autocompact only fires on an IDLE session (the turn ended and no
 *     background task is outstanding). A busy session is mid-flight; its
 *     context is the live turn's context, and compacting under it would
 *     corrupt the turn.
 *   - It never fires twice for the same compaction: while a compaction is
 *     in flight the controller reports `already-compacting` and does
 *     nothing.
 *   - The context-continuity MODE does not gate autocompact. `manual`
 *     suppresses the percent ladder's nudges (warn / compact /
 *     continue-fresh), but autocompact is an absolute, cost-driven guard in
 *     the same family as the hard-stop floor: a session that never
 *     compacts is a session that re-reads its whole context on every
 *     call. A session that wants neither sets `autoCompactAtTokens: 0`.
 *   - After the compaction, a short resume prompt is injected ONLY when the
 *     session really had WORK IN PROGRESS at the moment of the compaction.
 *     That is decided by {@link hasWorkInProgress} on a snapshot of the
 *     runtime state captured BEFORE the `/compact` prompt went out: a
 *     background task outstanding, a tool call still unanswered (or a
 *     parked permission request), or a last turn that ended on an error
 *     or an interruption. A user stop (`cancelled`) and a session parked
 *     on an unanswered question are NOT work in progress: resuming would
 *     restart what the user stopped, or drop the pending question. The
 *     session TITLE and the checkpoint's goal text are NEVER the trigger:
 *     the checkpoint goal falls back to the title, so a goal-based rule
 *     fires on essentially every session and spends a turn to wake an
 *     idle agent. The goal survives only as optional TEXT inside the
 *     resume prompt.
 *   - The compaction always carries the full transcript path and a
 *     reminder that `transcript_search` / `transcript_read` exist, so the
 *     session can look up whatever the summary dropped. A harness whose
 *     compact command takes instructions carries it there (claude-code:
 *     `/compact <instructions>`); for every other harness a one-line note
 *     is armed instead and rides along with the NEXT prompt the session
 *     receives, never as a turn of its own.
 */

/** Default absolute threshold: 150k tokens of context. On a window larger
 *  than 200k it is a FLOOR, not the value: see {@link resolveAutoCompactTokens}. */
export const AUTO_COMPACT_DEFAULT_TOKENS = 150_000
/** Hard ceiling for the threshold: a session never autocompacts above it.
 *  Sized for a 1M-token window: stays below the default continue-fresh (75%)
 *  and hard-stop (90%) bands. */
export const AUTO_COMPACT_MAX_TOKENS = 600_000
/** Floor for a non-zero threshold (below this the threshold is noise). */
export const AUTO_COMPACT_MIN_TOKENS = 1_000

/** Share of the window (as a percent) below which the DEFAULT threshold never
 *  compacts, when the policy sets no `warnAtPct` of its own. */
const AUTO_COMPACT_DEFAULT_WINDOW_PCT = 55

/** Harnesses known to compact context natively; agentproto auto-compact stays off unless explicitly enabled. */
export const NATIVE_AUTO_COMPACT_HARNESSES = new Set([
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "mistral-vibe",
])

export function nativeHarnessAutoCompactReason(
  harness: string | undefined,
  enabled: boolean | undefined,
): "native-harness-compaction" | undefined {
  if (enabled === true) return undefined
  if (enabled === false) return undefined
  const slug = (harness ?? "").trim().toLowerCase()
  return NATIVE_AUTO_COMPACT_HARNESSES.has(slug) ? "native-harness-compaction" : undefined
}

/** A harness-reported context size is treated as missing when absent or not positive. */
function hasKnownContextSize(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0
}

function catalogContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined
  const raw = model.trim()
  if (!raw) return undefined
  // Try the full id, then the trailing segment (provider/model).
  const candidates = raw.includes("/") ? [raw, raw.slice(raw.lastIndexOf("/") + 1)] : [raw]
  for (const candidate of candidates) {
    const entry = resolveContextWindow(candidate)
    if (entry && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0) {
      return entry.contextWindow
    }
  }
  return undefined
}

/**
 * Resolve the context window to use for % scaling and the hard cap imposed by
 * the harness.
 *
 * - When the adapter reports no usable size, fall back to the catalog window
 *   for the model (so a known model is not compacted at 14% just because the
 *   harness announced size=0). The hard cap is the same as the scale window.
 * - When the adapter size is known but the catalog window is larger by a
 *   factor > 1.5, the adapter is confusing its own limit with the model window:
 *   use the catalog window for % scale and keep the adapter size as an upper
 *   bound (the harness compacts at that point anyway).
 * - Otherwise keep the adapter size.
 */
export function resolveEffectiveContextWindow(
  adapterSize: number | undefined,
  model?: string,
): { scaleWindow: number | undefined; hardCap: number | undefined } {
  const catalog = catalogContextWindow(model)
  if (!hasKnownContextSize(adapterSize)) {
    return { scaleWindow: catalog, hardCap: catalog }
  }
  if (catalog !== undefined && catalog > adapterSize * 1.5) {
    return { scaleWindow: catalog, hardCap: adapterSize }
  }
  return { scaleWindow: adapterSize, hardCap: adapterSize }
}

export interface AutoCompactSettings {
  enabled?: boolean
  atPct?: number
  minPct?: number
}

/** Default autocompact proportion of the real model window (near end of context). */
export const AUTO_COMPACT_DEFAULT_PCT = 75

/**
 * Effective threshold for a session. An explicitly configured absolute value
 * is only clamped. When none is configured, the threshold is a proportion of
 * the real model context window (catalog), with an optional relative minimum.
 * No fixed 150k-token floor: minimum is relative to the window.
 */
export function resolveAutoCompactTokens(
  configured: number | undefined | null,
  contextSize: number | undefined,
  warnAtPct: number = AUTO_COMPACT_DEFAULT_WINDOW_PCT,
  model?: string,
  settings?: AutoCompactSettings,
): number {
  if (settings?.enabled === false) return 0
  if (configured !== undefined && configured !== null) return clampAutoCompactTokens(configured)
  const { scaleWindow, hardCap } = resolveEffectiveContextWindow(contextSize, model)
  if (scaleWindow === undefined || !Number.isFinite(scaleWindow) || scaleWindow <= 0) {
    return AUTO_COMPACT_DEFAULT_TOKENS
  }
  const pct = settings?.atPct ?? warnAtPct
  const minPct = settings?.minPct ?? 0
  const relativeMin = Math.floor((scaleWindow * minPct) / 100)
  const scaled = Math.max(relativeMin, Math.floor((scaleWindow * pct) / 100))
  const capped = hardCap !== undefined && Number.isFinite(hardCap) && hardCap > 0
    ? Math.min(scaled, Math.floor(hardCap))
    : scaled
  return clampAutoCompactTokens(capped)
}

/**
 * Clamp a user-supplied absolute threshold.
 *
 * - `undefined` / `null` / non-finite → {@link AUTO_COMPACT_DEFAULT_TOKENS}
 * - `<= 0` → `0` (autocompact disabled)
 * - otherwise → clamped into `[AUTO_COMPACT_MIN_TOKENS,
 *   AUTO_COMPACT_MAX_TOKENS]`
 */
export function clampAutoCompactTokens(value: number | undefined | null): number {
  if (value === undefined || value === null) return AUTO_COMPACT_DEFAULT_TOKENS
  if (!Number.isFinite(value)) return AUTO_COMPACT_DEFAULT_TOKENS
  if (value <= 0) return 0
  return Math.min(Math.max(Math.round(value), AUTO_COMPACT_MIN_TOKENS), AUTO_COMPACT_MAX_TOKENS)
}

/**
 * After a compaction, the controller re-arms once the context has grown by
 * this fraction of the threshold (at least {@link AUTO_COMPACT_MIN_TOKENS})
 * past the lowest reading seen since, even without a sub-threshold reading.
 */
const AUTO_COMPACT_REARM_GROWTH_FRACTION = 0.25

export function readFiniteTokens(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined
}

/** True when a compaction left the context token count unchanged (no gain). */
export function isNoCompactionGain(
  before: number | undefined,
  after: number | undefined,
): boolean {
  return (
    before !== undefined &&
    Number.isFinite(before) &&
    after !== undefined &&
    Number.isFinite(after) &&
    after === before
  )
}

/** Why autocompact did (not) fire. */
export type AutoCompactReason =
  | "above-threshold"
  | "disabled"
  | "unknown-tokens"
  | "below-threshold"
  | "not-idle"
  | "background-task"
  | "already-compacting"
  | "awaiting-drop"

/** The inputs of one autocompact decision. */
export interface AutoCompactInputs {
  /** Tokens currently held in the session's context. */
  tokens: number | undefined
  /** Configured absolute threshold. {@link decideAutoCompact} clamps it
   *  again, so a raw (unclamped) value is safe here. */
  threshold: number | undefined
  /** The session is between turns (not mid-turn). */
  idle: boolean
  /** A background task is outstanding: the session is not idle. */
  backgroundTask: boolean
  /** A compaction is already in flight. */
  compacting: boolean
}

/** The outcome of one autocompact decision. */
export interface AutoCompactDecision {
  /** Whether autocompact should run now. */
  trigger: boolean
  /** Why (the trigger reason when `trigger` is true). */
  reason: AutoCompactReason
  /** The effective (clamped) threshold. */
  threshold: number
  /** The token reading the decision was made on. */
  tokens: number
}

/**
 * Decide whether an idle session above the absolute threshold should be
 * compacted now. Pure: no I/O, no timers, no side effects.
 */
export function decideAutoCompact(inputs: AutoCompactInputs): AutoCompactDecision {
  const threshold = clampAutoCompactTokens(inputs.threshold)
  const tokens = inputs.tokens ?? 0
  const base = { threshold, tokens }
  if (threshold === 0) return { trigger: false, reason: "disabled", ...base }
  if (inputs.compacting) return { trigger: false, reason: "already-compacting", ...base }
  if (inputs.tokens === undefined || !Number.isFinite(inputs.tokens)) {
    return { trigger: false, reason: "unknown-tokens", ...base }
  }
  if (!inputs.idle) return { trigger: false, reason: "not-idle", ...base }
  if (inputs.backgroundTask) return { trigger: false, reason: "background-task", ...base }
  if (inputs.tokens < threshold) return { trigger: false, reason: "below-threshold", ...base }
  return { trigger: true, reason: "above-threshold", ...base }
}

/**
 * How the session's last turn ended, as the runtime saw it.
 *
 * `unknown` is a real case: a session whose first turn never produced a
 * turn-end (or whose descriptor was reloaded without the marker) has no
 * outcome to report, and "no outcome" is NOT work in progress.
 */
export type LastTurnOutcome =
  | "completed"
  | "error"
  | "cancelled"
  | "interrupted"
  | "unknown"

/**
 * The runtime state, captured BEFORE the `/compact` prompt is sent, that
 * decides whether the session really had work in progress.
 *
 * The snapshot is taken before the compaction on purpose: the compaction is
 * itself a turn, and it OVERWRITES the turn-end markers
 * (`lastTurnReason` / `lastTurnErroredAt`) and clears `awaitingInput`. Read
 * after it, every session would look like a clean, completed turn.
 */
export interface WorkInProgressSnapshot {
  /** A background task is outstanding for the session. */
  backgroundTaskOutstanding: boolean
  /** A tool call is open and unanswered (or a permission request is parked). */
  pendingToolCall: boolean
  /** How the last turn ended. */
  lastTurnOutcome: LastTurnOutcome
}

/**
 * Derive how the last turn ended, from the turn-end markers the runtime
 * keeps. Pure: the caller passes the markers in.
 *
 * The mapping is deliberately narrow: only a turn that DIED counts as work
 * in progress (see {@link hasWorkInProgress}). A clean `completed` turn, an
 * unknown outcome (a session whose first turn never ended) and a
 * `max_turns` stop all mean "nothing was interrupted".
 */
export function deriveLastTurnOutcome(input: {
  /** The turn-end reason reported by the adapter (`completed`, `cancelled`,
   *  `error`, `watchdog-timeout`, …) or synthesized by the runtime. */
  reason?: string
  /** True when the adapter reported a turn-level error. */
  errored?: boolean
  /** True when the turn was cut short (killed mid-turn, daemon restart). */
  interrupted?: boolean
}): LastTurnOutcome {
  if (input.interrupted) return "interrupted"
  switch (input.reason) {
    case "error":
      return "error"
    case "cancelled":
      return "cancelled"
    case "aborted":
      return "interrupted"
    case "watchdog-timeout":
      return "error"
    case "completed":
      return input.errored ? "error" : "completed"
    default:
      return input.errored ? "error" : "unknown"
  }
}

/**
 * Whether a harness's compaction command takes INSTRUCTIONS as an argument.
 *
 * `claude-code`'s CLI accepts `/compact <instructions>` (the adapter
 * advertises the command with an input hint: "optional context about what
 * to preserve"), so the summary can be told where the full transcript is.
 * The other adapters dispatch the compaction by NAME only (opencode routes
 * `/compact` to `session.summarize`, hermes matches
 * `_handle_slash_command`), so trailing text there is not an instruction.
 * Those harnesses get the reminder as a pending note on the next prompt
 * instead.
 */
export function compactCommandTakesInstructions(harness: string | undefined): boolean {
  const slug = (harness ?? "").trim().toLowerCase()
  return slug === "claude-code"
}

/**
 * The rule that decides whether the resume prompt is sent after an
 * automatic compaction. Pure: no I/O, no timers, no side effects.
 *
 * A resume prompt is only worth a turn when the session was in the middle
 * of something: a background task still running, a tool call still open, or
 * a turn that died on an error or an interruption. A cancelled turn (a user
 * stop) and a pending question are left alone. An idle session that finished its work
 * (or never started any) gets its context freed and nothing else: waking it
 * up would spend a turn and a model call for nothing.
 *
 * The session title and the checkpoint's goal text are NEVER consulted
 * here. The checkpoint goal falls back to the title, so a goal-based rule
 * fires on essentially every session; the goal survives only as optional
 * text inside the resume prompt.
 */
export function hasWorkInProgress(snapshot: WorkInProgressSnapshot): boolean {
  if (snapshot.backgroundTaskOutstanding) return true
  if (snapshot.pendingToolCall) return true
  // `cancelled` is deliberately NOT work in progress: a user stop
  // (`interruptSession`) cancels the turn through the adapter and reports
  // exactly that reason, and waking a session the user just stopped would
  // undo their intent. A session parked on an unanswered question
  // (`awaitingInput`) is not a trigger either: the resume prompt would
  // clear the parked question and tell the agent to carry on without the
  // answer it is waiting for.
  return (
    snapshot.lastTurnOutcome === "error" ||
    snapshot.lastTurnOutcome === "interrupted"
  )
}

/** The result of the compaction request the controller made. */
export interface AutoCompactOutcome {
  /** The mission's goal text, when there is one. Optional TEXT only: it
   *  never decides whether the resume prompt is sent. */
  goal?: string
  /** The runtime state captured BEFORE the `/compact` prompt was sent,
   *  the only input to {@link hasWorkInProgress}. */
  snapshot: WorkInProgressSnapshot
}

/** The hooks the controller drives: every side effect lives behind them. */
export interface AutoCompactControllerDeps {
  /** Current context size in tokens (undefined when unknown). */
  readTokens: () => number | undefined
  /** Configured absolute threshold. */
  readThreshold: () => number | undefined
  /** True between turns. */
  isIdle: () => boolean
  /** True while a background task is outstanding. */
  hasBackgroundTask: () => boolean
  /** True while a compaction is already running (elsewhere). */
  isCompacting: () => boolean
  /** Ask the harness to compact; resolves with the state of the session as
   *  it was BEFORE the compaction went out. */
  requestCompact: () => Promise<AutoCompactOutcome>
  /** Deliver the resume prompt. */
  requestResume: (prompt: string) => Promise<void>
  /** Absolute path of the full transcript, cited by the resume prompt. */
  transcriptPath: () => string
  /** Optional log sink (the daemon writes these to the transcript). */
  log?: (line: string) => void
}

/** The autocompact controller for one session. */
export interface AutoCompactController {
  /** Evaluate and, if warranted, run one autocompact. */
  maybeTrigger: () => Promise<AutoCompactDecision>
  /** True while a compaction is in flight. */
  readonly inFlight: boolean
}

/**
 * The one-line reminder that tells the session where the FULL transcript
 * is and how to look things up in it.
 *
 * It is the same line everywhere it appears: in the compaction instructions
 * of a harness whose compact command takes arguments, in the pending note
 * prepended to the next prompt of a harness whose compact command does not,
 * and in the resume prompt.
 */
export function buildAutoCompactTranscriptNote(transcriptPath: string): string {
  return `Full transcript: ${transcriptPath}. Use transcript_search / transcript_read to look up anything dropped.`
}

/**
 * The instructions handed to the compaction itself, for a harness whose
 * compact command takes an argument (claude-code: `/compact <instructions>`).
 *
 * They ask the summary to keep the transcript path and to mention the two
 * lookup tools, so the compacted context still says where everything went.
 */
export function buildAutoCompactCompactInstructions(input: {
  transcriptPath: string
  focus?: string
}): string {
  const focus = input.focus?.trim()
  const parts = [
    focus ?? "Keep the current goal, open tasks and decisions in the summary.",
    buildAutoCompactTranscriptNote(input.transcriptPath),
  ]
  return parts.join(" ")
}

/**
 * Build the resume prompt injected after an automatic compaction.
 *
 * Short by construction (it is billed like any other prompt): the mission
 * (when known), the instruction to carry on, and the path of the FULL
 * transcript plus the two lookup tools, so the session can recover
 * anything the summary dropped.
 */
export function buildAutoCompactResumePrompt(input: {
  goal?: string
  transcriptPath: string
}): string {
  const goal = input.goal?.trim()
  const lines = [
    "[auto-compact] Context was compacted automatically (absolute token threshold reached).",
  ]
  if (goal) lines.push(`Mission: ${goal}`)
  lines.push(
    "Resume the mission from where you left off; the summary above is what survived the compaction.",
  )
  lines.push(buildAutoCompactTranscriptNote(input.transcriptPath))
  return lines.join("\n")
}

/**
 * Create the per-session autocompact controller.
 *
 * The controller is the single place that enforces "at most one compaction
 * in flight" for autocompact: while `maybeTrigger` runs, the controller
 * reports itself as compacting, so a second turn boundary cannot start a
 * second compaction.
 */
export function createAutoCompactController(
  deps: AutoCompactControllerDeps,
): AutoCompactController {
  let inFlight = false
  // After a compaction the controller disarms so a harness that reports a
  // compacted-but-unchanged usage figure cannot put the session into a
  // compaction loop. It re-arms when the context drops below the threshold,
  // OR when it grows materially past the lowest reading seen since the
  // compaction (`floor`): a harness that ignores `/compact`, or a resumed
  // turn that regrows the context before a sub-threshold reading is ever
  // sampled, must not leave the session above the threshold forever.
  let armed = true
  let floor: number | undefined
  return {
    get inFlight() {
      return inFlight
    },
    async maybeTrigger(): Promise<AutoCompactDecision> {
      const tokens = deps.readTokens()
      const threshold = clampAutoCompactTokens(deps.readThreshold())
      if (!armed) {
        if (tokens !== undefined && Number.isFinite(tokens)) {
          floor = floor === undefined ? tokens : Math.min(floor, tokens)
        }
        const growth = Math.max(
          AUTO_COMPACT_MIN_TOKENS,
          Math.round(threshold * AUTO_COMPACT_REARM_GROWTH_FRACTION),
        )
        if (
          tokens !== undefined &&
          (tokens < threshold || (floor !== undefined && tokens >= floor + growth))
        ) {
          armed = true
          floor = undefined
        } else {
          return {
            trigger: false,
            reason: "awaiting-drop",
            threshold,
            tokens: tokens ?? 0,
          }
        }
      }
      const decision = decideAutoCompact({
        tokens,
        threshold,
        idle: deps.isIdle(),
        backgroundTask: deps.hasBackgroundTask(),
        compacting: inFlight || deps.isCompacting(),
      })
      if (!decision.trigger) return decision
      inFlight = true
      try {
        deps.log?.(
          `[auto-compact] context at ${decision.tokens} tokens (threshold ${decision.threshold}): compacting automatically`,
        )
        const outcome = await deps.requestCompact()
        armed = false
        floor = readFiniteTokens(deps.readTokens()) ?? decision.tokens
        if (hasWorkInProgress(outcome.snapshot)) {
          const prompt = buildAutoCompactResumePrompt({
            ...(outcome.goal !== undefined ? { goal: outcome.goal } : {}),
            transcriptPath: deps.transcriptPath(),
          })
          deps.log?.("[auto-compact] work in progress: injecting the resume prompt")
          await deps.requestResume(prompt)
        } else {
          deps.log?.("[auto-compact] nothing in progress: no resume prompt")
        }
      } catch (err) {
        deps.log?.(
          `[auto-compact] failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        inFlight = false
      }
      return decision
    },
  }
}
