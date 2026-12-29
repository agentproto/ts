/**
 * Parity layer of the `builtin:spawn-admission` policy.
 *
 * This produces `allow`, `reuse` and `deny` for the spawn decisions that
 * `spawnAgentSession` already makes, and `defer` for host capacity (low free
 * memory or the live-session cap), only when the opt-in memory guard
 * (`host/memory-guard.ts`) is armed. The claim map in `session-spawn.ts` stays the atomic
 * guard; this function only evaluates the facts the caller already has and
 * reads no registry, clock or claim map.
 */

import type { AdmissionDecision } from "./types.js"

export type SpawnDedupeSource = "explicit" | "implicit" | "worktree-cwd"

export type SpawnAdmissionCheck =
  | { stage: "claim"; source: "explicit" | "implicit";
      existing: undefined | { ok: true; sessionId: string } | { ok: false; code: string; message: string } }
  | { stage: "worktree-policy"; reject?: { message: string } }
  | { stage: "worktree-collision-sync"; collisionSessionId?: string }
  | { stage: "worktree-collision-async"; collisionSessionId?: string; label: string; cwd: string }
  | { stage: "capacity"; deferred?: SpawnDeferral }

/** The facts of a capacity deferral, handed back to the caller verbatim. */
export interface SpawnDeferral {
  code: "capacity_low_memory" | "capacity_live_sessions"
  message: string
  retryAfterMs: number
  details: Record<string, unknown>
}

export interface SpawnAdmission {
  decision: AdmissionDecision
  dedupeSource?: SpawnDedupeSource
  /** Set with a `defer` decision. */
  deferral?: SpawnDeferral
}

let deferralSeq = 0

export function evaluateSpawnAdmission(check: SpawnAdmissionCheck): SpawnAdmission {
  switch (check.stage) {
    case "capacity": {
      if (!check.deferred) return { decision: { outcome: "allow" } }
      return {
        decision: {
          outcome: "defer",
          queueEntryId: `capacity-${++deferralSeq}`,
          retryAfterMs: check.deferred.retryAfterMs,
          code: check.deferred.code,
        },
        deferral: check.deferred,
      }
    }
    case "claim": {
      if (!check.existing) return { decision: { outcome: "allow" } }
      if (check.existing.ok) {
        return {
          decision: {
            outcome: "reuse",
            targetId: check.existing.sessionId,
            code: "spawn_claim_hit",
          },
          dedupeSource: check.source,
        }
      }
      return {
        decision: {
          outcome: "deny",
          code: check.existing.code,
          message: check.existing.message,
        },
      }
    }
    case "worktree-policy": {
      if (check.reject) {
        return {
          decision: {
            outcome: "deny",
            code: "worktree_disabled",
            message: check.reject.message,
          },
        }
      }
      return { decision: { outcome: "allow" } }
    }
    case "worktree-collision-sync": {
      if (check.collisionSessionId) {
        return {
          decision: {
            outcome: "reuse",
            targetId: check.collisionSessionId,
            code: "worktree_label_cwd_collision",
          },
          dedupeSource: "worktree-cwd",
        }
      }
      return { decision: { outcome: "allow" } }
    }
    case "worktree-collision-async": {
      if (check.collisionSessionId) {
        return {
          decision: {
            outcome: "deny",
            code: "worktree_label_cwd_collision",
            message:
              `agent_start: refused \u2014 another LIVE session ("${check.collisionSessionId}") already has the ` +
              `same label ("${check.label}") and cwd ("${check.cwd}") as this worktree spawn. ` +
              "Not starting a second agent in the same worktree.",
          },
        }
      }
      return { decision: { outcome: "allow" } }
    }
  }
}
