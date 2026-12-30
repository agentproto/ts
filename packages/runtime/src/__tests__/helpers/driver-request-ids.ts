/**
 * The daemon gives each held request an id of its own. A test that writes its driver's ids by hand says which session
 * uses which (`driverAsks`), notes the request once parked, then asks `idOf` for the id the daemon knows it by.
 */
import type { AgentSessionLike, SessionsRegistry } from "../../sessions/sessions.js"

const asked = new WeakMap<AgentSessionLike, string>()
const known = new Map<string, string>()

export function driverAsks(session: AgentSessionLike, driverId: string): void {
  asked.set(session, driverId)
}

export function noteParked(registry: SessionsRegistry, sessionId: string, session: AgentSessionLike): void {
  const driverId = asked.get(session)
  const pending = registry.listPendingPermissions({ sessionId })[0]
  if (driverId !== undefined && pending) known.set(driverId, pending.id)
}

export function idOf(driverId: string): string {
  const id = known.get(driverId)
  if (id === undefined || id === driverId) throw new Error(`the daemon gave no id of its own to ${driverId}`)
  return id
}
