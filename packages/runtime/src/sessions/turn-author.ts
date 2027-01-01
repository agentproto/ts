/**
 * Who authored a turn or sent a message: a person at the keyboard or through
 * a person channel (`"human"`), or a session, a child, an automation or the
 * daemon itself (`"other"`). Shares the person-source definition used by the
 * `session:turn-start` attribution and the queue batch's `human` flag.
 */
import { HUMAN_PROMPT_SOURCES } from "../approvals/refusal-reminder/installed.js"
import { isAutomatedPromptSource } from "../automation/session-retirement.js"

export type TurnAuthor = "human" | "other"

/** The only part of a session message the turn author reads. */
export interface TurnAuthorMessage {
  from: { relation: string }
}

/** A prompt source that is a person: no source at all (a route that names
 *  none), or a known person channel that is not an automation. An unknown
 *  source is never read as a person. */
export function isHumanPromptSource(source: string | undefined): boolean {
  return source === undefined || (HUMAN_PROMPT_SOURCES.has(source) && !isAutomatedPromptSource(source))
}

/** A typed message is the human's only when its attested sender relation says so. */
export function isHumanMessage(msg: TurnAuthorMessage): boolean {
  return msg.from.relation === "human"
}

/** A queued item is the human's when its envelope relation is `human`, or,
 *  for a plain prompt, when its source names a person. */
export function isHumanQueuedPrompt(
  item: { envelope?: TurnAuthorMessage; promptEnvelope?: TurnAuthorMessage; source?: string },
): boolean {
  if (item.envelope) return isHumanMessage(item.envelope)
  if (item.promptEnvelope) return isHumanMessage(item.promptEnvelope)
  return isHumanPromptSource(item.source)
}

export interface TurnAuthorInput {
  promptSource?: string
  messages?: readonly TurnAuthorMessage[]
  queueBatch?: { human: boolean; envelopes: readonly TurnAuthorMessage[] }
  reattach?: boolean
}

/** Classify the turn about to run: the queue batch's human flag (or a human
 *  typed message in it), then a typed-message turn's envelopes, then the
 *  prompt source. A re-attached sandbox turn is never the human's. */
export function turnAuthorOf(
  turn: TurnAuthorInput | undefined,
  messageTurn: boolean,
  reattach: boolean,
): TurnAuthor {
  if (reattach || turn?.reattach) return "other"
  if (turn?.queueBatch) {
    return turn.queueBatch.human || turn.queueBatch.envelopes.some(isHumanMessage) ? "human" : "other"
  }
  if (messageTurn) return (turn?.messages ?? []).some(isHumanMessage) ? "human" : "other"
  return isHumanPromptSource(turn?.promptSource) ? "human" : "other"
}
