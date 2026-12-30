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
  type SessionMessageFrom,
  type SessionMessage,
} from "./session-message.js"
import { isCompactPrompt, isSlashCommandPrompt, type QueuedPrompt } from "../sessions/prompt-queue.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { promptTextForIndex } from "../sessions/prompt-text.js"

export const isSlashPrompt = isSlashCommandPrompt

const isTextBlock = (b: unknown): b is { type: string; text: string } =>
  typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string"

const textOfPrompt = (prompt: unknown): string =>
  typeof prompt === "string" ? prompt : (Array.isArray(prompt) ? prompt : [prompt]).filter(isTextBlock).map(b => b.text).join("\n")

function slashCommandName(prompt: unknown): string | undefined {
  return /^\s*\/([a-z][\w:.-]*)(?=\s|$)/i.exec(textOfPrompt(Array.isArray(prompt) ? prompt[0] : prompt))?.[1]?.toLowerCase()
}

/** A leading `/name` the session's harness advertises as a command. Anything else is prose and is wrapped. */
function isRealCommand(prompt: unknown, commands: ReadonlyArray<{ name: string }> | undefined): boolean {
  const name = slashCommandName(prompt)
  return name !== undefined && (commands?.some(c => c.name.replace(/^\//, "").toLowerCase() === name) ?? false)
}

/** True for the owner at the operator terminal: the only human whose unadvertised leading slash is trusted as a command. */
const isOperatorHuman = (from: SessionMessageFrom): boolean => from.relation === "human" && from.via === "operator"

/** The envelope of a prompt (text or content blocks) from `from`. A real command carries it without being wrapped. */
export function buildPromptEnvelope(target: SessionDescriptor, from: SessionMessageFrom, prompt: unknown): SessionMessage | undefined {
  if (typeof prompt !== "string" && (typeof prompt !== "object" || prompt === null)) return undefined
  const envelope = createSessionMessage({ to: target.id, from, text: textOfPrompt(prompt), kind: "notice" })
  const command = isOperatorHuman(from)
    ? slashCommandName(prompt) !== undefined
    : isCompactPrompt(prompt) || isRealCommand(prompt, target.availableCommands)
  return command ? { ...envelope, verbatim: true } : envelope
}

/** Build the sender envelope for an `agent_prompt` from another session, or
 *  `undefined` for an operator prompt. A session prompting itself is a sender too. */
export function buildPromptSenderEnvelope(input: {
  callerId: string | undefined
  target: SessionDescriptor | undefined
  sender: SessionDescriptor | undefined
  prompt: unknown
}): SessionMessage | undefined {
  const { callerId, target, sender, prompt } = input
  if (callerId === undefined || !target) return undefined
  const senderNode: MessageTreeNode = sender ?? { id: callerId }
  const relation = resolveRelation(senderNode, target) ?? "granted"
  return buildPromptEnvelope(target, messageFrom(senderNode, relation), prompt)
}

/** The caller's own ask for the transcript/index: strip a spawn-composed
 *  SYSTEM preamble off the front when present. */
export function promptAskForTranscript(ask: string, system: string | undefined): string {
  return system && ask.startsWith(system) ? ask.slice(system.length).replace(/^\n\n/, "") : ask
}

/** The content the adapter gets: the prompt inside its sender envelope,
 *  leaving a real command verbatim (adapters dispatch on the leading `/`). */
export function wrapPromptWithSender(envelope: SessionMessage, prompt: unknown): unknown {
  if (envelope.verbatim) {
    // The owner at the terminal keeps the raw command; a device/link human and a
    // session keep their attested sender after the command; an unproven one has none.
    if (!envelope.from.sessionId && (isOperatorHuman(envelope.from) || envelope.from.relation === "unknown")) return prompt
    const sender = renderSessionPrompt(envelope, "")
    if (typeof prompt === "string") return `${prompt}\n\n${sender}`
    const blocks = Array.isArray(prompt) ? prompt : [prompt]
    return [...blocks, { type: "text", text: sender }]
  }
  if (typeof prompt === "string") return renderSessionPrompt(envelope, prompt)
  const blocks: unknown[] = Array.isArray(prompt) ? prompt : [prompt]
  return [{ type: "text", text: renderSessionPrompt(envelope, textOfPrompt(blocks)) }, ...blocks.filter(b => !isTextBlock(b))]
}

/** Append an `fyi` inbox digest after a non-slash prompt, in its own block. */
export function appendInboxDigest(message: string, digest: string, slash: boolean): string {
  return slash ? message : `${message}\n\n${digest}`
}

/** Content handed to `agent.steer` for a queued prompt: inside its sender
 *  envelope, else the escaped human prompt. */
export function steeredPromptContent(item: Pick<QueuedPrompt, "message" | "promptEnvelope">): unknown {
  if (item.promptEnvelope) return wrapPromptWithSender(item.promptEnvelope, item.message)
  return typeof item.message === "string" ? escapeHumanPrompt(item.message) : item.message
}

/** Record metadata of a queued prompt that was steered or batched: the same as at admission. */
export function itemRecordOpts(item: Pick<QueuedPrompt, "source" | "promptEnvelope">): { source?: string; via?: string } | undefined {
  const via = item.promptEnvelope?.from.via
  if (!item.source && !via) return undefined
  return { ...(item.source ? { source: item.source } : {}), ...(via ? { via } : {}) }
}

/** Record metadata for `transcriptWriter.recordPrompt`. */
export function promptRecordOpts(
  turnOpts: { promptSource?: string; system?: string; messages?: readonly SessionMessage[]; promptEnvelope?: SessionMessage } | undefined,
  messageTurn: boolean,
  recordUserPrompt: unknown,
): { source?: string; system?: string; messages?: readonly SessionMessage[]; userPrompt?: unknown; via?: string } | undefined {
  if (!turnOpts?.promptSource && !turnOpts?.system && !turnOpts?.promptEnvelope?.from.via && !messageTurn && recordUserPrompt === undefined) return undefined
  return {
    ...(turnOpts?.promptSource ? { source: turnOpts.promptSource } : {}),
    ...(turnOpts?.promptEnvelope?.from.via ? { via: turnOpts.promptEnvelope.from.via } : {}),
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
