import { describe, expect, it } from "vitest"

import {
  CONVERSE_AUDIENCES,
  CONVERSE_CONVERSATION_KINDS,
  CONVERSE_UNDELIVERED_REASONS,
  CONVERSE_UNVERIFIED,
  checkConverseInboundAgainstCapabilities,
  converseAudienceOf,
  converseOriginMatches,
  converseRefusal,
  parseConverseCapabilities,
  parseConverseInbound,
  parseConverseReply,
  type ConverseCapabilities,
  type ConverseInbound,
  type ConverseOrigin,
  type ConverseReply,
} from "../index.js"
import {
  checkInboundMessageAgainstCapabilities,
  inboundAudienceOf,
  inboundOriginMatches,
  parseInboundCapabilities,
  parseInboundMessage,
  parseInboundReply,
} from "../inbound.js"
import {
  INBOUND_AUDIENCES,
  INBOUND_CONVERSATION_KINDS,
  INBOUND_EMITTED_SCHEMA_ID,
  INBOUND_LEGACY_SCHEMA_IDS,
  INBOUND_SCHEMA_ID,
  INBOUND_UNDELIVERED_REASONS,
  INBOUND_UNVERIFIED,
  inboundRefusal,
  type InboundCapabilities,
  type InboundMessage,
  type InboundOrigin,
} from "../inbound-types.js"
import { parseReachReceipt } from "../receipt.js"

const origin: InboundOrigin = {
  adapter: { kind: "chat", instance: "chat-1" },
  conversation: { id: "c1", kind: "group" },
  author: { id: "u1", name: "Ada", verifiedBy: "platform-login" },
}
const inbound: InboundMessage = { origin, content: { summary: "hi" }, messageId: "m1", sentAt: "2026-12-23T10:00:00Z" }
const reply = { to: origin, inReplyTo: "m1", content: { summary: "hello" }, dedupeKey: "k1" }

describe("parseInboundMessage", () => {
  it("accepts a valid message, as an object or JSON text, dropping unknown keys", () => {
    const r = parseInboundMessage({ ...inbound, trust: "high" })
    expect(r).toEqual({ ok: true, value: inbound })
    expect(parseInboundMessage(JSON.stringify(inbound)).ok).toBe(true)
  })

  it.each([
    ["no verifiedBy", { ...inbound, origin: { ...origin, author: { id: "u1" } } }],
    ["bad conversation kind", { ...inbound, origin: { ...origin, conversation: { id: "c", kind: "room" } } }],
    ["no messageId", { ...inbound, messageId: "" }],
    ["bad sentAt", { ...inbound, sentAt: "yesterday" }],
    ["http link", { ...inbound, content: { summary: "x", links: [{ label: "a", url: "http://x.io" }] } }],
    ["path attachment", { ...inbound, content: { summary: "x", attachments: [{ name: "../a" }] } }],
    ["no summary", { ...inbound, content: {} }],
    ["not JSON", "oops"],
  ])("refuses %s", (_n, body) => {
    expect(parseInboundMessage(body).ok).toBe(false)
  })
})

describe("parseInboundReply", () => {
  it("accepts a reply and defaults the audience to conversation", () => {
    const r = parseInboundReply(reply)
    expect(r.ok && inboundAudienceOf(r.value)).toBe("conversation")
    const a = parseInboundReply({ ...reply, audience: "author" })
    expect(a.ok && inboundAudienceOf(a.value)).toBe("author")
  })

  it("refuses an ask, an unknown audience and a missing dedupeKey", () => {
    expect(parseInboundReply({ ...reply, intent: "ask" }).ok).toBe(false)
    expect(parseInboundReply({ ...reply, ask: { ref: "a", options: [] } }).ok).toBe(false)
    expect(parseInboundReply({ ...reply, audience: "everyone" }).ok).toBe(false)
    expect(parseInboundReply({ ...reply, dedupeKey: "" }).ok).toBe(false)
  })
})

