import { beforeAll, describe, expect, it } from "vitest"
import { createStripeProvider } from "../../provider.js"
import { LIVE, countingClient, liveWorld, payByCard, relay, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: partial refund", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("refunds part, once per ref, refuses more than what is left, then refunds the rest", async () => {
    const intent = await payByCard(world, 2000)
    const movement = `stripe:${intent.id}`
    const refunds = async () => (await world.stripe.refunds.list({ payment_intent: intent.id, limit: 10 })).data
    const refund = (amount: number, ref: string) => world.provider.refund!(movement, amount, `live-${world.runId}-${ref}`)
    const idOf = (out: Awaited<ReturnType<typeof refund>>) => {
      if (!out.ok || !out.externalRef) throw new Error(`refund failed: ${out.ok ? "no externalRef" : out.error}`)
      return out.externalRef.slice("stripe:".length)
    }

    const first = idOf(await refund(500, "part"))
    expect(idOf(await refund(500, "part"))).toBe(first)
    expect((await refunds()).map(r => [r.id, r.amount])).toEqual([[first, 500]])

    const partial = await relay(world, "refund.created", first)
    expect(partial.fact).toMatchObject({ type: "refund", movement: `stripe:${first}`, paymentMovement: movement, amountMinor: 500 })

    const tooMuch = await refund(1501, "too-much")
    expect(tooMuch).toEqual({ ok: false, error: expect.stringMatching(/^stripe refund: /) })
    const error = tooMuch.ok ? "" : String(tooMuch.error)
    // A boolean, so that a failure never prints the key.
    expect(error.includes(world.secretKey)).toBe(false)
    expect(error).not.toMatch(/(sk|rk)_(test|live)_|whsec_/)
    expect(await refunds()).toHaveLength(1)

    const rest = idOf(await refund(1500, "rest"))
    expect(rest).not.toBe(first)
    expect((await refunds()).map(r => r.amount).sort((a, b) => a - b)).toEqual([500, 1500])
    expect((await relay(world, "refund.created", rest)).fact).toMatchObject({ type: "refund", paymentMovement: movement, amountMinor: 1500 })
    expect(world.unhandled).toEqual([])
  })

  it("refuses a movement that is not a payment intent, without a call", async () => {
    const { client, writes } = countingClient(world.stripe)
    const provider = createStripeProvider(world.config({ client }))
    for (const movement of [`stripe:in_${world.runId}`, `stripe:cs_test_${world.runId}`]) {
      expect(await provider.refund!(movement, 100, `live-${world.runId}-none`)).toEqual({ ok: false, error: expect.stringMatching(/not a payment intent/) })
    }
    expect(writes).toEqual([])
  })
})
