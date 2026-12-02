/**
 * Cadence limiter for short spoken cues: at most `maxPerMinute` cues per
 * minute, at least `minGapMs` between two, and never the same phrase twice in
 * a row. Pure: time is passed in (`nowMs`), never read here.
 */

/** A cue is short by definition: at most this many words. */
export const MAX_CUE_WORDS = 8

/** The words of a phrase. */
export function cueWords(text: unknown): number {
  return String(text ?? "")
    .split(/\s+/)
    .filter(Boolean).length
}

export interface CueLimiterOptions {
  /** Cues allowed in any rolling minute. */
  maxPerMinute?: number
  /** Minimum spacing between two cues. */
  minGapMs?: number
  /** Never let the same phrase come twice in a row. */
  avoidRepeat?: boolean
}

export interface CueLimiter {
  /** `null` when a cue may go out at `nowMs`, else the reason. */
  check(nowMs: number): "min-gap" | "max-per-minute" | null
  /** The phrases that may be said next (the last one excluded). */
  allowed(phrases: readonly string[]): string[]
  /** Record a cue that went out. */
  record(phrase: string, nowMs: number): void
  /** Forget the last recorded cue (it was cancelled before it was heard). */
  undo(): void
  readonly last: string | null
  readonly count: number
}

export function createCueLimiter({
  maxPerMinute = 3,
  minGapMs = 20000,
  avoidRepeat = true,
}: CueLimiterOptions = {}): CueLimiter {
  const at: number[] = []
  const said: string[] = []
  let last: string | null = null
  return {
    check(nowMs: number) {
      if (at.length && nowMs - at.at(-1)! < minGapMs) return "min-gap"
      if (at.filter((t) => nowMs - t < 60000).length >= maxPerMinute) return "max-per-minute"
      return null
    },
    allowed(phrases: readonly string[]) {
      const ok = avoidRepeat && last ? phrases.filter((p) => p !== last) : [...phrases]
      return ok.length ? ok : phrases.length > 1 ? [] : [...phrases]
    },
    record(phrase: string, nowMs: number) {
      at.push(nowMs)
      said.push(phrase)
      last = phrase
    },
    undo() {
      at.pop()
      said.pop()
      last = said.at(-1) ?? null
    },
    get last() {
      return last
    },
    get count() {
      return at.length
    },
  }
}
