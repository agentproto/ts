import { beforeAll, describe, expect, it } from "vitest"
import { priceMatches, readStripeCatalog, toStripeCatalog } from "../../catalog.js"
import { createStripeProvider } from "../../provider.js"
import { LIVE, countingClient, liveWorld, type LiveWorld } from "./harness.js"

describe.skipIf(!LIVE)("live: catalog", () => {
  let world: LiveWorld
  beforeAll(() => {
    world = liveWorld()
  })

  it("a dry run writes nothing, a sync writes the catalog, a second sync changes nothing", async () => {
    const { client, writes } = countingClient(world.stripe)
    const provider = createStripeProvider(world.config({ client }))
    const catalog = toStripeCatalog(world.manifest)
    const offers = catalog.offers.map(o => o.offerId)
    expect(offers.length).toBeGreaterThan(0)
    const state = async () => {
      const { products, prices } = await readStripeCatalog(world.stripe, catalog)
      return { products: [...products.keys()].sort(), prices: [...prices.values()].map(p => p.id).sort() }
    }

    const before = await state()
    const dry = await provider.syncCatalog!(world.manifest, { dryRun: true })
    expect(writes).toEqual([])
    expect(await state()).toEqual(before)
    expect([...dry.created, ...dry.updated, ...dry.unchanged].sort()).toEqual([...offers].sort())

    // The sync does what the dry run announced (on a later run of the suite: nothing).
    const first = await provider.syncCatalog!(world.manifest)
    expect([first.created, first.updated, first.unchanged]).toEqual([dry.created, dry.updated, dry.unchanged])
    const { products, prices } = await readStripeCatalog(world.stripe, catalog)
    for (const offer of catalog.offers) {
      expect(products.get(offer.product.id)?.active, `product of ${offer.offerId}`).toBe(true)
      if (!offer.price) continue
      const price = prices.get(offer.price.lookupKey)
      expect(price && priceMatches(price, offer.price), `price of ${offer.offerId}`).toBe(true)
    }

    writes.length = 0
    const second = await provider.syncCatalog!(world.manifest)
    expect([second.created, second.updated]).toEqual([[], []])
    expect(second.unchanged).toEqual(offers)
    expect(writes).toEqual([])
  })
})
