/**
 * Which stored session events a reader sees while an app is served on its own origin. An event that belongs to an app (its own
 * `app:event`, or a `workflow:*` event of one of its runs) follows the same reach rule as the app's other doors. Events are written
 * whole; only this read applies the rule. Nothing says that an event was left out.
 *
 * A `workflow:*` event whose run names no app, or no run the runner knows, stands for every isolated app.
 */
import type { SessionEvent } from "../../sessions/event-bus.js"
import { anyIsolated, appOfWorkflowRun, isolatedAppRefusal, unknownOwnerRefusal } from "./reach.js"

/** True when this event may not be shown to the current caller. */
export function eventHiddenFromCaller(ev: SessionEvent): boolean {
  if (ev.type === "app:event") return isolatedAppRefusal(ev.appId) !== undefined
  if (ev.type.startsWith("workflow:")) {
    const runId = (ev as { runId?: unknown }).runId
    const app = typeof runId === "string" ? appOfWorkflowRun(runId) : undefined
    return (app === undefined ? unknownOwnerRefusal() : isolatedAppRefusal(app)) !== undefined
  }
  return false
}

/** The events this caller sees. With no app isolated, the very same array. */
export function eventsSeenByCaller<T extends SessionEvent>(events: readonly T[]): readonly T[] {
  return anyIsolated() ? events.filter(ev => !eventHiddenFromCaller(ev)) : events
}

/** The limit the ring is asked for: while an app is isolated the ring is read whole and the page is cut after the rule is applied. */
export const pollLimit = (limit: number | undefined): number | undefined => (anyIsolated() ? Number.MAX_SAFE_INTEGER : limit)

/** The page this caller gets: with no app isolated the events as the ring gave them, otherwise the visible ones cut to `limit` (50 by default, as the ring does). */
export const pageSeenByCaller = <T extends SessionEvent>(events: readonly T[], limit: number | undefined): readonly T[] =>
  anyIsolated() ? eventsSeenByCaller(events).slice(0, limit ?? 50) : events
