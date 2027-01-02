/**
 * Strict parsing for INBOUND values. Anything malformed is refused with a
 * readable error. Unknown keys are ignored and dropped from the result.
 * The legacy `converse/v1` schema id is accepted on read and normalized to
 * the canonical `inbound/v1` tag.
 */

import { isBareFileName } from "./preview.js"
import type { ReachContent } from "./types.js"
import {
  INBOUND_ACCEPTED_SCHEMA_IDS,
  INBOUND_AUDIENCES,
  INBOUND_CONVERSATION_KINDS,
  INBOUND_EMITTED_SCHEMA_ID,
  INBOUND_UNVERIFIED,
  type InboundAudience,
  type InboundCapabilities,
  type InboundEmittedSchemaId,
  type InboundMessage,
  type InboundOrigin,
  type InboundReply,
} from "./inbound-types.js"

export type InboundParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function isText(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== ""
}

function isIsoDate(v: unknown): v is string {
  return isText(v) && Number.isFinite(Date.parse(v))
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:"
  } catch {
    return false
  }
}

function fail<T>(error: string): InboundParseResult<T> {
  return { ok: false, error }
}

/** Validate an optional schema tag and normalize it to the written id. */
function parseSchemaTag(v: unknown): InboundParseResult<InboundEmittedSchemaId | undefined> {
  if (v === undefined) return { ok: true, value: undefined }
  if (!(INBOUND_ACCEPTED_SCHEMA_IDS as readonly unknown[]).includes(v)) {
    return fail("schema must be one of " + INBOUND_ACCEPTED_SCHEMA_IDS.join(", "))
  }
  return { ok: true, value: INBOUND_EMITTED_SCHEMA_ID }
}

/** Strict `ReachContent`: a summary, https links only, bare file names only. */
function parseContent(v: unknown): InboundParseResult<ReachContent> {
  if (!isObj(v)) return fail("content must be an object")
  if (!isText(v.summary)) return fail("content.summary must be a non-empty string")
  const content: ReachContent = { summary: v.summary }
  if (v.sections !== undefined) {
    if (!Array.isArray(v.sections)) return fail("content.sections must be an array")
    content.sections = []
    for (const s of v.sections) {
      if (!isObj(s) || typeof s.title !== "string" || typeof s.text !== "string") {
        return fail("content.sections items need a string title and text")
      }
      content.sections.push({ title: s.title, text: s.text })
    }
  }
  if (v.links !== undefined) {
    if (!Array.isArray(v.links)) return fail("content.links must be an array")
    content.links = []
    for (const l of v.links) {
      if (!isObj(l) || typeof l.label !== "string" || typeof l.url !== "string") {
        return fail("content.links items need a string label and url")
      }
      if (!isHttps(l.url)) return fail("content.links urls must be https")
      content.links.push({ label: l.label, url: l.url })
    }
  }
  if (v.attachments !== undefined) {
    if (!Array.isArray(v.attachments)) return fail("content.attachments must be an array")
    content.attachments = []
    for (const a of v.attachments) {
      if (!isObj(a) || typeof a.name !== "string" || !isBareFileName(a.name)) {
        return fail("content.attachments names must be bare file names")
      }
      content.attachments.push({ name: a.name })
    }
  }
  return { ok: true, value: content }
}

export function parseInboundOrigin(v: unknown): InboundParseResult<InboundOrigin> {
  if (!isObj(v)) return fail("origin must be an object")
  const { adapter, conversation, author } = v
  if (!isObj(adapter) || !isText(adapter.kind) || !isText(adapter.instance)) {
    return fail("origin.adapter needs a kind and an instance")
  }
  if (!isObj(conversation) || !isText(conversation.id)) return fail("origin.conversation needs an id")
  if (!(INBOUND_CONVERSATION_KINDS as readonly unknown[]).includes(conversation.kind)) {
    return fail("origin.conversation.kind must be one of " + INBOUND_CONVERSATION_KINDS.join(", "))
  }
  if (!isObj(author) || !isText(author.id)) return fail("origin.author needs an id")
  if (!isText(author.verifiedBy)) return fail("origin.author.verifiedBy is required, `none` when unverified")
  if (author.name !== undefined && typeof author.name !== "string") return fail("origin.author.name must be a string")
  const origin: InboundOrigin = {
    adapter: { kind: adapter.kind, instance: adapter.instance },
    conversation: { id: conversation.id, kind: conversation.kind as InboundOrigin["conversation"]["kind"] },
    author: { id: author.id, verifiedBy: author.verifiedBy },
  }
  if (author.name !== undefined) origin.author.name = author.name as string
  return { ok: true, value: origin }
}

