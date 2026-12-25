import { beforeAll, describe, expect, it } from "vitest"
import { createStripeProvider } from "../../provider.js"
import { LIVE, liveWorld, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: account and mode", () => {
  let world: LiveWorld
  let accountId: string
  beforeAll(async () => {
    world = liveWorld()
    accountId = (await world.stripe.accounts.retrieveCurrent()).id
    expect(accountId).toMatch(/^acct_/)
  })

  it("check() is ok with the account's own id", async () => {
    const provider = createStripeProvider(world.config({ expectAccount: { test: accountId } }))
    expect(await provider.check!()).toEqual({ ok: true })
  })

  it("check() refuses another expected account", async () => {
    const provider = createStripeProvider(world.config({ expectAccount: { test: `acct_${world.runId}` } }))
    expect(await provider.check!()).toEqual({ ok: false, reason: expect.stringMatching(/belongs to account/) })
  })

  it("check() refuses a test key in live mode", async () => {
    const provider = createStripeProvider(world.config({ mode: "live" }))
    expect(await provider.check!()).toEqual({ ok: false, reason: expect.stringMatching(/live mode but its key is a test key/) })
  })
})
