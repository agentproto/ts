/**
 * Pure placement: hard constraints filter, an ordering ranks, every refusal
 * says why. No I/O, no clock reads (time is an argument).
 */
import { locationAllows, type DataClass, type DataLocation } from "./core"
import { ModelHostError } from "./errors"
import { adapterPortability, type AdapterServing } from "./adapter"
import type { AdapterSpec, ModelRegistryEntry } from "./registry"
import { isQualified, pairKey, type QualificationKey, type Target } from "./target"

// ── Credit factor ──────────────────────────────────────────────────────────

/**
 * Score = catalog cost x credit factor. Two numbers, never mixed: budgets,
 * alerts and ceilings always use the catalog cost.
 */
export interface CreditFactorConfig {
  /** Factor while credit is plentiful and the ramp has not started. */
  base: number
  /** Credit (EUR) above which the base factor applies. */
  creditThresholdEur: number
  /** Epoch ms at which the factor starts climbing back to 1. */
  rampStartMs: number
  /** Epoch ms at which the factor is 1 again. */
  rampEndMs: number
}

export function creditFactor(nowMs: number, creditEur: number, cfg: CreditFactorConfig): number {
  if (cfg.base <= 0 || cfg.base > 1) throw new RangeError("credit factor base must be in (0, 1]")
  if (cfg.rampEndMs <= cfg.rampStartMs) throw new RangeError("rampEndMs must be after rampStartMs")
  if (creditEur <= cfg.creditThresholdEur) return 1
  if (nowMs < cfg.rampStartMs) return cfg.base
  if (nowMs >= cfg.rampEndMs) return 1
  const t = (nowMs - cfg.rampStartMs) / (cfg.rampEndMs - cfg.rampStartMs)
  return round4(cfg.base + (1 - cfg.base) * t)
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4

// ── Rule (data) ────────────────────────────────────────────────────────────

export interface PlacementRule {
  dataLocation: DataLocation
  /** Only providers that are EU companies. */
  euCompanyOnly?: boolean
  allowedProviders?: readonly string[]
  /** Hard cap on catalog cost, EUR / hour. */
  maxCatalogEurPerHour?: number
  /** Hard cap on the estimated wake delay (cold start + typical queue), seconds. */
  maxWakeSeconds?: number
  /** Give up waiting for a host after this long (the pending request must then be cancelled). */
  queueTimeoutSeconds: number
  /** Class of the data behind the artifact being served (propagated from adapters). */
  dataClass: DataClass
  /** Per provider, the data classes it may receive. `restricted` data needs an explicit entry. */
  providerDataClasses?: Readonly<Record<string, readonly DataClass[]>>
  /** Default true. */
  requireQualification?: boolean
  requireToolCalling?: boolean
}

export type RefusalCode =
  | "data_location"
  | "eu_company"
  | "provider_not_allowed"
  | "cost_cap"
  | "wake_too_slow"
  | "data_class"
  | "unqualified"
  | "no_auto_stop"
  | "quota_declared_full"
  | "adapter_impossible"
  | "adapter_needs_merged"
  | "quantization_unsupported"
  | "tool_calling_missing"
  | "resting"

export interface RefusalReason {
  code: RefusalCode
  message: string
}

export interface Refusal {
  targetId: string
  reasons: RefusalReason[]
}

export interface PlacementContext {
  nowMs: number
  creditEur: number
  credit: CreditFactorConfig
  qualification: QualificationKey
  /** Recent failure rate per pair (provider/reserve/flavor), 0..1. */
  recentFailureRate?: Readonly<Record<string, number>>
  /** Pairs currently resting after a failure (provider/reserve/flavor). */
  restingPairs?: ReadonlySet<string>
  /** Serve an adapter on top of the base. */
  adapter?: { base: ModelRegistryEntry; spec: AdapterSpec; stack: string; hotAdapterCount?: number; mergedArtifactAvailable: boolean }
}

export interface Rung {
  target: Target
  scoreEurPerHour: number
  creditFactor: number
  wakeEstimateSeconds: number | undefined
  servingMode: AdapterServing | "base"
}

export interface PlacementPlan {
  ladder: Rung[]
  refusals: Refusal[]
}

export function planPlacement(rule: PlacementRule, targets: readonly Target[], ctx: PlacementContext): PlacementPlan {
  const refusals: Refusal[] = []
  const rungs: Rung[] = []
  const factor = (t: Target) => (t.creditEligible ? creditFactor(ctx.nowMs, ctx.creditEur, ctx.credit) : 1)

  for (const t of targets) {
    const why: RefusalReason[] = []
    const r = (code: RefusalCode, message: string) => why.push({ code, message })

    if (!locationAllows(rule.dataLocation, t.jurisdiction)) {
      r("data_location", `target is in ${t.jurisdiction}, rule requires ${rule.dataLocation}`)
    }
    if (rule.euCompanyOnly && !t.euCompany) r("eu_company", "provider is not an EU company")
    if (rule.allowedProviders && !rule.allowedProviders.includes(t.provider)) r("provider_not_allowed", `provider ${t.provider} not allowed`)
    if (rule.maxCatalogEurPerHour !== undefined && t.catalogEurPerHour > rule.maxCatalogEurPerHour) {
      r("cost_cap", `${t.catalogEurPerHour} EUR/h exceeds cap ${rule.maxCatalogEurPerHour}`)
    }
    const wake = wakeEstimate(t)
    if (rule.maxWakeSeconds !== undefined && wake !== undefined && wake > rule.maxWakeSeconds) {
      r("wake_too_slow", `estimated wake ${wake}s exceeds ${rule.maxWakeSeconds}s`)
    }
    if (!dataClassAllowed(rule, t.provider)) r("data_class", `data class ${rule.dataClass} may not go to provider ${t.provider}`)
    if ((rule.requireQualification ?? true) && !isQualified(t, ctx.qualification)) {
      const { baseId, quantization, image, adapterSha256 } = ctx.qualification
      const adapter = adapterSha256 === undefined ? "base (no adapter)" : `adapter SHA-256 ${adapterSha256}`
      r("unqualified", `target not qualified for ${baseId}/${quantization}/${image}; ${adapter}`)
    }
    if (t.autoStop.kind === "none") r("no_auto_stop", "no automatic stop at the provider: forbidden for serving")
    if (t.declaredFull) r("quota_declared_full", "quota declared full in configuration")
    if (!t.capabilities.quantizations.includes(ctx.qualification.quantization)) {
      r("quantization_unsupported", `target does not serve ${ctx.qualification.quantization}`)
    }
    if (rule.requireToolCalling && !t.capabilities.toolCalling) r("tool_calling_missing", "target has no tool calling")
    if (ctx.restingPairs?.has(pairKey(t))) r("resting", `pair ${pairKey(t)} is resting after a failure`)

    let servingMode: Rung["servingMode"] = "base"
    if (ctx.adapter) {
      const a = ctx.adapter
      const v = adapterPortability(a.base, a.spec, t, {
        quantization: ctx.qualification.quantization,
        stack: a.stack,
        hotAdapterCount: a.hotAdapterCount,
      })
      servingMode = v.mode
      if (v.mode === "impossible") r("adapter_impossible", v.reasons.join("; "))
      else if (v.mode === "merged" && !a.mergedArtifactAvailable) {
        r("adapter_needs_merged", `needs a merged artifact (blue/green): ${v.reasons.join("; ")}`)
      }
    }

    if (why.length) refusals.push({ targetId: t.id, reasons: why })
    else {
      const f = factor(t)
      rungs.push({
        target: t,
        creditFactor: f,
        scoreEurPerHour: round6(t.catalogEurPerHour * f),
        wakeEstimateSeconds: wake,
        servingMode,
      })
    }
  }

  const fail = ctx.recentFailureRate ?? {}
  rungs.sort(
    (a, b) =>
      a.scoreEurPerHour - b.scoreEurPerHour ||
      (a.wakeEstimateSeconds ?? Infinity) - (b.wakeEstimateSeconds ?? Infinity) ||
      (fail[pairKey(a.target)] ?? 0) - (fail[pairKey(b.target)] ?? 0) ||
      a.target.id.localeCompare(b.target.id),
  )
  return { ladder: rungs, refusals }
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

export function wakeEstimate(t: Target): number | undefined {
  const m = t.measured
  if (m?.coldStartSeconds === undefined) return undefined
  return m.coldStartSeconds + (m.typicalQueueSeconds ?? 0)
}

function dataClassAllowed(rule: PlacementRule, provider: string): boolean {
  const listed = rule.providerDataClasses?.[provider]
  if (rule.dataClass === "restricted") return !!listed?.includes("restricted")
  return listed ? listed.includes(rule.dataClass) : true
}

/** The closed error that best describes an empty ladder. */
export function emptyLadderError(plan: PlacementPlan): ModelHostError {
  const codes = new Set(plan.refusals.flatMap(r => r.reasons.map(x => x.code)))
  const detail = plan.refusals.map(r => `${r.targetId}: ${r.reasons.map(x => x.code).join(",")}`).join(" | ")
  if (plan.refusals.length === 0) return new ModelHostError("policy_violation", { detail: "no target declared" })
  if (codes.size === 1 && codes.has("unqualified")) return new ModelHostError("unqualified_target", { detail })
  if (codes.size === 1 && codes.has("data_class")) return new ModelHostError("data_class_forbidden", { detail })
  // Every target is only resting after recent failures: transient, try again shortly.
  if (codes.size === 1 && codes.has("resting")) return new ModelHostError("capacity_unavailable", { detail })
  return new ModelHostError("policy_violation", { detail })
}

export function planOrThrow(rule: PlacementRule, targets: readonly Target[], ctx: PlacementContext): PlacementPlan {
  const plan = planPlacement(rule, targets, ctx)
  if (plan.ladder.length === 0) throw emptyLadderError(plan)
  return plan
}
