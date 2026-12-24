import type { SessionEventBus } from "../../sessions/event-bus.js"
import { isAutomatedPromptSource } from "../../automation/session-retirement.js"
import type { RefusalReminder } from "./reminder.js"

let installed: RefusalReminder | undefined
export function installRefusalReminder(reminder: RefusalReminder | undefined): void { installed = reminder }
export const installedRefusalReminder = (): RefusalReminder | undefined => installed

/**
 * Sources the daemon writes to a session by itself and that `isAutomatedPromptSource` does not class (its other callers revive, reap and suppress on it, so it
 * is left as it is): the reminder's own notice, a background-task notification, an autonomous turn and the runtime's compaction prompts. None is a person.
 */
const INTERNAL_SOURCE = /^(?:runtime:|background-task|autonomous|approval-refusal)/

/** The session events that feed the reminder: the end and the start of a turn, who writes to the session, and the end of the session. */
export function watchForReminders(events: Pick<SessionEventBus, "on">, reminder: RefusalReminder): void {
  events.on("session:turn-start", ev => {
    reminder.turnStarted(ev.sessionId)
    // The one place every route converges: HTTP, CLI and panels reach a turn with no source (a person), a session's prompt with `agent:<id>`.
    if (ev.unattributed) reminder.heardFromPerson(ev.sessionId)
    else if (ev.promptSource?.startsWith("agent:")) reminder.prompted(ev.sessionId, ev.promptSource.slice("agent:".length))
    // A source the daemon classes as human (`http:chat`, a channel, `user`) is a person; the reminder itself, a background task and every other automated source never are.
    else if (ev.promptSource !== undefined && !isAutomatedPromptSource(ev.promptSource) && !INTERNAL_SOURCE.test(ev.promptSource)) reminder.heardFromPerson(ev.sessionId)
  })
  events.on("session:turn-end", ev => void reminder.turnEnded({ sessionId: ev.sessionId, reason: ev.reason, interrupted: ev.interrupted }))
  events.on("session:exited", ev => reminder.forget(ev.sessionId))
  // Our own notice is a `system` message: it never counts as a person speaking.
  events.on("session:message", ev => { if (ev.relation === "human" || ev.relation === "parent") reminder.heardFromPerson(ev.sessionId) })
  events.on("session:prompt", ev => reminder.prompted(ev.sessionId, ev.caller))
}
