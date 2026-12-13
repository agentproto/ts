/**
 * EgressMeter: counts outbound calls to a rate-limited provider, per caller
 * and per rate-limit bucket. Provider-agnostic (`source` names the provider);
 * the GitHub CLI is its first client (see `gh-runner.ts`).
 *
 * The meter only counts what the daemon itself does. The reconciliation step
 * compares those counts with what the provider says was consumed; the gap is
 * reported as "unattributed" (other holders of the same token: desktop app,
 * other machines, agent sessions that bypass the daemon).
 */

export interface EgressEvent {
  /** Provider, e.g. `github`. */
  source: string
  /** Who made the call, e.g. `sentinel:webhook`, `review`, `pr-outcome`. */
  caller: string
  /** Rate-limit bucket the call is charged to (`core`, `graphql`, `none`, `unknown`, ...). */
  bucket: string
  /** `ok`, or `error` when the call failed (it was still sent). */
  status: "ok" | "error"
  /** Sub-command key as classified (`pr view`, `api graphql`, ...). */
  command?: string
  /** Epoch ms; defaults to now. */
  at?: number
}

export interface EgressTopRow {
  caller: string
  bucket: string
  count: number
  errors: number
}

export interface ProviderBucketUsage {
  /** Calls the provider reports as used in its current window. */
  used: number
  limit: number
  /** Epoch ms when the provider's window resets. */
  resetAt: number
}

export interface EgressReport {
  source: string
  /** Window actually covered: the requested one, clamped to retention. */
  windowMs: number
  /** Window asked for; larger than `windowMs` when clamped to retention. */
  requestedWindowMs: number
  total: number
  byBucket: Record<string, number>
  top: EgressTopRow[]
  /** Per bucket, last reconciliation: provider-reported consumption vs ours. */
  unattributed: Record<
    string,
    { providerUsed: number; counted: number; unattributed: number; share: number; reconciledAt: number } | undefined
  >
}

interface Reconciliation {
  at: number
  resetAt: number
  used: number
  /** Our count for the bucket at the instant of the previous snapshot of the same window. */
  baselineCounted: number
  baselineUsed: number
}

const DAY_MS = 24 * 3600_000

export class EgressMeter {
  private events: Required<EgressEvent>[] = []
  private readonly retentionMs: number
  private readonly maxEvents: number
  private recon = new Map<string, Reconciliation>()
  private reconOut = new Map<string, { providerUsed: number; counted: number; unattributed: number; share: number; reconciledAt: number }>()

  constructor(opts: { retentionMs?: number; maxEvents?: number } = {}) {
    this.retentionMs = opts.retentionMs ?? DAY_MS
    this.maxEvents = opts.maxEvents ?? 200_000
  }

  record(e: EgressEvent): void {
    const at = e.at ?? Date.now()
    this.events.push({ command: "", ...e, at })
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
    // Cheap amortised pruning.
    if (this.events.length % 512 === 0) this.prune(at)
  }

  private prune(now: number): void {
    const cutoff = now - this.retentionMs
    let i = 0
    while (i < this.events.length && this.events[i]!.at < cutoff) i++
    if (i > 0) this.events.splice(0, i)
  }

  /** Calls of `source` counted in `[now - windowMs, now]`, optionally per bucket. */
  count(source: string, windowMs: number, bucket?: string, now = Date.now()): number {
    const from = now - windowMs
    let n = 0
    for (const e of this.events) {
      if (e.source === source && e.at >= from && (bucket === undefined || e.bucket === bucket)) n++
    }
    return n
  }

  /**
   * Fold one provider rate-limit reading (per bucket) into the reconciliation.
   * Provider counters are cumulative within a window and reset at `resetAt`;
   * we compare the provider's consumption since the first reading of the
   * current window with what we counted over the same span, so calls made
   * before the daemon started watching never show up as a phantom gap.
   */
  reconcile(source: string, buckets: Record<string, ProviderBucketUsage>, now = Date.now()): void {
    for (const [bucket, usage] of Object.entries(buckets)) {
      const key = `${source}:${bucket}`
      const countedNow = this.count(source, this.retentionMs, bucket, now)
      let r = this.recon.get(key)
      if (!r || r.resetAt !== usage.resetAt || usage.used < r.baselineUsed) {
        r = { at: now, resetAt: usage.resetAt, used: usage.used, baselineCounted: countedNow, baselineUsed: usage.used }
        this.recon.set(key, r)
      }
      r.at = now
      r.used = usage.used
      const providerDelta = Math.max(0, usage.used - r.baselineUsed)
      const counted = Math.max(0, countedNow - r.baselineCounted)
      const unattributed = Math.max(0, providerDelta - counted)
      this.reconOut.set(key, {
        providerUsed: providerDelta,
        counted,
        unattributed,
        share: providerDelta > 0 ? unattributed / providerDelta : 0,
        reconciledAt: now,
      })
    }
  }

  report(source: string, windowMs: number, opts: { limit?: number; now?: number } = {}): EgressReport {
    const now = opts.now ?? Date.now()
    const requestedWindowMs = windowMs
    windowMs = Math.min(windowMs, this.retentionMs)
    const from = now - windowMs
    const rows = new Map<string, EgressTopRow>()
    const byBucket: Record<string, number> = {}
    let total = 0
    for (const e of this.events) {
      if (e.source !== source || e.at < from) continue
      total++
      byBucket[e.bucket] = (byBucket[e.bucket] ?? 0) + 1
      const k = `${e.caller}\u0000${e.bucket}`
      const row = rows.get(k) ?? { caller: e.caller, bucket: e.bucket, count: 0, errors: 0 }
      row.count++
      if (e.status === "error") row.errors++
      rows.set(k, row)
    }
    const top = [...rows.values()].sort((a, b) => b.count - a.count).slice(0, opts.limit ?? 20)
    const unattributed: EgressReport["unattributed"] = {}
    for (const [k, v] of this.reconOut) {
      if (k.startsWith(`${source}:`)) unattributed[k.slice(source.length + 1)] = v
    }
    return { source, windowMs, requestedWindowMs, total, byBucket, top, unattributed }
  }
}

let shared: EgressMeter | undefined
/** Process-wide meter the daemon's adapters all feed. */
export function sharedEgressMeter(): EgressMeter {
  shared ??= new EgressMeter()
  return shared
}
/** Test seam. */
export function resetSharedEgressMeter(): void {
  shared = undefined
}
