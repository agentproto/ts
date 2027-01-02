/**
 * What the page does with its one exchange, and what it never does.
 *
 * Three things must hold: no proof means no button (and the page says where the request can be answered); the session never
 * leaves the closure that holds it — no address, no storage; and every decision names the hash of the act it comes after, so a
 * request that moved under the reader is refused rather than answered blind.
 */

import { describe, expect, it } from "vitest"

import { answersTheShownAct, createDecider, launchProofOf, proofOf, type DecideReply } from "../approvals/ui/decide.js"

const OK_EXCHANGE: DecideReply = {
  status: 200,
  body: { ok: true, token: "session", exp: 1, act: { approvalId: "apr_1", payloadHash: "act-now", record: { id: "apr_1", status: "pending", title: "Send", payloadHash: "act-now" } } },
}

function decider(opts: { initData?: string | undefined; exchange?: DecideReply | undefined; decide?: DecideReply[] } = {}) {
  const exchanges: Array<{ approvalId: string; initData: string }> = []
  const decisions: Array<{ body: { decision: string; viewedPayloadHash: string }; token: string }> = []
  const replies = [...(opts.decide ?? [])]
  const d = createDecider({
    approvalId: "apr_1",
    initData: "initData" in opts ? opts.initData : "proof",
    pageKey: "card-key",
    exchange: async body => {
      exchanges.push(body)
      return opts.exchange ?? OK_EXCHANGE
    },
    decide: async (body, token) => {
      decisions.push({ body, token })
      return replies.shift() ?? { status: 200, body: { ok: true } }
    },
  })
  return { d, exchanges, decisions }
}

describe("the page's decision", () => {
  it("offers nothing outside Telegram, and says where to answer", async () => {
    const { d, exchanges } = decider({ initData: undefined })
    expect(await d.exchange()).toEqual({ kind: "no-proof" })
    expect(await d.decide("approve")).toEqual({ kind: "no-proof" })
    expect(exchanges).toEqual([])
  })

  it("keeps the session to itself, and hands back the request the daemon showed", async () => {
    const { d, exchanges } = decider()
    const out = await d.exchange()

    // The request comes WITH the act: a page opened through the tunnel reads nothing on its own.
    expect(out).toEqual({ kind: "ready", viewedPayloadHash: "act-now", record: { id: "apr_1", status: "pending", title: "Send", payloadHash: "act-now" } })
    expect(JSON.stringify(out)).not.toContain("session")
    expect(exchanges).toEqual([{ approvalId: "apr_1", initData: "proof", pageKey: "card-key" }])
  })

  it("reads, and answers nothing, when the daemon does not open the page's door at all", async () => {
    // 400 is the daemon that has the setting off: there is no door, and no elsewhere to send someone to.
    const { d } = decider({ exchange: { status: 400, body: { ok: false, error: 'body must be `{ "linkToken": string, "initData": string }`.' } } })
    expect(await d.exchange()).toEqual({ kind: "no-proof" })
    // No session was ever held, so an answer is refused as it would be after a reload.
    expect(await d.decide("approve")).toEqual({
      kind: "refused",
      message: "This page no longer holds its session: open it again from the card.",
    })
  })

  it("takes the proof from the address Telegram opens it with, without loading anything from outside", () => {
    // The fragment Telegram really hands an inline button's Mini App: the signed initData, encoded once, beside the launch params.
    const initData = "auth_date=1767225600&query_id=q1&user=%7B%22id%22%3A42%7D&hash=abc123"
    const hash = `#tgWebAppData=${encodeURIComponent(initData)}&tgWebAppPlatform=ios&tgWebAppVersion=7.0`
    expect(launchProofOf(hash)).toBe(initData)
    expect(proofOf(undefined, hash)).toBe(initData)
    // Opened in a browser, or with the parameters cleaned away: no proof, and the page only reads.
    expect(launchProofOf("")).toBeUndefined()
    expect(launchProofOf("#tgWebAppPlatform=ios")).toBeUndefined()
    expect(proofOf(undefined, "")).toBeUndefined()
    // A client that already filled the Mini App object is still read, as a fallback.
    expect(proofOf({ Telegram: { WebApp: { initData: "from-the-object" } } }, "")).toBe("from-the-object")
  })

  it("answers only the act the page is showing", () => {
    // The session names one act; the page displays another. Offering the buttons there would decide what was never shown.
    expect(answersTheShownAct({ kind: "ready", viewedPayloadHash: "act-now", record: undefined }, "act-now")).toBe(true)
    expect(answersTheShownAct({ kind: "ready", viewedPayloadHash: "act-later", record: undefined }, "act-now")).toBe(false)
    expect(answersTheShownAct({ kind: "ready", viewedPayloadHash: "act-now", record: undefined }, undefined)).toBe(false)
    expect(answersTheShownAct({ kind: "refused", message: "no" }, "act-now")).toBe(false)
    expect(answersTheShownAct({ kind: "no-proof" }, "act-now")).toBe(false)
  })

  it("repeats the daemon's one sentence when it refuses, and holds no session", async () => {
    const { d } = decider({
      exchange: { status: 403, body: { error: "page_unavailable", message: "This request cannot be opened here." } },
    })
    expect(await d.exchange()).toEqual({ kind: "refused", message: "This request cannot be opened here." })
    expect(await d.decide("approve")).toEqual({
      kind: "refused",
      message: "This page no longer holds its session: open it again from the card.",
    })
  })

  it("refuses an answer that brings half a session", async () => {
    const { d } = decider({ exchange: { status: 200, body: { ok: true, token: "session" } } })
    expect(await d.exchange()).toMatchObject({ kind: "refused" })
  })

  it("decides with the hash it was given, and with that session only", async () => {
    const { d, decisions } = decider()
    await d.exchange()
    expect(await d.decide("approve")).toMatchObject({ kind: "decided", text: "Approved." })
    expect(decisions).toEqual([{ body: { decision: "approve", viewedPayloadHash: "act-now" }, token: "session" }])
  })

  it("will not decide twice on one session: a used one is spent", async () => {
    const { d, decisions } = decider({
      decide: [
        { status: 200, body: { ok: true } },
        { status: 403, body: { error: "act_not_shown", message: "this decision must name the act the page displayed (viewedPayloadHash)" } },
      ],
    })
    await d.exchange()
    expect(await d.decide("deny")).toMatchObject({ kind: "decided", text: "Refused." })
    expect(await d.decide("deny")).toMatchObject({ kind: "refused" })
    expect(decisions).toHaveLength(1)
  })

  it("drops the session when the request moved, rather than answering blind", async () => {
    const { d } = decider({ decide: [{ status: 403, body: { error: "act_not_shown", message: "name the act the page displayed" } }] })
    await d.exchange()
    expect(await d.decide("approve")).toEqual({ kind: "refused", message: "name the act the page displayed" })
    expect(await d.decide("approve")).toEqual({
      kind: "refused",
      message: "This page no longer holds its session: open it again from the card.",
    })
  })

  it("says nothing was recorded when the daemon cannot be reached", async () => {
    const d = createDecider({
      approvalId: "apr_1",
      initData: "proof",
      pageKey: "0123456789abcdef",
      exchange: async () => OK_EXCHANGE,
      decide: async () => {
        throw new Error("offline")
      },
    })
    await d.exchange()
    expect(await d.decide("approve")).toEqual({ kind: "refused", message: "The daemon could not be reached: nothing was recorded." })
  })
})
