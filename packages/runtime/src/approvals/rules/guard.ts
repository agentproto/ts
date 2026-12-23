/**
 * The doubt guard of AIP-7 §Rules ("Compound commands"): when a command cannot
 * be read with certainty, a `(glob)` rule must not make the result looser than
 * it would be without that rule.
 *
 * `answer` is the result with every rule, `without` the result with the glob
 * rules ignored; either is `undefined` when nothing answered (today's path).
 * The result is the stricter of the two, and `undefined` only when both are.
 * On equal strictness the answer with the rules wins.
 */

import type { Verdict } from "./types.js"

const RANK: Record<Verdict, number> = { allow: 0, ask: 1, deny: 2 }

export function stricterUnderDoubt<T extends { verdict: Verdict }>(answer: T | undefined, without: T | undefined): T | undefined {
  if (without === undefined) return answer
  if (answer === undefined) return without
  return RANK[answer.verdict] < RANK[without.verdict] ? without : answer
}
