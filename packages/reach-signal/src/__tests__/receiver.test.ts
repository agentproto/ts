import { buildSignedReachRequest, runReachConformance, type ReachMessage } from "@agentproto/reach"
import { describe, expect, it } from "vitest"

import { createSignalReachReceiver, renderSignalText } from "../index.js"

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
})
