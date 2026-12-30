/**
 * The id a held request is known by, everywhere in the daemon, is the daemon's own: `perm_<uuid>`, minted once per
 * request and never given again. A driver counts its requests its own way (two sessions, or the same session after a
 * restart, may use the same id), so its id is kept aside and only used to answer that driver.
 */
import { randomUUID } from "node:crypto"
import type { AgentStreamEvent } from "./stream-event.js"

/** Per session: the daemon's id of each request, to the id its driver knows. */
const driverIds = new WeakMap<object, Map<string, string>>()

/** The event as the daemon files it: a request gets a new id, and the driver's own report that one was answered gets the id that request was given. */
export function withDaemonRequestId<E extends Pick<AgentStreamEvent, "kind" | "toolCallId">>(session: object, evt: E): E {
  const driverId = evt.toolCallId
  if (!driverId || (evt.kind !== "agent-prompt" && evt.kind !== "permission-resolved")) return evt
  const ids = driverIds.get(session) ?? new Map<string, string>()
  driverIds.set(session, ids)
  if (evt.kind === "permission-resolved") {
    const own = [...ids].find(([, id]) => id === driverId)?.[0]
    if (own === undefined) return evt
    ids.delete(own)
    return { ...evt, toolCallId: own }
  }
  // A driver that reuses an id means its latest request by it: an answer to an earlier one must not reach that one.
  for (const [earlier, id] of ids) if (id === driverId) ids.delete(earlier)
  const own = `perm_${randomUUID()}`
  ids.set(own, driverId)
  return { ...evt, toolCallId: own }
}

/** The id to answer the driver with. Each request is answered once, so its entry goes with the answer. */
export function takeDriverRequestId(session: object, id: string): string {
  const ids = driverIds.get(session)
  const driverId = ids?.get(id) ?? id
  ids?.delete(id)
  return driverId
}
