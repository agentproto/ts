import type { SessionEventBus } from "../../sessions/event-bus.js"
import type { RefusalReminder } from "./reminder.js"

let installed: RefusalReminder | undefined
export function installRefusalReminder(reminder: RefusalReminder | undefined): void { installed = reminder }
export const installedRefusalReminder = (): RefusalReminder | undefined => installed

/** The session events that feed the reminder: the end and the start of a turn, who writes to the session, and the end of the session. */
export function watchForReminders(events: Pick<SessionEventBus, "on">, reminder: RefusalReminder): void {
  events.on("session:turn-start", ev => {
    reminder.turnStarted(ev.sessionId)
    // The one place every route converges: HTTP, CLI and panels reach a turn with no source (a person), a session's prompt with `agent:<id>`.
    if (ev.unattributed) reminder.heardFromPerson(ev.sessionId)
    else if (ev.promptSource?.startsWith("agent:")) reminder.prompted(ev.sessionId, ev.promptSource.slice("agent:".length))
  })
  events.on("session:turn-end", ev => void reminder.turnEnded({ sessionId: ev.sessionId, reason: ev.reason, interrupted: ev.interrupted }))
  events.on("session:exited", ev => reminder.forget(ev.sessionId))
  // Our own notice is a `system` message: it never counts as a person speaking.
  events.on("session:message", ev => { if (ev.relation === "human" || ev.relation === "parent") reminder.heardFromPerson(ev.sessionId) })
  events.on("session:prompt", ev => reminder.prompted(ev.sessionId, ev.caller))
}
