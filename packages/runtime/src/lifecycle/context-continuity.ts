import { clampAutoCompactTokens, resolveAutoCompactTokens, resolveEffectiveContextWindow } from "../automation/auto-compact.js"
import type { SessionDescriptor } from "../sessions/descriptor.js"

/**
 * Canonical context-continuity policy for long-running agent sessions.
 *
 * Provides a deterministic, testable policy engine with safe defaults and a
 * clear override order: global defaults → per-harness defaults →
 * per-model defaults → session override. The policy drives warnings,
 * opportunistic compaction, fresh continuation, and hard-stop decisions at
 * turn boundaries so sessions never silently run into the model context
 * limit.
 */

/**
 * `manual` suppresses every automatic *nudge* (warn/compact/continue-fresh —
 * see `contextContinuityNextAction`) so the session is left alone until the
 * caller acts. It does NOT suppress the floor (`hard-stop` state): that is an
 * unconditional safety net, independent of mode — its purpose is to stop a
 * session from silently running past the model's real context window
 * (further prompts would be truncated/rejected by the provider, or corrupt
 * the conversation) even when nothing is watching.
 *
 * The floor is a trigger, not an exit: the runtime first compacts the session
 * itself (checkpoint, then `/compact`), continues it fresh when that did not
 * free the window, and only ends it when neither is possible — always
 * announcing the outcome (`session:context-rescue`). A session that wants to
 * opt out of the floor should set `hardStopAtPct` above what it will ever
 * reach, not rely on mode.
 */
export type ContextContinuityMode = "manual" | "ask" | "auto"

/**
 * Cold-wake guard: a prompt that reaches an idle session whose provider
 * prompt cache has gone cold and whose context is large would replay the
 * whole history at full price. With `mode: "auto"` the daemon checkpoints
 * the session and hands the prompt to a fresh continuation instead.
 */
export interface ContextContinuityColdWakeGuard {
  /** `off` (default): a prompt runs on the session as it is. */
  mode?: "off" | "auto"
  /** Guard only when the context is at or above this percentage. Default 50. */
  atPct?: number
  /** Guard only when the session has been idle for more than this many
   *  minutes (the cache is cold by then). Default 60. */
  idleMinutes?: number
}

/** Fully-resolved {@link ContextContinuityColdWakeGuard}. */
export interface ResolvedContextContinuityColdWakeGuard {
  mode: "off" | "auto"
  atPct: number
  idleMinutes: number
}

export const COLD_WAKE_GUARD_DEFAULTS: ResolvedContextContinuityColdWakeGuard = {
  mode: "off",
  atPct: 50,
  idleMinutes: 60,
}

/** The effective cold-wake guard of a policy, defaults filled in. */
export function resolveColdWakeGuard(
  policy: { coldWakeGuard?: ContextContinuityColdWakeGuard } | undefined,
): ResolvedContextContinuityColdWakeGuard {
  const g = policy?.coldWakeGuard
  return {
    mode: g?.mode ?? COLD_WAKE_GUARD_DEFAULTS.mode,
    atPct: g?.atPct ?? COLD_WAKE_GUARD_DEFAULTS.atPct,
    idleMinutes: g?.idleMinutes ?? COLD_WAKE_GUARD_DEFAULTS.idleMinutes,
  }
}

export interface ContextContinuityThresholds {
  /** Percentage at which the UI first warns that context is filling. */
  warnAtPct: number
  /** Percentage at which an opportunistic compact may be attempted. */
  compactAtPct: number
  /** Percentage at which a fresh continuation session is created. */
  continueFreshAtPct: number
  /** Percentage above which no new prompt may be admitted. */
  hardStopAtPct: number
}

export interface ContextContinuityCheckpointSections {
  goal: boolean
  plan: boolean
  decisions: boolean
  changedFiles: boolean
  gitStatus: boolean
  tests: boolean
  errors: boolean
  risks: boolean
  nextStep: boolean
  config: boolean
}

/**
 * User-supplied policy fragment. Every field optional; missing values are
 * filled from the next precedence layer or from safe defaults.
 */
