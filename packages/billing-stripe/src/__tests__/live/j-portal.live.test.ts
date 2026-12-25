import { beforeAll, describe, expect, it } from "vitest"
import { LIVE, SHOP_ORIGIN, liveWorld, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: billing portal", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("createPortalSession for a real customer gives a billing.stripe.com URL", async () => {
    // The account needs a portal configuration: one is made only when there is none.
    if ((await world.stripe.billingPortal.configurations.list({ limit: 1 })).data.length === 0) {
      await world.stripe.billingPortal.configurations.create({ features: { invoice_history: { enabled: true } } })
    }
    const customer = await world.stripe.customers.create({ email: `buyer+${world.runId}@example.com` })
    const session = await world.provider.createPortalSession!({ owner: { orgId: world.orgId }, accountId: world.orgId, returnUrl: `${SHOP_ORIGIN}/account`, payer: { ref: customer.id } }).catch((e: unknown) => {
      throw new Error(`${(e as Error).message} (if it says there is no default configuration, save the test-mode customer portal settings once in the Dashboard)`)
    })
    // An account with a custom portal domain would give that domain instead.
    expect(new URL(session.url).hostname).toBe("billing.stripe.com")
  })
})
