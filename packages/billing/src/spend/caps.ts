/**
 * `caps`: ceilings on spend, as data (`usage.caps`). Three cases cover what
 * hosts actually run: a per-action alert (one turn cost more than expected), a
 * per-account ceiling over a sliding window, and a platform-wide ceiling.
 *
 *   check(event, price)   -> would this call cross a cap? Writes nothing.
 *   record(event, price)  -> count the call once it is allowed (idempotent by key).
 *
 * The unit is a parameter of each cap, never a default: `credits` (what was
 * charged, major units of the primary asset) or `providerCost` (what the provider
 * charged, major units of the anchor currency). A fleet cap usually protects the
 * host's own spend (`providerCost`); an account cap usually protects the balance
 * the customer sees (`credits`). That is the host's choice, made per cap.
 *
 * History is a port (`CapMeter`): the kit's journal holds credits, not provider
 * cost, and a host already keeps an analytics ledger. `createMemoryCapMeter` is
 * the reference implementation.
 *
 * Replays: `account` and `platform` caps leave the checked key out of the sum, so
 * they are replay-safe with any meter. An `action` cap is replay-safe only if the
 * host's meter implements the optional `has(key)`: then a replay of an action that
 * was already recorded skips EVERY action-scope cap, `alert` ones included (one
 * action alerts once, not once per retry). A meter without `has` re-evaluates a
 * retry from scratch, so a refusing action cap can refuse the same retry again.
 *
 * `check` keeps a tolerance (`EPS`, 1e-9) on purpose: `CapMeter.sum` returns a floating point number, and a
 * sum of floats can land a hair above a threshold it equals in decimal. `admit` compares exactly (`exceeds`,
 * scaled integers on the candidate and on the numerics the store holds), so the two paths agree except at
 * that float noise, where `check` is the lenient one and `admit` is the decision of record (CAP2).
 *
 * The check is a read of the meter plus this call, so concurrent calls can each
 * pass a ceiling they jointly cross; a host that needs a hard ceiling under
 * concurrency pairs `refuse` with a hold (the hold is the atomic part).
 */
import type { ClockPort } from "@agentproto/wallet/ports"
import type { BillingHandle } from "../define-billing-manifest.js"
import { entryRatio } from "../rate.js"
import { normalizeCurrency } from "../model.js"
import type { BillingCapStore, CapAdmissionCap, CapEntryState, SettleableCapStore } from "./cap-store.js"
import { capRequestHash, exceeds } from "./cap-store.js"
import type { PriceResult, UsageCap, UsageConfig, UsageEvent } from "./types.js"

export type CapMeasure = UsageCap["measure"]

/** One counted action. */
export interface CapEntry {
  /** Idempotency key of the action. */
  key: string
  accountId: string
  categoryId: string
  at: number
  /** Credits charged, major units of the primary asset. */
  credits: number
  /** Provider cost, major units of the anchor currency. */
  providerCost: number
}

export interface CapQuery {
  measure: CapMeasure
  /** Only this account. Absent: the whole platform. */
  accountId?: string
  /** Only entries at or after this time (ms). */
  since: number
  /** Only these categories. Absent: all. */
  categories?: readonly string[]
  /** Leave out the entry with this key (a replay must not count itself twice). */
  excludeKey?: string
}

export interface CapMeter {
  /** Idempotent by `entry.key`. */
  add(entry: CapEntry): Promise<void> | void
  /**
   * Whether this key was already recorded. Optional: when present, a replay of
   * an action that was allowed and recorded is not refused again by an `action`
   * cap (the account and platform caps already leave a replayed key out of the sum).
   */
  has?(key: string): Promise<boolean> | boolean
  sum(q: CapQuery): Promise<number> | number
}

