/**
 * Replay report shapes and the Wilson score upper bound used as the
 * false-positive ceiling. The bound answers "how bad could the true
 * false-positive rate be, given what this corpus observed?".
 */

export interface RuleReport {
  tp: number
  fp: number
  tn: number
  fn: number
  newBlocks: number
  liftedBlocks: number
  fpRateUpper95: number
}

export interface ReplayReport {
  perRule: Record<string, RuleReport>
  diffs: Array<{
    caseId: string
    ruleId: string
    before: "fire" | "pass"
    after: "fire" | "pass"
  }>
  gates: { ok: boolean; failures: string[] }
}

const Z_95 = 1.959963984540054

/**
 * Upper bound of the 95% Wilson score interval for `successes / trials`.
 * Returns 0 when there is no trial. Inputs are clamped to the [0, trials]
 * range so a caller mistake cannot produce a NaN bound.
 */
export function wilsonUpper95(successes: number, trials: number): number {
  if (!Number.isFinite(successes) || !Number.isFinite(trials) || trials <= 0) return 0
  const hits = Math.min(Math.max(successes, 0), trials)
  const p = hits / trials
  const z2 = Z_95 * Z_95
  const denominator = 1 + z2 / trials
  const center = (p + z2 / (2 * trials)) / denominator
  const margin =
    (Z_95 * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator
  return Math.min(1, center + margin)
}
