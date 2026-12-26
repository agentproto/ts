/**
 * Strict parsing for CONVERSE values. Anything malformed is refused with a
 * readable error. Unknown keys are ignored and dropped from the result.
 */

import { isBareFileName } from "./preview.js"
import type { ReachContent } from "./types.js"
import {
  CONVERSE_AUDIENCES,
  CONVERSE_CONVERSATION_KINDS,
  CONVERSE_UNVERIFIED,
  type ConverseAudience,
  type ConverseCapabilities,
  type ConverseInbound,
  type ConverseOrigin,
  type ConverseReply,
} from "./converse-types.js"

export type ConverseParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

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

function fail<T>(error: string): ConverseParseResult<T> {
  return { ok: false, error }
}

/** Strict `ReachContent`: a summary, https links only, bare file names only. */
function parseContent(v: unknown): ConverseParseResult<ReachContent> {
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

export function parseConverseOrigin(v: unknown): ConverseParseResult<ConverseOrigin> {
  if (!isObj(v)) return fail("origin must be an object")
  const { adapter, conversation, author } = v
  if (!isObj(adapter) || !isText(adapter.kind) || !isText(adapter.instance)) {
    return fail("origin.adapter needs a kind and an instance")
  }
  if (!isObj(conversation) || !isText(conversation.id)) return fail("origin.conversation needs an id")
  if (!(CONVERSE_CONVERSATION_KINDS as readonly unknown[]).includes(conversation.kind)) {
    return fail("origin.conversation.kind must be one of " + CONVERSE_CONVERSATION_KINDS.join(", "))
  }
  if (!isObj(author) || !isText(author.id)) return fail("origin.author needs an id")
  if (!isText(author.verifiedBy)) return fail("origin.author.verifiedBy is required, `none` when unverified")
  if (author.name !== undefined && typeof author.name !== "string") return fail("origin.author.name must be a string")
  const origin: ConverseOrigin = {
    adapter: { kind: adapter.kind, instance: adapter.instance },
    conversation: { id: conversation.id, kind: conversation.kind as ConverseOrigin["conversation"]["kind"] },
    author: { id: author.id, verifiedBy: author.verifiedBy },
  }
  if (author.name !== undefined) origin.author.name = author.name as string
  return { ok: true, value: origin }
}

/** `v` is the parsed JSON, or the raw text. */
export function parseConverseInbound(v: unknown): ConverseParseResult<ConverseInbound> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("inbound must be a JSON object")
  const origin = parseConverseOrigin(r.origin)
  if (!origin.ok) return origin
  const content = parseContent(r.content)
  if (!content.ok) return content
  if (!isText(r.messageId)) return fail("messageId must be a non-empty string")
  if (r.inReplyTo !== undefined && !isText(r.inReplyTo)) return fail("inReplyTo must be a non-empty string")
  if (!isIsoDate(r.sentAt)) return fail("sentAt must be an ISO timestamp")
  const value: ConverseInbound = { origin: origin.value, content: content.value, messageId: r.messageId, sentAt: r.sentAt }
  if (r.inReplyTo !== undefined) value.inReplyTo = r.inReplyTo as string
  return { ok: true, value }
}

export function parseConverseReply(v: unknown): ConverseParseResult<ConverseReply> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("reply must be a JSON object")
  const to = parseConverseOrigin(r.to)
  if (!to.ok) return fail(to.error.replace(/^origin/, "to"))
  const content = parseContent(r.content)
  if (!content.ok) return content
  if (!isText(r.inReplyTo)) return fail("inReplyTo must be a non-empty string")
  if (!isText(r.dedupeKey)) return fail("dedupeKey must be a non-empty string")
  if (r.intent !== undefined || r.ask !== undefined) return fail("a reply never carries an intent or an ask")
  if (r.audience !== undefined && !(CONVERSE_AUDIENCES as readonly unknown[]).includes(r.audience)) {
    return fail("audience must be one of " + CONVERSE_AUDIENCES.join(", "))
  }
  const value: ConverseReply = { to: to.value, inReplyTo: r.inReplyTo, content: content.value, dedupeKey: r.dedupeKey }
  if (r.audience !== undefined) value.audience = r.audience as ConverseAudience
  return { ok: true, value }
}

export function parseConverseCapabilities(v: unknown): ConverseParseResult<ConverseCapabilities> {
  const raw = parseJson(v)
  if (!raw.ok) return raw
  const r = raw.value
  if (!isObj(r)) return fail("capabilities must be a JSON object")
  for (const key of ["inbound", "threads", "mentions", "author"] as const) {
    if (typeof r[key] !== "boolean") return fail(`${key} must be a boolean`)
  }
  return {
    ok: true,
    value: {
      inbound: r.inbound as boolean,
      threads: r.threads as boolean,
      mentions: r.mentions as boolean,
      author: r.author as boolean,
    },
  }
}

/** The audience a reply goes to: `conversation` unless one is explicit. */
export function converseAudienceOf(reply: Pick<ConverseReply, "audience">): ConverseAudience {
  return reply.audience ?? "conversation"
}

/** True when `origin` names the same adapter instance, conversation and
 *  author as the origin of `inbound`. */
export function converseOriginMatches(origin: ConverseOrigin, inbound: Pick<ConverseInbound, "origin">): boolean {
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
export function checkConverseInboundAgainstCapabilities(
  inbound: ConverseInbound,
  capabilities: ConverseCapabilities,
): string[] {
  const problems: string[] = []
  if (!capabilities.inbound) problems.push("an instance with inbound: false produced an inbound message")
  if (!capabilities.author && inbound.origin.author.verifiedBy !== CONVERSE_UNVERIFIED) {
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

function parseJson(v: unknown): ConverseParseResult<unknown> {
  if (typeof v !== "string") return { ok: true, value: v }
  if (v.trim() === "") return fail("empty body")
  try {
    return { ok: true, value: JSON.parse(v) as unknown }
  } catch {
    return fail("body is not JSON")
  }
}
