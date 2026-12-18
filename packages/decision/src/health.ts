/**
 * Per-judge circuit breaker (AIP-65 section 7): after `n` consecutive
 * `unavailable` answers the circuit opens for a cool-down, then lets one probe
 * through. A `configuration-error` opens it until the host calls `reset()`.
 *
 * Browser-safe: no I/O, injectable clock.
 */

import type { JudgeAnswer } from "./judge.js"

export interface CircuitState {
  open: boolean
  openedAt?: number
  consecutiveUnavailable: number
}

export interface CircuitBreaker {
  gate(judgeId: string): "open" | "closed"
  record(judgeId: string, answer: JudgeAnswer): void
  state(judgeId: string): Readonly<CircuitState>
  reset(judgeId: string): void
}

interface Entry {
  open: boolean
  openedAt?: number
  consecutiveUnavailable: number
  /** Opened by `configuration-error`: only `reset()` closes it. */
  permanent: boolean
  /** One probe was let through after the cool-down. */
  probeInFlight: boolean
}

const DEFAULT_N = 3
const DEFAULT_COOLDOWN_MS = 60_000

export function createCircuitBreaker(opts?: { n?: number; cooldownMs?: number; now?: () => number }): CircuitBreaker {
  const n = opts?.n ?? DEFAULT_N
  const cooldownMs = opts?.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const now = opts?.now ?? Date.now
  const entries = new Map<string, Entry>()

  const entryFor = (judgeId: string): Entry => {
    let entry = entries.get(judgeId)
    if (!entry) {
      entry = { open: false, consecutiveUnavailable: 0, permanent: false, probeInFlight: false }
      entries.set(judgeId, entry)
    }
    return entry
  }

  return {
    gate(judgeId) {
      const entry = entries.get(judgeId)
      if (!entry || !entry.open) return "closed"
      if (entry.permanent) return "open"
      if (entry.openedAt !== undefined && now() - entry.openedAt >= cooldownMs && !entry.probeInFlight) {
        entry.probeInFlight = true
        return "closed"
      }
      return "open"
    },

    record(judgeId, answer) {
      const entry = entryFor(judgeId)
      if (answer.status === "abstained" && answer.reason === "configuration-error") {
        entry.open = true
        entry.openedAt = now()
        entry.permanent = true
        entry.probeInFlight = false
        return
      }
      if (entry.permanent) return
      if (answer.status === "abstained" && answer.reason === "unavailable") {
        entry.consecutiveUnavailable += 1
        const failedProbe = entry.probeInFlight
        entry.probeInFlight = false
        if (failedProbe || entry.consecutiveUnavailable >= n) {
          entry.open = true
          entry.openedAt = now()
        }
        return
      }
      // A real answer closes the circuit and resets the streak.
      entry.open = false
      delete entry.openedAt
      entry.consecutiveUnavailable = 0
      entry.permanent = false
      entry.probeInFlight = false
    },

    state(judgeId) {
      const entry = entries.get(judgeId)
      if (!entry) return { open: false, consecutiveUnavailable: 0 }
      return entry.open && entry.openedAt !== undefined
        ? { open: true, openedAt: entry.openedAt, consecutiveUnavailable: entry.consecutiveUnavailable }
        : { open: entry.open, consecutiveUnavailable: entry.consecutiveUnavailable }
    },

    reset(judgeId) {
      entries.delete(judgeId)
    },
  }
}
