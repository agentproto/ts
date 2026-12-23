/**
 * The CONVERSE contract (`converse/v1`): inbound human messages with a
 * declared origin, and replies routed back to it. Companion to REACH: the
 * content shape and the receipts are REACH's, unchanged.
 *
 * An adapter declares what it verified (`verifiedBy`) and never assigns a
 * permission, a trust level or a role: the host decides from the origin.
 */

import type { ReachContent, ReachReceiptBody } from "./types.js"

export type ConverseConversationKind = "direct" | "group" | "thread"

export const CONVERSE_CONVERSATION_KINDS: readonly ConverseConversationKind[] = ["direct", "group", "thread"]

/** `verifiedBy` value for an author the adapter did not verify. */
export const CONVERSE_UNVERIFIED = "none"

/** Adapter instance, conversation and author of an inbound message. */
export interface ConverseOrigin {
  adapter: { kind: string; instance: string }
  conversation: { id: string; kind: ConverseConversationKind }
  author: {
    id: string
    /** A display hint, never an identifier. */
    name?: string
    /** How the adapter established `author.id`; `none` when it did not. */
    verifiedBy: string
  }
}

export interface ConverseInbound {
  origin: ConverseOrigin
  content: ReachContent
  /** Unique within the conversation, assigned by the adapter. Opaque. */
  messageId: string
  /** The messageId this message answers, when the surface says so. Opaque. */
  inReplyTo?: string
  /** ISO timestamp, as reported by the surface. */
  sentAt: string
}

export type ConverseAudience = "conversation" | "author" | "principal"

export const CONVERSE_AUDIENCES: readonly ConverseAudience[] = ["conversation", "author", "principal"]

export interface ConverseReply {
  /** The origin being answered. */
  to: ConverseOrigin
  /** The messageId being answered. */
  inReplyTo: string
  content: ReachContent
  /** Default: `conversation`. */
  audience?: ConverseAudience
  dedupeKey: string
}

/** Declared per adapter instance, separate from `ReachCapabilities`. */
export interface ConverseCapabilities {
  /** Delivers inbound messages from humans. */
  inbound: boolean
  /** Distinguishes threads inside a conversation. */
  threads: boolean
  /** Tells whether a message addressed the agent. */
  mentions: boolean
  /** Gives a stable `author.id` (false: `author.id` is the conversation id). */
  author: boolean
}

/** Normalized `undelivered` reasons for a reply. A host may add reasons but
 *  keeps these meanings. */
export const CONVERSE_UNDELIVERED_REASONS = [
  "adapter_unavailable",
  "conversation_unknown",
  "conversation_closed",
  "audience_unsupported",
  "origin_mismatch",
  "content_unsupported",
] as const

export type ConverseUndeliveredReason = (typeof CONVERSE_UNDELIVERED_REASONS)[number]

/** A refusal of a reply, as a receipt body. */
export function converseRefusal(reason: ConverseUndeliveredReason): Extract<ReachReceiptBody, { status: "undelivered" }> {
  return { status: "undelivered", reason }
}
