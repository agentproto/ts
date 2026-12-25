import { beforeAll, describe, expect, it } from "vitest"
import { LIVE, advancePastRenewal, liveWorld, relay, renewalInvoiceId, startClockSubscription, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: subscription and renewal", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("the first invoice and the renewal each give a payment fact of their own", async () => {
    const sub = await startClockSubscription(world)
    const expected = { type: "payment", offerId: "plan-month", owner: { orgId: world.orgId }, amountMinor: 500, currency: "EUR", movement: expect.stringMatching(/^stripe:pi_/) }

    const first = await relay(world, "invoice.paid", sub.firstInvoiceId)
    expect(first.fact).toMatchObject(expected)

    await advancePastRenewal(world, sub.clockId, sub.periodEnd)
    const renewalId = await renewalInvoiceId(world, sub.subscriptionId)
    expect(renewalId).not.toBe(sub.firstInvoiceId)
    const renewal = await relay(world, "invoice.paid", renewalId)
    expect(renewal.fact).toMatchObject(expected)
    expect((renewal.fact as { movement: string }).movement).not.toBe((first.fact as { movement: string }).movement)
    expect(world.unhandled).toEqual([])
  })
})
