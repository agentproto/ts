/**
 * AIP-65 section 1.2: the engine, not the judge, turns a distribution into a
 * value and a confidence. Pure and browser-safe.
 */

import type { Probabilities } from "./judge.js"

export interface Pick {
  readonly value: string
  readonly confidence: number
}

const p = (probs: Probabilities, key: string): number => {
  const v = probs[key]
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

/** argmax over `keys` in order; the first option wins a tie. */
export function pickChoice(keys: readonly string[], probs: Probabilities): Pick {
  if (keys.length === 0) throw new RangeError("pickChoice: no options")
  let best = keys[0]!
  for (const k of keys) if (p(probs, k) > p(probs, best)) best = k
  return { value: best, confidence: p(probs, best) }
}

/** `conservative` (default): the lowest level L with P(level <= L) >= c, so
 *  doubt moves the answer up. `argmax` behaves as choice. */
export function pickOrdinal(
  levels: readonly string[],
  probs: Probabilities,
  minConfidence: number,
  mode: "conservative" | "argmax" = "conservative",
): Pick {
  if (levels.length === 0) throw new RangeError("pickOrdinal: no levels")
  if (mode === "argmax") return pickChoice(levels, probs)
  let cum = 0
  for (const level of levels) {
    cum += p(probs, level)
    if (cum + 1e-9 >= minConfidence) return { value: level, confidence: Math.min(1, cum) }
  }
  return { value: levels[levels.length - 1]!, confidence: 1 }
}

/** `probability` form: value = p >= 0.5, confidence = max(p, 1 - p). */
export function pickProbability(pTrue: number): { value: boolean; confidence: number } {
  return { value: pTrue >= 0.5, confidence: Math.max(pTrue, 1 - pTrue) }
}

/** Null when the distribution is valid over `keys`, else why not: keys outside
 *  the options, values outside [0,1], or a sum that is not 1 within 1e-6. */
export function validateDistribution(keys: readonly string[], probs: Probabilities): string | null {
  const allowed = new Set(keys)
  let sum = 0
  for (const [k, v] of Object.entries(probs)) {
    if (!allowed.has(k)) return `probability for undeclared option "${k}"`
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) return `invalid probability for "${k}"`
    sum += v
  }
  if (Math.abs(sum - 1) > 1e-6) return `probabilities sum to ${sum}, not 1`
  return null
}
