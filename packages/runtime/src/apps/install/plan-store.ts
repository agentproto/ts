import { randomBytes } from "node:crypto"

const PLAN_TTL_MS = 5 * 60_000
const PLAN_MAX = 256

export interface PlanStoreOptions {
  readonly now?: () => number
  readonly ttlMs?: number
  readonly max?: number
}

/**
 * Plans the daemon computed, held in memory under a random single-use token
 * valid for 5 minutes. At most 256 are kept; the oldest goes first.
 */
export function createPlanStore<T>(opts: PlanStoreOptions = {}): {
  issue(plan: T): string
  consume(token: string): T | undefined
  /** The plan under a token without using it up (a token that is unknown, used or expired gives none). */
  peek(token: string): T | undefined
} {
  const now = opts.now ?? Date.now
  const ttlMs = opts.ttlMs ?? PLAN_TTL_MS
  const max = opts.max ?? PLAN_MAX
  const held = new Map<string, { plan: T; expiresAt: number }>()
  return {
    issue(plan) {
      for (const [token, p] of held) if (p.expiresAt <= now()) held.delete(token)
      while (held.size >= max) {
        const oldest = held.keys().next().value
        if (oldest === undefined) break
        held.delete(oldest)
      }
      const token = randomBytes(16).toString("hex")
      held.set(token, { plan, expiresAt: now() + ttlMs })
      return token
    },
    peek(token) {
      const p = held.get(token)
      return p !== undefined && p.expiresAt > now() ? p.plan : undefined
    },
    consume(token) {
      const p = held.get(token)
      if (p === undefined) return undefined
      held.delete(token)
      return p.expiresAt > now() ? p.plan : undefined
    },
  }
}
