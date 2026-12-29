/**
 * Opt-in host capacity gate for `agent_start` (see `host/memory-guard.ts`).
 * With the guard off (the default) this is a plain pass-through. With it on,
 * the decision and the memory reservation happen synchronously BEFORE the
 * spawn awaits anything, so simultaneous spawns never share one reading.
 */
import { evaluateSpawnAdmission } from "../action-hooks/spawn-admission.js"
import { getMemoryGuard } from "../host/memory-guard.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import type { SpawnAgentSessionResult } from "./session-spawn.js"

export function withCapacityGate(
  registry: Pick<SessionsRegistry, "list">,
  run: () => Promise<SpawnAgentSessionResult>,
): Promise<SpawnAgentSessionResult> {
  // Not an `async` function on purpose: with the guard off the caller awaits the very same promise as before
  // (an extra async hop shifts microtask ordering that turn-end races depend on).
  const gate = getMemoryGuard()
  return gate?.config.admission ? gated(gate, registry, run) : run()
}

async function gated(
  gate: NonNullable<ReturnType<typeof getMemoryGuard>>,
  registry: Pick<SessionsRegistry, "list">,
  run: () => Promise<SpawnAgentSessionResult>,
): Promise<SpawnAgentSessionResult> {
  const live = registry.list().filter(s => s.kind === "agent-cli" && (s.status === "running" || s.status === "starting")).length
  const verdict = gate.admit(live)
  if (!verdict.ok) {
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
    return { ok: false, code: "capacity_deferred", message: deferral!.message, details: deferral!.details }
  }
  // A spawn that fails to start gives its share back at once; a started one keeps it until the TTL.
  try {
    const result = await run()
    if (!result.ok) verdict.release()
    return result
  } catch (err) {
    verdict.release()
    throw err
  }
}