export interface ContextContinuityPolicy
  extends Partial<ContextContinuityThresholds>,
    Partial<ContextContinuityCheckpointSections> {
  mode?: ContextContinuityMode
  /**
   * Enable/disable automatic compaction (absolute threshold). When false,
   * autocompact never runs (equivalent to autoCompactAtTokens: 0).
   * Unset defaults to true, except harness defaults may disable it for
   * harnesses that compact natively.
   */
  autoCompactEnabled?: boolean
  /**
   * Percentage of the real model context window at which autocompact triggers.
   * The window is resolved from the embedded model catalog (not the harness-
   * reported size, which may be a compaction threshold). Unset falls back to
   * `warnAtPct`.
   */
  autoCompactAtPct?: number
  /**
   * Minimum autocompact threshold as a percentage of the real model context
   * window. Replaces the fixed 150k-token floor. Unset defaults to 0.
   */
  autoCompactMinPct?: number
  /**
   * Absolute token threshold for autocompact: when an IDLE session's
   * context reaches this many tokens, the daemon compacts it (the same
   * `/compact` path as `session_compact`) and, when a mission is in
   * progress, injects a short resume prompt.
   *
   * Window-independent by design: the percent ladder above never fires on
   * a 1M-token context (558k of 1M is "55% full", the warn band), so a
   * session can grow without ever compacting. An absolute count does not
   * care how big the window is.
   *
   * Clamped into `[1000, 600000]`; `0` disables autocompact. Unset = a
   * proportion of the real model window (autoCompactAtPct/warnAtPct, catalog),
   * with an optional relative minimum (autoCompactMinPct). */
  autoCompactAtTokens?: number
  /** Optional display label for UIs. */
  label?: string
  /** Suggest a cross-harness handoff (`session:handoff-suggested`) once the
   *  provider-reported remaining quota of the session's auth profile falls to
   *  or below this number. Same unit as the `remaining` figure
   *  `usage_rollup` shows per profile (Anthropic's unified rate-limit
   *  header — a count, not a percentage: the header carries no limit to
   *  divide by). Unset = disabled. Suggestion only, never a switch. */
  handoffAtQuotaRemaining?: number
  /** When true, a context-losing compaction prompt (`/compact`, `/compress`)
   *  is admitted only on a proven operator request (operator terminal,
   *  paired device, or owner-key link) or from the daemon's own internal
   *  sends (auto-compaction, context rescue). A compaction prompt from a
   *  session (`agent:<id>`, a claim, `agent_prompt`, `session_compact`,
   *  including the session itself), a job a session created, or an
   *  unverified/anonymous caller is refused. For a session whose compaction
   *  needs a human's agreement (the Orchestrator brain), so it can't be
   *  bypassed by a prompt-level self-compact. Unset = false. */
  compactRequiresOperator?: boolean
  /** When true, a `/compact` or `/compress` prompt asks the live session for
   *  a handoff turn (its own goal/decisions/risks) before the checkpoint is
   *  built, then the harness's native compaction runs on the same session.
   *  Unset = false: the checkpoint is extracted from the transcript alone,
   *  with no billed model turn before compaction. The context-rescue path
   *  (`runtime:context-rescue`) never asks. Unchanged explicit handoffs
   *  (`session_checkpoint`, `session_continue_fresh`) still ask. */
  compactHandoffTurn?: boolean
  /** See {@link ContextContinuityColdWakeGuard}. Unset = off. */
  coldWakeGuard?: ContextContinuityColdWakeGuard
}

/**
 * The AIP-46 name of the context-settings block. `contextContinuity` is the
 * legacy spelling of the same block (AIP-70 section 4 alias).
 */
export type ContextSettings = ContextContinuityPolicy

/**
 * Layer context settings, lowest layer first. Each setting is its own axis
 * (AIP-46 §Session context rule 4): the highest layer that sets a key wins
 * for that key, and the other keys of a lower layer stay in force. An
 * undefined layer and a key whose value is undefined are skipped. Returns
 * undefined when no layer is given, so callers keep their "no policy" case.
 */
