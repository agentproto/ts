import { describe, expect, it } from "vitest"

import {
  checkConverseInboundAgainstCapabilities,
  converseAudienceOf,
  converseOriginMatches,
  parseConverseCapabilities,
  parseConverseInbound,
  parseConverseReply,
} from "../converse.js"
import { CONVERSE_UNDELIVERED_REASONS, converseRefusal } from "../converse-types.js"
import { parseReachReceipt } from "../receipt.js"

const origin = {
  adapter: { kind: "chat", instance: "chat-1" },
  conversation: { id: "c1", kind: "group" },
  author: { id: "u1", name: "Ada", verifiedBy: "platform-login" },
}
const inbound = { origin, content: { summary: "hi" }, messageId: "m1", sentAt: "2026-12-23T10:00:00Z" }
const reply = { to: origin, inReplyTo: "m1", content: { summary: "hello" }, dedupeKey: "k1" }

describe("parseConverseInbound", () => {
  it("accepts a valid message, as an object or JSON text, dropping unknown keys", () => {
    const r = parseConverseInbound({ ...inbound, trust: "high" })
    expect(r).toEqual({ ok: true, value: inbound })
    expect(parseConverseInbound(JSON.stringify(inbound)).ok).toBe(true)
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
    expect(parseConverseInbound(body).ok).toBe(false)
  })
})

describe("parseConverseReply", () => {
  it("accepts a reply and defaults the audience to conversation", () => {
    const r = parseConverseReply(reply)
    expect(r.ok && converseAudienceOf(r.value)).toBe("conversation")
    const a = parseConverseReply({ ...reply, audience: "author" })
    expect(a.ok && converseAudienceOf(a.value)).toBe("author")
  })

  it("refuses an ask, an unknown audience and a missing dedupeKey", () => {
    expect(parseConverseReply({ ...reply, intent: "ask" }).ok).toBe(false)
    expect(parseConverseReply({ ...reply, audience: "everyone" }).ok).toBe(false)
    expect(parseConverseReply({ ...reply, dedupeKey: "" }).ok).toBe(false)
  })
})

describe("origin matching and capabilities", () => {
  it("matches the origin of the message answered", () => {
    expect(converseOriginMatches(origin as never, inbound as never)).toBe(true)
    expect(
      converseOriginMatches({ ...origin, conversation: { id: "c2", kind: "group" } } as never, inbound as never),
    ).toBe(false)
  })

  it("parses strict capabilities", () => {
    expect(parseConverseCapabilities({ inbound: true, threads: false, mentions: true, author: true }).ok).toBe(true)
    expect(parseConverseCapabilities({ inbound: true }).ok).toBe(false)
  })

  it("requires verifiedBy none without a stable author", () => {
    const caps = { inbound: true, threads: true, mentions: false, author: false }
    expect(checkConverseInboundAgainstCapabilities(inbound as never, caps)).toHaveLength(1)
    const anon = { ...inbound, origin: { ...origin, author: { id: "c1", verifiedBy: "none" } } }
    expect(checkConverseInboundAgainstCapabilities(anon as never, caps)).toEqual([])
    expect(checkConverseInboundAgainstCapabilities(anon as never, { ...caps, inbound: false })).toHaveLength(1)
  })
})

describe("refusals", () => {
  it("are well-formed REACH receipts", () => {
    for (const reason of CONVERSE_UNDELIVERED_REASONS) {
      expect(parseReachReceipt(converseRefusal(reason))).toEqual({ ok: true, receipt: { status: "undelivered", reason } })
    }
  })
})
