/**
 * Deprecated pre-rename CONVERSE names, kept as aliases for one release so
 * existing `@agentproto/reach` consumers keep compiling. Use the INBOUND
 * names instead; these aliases and the `converse/v1` schema id are removed
 * in the next breaking release.
 */

import {
  checkInboundMessageAgainstCapabilities,
  inboundAudienceOf,
  inboundOriginMatches,
  parseInboundCapabilities,
  parseInboundMessage,
  parseInboundOrigin,
  parseInboundReply,
  type InboundParseResult,
} from "./inbound.js"
import {
  INBOUND_AUDIENCES,
  INBOUND_CONVERSATION_KINDS,
  INBOUND_UNDELIVERED_REASONS,
  INBOUND_UNVERIFIED,
  inboundRefusal,
  type InboundAudience,
  type InboundCapabilities,
  type InboundConversationKind,
  type InboundMessage,
  type InboundOrigin,
  type InboundReply,
  type InboundUndeliveredReason,
} from "./inbound-types.js"

/** @deprecated Use `InboundConversationKind`. Removed in the next breaking release. */
export type ConverseConversationKind = InboundConversationKind
/** @deprecated Use `InboundOrigin`. Removed in the next breaking release. */
export type ConverseOrigin = InboundOrigin
/** @deprecated Use `InboundMessage`. Removed in the next breaking release. */
export type ConverseInbound = InboundMessage
/** @deprecated Use `InboundAudience`. Removed in the next breaking release. */
export type ConverseAudience = InboundAudience
/** @deprecated Use `InboundReply`. Removed in the next breaking release. */
export type ConverseReply = InboundReply
/** @deprecated Use `InboundCapabilities`. Removed in the next breaking release. */
export type ConverseCapabilities = InboundCapabilities
/** @deprecated Use `InboundUndeliveredReason`. Removed in the next breaking release. */
export type ConverseUndeliveredReason = InboundUndeliveredReason
/** @deprecated Use `InboundParseResult`. Removed in the next breaking release. */
export type ConverseParseResult<T> = InboundParseResult<T>

/** @deprecated Use `INBOUND_CONVERSATION_KINDS`. Removed in the next breaking release. */
export const CONVERSE_CONVERSATION_KINDS = INBOUND_CONVERSATION_KINDS
/** @deprecated Use `INBOUND_UNVERIFIED`. Removed in the next breaking release. */
export const CONVERSE_UNVERIFIED = INBOUND_UNVERIFIED
/** @deprecated Use `INBOUND_AUDIENCES`. Removed in the next breaking release. */
export const CONVERSE_AUDIENCES = INBOUND_AUDIENCES
/** @deprecated Use `INBOUND_UNDELIVERED_REASONS`. Removed in the next breaking release. */
export const CONVERSE_UNDELIVERED_REASONS = INBOUND_UNDELIVERED_REASONS

/** @deprecated Use `inboundRefusal`. Removed in the next breaking release. */
export const converseRefusal = inboundRefusal
/** @deprecated Use `parseInboundOrigin`. Removed in the next breaking release. */
export const parseConverseOrigin = parseInboundOrigin
/** @deprecated Use `parseInboundMessage`. Removed in the next breaking release. */
export const parseConverseInbound = parseInboundMessage
/** @deprecated Use `parseInboundReply`. Removed in the next breaking release. */
export const parseConverseReply = parseInboundReply
/** @deprecated Use `parseInboundCapabilities`. Removed in the next breaking release. */
export const parseConverseCapabilities = parseInboundCapabilities
/** @deprecated Use `inboundAudienceOf`. Removed in the next breaking release. */
export const converseAudienceOf = inboundAudienceOf
/** @deprecated Use `inboundOriginMatches`. Removed in the next breaking release. */
export const converseOriginMatches = inboundOriginMatches
/** @deprecated Use `checkInboundMessageAgainstCapabilities`. Removed in the next breaking release. */
export const checkConverseInboundAgainstCapabilities = checkInboundMessageAgainstCapabilities