export function layerContextSettings(
  ...layers: ReadonlyArray<ContextSettings | undefined>
): ContextSettings | undefined {
  let out: ContextSettings | undefined
  for (const layer of layers) {
    if (!layer) continue
    const defined = Object.fromEntries(Object.entries(layer).filter(([, value]) => value !== undefined))
    const guard = layer.coldWakeGuard
    if (guard && out?.coldWakeGuard) {
      // The guard's own fields are axes too: a layer that sets only `mode`
      // keeps a lower layer's `atPct`.
      defined.coldWakeGuard = {
        ...out.coldWakeGuard,
        ...Object.fromEntries(Object.entries(guard).filter(([, value]) => value !== undefined)),
      }
    }
    out = { ...out, ...defined }
  }
  return out
}

const POLICY_BAND_KEYS = ["warnAtPct", "compactAtPct", "continueFreshAtPct", "hardStopAtPct"] as const

/**
 * Say which layer sets which percent band, lowest layer first. Used by the
 * error a conflicting layered block raises: each band is its own axis, so
 * the conflict is usually two layers that are each valid alone.
 */
export function describeBandLayers(
  layers: ReadonlyArray<{ name: string; block: ContextSettings | undefined }>,
): string {
  const parts: string[] = []
  for (const { name, block } of layers) {
    if (!block) continue
    const set = POLICY_BAND_KEYS.filter(key => block[key] !== undefined).map(key => `${key}=${block[key]}`)
    if (set.length > 0) parts.push(`${name} sets ${set.join(", ")}`)
  }
  return parts.length > 0 ? parts.join("; ") : "no layer sets a percent band"
}

/**
 * Fully-resolved, validated policy. This is the shape stored on a session
 * descriptor and returned by status queries.
 */
export interface ResolvedContextContinuityPolicy
  extends ContextContinuityThresholds,
    Required<ContextContinuityCheckpointSections> {
  mode: ContextContinuityMode
  autoCompactEnabled?: boolean
  autoCompactAtPct?: number
  autoCompactMinPct?: number
  /** See {@link ContextContinuityPolicy.autoCompactAtTokens} (clamped).
   *  Optional so a policy persisted before autocompact existed still
   *  deserialises; absent = the window-scaled default. */
  autoCompactAtTokens?: number
  /** Effective label (falls back to mode when absent). */
  label: string
  /** See {@link ContextContinuityPolicy.handoffAtQuotaRemaining}. */
  handoffAtQuotaRemaining?: number
  /** See {@link ContextContinuityPolicy.compactRequiresOperator}. */
  compactRequiresOperator?: boolean
  /** See {@link ContextContinuityPolicy.compactHandoffTurn}. */
  compactHandoffTurn?: boolean
  /** See {@link ContextContinuityPolicy.coldWakeGuard}. */
  coldWakeGuard?: ContextContinuityColdWakeGuard
}

export const CONTEXT_CONTINUITY_DEFAULTS: ResolvedContextContinuityPolicy = {
  mode: "ask",
  warnAtPct: 55,
  compactAtPct: 65,
  continueFreshAtPct: 75,
  hardStopAtPct: 90,
  goal: true,
  plan: true,
  decisions: true,
  changedFiles: true,
  gitStatus: true,
  tests: true,
  errors: true,
  risks: true,
  nextStep: true,
  config: true,
  label: "ask",
}

/** A session with no resolved policy is checkpointed, and continued fresh,
 *  under the defaults (the same way its pre-compaction checkpoint is). */
export function withContextPolicy<D extends { contextContinuity?: ResolvedContextContinuityPolicy }>(
  desc: D,
): { source: D; policy: ResolvedContextContinuityPolicy } {
  const policy = desc.contextContinuity ?? CONTEXT_CONTINUITY_DEFAULTS
  return { source: desc.contextContinuity ? desc : { ...desc, contextContinuity: policy }, policy }
}

