/**
 * Sender attribution for `agent_prompt` turns driven by another session.
 *
 * A prompt sent by a session is a PROMPT (its turn, transcript user-prompt,
 * tickets and structured-answer routing are unchanged) that still carries
 * its daemon-attested sender in the same `<agentproto-message>` envelope
 * `message_send` uses. Kept in a subfolder so the frozen `agent-tools.ts`
 * and `sessions.ts` files do not grow (runtime-freeze baseline).
 */

import {
  createSessionMessage,
  escapeHumanPrompt,
  messageFrom,
  renderSessionPrompt,
  resolveRelation,
  type MessageTreeNode,
  type SessionMessage,
} from "./session-message.js"
import { isSlashCommandPrompt, type QueuedPrompt } from "../sessions/prompt-queue.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { promptTextForIndex } from "../sessions/prompt-text.js"

export const isSlashPrompt = isSlashCommandPrompt

/** Build the sender envelope for an `agent_prompt` from another session, or
 *  `undefined` for an operator prompt, a self-prompt, or a slash command. */
export function buildPromptSenderEnvelope(input: {
  callerId: string | undefined
  target: SessionDescriptor | undefined
  sender: SessionDescriptor | undefined
  prompt: unknown
}): SessionMessage | undefined {
  const { callerId, target, sender, prompt } = input
  if (callerId === undefined || !target || callerId === target.id) return undefined
  if (typeof prompt !== "string" || prompt.trimStart().startsWith("/")) return undefined
  const senderNode: MessageTreeNode = sender ?? { id: callerId }
  const relation = resolveRelation(senderNode, target) ?? "granted"
  return createSessionMessage({
    to: target.id,
    from: messageFrom(senderNode, relation),
    text: prompt,
    kind: "notice",
  })
}

/** The caller's own ask for the transcript/index: strip a spawn-composed
 *  SYSTEM preamble off the front when present. */
export function promptAskForTranscript(ask: string, system: string | undefined): string {
  return system && ask.startsWith(system) ? ask.slice(system.length).replace(/^\n\n/, "") : ask
}

/** Wrap a session-driven prompt in its sender envelope, leaving a slash
 *  command verbatim (adapters dispatch on the leading `/`). */
export function wrapPromptWithSender(envelope: SessionMessage, prompt: string, slash: boolean): string {
  return slash ? prompt : renderSessionPrompt(envelope, prompt)
}

/** Append an `fyi` inbox digest after a non-slash prompt, in its own block. */
export function appendInboxDigest(message: string, digest: string, slash: boolean): string {
  return slash ? message : `${message}\n\n${digest}`
}

/** Content handed to `agent.steer` for a queued prompt: the sender envelope
 *  (unless slash), else the escaped human prompt. */
export function steeredPromptContent(item: Pick<QueuedPrompt, "message" | "promptEnvelope">): unknown {
  if (typeof item.message !== "string") return item.message
  if (item.promptEnvelope && !isSlashCommandPrompt(item.message)) {
    return renderSessionPrompt(item.promptEnvelope, item.message)
  }
  return escapeHumanPrompt(item.message)
}

/** Record metadata for `transcriptWriter.recordPrompt`. */
export function promptRecordOpts(
  turnOpts: { promptSource?: string; system?: string; messages?: readonly SessionMessage[] } | undefined,
  messageTurn: boolean,
  recordUserPrompt: unknown,
): { source?: string; system?: string; messages?: readonly SessionMessage[]; userPrompt?: unknown } | undefined {
  if (!turnOpts?.promptSource && !turnOpts?.system && !messageTurn && recordUserPrompt === undefined) return undefined
  return {
    ...(turnOpts?.promptSource ? { source: turnOpts.promptSource } : {}),
    ...(turnOpts?.system ? { system: turnOpts.system } : {}),
    ...(messageTurn ? { messages: turnOpts?.messages } : {}),
    ...(recordUserPrompt !== undefined ? { userPrompt: recordUserPrompt } : {}),
  }
}

/** The text recorded as the session's last user prompt / search index. */
export function indexPromptText(
  recordUserPrompt: unknown,
  message: unknown,
  system: string | undefined,
): string {
  return recordUserPrompt !== undefined
    ? promptTextForIndex(recordUserPrompt, undefined)
    : promptTextForIndex(message, system)
}

/** Spread helper for `QueuedPrompt.promptEnvelope` (empty object when unset). */
export function promptEnvelopeField(envelope: SessionMessage | undefined): { promptEnvelope?: SessionMessage } {
  return envelope ? { promptEnvelope: envelope } : {}
}
