/**
 * The `session:message` action (AIP-71, app events): deliver the event that
 * triggered a reaction into a session's inbox.
 *
 * The message carries the event's name, `eventId`, timestamp and `data`. It is
 * delivered at the urgency the app declared for the event (`next-turn` when it
 * declared none). A binding may lower that with `inputs.urgency`, never raise
 * it. Delivery goes through the daemon's `message_send` tool, so its policy and
 * liveness rules apply as for any message.
 *
 * Inputs: `to` (the target session id, required) and `urgency` (optional).
 * Replay: the event payload is kept in memory only, so after a restart the
 * action reports a skip instead of inventing a delivery (best effort, no replay
 * of an unknown outcome).
 */

import { MESSAGE_URGENCIES, type MessageUrgency } from "../session-message.js"
import { dispatchResultToOutcome, type ActionHandler, type ActionRunInput } from "./reaction-bindings.js"
import type { ReactionTargetOutcome } from "./reaction-runner.js"

export const SESSION_MESSAGE_ACTION_ID = "session:message"

export interface SessionMessageActionOptions {
  dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
}

/** The urgency to deliver at: the declared one, or a lower one the binding asked for. */
export function effectiveEventUrgency(declared: MessageUrgency, requested: unknown): MessageUrgency {
  if (typeof requested !== "string") return declared
  const asked = MESSAGE_URGENCIES.indexOf(requested as MessageUrgency)
  if (asked === -1) return declared
  return asked < MESSAGE_URGENCIES.indexOf(declared) ? MESSAGE_URGENCIES[asked]! : declared
}

export function createSessionMessageAction(opts: SessionMessageActionOptions): ActionHandler {
  return {
    actionId: SESSION_MESSAGE_ACTION_ID,
    // A message is not deduplicated by the recipient: never re-run an unknown outcome.
    idempotent: false,
    async run(input: ActionRunInput): Promise<ReactionTargetOutcome> {
      const event = input.appEvent
      if (event === undefined) return { ok: true, outcomeRef: "skipped:payload_unavailable" }
      const to = input.inputs?.to
      if (typeof to !== "string" || to.length === 0) {
        return { ok: false, error: "session:message needs inputs.to (a session id)" }
      }
      const urgency = effectiveEventUrgency(event.urgency, input.inputs?.urgency)
      const header = `app event app:${event.appId}/${event.name}${event.eventId ? ` (${event.eventId})` : ""} at ${event.ts}`
      const body = event.data === undefined ? "" : `\n${JSON.stringify(event.data)}`
      try {
        const result = await opts.dispatchTool("message_send", {
          to,
          text: `${header}${body}`,
          kind: "report",
          urgency,
        })
        const outcome = dispatchResultToOutcome(result)
        return outcome.ok ? { ok: true, outcomeRef: `delivered:${urgency}` } : outcome
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  }
}