export interface ContextContinuityStatus {
  sessionId: string
  contextSize?: number
  contextUsed?: number
  /** Null when no context window is known. */
  contextPct: number | null
  policy: ResolvedContextContinuityPolicy
  /** Current policy state. */
  state: ContextContinuityState
  /** Human-readable one-line summary for panels. */
  summary: string
  /** The action the runtime would take automatically at the next turn end. */
  nextAction: ContextContinuityNextAction
  /** Distance to the next threshold in percentage points (null if unknown). */
  nextThresholdDelta: number | null
  /** The effective ABSOLUTE autocompact threshold (tokens). 0 = disabled. */
  autoCompactAtTokens: number
  /** Whether the session is currently at or above the absolute threshold. */
  autoCompactAboveThreshold: boolean
  /** Why absolute auto-compaction is disabled for this session, when known. */
  autoCompactDisabledReason?: "no-compact-command" | "native-harness-compaction"
}

export type ContextContinuityState =
  | "ok"
  | "warn"
  | "compact"
  | "continue-fresh"
  | "hard-stop"

export type ContextContinuityNextAction =
  | "none"
  | "warn"
  | "ask"
  | "compact"
  | "continue-fresh"
  | "hard-stop"

export type ContextContinuityValidationResult =
  | { ok: true }
  | { ok: false; reason: string }

function isIntInRange(n: number, min: number, max: number): boolean {
  return Number.isInteger(n) && n >= min && n <= max
}

/**
 * Validate a policy fragment or resolved policy. Enforces:
 *   - all percentages are integers in [0, 100]
 *   - warnAtPct < compactAtPct < continueFreshAtPct < hardStopAtPct
 */
export function validateContextContinuityPolicy(
  p: Partial<ContextContinuityPolicy>,
): ContextContinuityValidationResult {
  if (
    p.handoffAtQuotaRemaining !== undefined &&
    !(Number.isFinite(p.handoffAtQuotaRemaining) && p.handoffAtQuotaRemaining >= 0)
  ) {
    return {
      ok: false,
      reason: `handoffAtQuotaRemaining must be a number >= 0, got ${p.handoffAtQuotaRemaining}`,
    }
  }

  const guard = p.coldWakeGuard
  if (guard) {
    if (guard.mode !== undefined && guard.mode !== "off" && guard.mode !== "auto") {
      return { ok: false, reason: `coldWakeGuard.mode must be "off" or "auto", got ${String(guard.mode)}` }
    }
    if (guard.atPct !== undefined && !(Number.isFinite(guard.atPct) && guard.atPct >= 0 && guard.atPct <= 100)) {
      return { ok: false, reason: `coldWakeGuard.atPct must be a number between 0 and 100, got ${guard.atPct}` }
    }
    if (guard.idleMinutes !== undefined && !(Number.isFinite(guard.idleMinutes) && guard.idleMinutes >= 0)) {
      return { ok: false, reason: `coldWakeGuard.idleMinutes must be a number >= 0, got ${guard.idleMinutes}` }
    }
  }

  const nums: Array<{ key: keyof ContextContinuityThresholds; value: number | undefined }> = [
    { key: "warnAtPct", value: p.warnAtPct },
    { key: "compactAtPct", value: p.compactAtPct },
    { key: "continueFreshAtPct", value: p.continueFreshAtPct },
    { key: "hardStopAtPct", value: p.hardStopAtPct },
  ]
  for (const { key, value } of nums) {
    if (value === undefined) continue
    if (!isIntInRange(value, 0, 100)) {
      return { ok: false, reason: `${key} must be an integer between 0 and 100, got ${value}` }
    }
  }

  const warn = p.warnAtPct ?? CONTEXT_CONTINUITY_DEFAULTS.warnAtPct
  const compact = p.compactAtPct ?? CONTEXT_CONTINUITY_DEFAULTS.compactAtPct
  const continueFresh = p.continueFreshAtPct ?? CONTEXT_CONTINUITY_DEFAULTS.continueFreshAtPct
  const hardStop = p.hardStopAtPct ?? CONTEXT_CONTINUITY_DEFAULTS.hardStopAtPct

  if (!(warn < compact)) {
    return { ok: false, reason: `warnAtPct (${warn}) must be < compactAtPct (${compact})` }
  }
  if (!(compact < continueFresh)) {
    return { ok: false, reason: `compactAtPct (${compact}) must be < continueFreshAtPct (${continueFresh})` }
  }
  if (!(continueFresh < hardStop)) {
    return { ok: false, reason: `continueFreshAtPct (${continueFresh}) must be < hardStopAtPct (${hardStop})` }
  }

  return { ok: true }
}

