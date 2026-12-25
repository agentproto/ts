import { beforeAll, describe, expect, it } from "vitest"
import { LIVE, liveWorld, payByCard, relay, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: dispute", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("a disputed payment gives opened; closing the dispute gives lost", async () => {
    // This test payment method succeeds, then the charge is disputed.
    const intent = await payByCard(world, 2000, "pm_card_createDispute")
    const paymentMovement = `stripe:${intent.id}`

    const opened = await relay(world, "charge.dispute.created", o => o.payment_intent === intent.id)
    const disputeId = String(opened.object.id)
    const common = { type: "dispute", movement: `stripe:${disputeId}`, paymentMovement, amountMinor: 2000, currency: "EUR" }
    expect(opened.fact).toMatchObject({ ...common, status: "opened" })

    await world.stripe.disputes.close(disputeId)
    expect((await relay(world, "charge.dispute.closed", disputeId)).fact).toMatchObject({ ...common, status: "lost" })
    expect(world.unhandled).toEqual([])
  })
})