describe("origin matching and capabilities", () => {
  it("matches the origin of the message answered", () => {
    expect(inboundOriginMatches(origin, inbound)).toBe(true)
    expect(inboundOriginMatches({ ...origin, conversation: { id: "c2", kind: "group" } }, inbound)).toBe(false)
  })

  it("parses strict capabilities", () => {
    expect(parseInboundCapabilities({ inbound: true, threads: false, mentions: true, author: true }).ok).toBe(true)
    expect(parseInboundCapabilities({ inbound: true }).ok).toBe(false)
  })

  it("requires verifiedBy none without a stable author", () => {
    const caps: InboundCapabilities = { inbound: true, threads: true, mentions: false, author: false }
    expect(checkInboundMessageAgainstCapabilities(inbound, caps)).toHaveLength(2)
    const anon = { ...inbound, origin: { ...origin, author: { id: "c1", verifiedBy: "none" } } }
    expect(checkInboundMessageAgainstCapabilities(anon, caps)).toEqual([])
    expect(checkInboundMessageAgainstCapabilities(anon, { ...caps, inbound: false })).toHaveLength(1)
    const wrongId = { ...inbound, origin: { ...origin, author: { id: "u1", verifiedBy: "none" } } }
    expect(checkInboundMessageAgainstCapabilities(wrongId, caps)).toEqual([
      "author: false requires author.id to be the conversation id",
    ])
  })
})

describe("refusals", () => {
  it("are well-formed REACH receipts", () => {
    for (const reason of INBOUND_UNDELIVERED_REASONS) {
      expect(parseReachReceipt(inboundRefusal(reason))).toEqual({ ok: true, receipt: { status: "undelivered", reason } })
    }
  })
})

describe("schema id", () => {
  it("accepts the legacy converse/v1 tag when reading and writes inbound/v1", () => {
    expect(INBOUND_SCHEMA_ID).toBe("inbound/v1")
    expect(INBOUND_EMITTED_SCHEMA_ID).toBe("inbound/v1")
    expect(INBOUND_LEGACY_SCHEMA_IDS).toContain("converse/v1")

    expect(parseInboundMessage({ ...inbound, schema: "converse/v1" })).toEqual({
      ok: true,
      value: { ...inbound, schema: "inbound/v1" },
    })
    expect(parseInboundMessage({ ...inbound, schema: "inbound/v1" })).toEqual({
      ok: true,
      value: { ...inbound, schema: "inbound/v1" },
    })
    expect(parseInboundMessage({ ...inbound, schema: "reach/v1" }).ok).toBe(false)

    expect(parseInboundReply({ ...reply, schema: "converse/v1" })).toEqual({
      ok: true,
      value: { ...reply, schema: "inbound/v1" },
    })
    expect(parseInboundCapabilities({ schema: "converse/v1", inbound: true, threads: false, mentions: true, author: true })).toEqual({
      ok: true,
      value: { schema: "inbound/v1", inbound: true, threads: false, mentions: true, author: true },
    })
  })
})

describe("deprecated CONVERSE aliases", () => {
  it("keep the published CONVERSE exports working for one release", () => {
    const legacyOrigin: ConverseOrigin = origin
    const legacyInbound: ConverseInbound = inbound
    const legacyReply: ConverseReply = reply
    const caps: ConverseCapabilities = { inbound: true, threads: true, mentions: false, author: false }

    expect(parseConverseInbound(legacyInbound)).toEqual({ ok: true, value: legacyInbound })
    expect(parseConverseInbound({ ...legacyInbound, schema: "converse/v1" })).toEqual({
      ok: true,
      value: { ...legacyInbound, schema: "inbound/v1" },
    })
    expect(parseConverseReply(legacyReply).ok).toBe(true)
    expect(parseConverseCapabilities({ ...caps }).ok).toBe(true)
    expect(converseAudienceOf(legacyReply)).toBe("conversation")
    expect(converseOriginMatches(legacyOrigin, legacyInbound)).toBe(true)
    expect(checkConverseInboundAgainstCapabilities(legacyInbound, caps)).toHaveLength(2)
    expect(CONVERSE_AUDIENCES).toEqual(INBOUND_AUDIENCES)
    expect(CONVERSE_CONVERSATION_KINDS).toEqual(INBOUND_CONVERSATION_KINDS)
    expect(CONVERSE_UNDELIVERED_REASONS).toEqual(INBOUND_UNDELIVERED_REASONS)
    expect(CONVERSE_UNVERIFIED).toBe(INBOUND_UNVERIFIED)
    for (const reason of CONVERSE_UNDELIVERED_REASONS) {
      expect(parseReachReceipt(converseRefusal(reason))).toEqual({ ok: true, receipt: { status: "undelivered", reason } })
    }
  })
})