/** Field-by-field, like the other axes: an `undefined` field keeps the lower layer's value. */
function mergeColdWakeGuard(
  base: ContextContinuityColdWakeGuard | undefined,
  override: ContextContinuityColdWakeGuard | undefined,
): ContextContinuityColdWakeGuard {
  const mode = override?.mode ?? base?.mode
  const atPct = override?.atPct ?? base?.atPct
  const idleMinutes = override?.idleMinutes ?? base?.idleMinutes
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(atPct !== undefined ? { atPct } : {}),
    ...(idleMinutes !== undefined ? { idleMinutes } : {}),
  }
}

function mergePolicyLayer(
  base: ResolvedContextContinuityPolicy,
  override: ContextContinuityPolicy | undefined,
): ResolvedContextContinuityPolicy {
  if (!override) return base
  return {
    mode: override.mode ?? base.mode,
    autoCompactEnabled: override.autoCompactEnabled ?? base.autoCompactEnabled,
    autoCompactAtPct: override.autoCompactAtPct ?? base.autoCompactAtPct,
    autoCompactMinPct: override.autoCompactMinPct ?? base.autoCompactMinPct,
    autoCompactAtTokens:
      override.autoCompactAtTokens === undefined
        ? base.autoCompactAtTokens
        : clampAutoCompactTokens(override.autoCompactAtTokens),
    warnAtPct: override.warnAtPct ?? base.warnAtPct,
    compactAtPct: override.compactAtPct ?? base.compactAtPct,
    continueFreshAtPct: override.continueFreshAtPct ?? base.continueFreshAtPct,
    hardStopAtPct: override.hardStopAtPct ?? base.hardStopAtPct,
    goal: override.goal ?? base.goal,
    plan: override.plan ?? base.plan,
    decisions: override.decisions ?? base.decisions,
    changedFiles: override.changedFiles ?? base.changedFiles,
    gitStatus: override.gitStatus ?? base.gitStatus,
    tests: override.tests ?? base.tests,
    errors: override.errors ?? base.errors,
    risks: override.risks ?? base.risks,
    nextStep: override.nextStep ?? base.nextStep,
    config: override.config ?? base.config,
    label: override.label ?? base.label,
    ...((override.handoffAtQuotaRemaining ?? base.handoffAtQuotaRemaining) !== undefined
      ? { handoffAtQuotaRemaining: (override.handoffAtQuotaRemaining ?? base.handoffAtQuotaRemaining)! }
      : {}),
    ...((override.compactRequiresOperator ?? base.compactRequiresOperator) !== undefined
      ? { compactRequiresOperator: (override.compactRequiresOperator ?? base.compactRequiresOperator)! }
      : {}),
    ...((override.compactHandoffTurn ?? base.compactHandoffTurn) !== undefined
      ? { compactHandoffTurn: (override.compactHandoffTurn ?? base.compactHandoffTurn)! }
      : {}),
    ...(override.coldWakeGuard || base.coldWakeGuard
      ? { coldWakeGuard: mergeColdWakeGuard(base.coldWakeGuard, override.coldWakeGuard) }
      : {}),
  }
}

/**
 * Resolve the effective policy from the override precedence chain.
 * Order (lowest → highest): global → harness → model → session.
 * Validates the final result and throws a clear error if the combined
 * policy is unsafe.
 */
export function resolveContextContinuityPolicy(
  globalDefault: ContextContinuityPolicy | undefined,
  harnessDefault: ContextContinuityPolicy | undefined,
  modelDefault: ContextContinuityPolicy | undefined,
  sessionOverride: ContextContinuityPolicy | undefined,
): ResolvedContextContinuityPolicy {
  let resolved = CONTEXT_CONTINUITY_DEFAULTS
  resolved = mergePolicyLayer(resolved, globalDefault)
  resolved = mergePolicyLayer(resolved, harnessDefault)
  resolved = mergePolicyLayer(resolved, modelDefault)
  resolved = mergePolicyLayer(resolved, sessionOverride)
  resolved.label = resolved.label ?? resolved.mode

  const validation = validateContextContinuityPolicy(resolved)
  if (!validation.ok) {
    throw new Error(`Invalid context continuity policy: ${validation.reason}`)
  }
  return resolved
}

