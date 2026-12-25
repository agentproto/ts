import { beforeAll, describe, expect, it } from "vitest"
import { refId } from "../../client.js"
import { BUYER, LIVE, completeCheckout, liveWorld, relay, startCheckout, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: paid checkout", () => {
  let world: LiveWorld
  beforeAll(async () => {
    world = liveWorld()
    await world.provider.syncCatalog!(world.manifest)
  })

  it("createCheckout redirects to Stripe; once paid, checkout.session.completed gives the payment fact", async () => {
    const { url, sessionId } = await startCheckout(world, "pack-20")
    // An account with a custom checkout domain would give that domain instead.
    expect(new URL(url).hostname).toBe("checkout.stripe.com")

    const card = await world.stripe.paymentMethods.create({ type: "card", card: { token: "tok_visa" }, billing_details: BUYER })
    await completeCheckout(world, sessionId, card.id, 2000)

    const { fact, object } = await relay(world, "checkout.session.completed", sessionId)
    expect(object.payment_status).toBe("paid")
    const intent = refId(object.payment_intent)
    expect(intent).toMatch(/^pi_/)
    expect(fact).toMatchObject({ type: "payment", movement: `stripe:${intent}`, offerId: "pack-20", owner: { orgId: world.orgId }, amountMinor: 2000, currency: "EUR" })
    expect(world.unhandled).toEqual([])
  })
})
