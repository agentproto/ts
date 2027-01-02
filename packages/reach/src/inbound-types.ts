/**
 * The INBOUND contract (`inbound/v1`): inbound human messages with a
 * declared origin, and replies routed back to it. Companion to REACH: the
 * content shape and the receipts are REACH's, unchanged.
 *
 * An adapter declares what it verified (`verifiedBy`) and never assigns a
 * permission, a trust level or a role: the host decides from the origin.
 *
 * The draft was first circulated as CONVERSE (`converse/v1`). New values
 * carry the canonical `inbound/v1` schema id; readers still accept the
 * legacy `converse/v1` alias for one release.
 */

import type { ReachContent, ReachReceiptBody } from "./types.js"

/** Canonical AIP-70 schema id for AIP-84 INBOUND. */
export const INBOUND_SCHEMA_ID = "inbound/v1" as const

/** Pre-rename schema ids accepted on read paths for one release. */
export const INBOUND_LEGACY_SCHEMA_IDS = ["converse/v1"] as const

/** Schema id written by this package. */
export const INBOUND_EMITTED_SCHEMA_ID = INBOUND_SCHEMA_ID

/** Every schema id accepted on read paths. */
export const INBOUND_ACCEPTED_SCHEMA_IDS = [INBOUND_SCHEMA_ID, ...INBOUND_LEGACY_SCHEMA_IDS] as const

export type InboundSchemaId = (typeof INBOUND_ACCEPTED_SCHEMA_IDS)[number]
export type InboundEmittedSchemaId = typeof INBOUND_EMITTED_SCHEMA_ID

export type InboundConversationKind = "direct" | "group" | "thread"

export const INBOUND_CONVERSATION_KINDS: readonly InboundConversationKind[] = ["direct", "group", "thread"]

/** `verifiedBy` value for an author the adapter did not verify. */
export const INBOUND_UNVERIFIED = "none"

/** Adapter instance, conversation and author of an inbound message. */
export interface InboundOrigin {
  adapter: { kind: string; instance: string }
  conversation: { id: string; kind: InboundConversationKind }
  author: {
    id: string
    /** A display hint, never an identifier. */
    name?: string
    /** How the adapter established `author.id`; `none` when it did not. */
    verifiedBy: string
  }
}

export interface InboundMessage {
  /** Optional schema tag. Writers emit `inbound/v1`; readers also accept `converse/v1`. */
  schema?: InboundEmittedSchemaId
  origin: InboundOrigin
  content: ReachContent
  /** Unique within the conversation, assigned by the adapter. Opaque. */
  messageId: string
  /** The messageId this message answers, when the surface says so. Opaque. */
  inReplyTo?: string
  /** ISO timestamp, as reported by the surface. */
  sentAt: string
}

export type InboundAudience = "conversation" | "author" | "principal"

export const INBOUND_AUDIENCES: readonly InboundAudience[] = ["conversation", "author", "principal"]

export interface InboundReply {
  /** Optional schema tag. Writers emit `inbound/v1`; readers also accept `converse/v1`. */
  schema?: InboundEmittedSchemaId
  /** The origin being answered. */
  to: InboundOrigin
  /** The messageId being answered. */
  inReplyTo: string
  content: ReachContent
  /** Default: `conversation`. */
  audience?: InboundAudience
  dedupeKey: string
}

/** Declared per adapter instance, separate from `ReachCapabilities`. */
export interface InboundCapabilities {
  /** Optional schema tag. Writers emit `inbound/v1`; readers also accept `converse/v1`. */
  schema?: InboundEmittedSchemaId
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
export const INBOUND_UNDELIVERED_REASONS = [
  "adapter_unavailable",
  "conversation_unknown",
  "conversation_closed",
  "audience_unsupported",
  "origin_mismatch",
  "content_unsupported",
] as const

export type InboundUndeliveredReason = (typeof INBOUND_UNDELIVERED_REASONS)[number]

/** A refusal of a reply, as a receipt body. */
export function inboundRefusal(reason: InboundUndeliveredReason): Extract<ReachReceiptBody, { status: "undelivered" }> {
  return { status: "undelivered", reason }
}