export function createMemoryCapMeter(): CapMeter {
  const entries = new Map<string, CapEntry>()
  return {
    add(e) {
      if (!entries.has(e.key)) entries.set(e.key, e)
    },
    has: key => entries.has(key),
    sum(q) {
      let t = 0
      for (const e of entries.values()) {
        if (e.at < q.since) continue
        if (q.accountId !== undefined && e.accountId !== q.accountId) continue
        if (q.categories && !q.categories.includes(e.categoryId)) continue
        if (q.excludeKey !== undefined && e.key === q.excludeKey) continue
        t += q.measure === "credits" ? e.credits : e.providerCost
      }
      return t
    },
  }
}

export interface CapHit {
  capId: string
  scope: UsageCap["scope"]
  measure: CapMeasure
  action: UsageCap["action"]
  /** The number the value was compared to (`max` or `above`). */
  limit: number
  /** What the cap saw: the window's recorded spend plus this action (the action alone for `action` scope). */
  value: number
  window?: string
  categoryId: string
  accountId: string
}

export type CapVerdict =
  | { ok: true; hits: CapHit[]; alertErrors?: { capId: string; message: string }[] }
  | { ok: false; refusedBy: CapHit; hits: CapHit[]; alertErrors?: { capId: string; message: string }[] }

export interface CapsDeps {
  manifest: BillingHandle
  caps: readonly UsageCap[]
  /** The category ids of the usage config: a cap that `applies` to an id outside it is refused at start (a typo would otherwise be a cap that never fires). */
  categories: readonly string[]
  meter: CapMeter
  clock: ClockPort
  /** Called for each `alert` cap that fired. A throwing hook never changes the verdict (it is reported in `alertErrors`). */
  onAlert?: (hit: CapHit) => void | Promise<void>
}

/** The outcome of `admit` (CAP4). */
export type CapAdmitVerdict =
  /** Admitted and counted once. `replayed`: the key was already admitted; the stored decision, no cap evaluated, no alert again. */
  | { ok: true; replayed: boolean; hits: CapHit[]; alertErrors?: { capId: string; message: string }[] }
  /** A refusing cap holds (an `action` cap refuses before any store lock; the others inside the atomic admission). Nothing was written. */
  | { ok: false; refusedBy: CapHit; hits: CapHit[] }
  /** The key was admitted under another request hash. Nothing changed. */
  | { ok: false; conflict: { storedHash: string }; hits: CapHit[] }

/** The outcome of `settle`. */
export type CapSettleVerdict =
  /** The row counts the real cost now. `delta`: real minus reserved. `overruns`: the refusing and alert account or platform caps whose window total is above its limit after the correction (the spend happened, nothing is refused here). */
  | { ok: true; replayed: boolean; delta: { credits: number; providerCost: number }; overruns: CapHit[] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; state: CapEntryState }

export type CapReleaseVerdict =
  | { ok: true; replayed: boolean; freed: { credits: number; providerCost: number } }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; state: CapEntryState }

export interface CapsEngine {
  check(event: UsageEvent, price: PriceResult): Promise<CapVerdict>
  /** Count an allowed action. Call it once the call is going ahead; a replay of the same key counts once. */
  record(event: UsageEvent, price: PriceResult): Promise<void>
  /**
   * CAP4: the confirmed admission. Needs a `BillingCapStore` as the meter. Order: a replay of an admitted key
   * answers its stored decision first (a changed `request_hash` is a conflict); a refusing `action` cap
   * is evaluated from the candidate alone and refuses without any write; every refusing account or platform cap is checked and
   * counted in ONE atomic store operation; alert caps are evaluated after, and an alert-only action is
   * recorded too (counted once by its key). A refused attempt stores nothing, so retrying it evaluates the caps again.
   */
  admit(event: UsageEvent, price: PriceResult): Promise<CapAdmitVerdict>
  /**
   * `admit`, counted as a RESERVATION: `price` is an estimate made before the call. Settle it with the real
   * cost (`settle`) when the call ends, or free it (`release`) when it did not happen. Needs a `SettleableCapStore`.
   */
  reserve(event: UsageEvent, price: PriceResult): Promise<CapAdmitVerdict>
  /**
   * Replace the reserved estimate of `event.key` with the real cost in `price` (a stream cut short settles the
   * cost of the tokens emitted). Never refused: it reports the caps now crossed in `overruns`, so the host can
   * alert and refuse the NEXT admissions, which will see the real total. Idempotent: the same amounts again is a replay.
   */
  settle(event: UsageEvent, price: PriceResult): Promise<CapSettleVerdict>
  /** Drop the reservation of `key` to 0 (the call never happened). Idempotent; a settled key is a conflict. */
  release(key: string): Promise<CapReleaseVerdict>
}