/**
 * Compute context percentage from usage fields, returning null when unknown
 * — never a fabricated number the rail can act on.
 *
 * `contextSize === contextUsed` is treated as unknown too, not "100% full":
 * a window size this codebase never had (an adapter that reports its raw
 * token count as both fields because it has no real window figure — see
 * the `pi` adapter's historical bug, fixed in pi-events.ts `usageUpdate`)
 * is indistinguishable from a session that has genuinely filled its window
 * to the last token. Treating the ambiguous case as "cannot compute" is
 * the safe default: an adapter approaching a real 100% will already have
 * crossed every lower threshold (warn/compact/continue-fresh/hard-stop) on
 * the way there, since `contextUsed` grows toward — not straight to — the
 * window size.
 *
 * When the adapter reports no usable context size, the model catalog is used
 * as a fallback. When the adapter size is known but the catalog window is
 * larger by a factor > 1.5, the catalog window is used for % scale and the
 * adapter size is kept as an upper bound.
 */
export function computeContextPct(
  contextSize: number | undefined,
  contextUsed: number | undefined,
  model?: string,
): number | null {
  const { scaleWindow, hardCap } = resolveEffectiveContextWindow(contextSize, model)
  if (scaleWindow === undefined || scaleWindow <= 0) return null
  if (contextUsed === undefined || contextUsed < 0) return null
  const adapterSizeUsable = contextSize !== undefined && Number.isFinite(contextSize) && contextSize > 0
  const ambiguous = adapterSizeUsable && contextUsed === contextSize
  // Keep the original ambiguity guard when we are using the adapter's own
  // reported size as the scale (no catalog fallback/override changed it).
  if (ambiguous && scaleWindow === contextSize) return null
  const cap = hardCap ?? scaleWindow
  const used = Math.min(contextUsed, cap, scaleWindow)
  // When the adapter cap is the binding limit (catalog window much larger),
  // reaching that cap means the harness is effectively full. Report 100% so
  // the percent-based continuity floor stays reachable, but keep the ambiguity
  // guard for the historical "raw token count reported as both size and used" bug.
  if (hardCap !== undefined && hardCap < scaleWindow && adapterSizeUsable && contextUsed >= hardCap) {
    if (ambiguous) return null
    return 100
  }
  return Math.round((used / scaleWindow) * 100)
}

/** Map a percentage to the policy state without considering mode. */
export function contextContinuityStateForPct(
  pct: number,
  policy: ContextContinuityThresholds,
): Exclude<ContextContinuityState, "ok"> | "ok" {
  if (pct >= policy.hardStopAtPct) return "hard-stop"
  if (pct >= policy.continueFreshAtPct) return "continue-fresh"
  if (pct >= policy.compactAtPct) return "compact"
  if (pct >= policy.warnAtPct) return "warn"
  return "ok"
}

/** Determine the automatic next action for a state under a given mode. */
export function contextContinuityNextAction(
  state: ContextContinuityState,
  mode: ContextContinuityMode,
): ContextContinuityNextAction {
  switch (state) {
    case "ok":
      return "none"
    case "warn":
      return mode === "manual" ? "none" : "warn"
    case "compact":
      if (mode === "manual") return "none"
      if (mode === "ask") return "ask"
      return "compact"
    case "continue-fresh":
      if (mode === "manual") return "none"
      if (mode === "ask") return "ask"
      return "continue-fresh"
    case "hard-stop":
      // Mode-independent by design — see the `ContextContinuityMode` doc
      // comment: the floor is an unconditional safety net (the runtime
      // compacts / continues fresh / stops), not a nudge `manual` can silence.
      return "hard-stop"
  }
}

