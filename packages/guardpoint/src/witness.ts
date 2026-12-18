/**
 * Seam witness: answers whether a guard seam really counts what passes
 * through it. A seam reports attempts and evaluated verdicts plus the time of
 * the last verdict; when it reports nothing at all there is no counting site
 * to trust.
 */

export interface SeamCounters {
  attempts: number
  evaluated: number
  lastVerdictAt?: number
}

export type WitnessStatus = "ok" | "silent" | "observe-only"

export function witnessStatus(
  c: SeamCounters | undefined,
  opts: { silentAfterMs: number; now: number },
): WitnessStatus {
  if (c === undefined) return "observe-only"
  if (c.attempts > 0 && c.evaluated === 0) return "silent"
  if (c.lastVerdictAt !== undefined && opts.now - c.lastVerdictAt <= opts.silentAfterMs) {
    return "ok"
  }
  return "silent"
}
