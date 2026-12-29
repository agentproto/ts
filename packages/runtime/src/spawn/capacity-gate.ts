/**
 * Opt-in host capacity gate for `agent_start` (see `host/memory-guard.ts`).
 * Called from the launch step right after validation and the idempotency /
 * dedupe claim, so a retry of a spawn that already succeeded gets its existing
 * session back (never a 503) and a request that would have failed validation
 * never reserves memory. With the guard off (the default) it admits everything.
 *
 * The decision and the memory reservation are synchronous, so simultaneous
 * spawns never share one reading. A spawn that is accepted keeps its
 * reservation until the TTL on purpose: a fresh agent's memory ramps up over
 * the next seconds to minutes, and `MemAvailable` does not show that yet.
 * A spawn that fails to start gives its share back at once.
 */
import { evaluateSpawnAdmission } from "../action-hooks/spawn-admission.js"
import { getMemoryGuard } from "../host/memory-guard.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import type { SpawnAgentSessionResult } from "./session-spawn.js"

export type CapacityAdmission =
  | { ok: true; release: () => void }
  | { ok: false; result: Extract<SpawnAgentSessionResult, { ok: false }> }

export function admitSpawnCapacity(registry: Pick<SessionsRegistry, "list">): CapacityAdmission {
  const gate = getMemoryGuard()
  if (!gate?.config.admission) return { ok: true, release: () => {} }
  const live = registry.list().filter(s => s.kind === "agent-cli" && (s.status === "running" || s.status === "starting")).length
  const verdict = gate.admit(live)
  if (verdict.ok) return { ok: true, release: verdict.release }
  const { deferral } = evaluateSpawnAdmission({
    stage: "capacity",
    deferred: {
      code: verdict.code,
      message: verdict.message,
      retryAfterMs: verdict.retryAfterMs,
      details: {
        reason: verdict.code,
        retryAfterMs: verdict.retryAfterMs,
        availableMb: verdict.availableMb,
        reservedMb: verdict.reservedMb,
        floorMb: verdict.floorMb,
        liveSessions: verdict.liveSessions,
        maxLiveSessions: verdict.maxLiveSessions,
      },
    },
  })
  return { ok: false, result: { ok: false, code: "capacity_deferred", message: deferral!.message, details: deferral!.details } }
}