function stateSummary(pct: number | null, state: ContextContinuityState, policy: ResolvedContextContinuityPolicy): string {
  if (pct === null) return "Context window size unknown — continuity policy idle."
  switch (state) {
    case "ok":
      return `Context at ${pct}% — below warn threshold (${policy.warnAtPct}%).`
    case "warn":
      return `Context at ${pct}%: compaction is automatic at the token threshold.`
    case "compact":
      return `Context at ${pct}% — compact recommended (${policy.continueFreshAtPct}% continues fresh).`
    case "continue-fresh":
      return `Context at ${pct}% — fresh continuation recommended to avoid data loss.`
    case "hard-stop":
      return `Context at ${pct}% — at the floor: the runtime compacts automatically, then continues fresh if that is not enough.`
  }
}

/** Build the public status view for a session. */
export function computeContextContinuityStatus(
  sessionId: string,
  policy: ResolvedContextContinuityPolicy,
  contextSize: number | undefined,
  contextUsed: number | undefined,
  model?: string,
): ContextContinuityStatus {
  const pct = computeContextPct(contextSize, contextUsed, model)
  const state = pct === null ? "ok" : contextContinuityStateForPct(pct, policy)
  const nextAction = contextContinuityNextAction(state, policy.mode)

  const thresholds = [
    policy.warnAtPct,
    policy.compactAtPct,
    policy.continueFreshAtPct,
    policy.hardStopAtPct,
  ]
  const nextThreshold = pct === null ? null : thresholds.find(t => t > pct) ?? null
  const nextThresholdDelta = pct === null || nextThreshold === null ? null : nextThreshold - pct

  const autoCompactAtTokens = resolveAutoCompactTokens(
    policy.autoCompactAtTokens,
    contextSize,
    policy.warnAtPct,
    model,
    { enabled: policy.autoCompactEnabled, atPct: policy.autoCompactAtPct, minPct: policy.autoCompactMinPct },
  )
  return {
    sessionId,
    contextSize,
    contextUsed,
    contextPct: pct,
    policy,
    state,
    summary: stateSummary(pct, state, policy),
    nextAction,
    nextThresholdDelta,
    autoCompactAtTokens,
    autoCompactAboveThreshold:
      autoCompactAtTokens > 0 &&
      contextUsed !== undefined &&
      contextUsed >= autoCompactAtTokens,
  }
}

/** Whether a context percentage is currently at or past the hard stop. */
export function isContextContinuityHardStopped(
  pct: number | null,
  policy: ResolvedContextContinuityPolicy,
): boolean {
  return pct !== null && pct >= policy.hardStopAtPct
}

/** A context decision is needed when the ask band exceeds the last acknowledgement. */
export function shouldAskContextQuestion(desc: SessionDescriptor, pct: number): boolean {
  const policy = desc.contextContinuity
  const ackedAtPct = desc.contextContinuityAckedAtPct
  return policy !== undefined &&
    contextContinuityNextAction(contextContinuityStateForPct(pct, policy), policy.mode) === "ask" &&
    (ackedAtPct === undefined || pct > ackedAtPct)
}

/** Give permission requests and other input waits priority over a context question. */
export function hasOtherContextInteraction(desc: SessionDescriptor): boolean {
  return desc.awaitingPermission === true ||
    (desc.awaitingQuestion?.kind !== "context" &&
      (desc.awaitingInput === true || desc.awaitingQuestion !== undefined))
}

/** Retire a context wait when the current usage allows it. Telemetry leaves floor rescue to the turn boundary. */
export function clearStaleContextQuestion(
  desc: SessionDescriptor,
  pct: number | null,
  source: "turn-boundary" | "usage-update",
): boolean {
  if (
    pct === null || !Number.isFinite(pct) ||
    desc.awaitingQuestion?.kind !== "context" ||
    shouldAskContextQuestion(desc, pct)
  ) return false
  if (source === "usage-update" && pct >= (desc.contextContinuity ?? CONTEXT_CONTINUITY_DEFAULTS).hardStopAtPct) {
    return false
  }
  desc.awaitingQuestion = undefined
  desc.awaitingInput = false
  return true
}