const DURATION = /^P(?=\d|T\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/** Whether `window` is an ISO 8601 duration the kit can slide over. */
export const isCapWindow = (window: string): boolean => DURATION.test(window)

/**
 * The start of the sliding window that ends at `now`. Years and months are
 * calendar steps back in UTC; weeks, days, hours, minutes and seconds are fixed.
 */
export function windowStart(window: string, now: number): number {
  const m = DURATION.exec(window)
  if (!m) throw new Error(`invalid window '${window}'`)
  const [y, mo, w, d, h, mi, s] = m.slice(1).map(v => (v === undefined ? 0 : Number(v))) as [number, number, number, number, number, number, number]
  const t = new Date(now)
  // Step back whole calendar months in UTC, clamping the day to the target month's last day (31 March - 1 month is 28 or 29 February, never 3 March).
  const total = t.getUTCFullYear() * 12 + t.getUTCMonth() - (y * 12 + mo)
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  t.setUTCDate(1)
  t.setUTCFullYear(year, month, Math.min(new Date(now).getUTCDate(), lastDay))
  return t.getTime() - ((w * 7 + d) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1_000)
}

/** Problems of a cap list against the categories it can name (empty = fine). */
export function capProblems(usage: Pick<UsageConfig, "categories" | "caps">): string[] {
  const out: string[] = []
  const cats = new Set(usage.categories.map(c => c.id))
  const seen = new Set<string>()
  for (const c of usage.caps ?? []) {
    const w = `cap '${c.id}'`
    if (seen.has(c.id)) out.push(`duplicate cap '${c.id}'`)
    seen.add(c.id)
    if ((c.max === undefined) === (c.above === undefined)) out.push(`${w}: set exactly one of max or above`)
    for (const k of ["max", "above"] as const) {
      const v = c[k]
      if (v !== undefined && !(Number.isFinite(v) && v > 0)) out.push(`${w}: ${k} must be a finite number above 0`)
    }
    if (c.scope === "action" && c.window !== undefined) out.push(`${w}: an action cap has no window`)
    if (c.window !== undefined && !isCapWindow(c.window)) out.push(`${w}: window '${c.window}' is not an ISO 8601 duration`)
    for (const a of c.applies ?? []) if (!cats.has(a)) out.push(`${w}: applies names unknown category '${a}'`)
  }
  return out
}

const EPS = 1e-9

export function createCaps(deps: CapsDeps): CapsEngine {
  const problems = capProblems({ categories: deps.categories.map(id => ({ id })), caps: deps.caps })
  if (problems.length > 0) throw new Error(`invalid caps: ${problems.join("; ")}`)
  const decimals = deps.manifest.derived.assets.get(deps.manifest.primaryAsset)?.decimals
  if (decimals === undefined) throw new Error(`primary asset '${deps.manifest.primaryAsset}' is not declared`)
  const scale = 10 ** decimals
  const anchorRatio = entryRatio(deps.manifest, normalizeCurrency(deps.manifest.anchor.currency))
  if (anchorRatio === null) throw new Error("the anchor currency has no rate")

  const entryOf = (event: UsageEvent, price: PriceResult, at: number): CapEntry => ({
    key: event.key,
    accountId: event.accountId,
    categoryId: price.categoryId,
    at,
    credits: price.minor / scale,
    providerCost: price.costMinor / (scale * anchorRatio),
  })

  async function admitWith(event: UsageEvent, price: PriceResult, reserve: boolean): Promise<CapAdmitVerdict> {
      const store = deps.meter as Partial<BillingCapStore>
      if (typeof store.admit !== "function" || typeof store.get !== "function") throw new Error("admit needs a BillingCapStore as the meter")
      const now = deps.clock.nowMs()
      const own = entryOf(event, price, now)
      const requestHash = await capRequestHash(own)
      const stored = await store.get(event.key)
      if (stored) return stored.requestHash === requestHash ? { ok: true, replayed: true, hits: [] } : { ok: false, conflict: { storedHash: stored.requestHash }, hits: [] }
      const applicable = deps.caps.filter(c => !c.applies || c.applies.includes(price.categoryId))
      const hitOf = (cap: UsageCap, value: number): CapHit => ({
        capId: cap.id, scope: cap.scope, measure: cap.measure, action: cap.action, limit: (cap.max ?? cap.above) as number, value,
        ...(cap.window ? { window: cap.window } : {}), categoryId: price.categoryId, accountId: event.accountId,
      })
      const mineOf = (cap: UsageCap) => (cap.measure === "credits" ? own.credits : own.providerCost)
      const hits: CapHit[] = []
      // 1. action caps: the candidate alone, no history, no store lock, a refusal writes nothing
      for (const cap of applicable.filter(c => c.scope === "action")) {
        const hit = hitOf(cap, mineOf(cap))
        if (exceeds([hit.value], hit.limit)) {
          hits.push(hit)
          if (cap.action === "refuse") return { ok: false, refusedBy: hit, hits }
        }
      }
      // 2. refusing account and platform caps: check and count in one atomic operation
      const refusing = applicable.filter(c => c.scope !== "action" && c.action === "refuse")
      const caps: CapAdmissionCap[] = refusing.map(c => ({
        id: c.id, scope: c.scope as "account" | "platform", measure: c.measure, limit: (c.max ?? c.above) as number,
        since: c.window ? windowStart(c.window, now) : 0, ...(c.applies ? { categories: c.applies } : {}),
      }))
      const result = await store.admit({ key: event.key, accountId: event.accountId, categoryId: price.categoryId, at: now, credits: own.credits, providerCost: own.providerCost, requestHash, caps, ...(reserve ? { reserve: true } : {}) })
      if (result.status === "conflict") return { ok: false, conflict: { storedHash: result.storedHash }, hits }
      if (result.status === "refused") {
        const cap = refusing.find(c => c.id === result.capId)!
        return { ok: false, refusedBy: hitOf(cap, result.value), hits: [...hits, hitOf(cap, result.value)] }
      }
      if (result.replayed) return { ok: true, replayed: true, hits: [] }
      // 3. alert caps: a snapshot read, after the count (the row is left out of its own sum)
      for (const cap of applicable.filter(c => c.scope !== "action" && c.action === "alert")) {
        const past = await deps.meter.sum({
          measure: cap.measure, ...(cap.scope === "account" ? { accountId: event.accountId } : {}),
          since: cap.window ? windowStart(cap.window, now) : 0, ...(cap.applies ? { categories: cap.applies } : {}), excludeKey: event.key,
        })
        const hit = hitOf(cap, past + mineOf(cap))
        if (exceeds([past, mineOf(cap)], hit.limit)) hits.push(hit)
      }
      const alertErrors: { capId: string; message: string }[] = []
      for (const h of hits) {
        try { await deps.onAlert?.(h) } catch (e) { alertErrors.push({ capId: h.capId, message: e instanceof Error ? e.message : String(e) }) }
      }
      return { ok: true, replayed: false, hits, ...(alertErrors.length > 0 ? { alertErrors } : {}) }
  }

  return {
    async check(event, price) {
      const now = deps.clock.nowMs()
      const own = entryOf(event, price, now)
      const hits: CapHit[] = []
      const replay = (await deps.meter.has?.(event.key)) === true
      for (const cap of deps.caps) {
        if (replay && cap.scope === "action") continue
        if (cap.applies && !cap.applies.includes(price.categoryId)) continue
        const mine = cap.measure === "credits" ? own.credits : own.providerCost
        let value = mine
        if (cap.scope !== "action") {
          const past = await deps.meter.sum({
            measure: cap.measure,
            ...(cap.scope === "account" ? { accountId: event.accountId } : {}),
            since: cap.window ? windowStart(cap.window, now) : 0,
            ...(cap.applies ? { categories: cap.applies } : {}),
            excludeKey: event.key,
          })
          value = past + mine
        }
        const limit = (cap.max ?? cap.above) as number
        if (value > limit + EPS) {
          hits.push({ capId: cap.id, scope: cap.scope, measure: cap.measure, action: cap.action, limit, value, ...(cap.window ? { window: cap.window } : {}), categoryId: price.categoryId, accountId: event.accountId })
        }
      }
      const alertErrors: { capId: string; message: string }[] = []
      for (const h of hits) {
        if (h.action !== "alert") continue
        try {
          await deps.onAlert?.(h)
        } catch (e) {
          alertErrors.push({ capId: h.capId, message: e instanceof Error ? e.message : String(e) })
        }
      }
      const refusedBy = hits.find(h => h.action === "refuse")
      const extra = alertErrors.length > 0 ? { alertErrors } : {}
      return refusedBy ? { ok: false, refusedBy, hits, ...extra } : { ok: true, hits, ...extra }
    },
    admit: (event, price) => admitWith(event, price, false),
    reserve: (event, price) => admitWith(event, price, true),
    async settle(event, price) {
      const store = deps.meter as Partial<SettleableCapStore>
      if (typeof store.settle !== "function" || typeof store.get !== "function") throw new Error("settle needs a SettleableCapStore as the meter")
      const own = entryOf(event, price, deps.clock.nowMs())
      const r = await store.settle({ key: event.key, credits: own.credits, providerCost: own.providerCost })
      if (r.status === "not_found") return { ok: false, reason: "not_found" }
      if (r.status === "conflict") return { ok: false, reason: "conflict", state: r.state }
      const row = r.entry
      const now = deps.clock.nowMs()
      const overruns: CapHit[] = []
      for (const cap of deps.caps) {
        if (cap.scope === "action") continue
        if (cap.applies && !cap.applies.includes(row.categoryId)) continue
        const total = await deps.meter.sum({
          measure: cap.measure, ...(cap.scope === "account" ? { accountId: row.accountId } : {}),
          since: cap.window ? windowStart(cap.window, now) : 0, ...(cap.applies ? { categories: cap.applies } : {}),
        })
        const limit = (cap.max ?? cap.above) as number
        if (exceeds([total], limit)) {
          overruns.push({ capId: cap.id, scope: cap.scope, measure: cap.measure, action: cap.action, limit, value: total, ...(cap.window ? { window: cap.window } : {}), categoryId: row.categoryId, accountId: row.accountId })
        }
      }
      return { ok: true, replayed: r.replayed, delta: { credits: row.credits - r.previous.credits, providerCost: row.providerCost - r.previous.providerCost }, overruns }
    },
    async release(key) {
      const store = deps.meter as Partial<SettleableCapStore>
      if (typeof store.release !== "function") throw new Error("release needs a SettleableCapStore as the meter")
      const r = await store.release(key)
      if (r.status === "not_found") return { ok: false, reason: "not_found" }
      if (r.status === "conflict") return { ok: false, reason: "conflict", state: r.state }
      return { ok: true, replayed: r.replayed, freed: r.previous }
    },
    async record(event, price) {
      await deps.meter.add(entryOf(event, price, deps.clock.nowMs()))
    },
  }
}
