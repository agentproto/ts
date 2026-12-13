/**
 * Machine fallback, for a wake only. Rules:
 *  - only capacity, quota and provider-down errors advance to the next rung;
 *  - the failed (provider, reserve, flavor) pair rests for a while, the pending
 *    request on it is cancelled (otherwise it queues and bills in parallel), and
 *    the NEXT wake retries the first rung (the alias keeps its order);
 *  - never in the middle of a stream (the caller must not call this after the
 *    first response byte);
 *  - an interruption of a started wake is retried on the same rung, a bounded
 *    number of times.
 */
import { ERROR_SPECS, ModelHostError, isModelHostError } from "./errors"
import { pairKey } from "./target"
import type { PlacementPlan, Rung } from "./placement"

export class RestBook {
  private readonly until = new Map<string, number>()
  rest(pair: string, untilMs: number): void {
    this.until.set(pair, untilMs)
  }
  isResting(pair: string, nowMs: number): boolean {
    const u = this.until.get(pair)
    return u !== undefined && u > nowMs
  }
  /** Pairs resting at `nowMs`. */
  resting(nowMs: number): Set<string> {
    return new Set([...this.until].filter(([, u]) => u > nowMs).map(([k]) => k))
  }
  /** Serializable copy, to persist the rests across a restart. */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.until)
  }
  /** Loads a snapshot (entries already past are harmless: `isResting` ignores them). */
  restore(snap: Readonly<Record<string, number>>): void {
    for (const [k, u] of Object.entries(snap)) if (Number.isFinite(u)) this.until.set(k, u)
  }
  clear(pair?: string): void {
    if (pair) this.until.delete(pair)
    else this.until.clear()
  }
}

export interface WakeTraceEntry {
  targetId: string
  pair: string
  outcome: "ok" | ModelHostError["code"] | "skipped_resting"
  startedAtMs: number
  endedAtMs: number
}

export interface WakeSuccess {
  rung: Rung
  trace: WakeTraceEntry[]
}

export interface FallbackOptions {
  plan: PlacementPlan
  /** Tries to bring the rung's target to ready. Throws ModelHostError. */
  attempt: (rung: Rung, info: { attemptNo: number; sameTargetRetry: number; hasNextRung: boolean }) => Promise<void>
  /** Cancels whatever is pending on the rung (queued wake, min replicas, metric). Called after every failed attempt. */
  cancel: (rung: Rung) => Promise<void>
  rests: RestBook
  nowMs: () => number
  /**
   * Rest applied to every cause when given alone (legacy behavior). Without it,
   * the causes below have their own defaults and other failures rest 600 s.
   */
  restSeconds?: number
  /** Rest after a queue wait that ran out. Default: `restSeconds` if set, else 300. */
  queueRestSeconds?: number
  /** Rest after the provider refused capacity (capacity_unavailable, quota_exceeded). Default: `restSeconds` if set, else 1800. */
  capacityRestSeconds?: number
  maxSameTargetRetries?: number
}

export async function wakeWithFallback(o: FallbackOptions): Promise<WakeSuccess> {
  const restFor = (code: ModelHostError["code"]): number => {
    if (code === "host_queue_timeout") return (o.queueRestSeconds ?? o.restSeconds ?? 300) * 1000
    if (code === "capacity_unavailable" || code === "quota_exceeded") return (o.capacityRestSeconds ?? o.restSeconds ?? 1800) * 1000
    return (o.restSeconds ?? 600) * 1000
  }
  const maxRetry = o.maxSameTargetRetries ?? 1
  const trace: WakeTraceEntry[] = []
  let attemptNo = 0
  let last: ModelHostError | undefined

  const ladder = o.plan.ladder
  for (const [i, rung] of ladder.entries()) {
    const hasNextRung = ladder.slice(i + 1).some(r => !o.rests.isResting(pairKey(r.target), o.nowMs()))
    const pair = pairKey(rung.target)
    if (o.rests.isResting(pair, o.nowMs())) {
      const t = o.nowMs()
      trace.push({ targetId: rung.target.id, pair, outcome: "skipped_resting", startedAtMs: t, endedAtMs: t })
      continue
    }
    for (let retry = 0; ; retry++) {
      const started = o.nowMs()
      attemptNo++
      try {
        await o.attempt(rung, { attemptNo, sameTargetRetry: retry, hasNextRung })
        trace.push({ targetId: rung.target.id, pair, outcome: "ok", startedAtMs: started, endedAtMs: o.nowMs() })
        return { rung, trace }
      } catch (e) {
        const err = isModelHostError(e) ? e : new ModelHostError("provider_unavailable", { cause: e })
        trace.push({ targetId: rung.target.id, pair, outcome: err.code, startedAtMs: started, endedAtMs: o.nowMs() })
        await o.cancel(rung)
        last = err
        const spec = ERROR_SPECS[err.code]
        if (spec.retrySameTarget && retry < maxRetry) continue
        if (spec.advancesFallback || spec.retrySameTarget) {
          // advances, or exhausted same-target retries: rest the pair and move on
          o.rests.rest(pair, o.nowMs() + restFor(err.code))
          break
        }
        throw withTrace(err, trace)
      }
    }
  }
  const final =
    last ??
    new ModelHostError("capacity_unavailable", { detail: "every rung is resting or refused", message: "no rung available" })
  throw withTrace(final, trace)
}

function withTrace(e: ModelHostError, trace: WakeTraceEntry[]): ModelHostError {
  e.trace = trace
  return e
}

export function traceOf(e: unknown): WakeTraceEntry[] {
  return (e as { trace?: WakeTraceEntry[] })?.trace ?? []
}
