import { beforeAll, describe, expect, it } from "vitest"
import { LIVE, advancePastRenewal, liveWorld, relay, renewalInvoiceId, startClockSubscription, type LiveWorld } from "./harness.js"

// Not covered: whether Stripe's retries end in a cancelled or an `unpaid` subscription is a
// setting of the account, and the retries run over days. This scenario cancels the subscription itself.
describe.skipIf(!LIVE)("live: failed renewal and end", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("a renewal that cannot be charged gives renewal_failed; cancelling gives subscription_ended", async () => {
    const sub = await startClockSubscription(world)
    // This test payment method attaches, then fails when it is charged.
    const failing = await world.stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: sub.customerId })
    await world.stripe.subscriptions.update(sub.subscriptionId, { default_payment_method: failing.id })

    await advancePastRenewal(world, sub.clockId, sub.periodEnd)
    const renewalId = await renewalInvoiceId(world, sub.subscriptionId)
    const owned = { offerId: "plan-month", owner: { orgId: world.orgId } }
    expect((await relay(world, "invoice.payment_failed", renewalId)).fact).toMatchObject({ type: "renewal_failed", movement: `stripe:${renewalId}`, ...owned })

    await world.stripe.subscriptions.cancel(sub.subscriptionId)
    expect((await relay(world, "customer.subscription.deleted", sub.subscriptionId)).fact).toMatchObject({ type: "subscription_ended", movement: `stripe:${sub.subscriptionId}`, reason: "canceled", ...owned })
    expect(world.unhandled).toEqual([])
  })
})
