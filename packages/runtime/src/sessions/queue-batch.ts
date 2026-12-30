/**
 * Delivering several queued prompts as ONE turn (`session_queue_deliver`
 * with `queueIds`, `POST /sessions/:id/queue/deliver`): which items can share
 * a turn, what the adapter receives, and how the transcript records it. Each
 * typed message keeps its own envelope and each session-sent prompt its own
 * sender, so grouping never turns one author into another.
 */

import { HUMAN_PROMPT_SOURCES } from "../approvals/refusal-reminder/installed.js"
import { escapeHumanPrompt, renderSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import { steeredPromptContent } from "../messaging/prompt-sender.js"
import type { TranscriptWriter } from "../transcripts/transcript-writer.js"
import { isSlashCommandPrompt, promptOriginLabel, type QueuedPrompt } from "./prompt-queue.js"

/** Upper bound on the text of one grouped turn; the rest stays queued. */
export const QUEUE_BATCH_MAX_CHARS = 200_000

export type QueueRemainingReason = "slash_command" | "own_system_prompt" | "too_large" | "not_dispatched"

export interface QueueRemaining {
  id: string
  reason: QueueRemainingReason
}

export interface QueueBatchResult {
  /** Ids that went out in the one turn, in queue order. */
  delivered: string[]
  /** Ids asked for that are still queued, and why. */
  remaining: QueueRemaining[]
  /** Ids asked for that had already left the queue. Not an error. */
  gone: string[]
  interrupted: boolean
}

const textLength = (message: unknown): number =>
  typeof message === "string" ? message.length : JSON.stringify(message ?? "").length

/** Pick, in QUEUE order, the asked items that can share one turn. A single
 *  asked item always qualifies: it goes out as it would on its own. */
export function planQueueBatch(
  queue: readonly QueuedPrompt[],
  ids: readonly string[],
): { batch: QueuedPrompt[]; remaining: QueueRemaining[]; gone: string[] } {
  const asked = queue.filter(p => ids.includes(p.id))
  const gone = [...new Set(ids)].filter(id => !queue.some(p => p.id === id))
  if (asked.length === 1) return { batch: asked, remaining: [], gone }
  const batch: QueuedPrompt[] = []
  const remaining: QueueRemaining[] = []
  let chars = 0
  let full = false
  for (const item of asked) {
    const reason: QueueRemainingReason | undefined =
      !item.envelope && isSlashCommandPrompt(item.message)
        ? "slash_command"
        : item.system !== undefined
          ? "own_system_prompt"
          : full || (batch.length > 0 && chars + textLength(item.message) > QUEUE_BATCH_MAX_CHARS)
            ? "too_large"
            : undefined
    if (reason) {
      // Once over the bound, nothing later jumps ahead of what stayed behind.
      full ||= reason === "too_large"
      remaining.push({ id: item.id, reason })
      continue
    }
    chars += textLength(item.message)
    batch.push(item)
  }
  return { batch, remaining, gone }
}

const isTextBlock = (b: unknown): b is { type: string; text: string } =>
  typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string"

/** What the adapter receives for one item: a string, or content blocks. */
function itemContent(item: QueuedPrompt, envelope: SessionMessage | undefined): unknown {
  if (envelope) return renderSessionMessage(envelope)
  if (typeof item.message === "string") return steeredPromptContent(item)
  const blocks = Array.isArray(item.message) ? item.message : [item.message]
  const sender = item.promptEnvelope
  if (!sender) return blocks.map(b => (isTextBlock(b) ? { ...b, text: escapeHumanPrompt(b.text) } : b))
  const text = blocks.filter(isTextBlock).map(b => b.text).join("\n")
  return [
    { type: "text", text: renderSessionMessage({ ...sender, text }) },
    ...blocks.filter(b => !isTextBlock(b)),
  ]
}

export interface QueueBatchTurn {
  items: readonly QueuedPrompt[]
  /** The typed messages in the batch, stamped as delivered. */
  envelopes: SessionMessage[]
  /** A string when every item is text, else content blocks in queue order. */
  content: string | unknown[]
  /** At least one item is a plain prompt from a person, not from a session or an automation. */
  human: boolean
  /** The provenance shared by every item, when there is one. */
  source: string | undefined
}

const isFromPerson = (p: QueuedPrompt): boolean =>
  !p.envelope && (!p.source || HUMAN_PROMPT_SOURCES.has(p.source))

export function buildQueueBatchTurn(
  items: readonly QueuedPrompt[],
  delivered: NonNullable<SessionMessage["delivered"]>,
): QueueBatchTurn {
  const envelopes: SessionMessage[] = []
  const parts = items.map(item => {
    const envelope = item.envelope ? { ...item.envelope, delivered } : undefined
    if (envelope) envelopes.push(envelope)
    return itemContent(item, envelope)
  })
  const content = parts.every((p): p is string => typeof p === "string")
    ? parts.join("\n\n")
    : parts.flatMap(p => (typeof p === "string" ? [{ type: "text", text: p }] : (p as unknown[])))
  const source = items.every(p => p.source === items[0]?.source) ? items[0]?.source : undefined
  return { items, envelopes, content, human: items.some(isFromPerson), source }
}

/** One record per item, in order: `session-message` for a typed message,
 *  `user-prompt` for a prompt. */
export function recordQueueBatch(
  writer: Pick<TranscriptWriter, "recordPrompt">,
  sessionId: string,
  turn: QueueBatchTurn,
  system: string | undefined,
): void {
  let next = 0
  turn.items.forEach((item, index) => {
    const first = index === 0 && system ? { system } : {}
    if (item.envelope) {
      writer.recordPrompt(sessionId, item.envelope.text, { ...first, messages: [turn.envelopes[next++]!] })
      return
    }
    const ask = typeof item.message === "string" ? escapeHumanPrompt(item.message) : item.message
    writer.recordPrompt(sessionId, ask, {
      ...first,
      userPrompt: ask,
      ...(item.source ? { source: item.source } : {}),
    })
  })
}

/** Who the interrupted agent is told the delivery comes from. */
export function queueBatchOrigin(items: readonly QueuedPrompt[]): string {
  const labels = new Set(items.map(promptOriginLabel))
  return labels.size === 1 ? [...labels][0]! : "several senders"
}

/** Put a batch that never started back where it was, keeping what is still
 *  queued and appending what arrived meanwhile. */
export function restoreQueueBatch(
  before: readonly QueuedPrompt[],
  batch: readonly QueuedPrompt[],
  now: readonly QueuedPrompt[],
): QueuedPrompt[] {
  const kept = before.filter(p => batch.includes(p) || now.includes(p))
  return [...kept, ...now.filter(p => !before.includes(p))]
}

/** The tool call `claude-agent-acp` (claude-code) reports while it compacts its
 *  own context. Another harness naming it differently needs its name here. */
export const HARNESS_COMPACT_TOOL = "Compact conversation"

/** A harness compacting on its own shows only as this tool call: the daemon's
 *  `compacting` flag covers the `/compact` turns it sends itself. */
export function isHarnessCompacting(busy: boolean, activeToolCalls: Map<string, string> | undefined): boolean {
  return busy && [...(activeToolCalls?.values() ?? [])].includes(HARNESS_COMPACT_TOOL)
}
