import { buildSignedReachRequest, runReachConformance, type ReachMessage } from "@agentproto/reach"
import { describe, expect, it } from "vitest"

import { createSignalReachReceiver, renderSignalText, SIGNAL_MAX_BODY_BYTES, SIGNAL_MAX_CHARS, SIGNAL_MAX_DEDUPE_KEYS } from "../index.js"

const secret = `whsec_${Buffer.from("signal-test-secret-key-0123456789").toString("base64")}`
const url = "https://receiver.invalid/reach"

const tell: ReachMessage = {
  summary: "Build finished",
  sections: [{ title: "Detail", text: "all green" }],
  links: [{ label: "Run", url: "https://example.com/run/1" }],
  intent: "tell",
  to: "owner",
  urgency: "normal",
  dedupeKey: "k1",
  source: { kind: "test" },
}

function setup(status = 201) {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const fetchImpl = (async (u: string, init: RequestInit) => {
    calls.push({ url: u, body: JSON.parse(String(init.body)) })
    return new Response("{}", { status })
  }) as unknown as typeof fetch
  const handler = createSignalReachReceiver({
    secret, apiUrl: "http://signal.invalid:8080/", account: "+33600000001", recipient: "+33600000002", fetchImpl,
  })
  return { calls, handler }
}

const receiptOf = async (res: Response) => (await res.json()) as { status: string; reason?: string }

describe("createSignalReachReceiver", () => {
  it("relays a signed tell to /v2/send and answers delivered, then deduped", async () => {
    const { calls, handler } = setup()
    const req = () => buildSignedReachRequest(url, secret, { type: "message", message: tell })
    expect(await receiptOf(await handler(await req()))).toEqual({ status: "delivered" })
    expect(await receiptOf(await handler(await req()))).toEqual({ status: "deduped" })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      url: "http://signal.invalid:8080/v2/send",
      body: { message: renderSignalText(tell), number: "+33600000001", recipients: ["+33600000002"] },
    })
  })

  it("answers an ask undelivered without sending", async () => {
    const { calls, handler } = setup()
    const ask = { ...tell, intent: "ask" as const, ask: { ref: "a", options: ["approve"] } }
    const res = await handler(await buildSignedReachRequest(url, secret, { type: "message", message: ask }))
    expect(await receiptOf(res)).toEqual({ status: "undelivered", reason: "signal-tell-only" })
    expect(calls).toHaveLength(0)
  })

  it("refuses a wrong signature and a stale timestamp, sending nothing", async () => {
    const { calls, handler } = setup()
    const other = `whsec_${Buffer.from("another-secret-key-0123456789abcd").toString("base64")}`
    const bad = await handler(await buildSignedReachRequest(url, other, { type: "message", message: tell }))
    expect(bad.status).toBe(401)
    const old = await handler(
      await buildSignedReachRequest(url, secret, { type: "message", message: tell }, { timestamp: 1000 }),
    )
    expect(old.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("answers failed, never delivered, when signal-cli refuses", async () => {
    const { handler } = setup(500)
    const res = await handler(await buildSignedReachRequest(url, secret, { type: "message", message: tell }))
    expect(await receiptOf(res)).toEqual({ status: "failed", reason: "signal-http-500" })
  })

  it("passes the REACH conformance check for a tell", async () => {
    const { handler } = setup()
    const result = await runReachConformance(handler, {
      secret,
      message: { ...tell, dedupeKey: "conf" },
    })
    expect(result.ok).toBe(true)
  })

  it("sends once for two concurrent requests with the same dedupeKey", async () => {
    const { calls, handler } = setup()
    const a = await buildSignedReachRequest(url, secret, { type: "message", message: tell })
    const b = await buildSignedReachRequest(url, secret, { type: "message", message: tell })
    const out = (await Promise.all([handler(a), handler(b)])).map(r => r.status)
    expect(out).toEqual([200, 200])
    expect(calls).toHaveLength(1)
  })

  it("lets a failed send be retried with the same dedupeKey", async () => {
    let status = 500
    const calls: unknown[] = []
    const handler = createSignalReachReceiver({
      secret, apiUrl: "http://s.invalid", account: "+1", recipient: "+2",
      fetchImpl: (async () => { calls.push(1); return new Response("{}", { status }) }) as unknown as typeof fetch,
    })
    const req = () => buildSignedReachRequest(url, secret, { type: "message", message: tell })
    expect(await receiptOf(await handler(await req()))).toMatchObject({ status: "failed" })
    status = 201
    expect(await receiptOf(await handler(await req()))).toEqual({ status: "delivered" })
    expect(calls).toHaveLength(2)
  })

  it("evicts the oldest dedupeKey beyond the bound", async () => {
    const { calls, handler } = setup()
    const send = async (key: string) =>
      receiptOf(await handler(await buildSignedReachRequest(url, secret, { type: "message", message: { ...tell, dedupeKey: key } })))
    for (let i = 0; i <= SIGNAL_MAX_DEDUPE_KEYS; i++) await send(`k${i}`)
    expect(await send("k0")).toEqual({ status: "delivered" })
    expect(calls).toHaveLength(SIGNAL_MAX_DEDUPE_KEYS + 2)
  })

  it("refuses an oversized body before reading or authenticating it", async () => {
    const { calls, handler } = setup()
    const big = "x".repeat(SIGNAL_MAX_BODY_BYTES + 1)
    const declared = await handler(new Request(url, { method: "POST", body: big }))
    expect(declared.status).toBe(413)
    const streamed = new Request(url, {
      method: "POST",
      body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close() } }),
      duplex: "half",
    } as RequestInit)
    expect((await handler(streamed)).status).toBe(413)
    expect(calls).toHaveLength(0)
  })

  it("rejects an invalid secret once, at construction", () => {
    const make = (s: string) => () =>
      createSignalReachReceiver({ secret: s, apiUrl: "http://s.invalid", account: "+1", recipient: "+2" })
    expect(make("nope")).toThrow(/whsec_/)
    expect(make("whsec_")).toThrow(/whsec_/)
  })

  it("truncates by code point without splitting a surrogate pair", () => {
    const text = renderSignalText({ ...tell, summary: "😀".repeat(SIGNAL_MAX_CHARS + 10), sections: [], links: [] })
    expect(Array.from(text)).toHaveLength(SIGNAL_MAX_CHARS)
    expect(text.endsWith("…")).toBe(true)
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
  })
})
