import { beforeAll, describe, expect, it } from "vitest"
import { refId } from "../../client.js"
import { BUYER, LIVE, completeCheckout, liveWorld, relay, startCheckout, type LiveWorld } from "./harness.js"

// Stripe's test IBAN whose debit stays processing for a few minutes before it succeeds: long enough
// to read the completed session while it is still unpaid. The account must offer SEPA Direct Debit.
const DELAYED_IBAN = "AT321904300235473204"

describe.skipIf(!LIVE)("live: delayed payment", () => {
  let world: LiveWorld
  beforeAll(async () => {
    world = liveWorld()
    await world.provider.syncCatalog!(world.manifest)
  })

  it("an unpaid completed session gives no fact; async_payment_succeeded gives the payment", async () => {
    const { sessionId } = await startCheckout(world, "pack-20")
    const debit = await world.stripe.paymentMethods.create({ type: "sepa_debit", sepa_debit: { iban: DELAYED_IBAN }, billing_details: BUYER })
    await completeCheckout(world, sessionId, debit.id, 2000)

    const unpaid = await relay(world, "checkout.session.completed", sessionId)
    // The null fact counts only for a session of ours that is still unpaid.
    expect(unpaid.object).toMatchObject({ mode: "payment", payment_status: "unpaid", metadata: { agentproto_offer: "pack-20" } })
    expect(unpaid.fact).toBeNull()

    const paid = await relay(world, "checkout.session.async_payment_succeeded", sessionId, 10 * 60_000)
    expect(paid.fact).toMatchObject({ type: "payment", movement: `stripe:${refId(paid.object.payment_intent)}`, offerId: "pack-20", owner: { orgId: world.orgId }, amountMinor: 2000, currency: "EUR" })
    expect(world.unhandled).toEqual([])
  })
})
