import { BrokerError, type Broker } from "./types.js"

/** Methods reachable from the agent plane. Everything else is admin-only. */
export const AGENT_PLANE_METHODS = ["requestAccess", "requestStatus"] as const

export const ADMIN_PLANE_METHODS = [
  "openSession",
  "revokeSession",
  "listSecrets",
  "status",
  "auditTail",
  "verifyAudit",
  "sealKey",
  "importSealed",
  "listRequests",
  "decide",
  "lock",
] as const

/** Runtime guard for adapters/mocks: throws BrokerError("invalid_argument") if a method is missing. */
export function assertBrokerShape(b: Partial<Broker>): asserts b is Broker {
  for (const m of [...AGENT_PLANE_METHODS, ...ADMIN_PLANE_METHODS]) {
    if (typeof (b as Record<string, unknown>)[m] !== "function") {
      throw new BrokerError("invalid_argument", `Broker implementation lacks method '${m}'`)
    }
  }
}
