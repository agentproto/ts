import { beforeAll, describe, expect, it } from "vitest"
import { StripeEventError } from "../../provider.js"
import { StripeSignatureError } from "../../signature.js"
import { LIVE, findEvent, liveWorld, payByCard, rebuildEvent, signed, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: signature, on a real event", () => {
  let world: LiveWorld
  let event: Awaited<ReturnType<typeof rebuildEvent>>
  let body: string
  beforeAll(async () => {
    world = liveWorld()
    const intent = await payByCard(world, 700)
    const out = await world.provider.refund!(`stripe:${intent.id}`, 700, `live-${world.runId}-signature`)
    if (!out.ok || !out.externalRef) throw new Error(`refund failed: ${out.ok ? "no externalRef" : out.error}`)
    event = await rebuildEvent(world, await findEvent(world, "refund.created", out.externalRef.slice("stripe:".length)))
    body = JSON.stringify(event)
  })

  const refused = async (request: { body: string; headers: Record<string, string> }, kind: typeof StripeSignatureError | typeof StripeEventError, message: RegExp) => {
    const verify = world.provider.verifyWebhook(request)
    await expect(verify).rejects.toThrow(kind)
    await expect(verify).rejects.toThrow(message)
  }

  it("refuses a tampered body", async () => {
    const tampered = body.replace('"amount":700', '"amount":70000')
    expect(tampered).not.toBe(body)
    await refused({ ...signed(world, body), body: tampered }, StripeSignatureError, /no signature matches/)
  })
  it("refuses a stale timestamp", async () => {
    await refused(signed(world, body, { at: Math.floor(Date.now() / 1000) - 3600 }), StripeSignatureError, /away from now/)
  })
  it("refuses another secret", async () => {
    // Stripe's scheme cannot tell this from a tampered body: the message is the same.
    await refused(signed(world, body, { secret: `whsec_${world.runId}` }), StripeSignatureError, /no signature matches/)
  })
  it("refuses a missing header", async () => {
    await refused({ body, headers: {} }, StripeSignatureError, /no Stripe-Signature header/)
  })
  it("refuses another API version", async () => {
    await refused(signed(world, JSON.stringify({ ...event, api_version: "2025-03-31.basil" })), StripeEventError, /has API version/)
  })
  it("refuses a livemode event in test mode", async () => {
    await refused(signed(world, JSON.stringify({ ...event, livemode: true })), StripeEventError, /of the other mode refused/)
  })
  it("accepts the untouched event", async () => {
    expect(await world.provider.verifyWebhook(signed(world, body))).toMatchObject({ type: "refund", amountMinor: 700 })
  })
})
