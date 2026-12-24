import type { SessionEventBus } from "../../sessions/event-bus.js"
import { isAutomatedPromptSource } from "../../automation/session-retirement.js"
import { PERSON_INBOUND_PROVIDERS } from "../../messaging/inbound-adapters.js"
import type { RefusalReminder } from "./reminder.js"

let installed: RefusalReminder | undefined
export function installRefusalReminder(reminder: RefusalReminder | undefined): void { installed = reminder }
export const installedRefusalReminder = (): RefusalReminder | undefined => installed

/**
 * The prompt sources that are a person, and nothing else: a turn with no source (a prompt typed or sent by a person through a route that names none), `user`,
 * `http:chat` (the chat route's default) and the providers a person writes through (`PERSON_INBOUND_PROVIDERS`, classified next to the list of providers). A source that is not on this list is not counted as
 * a person, whoever wrote it: daemon-written sources (a notice, a background task, a sandbox, a role refresh, an alert) must never start the count again.
 */
export const HUMAN_PROMPT_SOURCES: ReadonlySet<string> = new Set(["user", "http:chat", ...PERSON_INBOUND_PROVIDERS])

/** The session events that feed the reminder: the end and the start of a turn, who writes to the session, and the end of the session. */
export function watchForReminders(events: Pick<SessionEventBus, "on">, reminder: RefusalReminder): void {
  events.on("session:turn-start", ev => {
    reminder.turnStarted(ev.sessionId)
    // The one place every route converges: HTTP, CLI and panels reach a turn with no source (a person), a session's prompt with `agent:<id>`.
    if (ev.unattributed) reminder.heardFromPerson(ev.sessionId)
    else if (ev.promptSource?.startsWith("agent:")) reminder.prompted(ev.sessionId, ev.promptSource.slice("agent:".length))
    // Only a known human source is a person. Any other source (automated, daemon-written or not known at all) is not.
    else if (ev.promptSource !== undefined && HUMAN_PROMPT_SOURCES.has(ev.promptSource) && !isAutomatedPromptSource(ev.promptSource)) reminder.heardFromPerson(ev.sessionId)
  })
  events.on("session:turn-end", ev => void reminder.turnEnded({ sessionId: ev.sessionId, reason: ev.reason, interrupted: ev.interrupted }))
  events.on("session:exited", ev => reminder.forget(ev.sessionId))
  // Our own notice is a `system` message: it never counts as a person speaking.
  events.on("session:message", ev => { if (ev.relation === "human" || ev.relation === "parent") reminder.heardFromPerson(ev.sessionId) })
  events.on("session:prompt", ev => reminder.prompted(ev.sessionId, ev.caller))
}
