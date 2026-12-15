import { describe, expect, it } from "vitest"
import { REFERENCE_MANIFEST, InMemoryBillingState, InMemoryStorage, ManualClock } from "../testing/index.js"
import { loadBillingManifest } from "../manifest/index.js"
import { applyPayment } from "../payment.js"

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
const manifest = loadBillingManifest(REFERENCE_MANIFEST, { strategies: [] })

function world() {
  const clock = new ManualClock(T0)
  const storage = new InMemoryStorage(clock)
  const state = new InMemoryBillingState()
  return { manifest, clock, storage, state }
}

describe("payment fiat journal reads", () => {
  it("treats a stored lowercase fiat mint as the same recorded EUR payment", async () => {
    const deps = world()
    const accountId = "acme"
    await deps.storage.commit(accountId, [
      { id: "m1:fiat", accountId, kind: "mint", asset: "eur", partitionId: "EUR:default", restriction: [], amount: 1000, lotId: "m1:fiat", occurredAt: T0, cause: "m1" } as any,
      { id: "m1:cin", accountId, kind: "convert_in", asset: manifest.primaryAsset, partitionId: "REF_CREDITS:purchased", restriction: [], amount: 1, lotId: "m1:cin", occurredAt: T0, cause: "m1" } as any,
    ])
    await deps.state.putPayment("m1", accountId)
    const out = await applyPayment(deps, { type: "payment", movement: "m1", rail: "fake", offerId: "pack-20", owner: { orgId: "acme" }, amountMinor: 1000, taxMinor: 0, currency: "EUR", paidAt: T0 })
    expect(out).toMatchObject({ status: "replayed", movement: "m1" })
  })

  it("reads aip://49/ prefixed fiat asset from another account as a conflict record", async () => {
    const deps = world()
    await deps.storage.commit("other", [
      { id: "m2:fiat", accountId: "other", kind: "mint", asset: "aip://49/eur", partitionId: "EUR:default", restriction: [], amount: 1000, lotId: "m2:fiat", occurredAt: T0, cause: "m2" } as any,
    ])
    await deps.state.putPayment("m2", "other")
    const out = await applyPayment(deps, { type: "payment", movement: "m2", rail: "fake", offerId: "pack-20", owner: { orgId: "acme" }, amountMinor: 1000, taxMinor: 0, currency: "EUR", paidAt: T0 })
    expect(out).toMatchObject({ status: "conflict", movement: "m2", recorded: { amountMinor: 1000, currency: "EUR" }, received: { amountMinor: 1000, currency: "EUR" }, recordedAccountId: "other", receivedAccountId: "acme" })
  })
})
