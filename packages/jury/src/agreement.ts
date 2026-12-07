export function spread(scores: readonly number[]): number {
  return scores.length === 0 ? 0 : Math.max(...scores) - Math.min(...scores)
}

const sorted = (scores: readonly number[]) => [...scores].sort((a, b) => a - b)

/** A score some juror gave: the lower of the two middle scores. Never a mean. */
export function lowerMedian(scores: readonly number[]): number {
  const s = sorted(scores)
  return s[Math.floor((s.length - 1) / 2)] as number
}

export type Resolution = { readonly agreed: boolean; readonly score: number | null }

/** Agreement: every score within `tolerance` of the others. */
export function resolveConsensus(scores: readonly number[], tolerance: number): Resolution {
  if (scores.length === 0) return { agreed: false, score: null }
  if (spread(scores) <= tolerance + 1e-9) return { agreed: true, score: lowerMedian(scores) }
  return { agreed: false, score: null }
}

/**
 * Vote: the candidate is a median score (both middle scores for an even
 * count). It wins only when strictly more than half of the scores are within
 * `tolerance` of it. A tie yields no score.
 */
export function resolveVote(scores: readonly number[], tolerance: number): Resolution {
  const n = scores.length
  if (n === 0) return { agreed: false, score: null }
  const s = sorted(scores)
  const candidates = n % 2 === 1 ? [s[(n - 1) / 2] as number] : [s[n / 2 - 1] as number, s[n / 2] as number]
  for (const c of candidates) {
    const support = s.filter((x) => Math.abs(x - c) <= tolerance + 1e-9).length
    if (support * 2 > n) return { agreed: true, score: c }
  }
  return { agreed: false, score: null }
}

/** For reference only: never a result. */
export function mean(scores: readonly number[]): number {
  return scores.reduce((a, b) => a + b, 0) / scores.length
}

export function median(scores: readonly number[]): number {
  const s = sorted(scores)
  const n = s.length
  return n % 2 === 1 ? (s[(n - 1) / 2] as number) : ((s[n / 2 - 1] as number) + (s[n / 2] as number)) / 2
}
