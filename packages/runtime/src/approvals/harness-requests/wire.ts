import type { SessionEventBus } from "../../sessions/event-bus.js"
import type { HarnessRequests } from "./requests.js"

/** A permission resolved by any route (an answer, or the session ending) tells the requests, which close the one the daemon did not answer itself. */
export function watchResolutions(events: Pick<SessionEventBus, "on">, requests: HarnessRequests): void {
  events.on("session:permission-resolved", ev => requests.resolved(ev.permissionId, ev.decision === "cancelled" ? "cancelled" : "answered"))
}