/** `v` is the parsed JSON, or the raw text. */
export function parseInboundMessage(v: unknown): InboundParseResult<InboundMessage> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("inbound must be a JSON object")
  const schema = parseSchemaTag(r.schema)
  if (!schema.ok) return schema
  const origin = parseInboundOrigin(r.origin)
  if (!origin.ok) return origin
  const content = parseContent(r.content)
  if (!content.ok) return content
  if (!isText(r.messageId)) return fail("messageId must be a non-empty string")
  if (r.inReplyTo !== undefined && !isText(r.inReplyTo)) return fail("inReplyTo must be a non-empty string")
  if (!isIsoDate(r.sentAt)) return fail("sentAt must be an ISO timestamp")
  const value: InboundMessage = { origin: origin.value, content: content.value, messageId: r.messageId, sentAt: r.sentAt }
  if (schema.value !== undefined) value.schema = schema.value
  if (r.inReplyTo !== undefined) value.inReplyTo = r.inReplyTo as string
  return { ok: true, value }
}

export function parseInboundReply(v: unknown): InboundParseResult<InboundReply> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("reply must be a JSON object")
  const schema = parseSchemaTag(r.schema)
  if (!schema.ok) return schema
  const to = parseInboundOrigin(r.to)
  if (!to.ok) return fail(to.error.replace(/^origin/, "to"))
  const content = parseContent(r.content)
  if (!content.ok) return content
  if (!isText(r.inReplyTo)) return fail("inReplyTo must be a non-empty string")
  if (!isText(r.dedupeKey)) return fail("dedupeKey must be a non-empty string")
  if (r.intent !== undefined || r.ask !== undefined) return fail("a reply never carries an intent or an ask")
  if (r.audience !== undefined && !(INBOUND_AUDIENCES as readonly unknown[]).includes(r.audience)) {
    return fail("audience must be one of " + INBOUND_AUDIENCES.join(", "))
  }
  const value: InboundReply = { to: to.value, inReplyTo: r.inReplyTo, content: content.value, dedupeKey: r.dedupeKey }
  if (schema.value !== undefined) value.schema = schema.value
  if (r.audience !== undefined) value.audience = r.audience as InboundAudience
  return { ok: true, value }
}

export function parseInboundCapabilities(v: unknown): InboundParseResult<InboundCapabilities> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("capabilities must be a JSON object")
  const schema = parseSchemaTag(r.schema)
  if (!schema.ok) return schema
  for (const key of ["inbound", "threads", "mentions", "author"] as const) {
    if (typeof r[key] !== "boolean") return fail(`${key} must be a boolean`)
  }
  const value: InboundCapabilities = {
    inbound: r.inbound as boolean,
    threads: r.threads as boolean,
    mentions: r.mentions as boolean,
    author: r.author as boolean,
  }
  if (schema.value !== undefined) value.schema = schema.value
  return { ok: true, value }
}

/** The audience a reply goes to: `conversation` unless one is explicit. */
export function inboundAudienceOf(reply: Pick<InboundReply, "audience">): InboundAudience {
  return reply.audience ?? "conversation"
}

/** True when `origin` names the same adapter instance, conversation and
 *  author as the origin of `inbound`. */
export function inboundOriginMatches(origin: InboundOrigin, inbound: Pick<InboundMessage, "origin">): boolean {
  const o = inbound.origin
  return (
    origin.adapter.kind === o.adapter.kind &&
    origin.adapter.instance === o.adapter.instance &&
    origin.conversation.id === o.conversation.id &&
    origin.conversation.kind === o.conversation.kind &&
    origin.author.id === o.author.id
  )
}

/** Conformance rules that need the capabilities of the producing instance:
 *  an instance that does not deliver inbound produces none, and without a
 *  stable author `verifiedBy` must be `none`. Returns the problems found. */
export function checkInboundMessageAgainstCapabilities(
  inbound: InboundMessage,
  capabilities: InboundCapabilities,
): string[] {
  const problems: string[] = []
  if (!capabilities.inbound) problems.push("an instance with inbound: false produced an inbound message")
  if (!capabilities.author && inbound.origin.author.verifiedBy !== INBOUND_UNVERIFIED) {
    problems.push("author: false requires verifiedBy `none`")
  }
  if (!capabilities.author && inbound.origin.author.id !== inbound.origin.conversation.id) {
    problems.push("author: false requires author.id to be the conversation id")
  }
  if (!capabilities.threads && inbound.origin.conversation.kind === "thread") {
    problems.push("threads: false but the conversation kind is thread")
  }
  return problems
}

function parseJson(v: unknown): InboundParseResult<unknown> {
  if (typeof v !== "string") return { ok: true, value: v }
  if (v.trim() === "") return fail("empty body")
  try {
    return { ok: true, value: JSON.parse(v) as unknown }
  } catch {
    return fail("body is not JSON")
  }
}
