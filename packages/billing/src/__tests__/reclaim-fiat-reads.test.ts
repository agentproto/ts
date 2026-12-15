import { describe, expect, it } from "vitest"
import { REFERENCE_MANIFEST, InMemoryStorage, ManualClock } from "../testing/index.js"
import { loadBillingManifest } from "../manifest/index.js"
import { applyDispute } from "../reclaim.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const manifest = loadBillingManifest(REFERENCE_MANIFEST, { strategies: [] })

describe("reclaim fiat journal reads", () => {
  it("treats lowercase stored fiat asset as same currency for disputes", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const deps = { manifest, storage, clock }
    await storage.commit("acme", [
      { id: "m1:fiat", accountId: "acme", kind: "mint", asset: "eur", partitionId: "EUR:default", restriction: [], amount: 1000, lotId: "m1:fiat", occurredAt: T0, cause: "m1" } as any,
      { id: "m1:cin", accountId: "acme", kind: "convert_in", asset: manifest.primaryAsset, partitionId: "REF_CREDITS:purchased", restriction: [], amount: 118000, lotId: "m1:cin", occurredAt: T0, cause: "m1" } as any,
    ])
    const out = await applyDispute(deps as any, { type: "dispute", movement: "d1", rail: "fake", paymentMovement: "m1", status: "opened", amountMinor: 500, currency: "EUR", at: T0 + 1 }, { accountId: "acme" })
    expect(out).toMatchObject({ status: "applied" })
    expect(out.held).toBe(59000)
  })

  it("treats aip://49/ prefixed stored fiat asset as same currency for disputes", async () => {
    const clock = new ManualClock(T0)
    const storage = new InMemoryStorage(clock)
    const deps = { manifest, storage, clock }
    await storage.commit("acme", [
      { id: "m2:fiat", accountId: "acme", kind: "mint", asset: "aip://49/eur", partitionId: "EUR:default", restriction: [], amount: 1000, lotId: "m2:fiat", occurredAt: T0, cause: "m2" } as any,
      { id: "m2:cin", accountId: "acme", kind: "convert_in", asset: manifest.primaryAsset, partitionId: "REF_CREDITS:purchased", restriction: [], amount: 118000, lotId: "m2:cin", occurredAt: T0, cause: "m2" } as any,
    ])
    const out = await applyDispute(deps as any, { type: "dispute", movement: "d2", rail: "fake", paymentMovement: "m2", status: "opened", amountMinor: 500, currency: "EUR", at: T0 + 1 }, { accountId: "acme" })
    expect(out).toMatchObject({ status: "applied" })
    expect(out.held).toBe(59000)
  })
})
