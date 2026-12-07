/** The n-th refusal shows `hints[min(n, len) - 1]`; `refusalsSoFar` counts the refusals before this one. */
export function pickHint(hints: string[] | undefined, refusalsSoFar: number): string | undefined {
  if (!hints || hints.length === 0) return undefined
  return hints[Math.min(refusalsSoFar + 1, hints.length) - 1]
}
