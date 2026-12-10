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
  attempt: (rung: Rung, info: { attemptNo: number; sameTargetRetry: number }) => Promise<void>
  /** Cancels whatever is pending on the rung (queued wake, min replicas, metric). Called after every failed attempt. */
  cancel: (rung: Rung) => Promise<void>
  rests: RestBook
  nowMs: () => number
  restSeconds?: number
  maxSameTargetRetries?: number
}

export async function wakeWithFallback(o: FallbackOptions): Promise<WakeSuccess> {
  const restMs = (o.restSeconds ?? 600) * 1000
  const maxRetry = o.maxSameTargetRetries ?? 1
  const trace: WakeTraceEntry[] = []
  let attemptNo = 0
  let last: ModelHostError | undefined

  for (const rung of o.plan.ladder) {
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
        await o.attempt(rung, { attemptNo, sameTargetRetry: retry })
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
          o.rests.rest(pair, o.nowMs() + restMs)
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
  ;(e as ModelHostError & { trace?: WakeTraceEntry[] }).trace = trace
  return e
}

export function traceOf(e: unknown): WakeTraceEntry[] {
  return ((e as { trace?: WakeTraceEntry[] })?.trace ?? []) as WakeTraceEntry[]
}
