/**
 * Per-turn rewrite ledger: how many rewrites were already returned for the
 * same turn and text. In memory by default; the guard caps repeats with it.
 */

export interface RewriteLedgerKey {
  turnId: string
  textSha: string
}

export interface RewriteLedger {
  readonly max?: number
  count(key: RewriteLedgerKey): number
  record(key: RewriteLedgerKey): void
}

export function createRewriteLedger(opts?: { max?: number }): RewriteLedger {
  const max = opts?.max ?? 2
  const counts = new Map<string, number>()
  const keyOf = (key: RewriteLedgerKey): string => `${key.turnId}\u0000${key.textSha}`

  return {
    max,
    count(key) {
      return counts.get(keyOf(key)) ?? 0
    },
    record(key) {
      const k = keyOf(key)
      const next = (counts.get(k) ?? 0) + 1
      counts.set(k, max >= 0 ? Math.min(next, max) : next)
    },
  }
}
