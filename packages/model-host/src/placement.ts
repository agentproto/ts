/**
 * Pure placement: hard constraints filter, an ordering ranks, every refusal
 * says why. No I/O, no clock reads (time is an argument).
 */
import { locationAllows, type DataClass, type DataLocation } from "./core"
import { ModelHostError } from "./errors"
import { adapterPortability, type AdapterServing } from "./adapter"
import type { AdapterSpec, ModelRegistryEntry } from "./registry"
import { hourlyEur, isQualified, pairKey, tokenCostEur, type QualificationKey, type Target } from "./target"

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

/** Capacity signal for one rung, read by a driver: `shortage` sends the rung to the end of the ladder. */
export type Availability = "available" | "scarce" | "shortage" | "unknown"

export interface PlacementContext {
  nowMs: number
  creditEur: number
  credit: CreditFactorConfig
  qualification: QualificationKey
  /** Recent failure rate per pair (provider/reserve/flavor), 0..1. */
  recentFailureRate?: Readonly<Record<string, number>>
  /** Pairs currently resting after a failure (provider/reserve/flavor). */
  restingPairs?: ReadonlySet<string>
  /**
   * Optional capacity signal per target id; absent = unknown. A `shortage` rung is demoted, never excluded.
   * planPlacement stays pure: it never reads a driver. The caller reads `ServeDriver.availability()` and fills this.
   */
  availability?: Readonly<Record<string, Availability>>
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
    if (rule.maxCatalogEurPerHour !== undefined && hourlyEur(t) > rule.maxCatalogEurPerHour) {
      r("cost_cap", `${hourlyEur(t)} EUR/h exceeds cap ${rule.maxCatalogEurPerHour}`)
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
        scoreEurPerHour: round6(hourlyEur(t) * f),
        wakeEstimateSeconds: wake,
        servingMode,
      })
    }
  }

  const fail = ctx.recentFailureRate ?? {}
  const short = (r: Rung) => (ctx.availability?.[r.target.id] === "shortage" ? 1 : 0)
  rungs.sort(
    (a, b) =>
      short(a) - short(b) ||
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

// ── Placement v2: hot replica, token lane, wake ────────────────────────────

/** Typical request, used to price a token lane against an hourly one. */
export interface RequestProfile {
  inputTokens: number
  /** Part of the input served from cache. */
  cachedTokens?: number
  outputTokens: number
}

export const DEFAULT_REQUEST_PROFILE: RequestProfile = { inputTokens: 3000, cachedTokens: 0, outputTokens: 400 }

const profileUsage = (p: RequestProfile) => ({ input: p.inputTokens, cached: p.cachedTokens, output: p.outputTokens })

/** Catalog cost of one request on a per-token target; undefined if the target has no token price. */
export function requestCostEur(t: Target, profile: RequestProfile = DEFAULT_REQUEST_PROFILE): number | undefined {
  return tokenCostEur(t, profileUsage(profile))
}

/**
 * Throughput (requests / hour) above which an hourly target is cheaper than a
 * token target: hourly cost / cost of one request on the token lane.
 * Infinity when the token lane costs nothing per request (the hourly lane never wins);
 * throws if `tokenLane` has no token price.
 */
export function breakEvenRequestsPerHour(hourlyEurPerHour: number, tokenLane: Pick<Target, "tokenPricing">, profile: RequestProfile = DEFAULT_REQUEST_PROFILE): number {
  const perRequest = tokenCostEur(tokenLane, profileUsage(profile))
  if (perRequest === undefined) throw new RangeError("token lane has no tokenPricing")
  if (perRequest <= 0) return Infinity
  return hourlyEurPerHour / perRequest
}

/** A running replica, as the controller sees it. */
export interface ReplicaState {
  id: string
  targetId: string
  /** Concurrent slots left; the replica "has room" when > 0. */
  freeSlots: number
  /** Conversations (affinity keys) whose prefix is cached on this replica. */
  affinityKeys?: ReadonlySet<string>
}

export interface RequestShape {
  /** Same key = same conversation: prefers the replica holding its prefix cache. */
  affinityKey?: string
  profile?: RequestProfile
  /** Expected throughput on this route, requests / hour; undefined = unknown (no wake from a token placement). */
  expectedRequestsPerHour?: number
  /** Route rule when nothing is ready: wait for a wake, or fail. Default "wait". */
  onNoCapacity?: "wait" | "fail"
}

export type PlacementDecision =
  | { action: "use_replica"; replica: ReplicaState; rung: Rung; affinityHit: boolean }
  | {
      action: "use_token_lane"
      rung: Rung
      costPerRequestEur: number
      /** Wake a replica now so the next requests land there. */
      wakeReplica: boolean
      /** Hourly rungs to wake on, fallback order; empty when no wake. */
      wake: PlacementPlan
      breakEvenRequestsPerHour?: number
    }
  | { action: "wake"; wake: PlacementPlan; onNoCapacity: "wait" | "fail" }
  | { action: "refuse"; error: ModelHostError }

export interface PlacementDecisionResult {
  decision: PlacementDecision
  /** The v1 plan the decision was drawn from (hard refusals included). */
  plan: PlacementPlan
}

const isTokenRung = (r: Rung) => !!r.target.tokenPricing

/**
 * Placement v2. Hard refusals (planPlacement) first; then 1) a hot replica with
 * room (ties: the one holding the conversation's prefix cache), 2) a qualified
 * token lane, which also says whether to wake a replica (expected throughput above
 * break-even), 3) wake on the fallback ladder. Credit only reorders: it is applied
 * to scores, never to the catalog cap checks done by planPlacement.
 */
export function decidePlacement(
  rule: PlacementRule,
  targets: readonly Target[],
  ctx: PlacementContext,
  replicas: readonly ReplicaState[] = [],
  req: RequestShape = {},
): PlacementDecisionResult {
  const plan = planPlacement(rule, targets, ctx)
  if (plan.ladder.length === 0) return { plan, decision: { action: "refuse", error: emptyLadderError(plan) } }

  const profile = req.profile ?? DEFAULT_REQUEST_PROFILE
  const factor = (t: Target) => (t.creditEligible ? creditFactor(ctx.nowMs, ctx.creditEur, ctx.credit) : 1)
  const hourlyRungs = plan.ladder.filter(r => !isTokenRung(r))
  const wakePlan: PlacementPlan = { ladder: hourlyRungs, refusals: plan.refusals }
  const rungOf = new Map(plan.ladder.map(r => [r.target.id, r]))

  // 1. hot replica with room: marginal cost is nil
  const hot = replicas
    .filter(rep => rep.freeSlots > 0 && rungOf.has(rep.targetId) && !isTokenRung(rungOf.get(rep.targetId)!))
    .map(rep => ({ rep, hit: req.affinityKey !== undefined && !!rep.affinityKeys?.has(req.affinityKey) }))
    .sort((a, b) => Number(b.hit) - Number(a.hit) || b.rep.freeSlots - a.rep.freeSlots || a.rep.id.localeCompare(b.rep.id))[0]
  if (hot) {
    return { plan, decision: { action: "use_replica", replica: hot.rep, rung: rungOf.get(hot.rep.targetId)!, affinityHit: hot.hit } }
  }

  // 2. qualified token lane with quota left, cheapest request first (credit reorders)
  const lanes = plan.ladder
    .filter(isTokenRung)
    .filter(r => (r.target.limits?.quotaRemaining ?? 1) > 0)
    .map(r => ({ rung: r, cost: requestCostEur(r.target, profile) ?? 0 }))
    .sort((a, b) => a.cost * factor(a.rung.target) - b.cost * factor(b.rung.target) || a.rung.target.id.localeCompare(b.rung.target.id))
  const lane = lanes[0]
  if (lane) {
    const cheapestHourly = hourlyRungs[0]
    let breakEven: number | undefined
    let wake = false
    if (cheapestHourly) {
      // both sides at the score the credit gives them, so the ordering matches the ladder
      const hourly = hourlyEur(cheapestHourly.target) * cheapestHourly.creditFactor
      const perRequest = lane.cost * factor(lane.rung.target)
      breakEven = perRequest > 0 ? hourly / perRequest : Infinity
      wake = req.expectedRequestsPerHour !== undefined && req.expectedRequestsPerHour > breakEven
    }
    return {
      plan,
      decision: {
        action: "use_token_lane",
        rung: lane.rung,
        costPerRequestEur: lane.cost,
        wakeReplica: wake,
        wake: wake ? wakePlan : { ladder: [], refusals: [] },
        breakEvenRequestsPerHour: breakEven,
      },
    }
  }

  // 3. wake on the fallback ladder
  if (hourlyRungs.length === 0) {
    return { plan, decision: { action: "refuse", error: new ModelHostError("capacity_unavailable", { detail: "no hourly rung and no token lane with quota" }) } }
  }
  return { plan, decision: { action: "wake", wake: wakePlan, onNoCapacity: req.onNoCapacity ?? "wait" } }
}
