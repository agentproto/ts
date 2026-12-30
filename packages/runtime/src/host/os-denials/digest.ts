/** Counts of what the daemon saw and did not raise, written once a day to the daemon log. Never interrupts anyone. */

export interface DenialDigest {
  count(reason: string): void
  /** The counts since the last flush, or undefined when nothing happened. Resets. */
  flush(): { total: number; byReason: Record<string, number> } | undefined
}

export function createDenialDigest(): DenialDigest {
  let by = new Map<string, number>()
  return {
    count(reason) {
      by.set(reason, (by.get(reason) ?? 0) + 1)
    },
    flush() {
      if (by.size === 0) return undefined
      const byReason = Object.fromEntries(by)
      const total = [...by.values()].reduce((a, b) => a + b, 0)
      by = new Map()
      return { total, byReason }
    },
  }
}
