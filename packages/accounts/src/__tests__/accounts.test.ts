import { describe, expect, it } from "vitest"
import {
  AccountSlotError,
  AccountSlotExhaustedError,
  ManualClock,
  MemoryHealthStore,
  MemoryPinStore,
  MemoryProfileSource,
  MemorySlotSource,
  accountAllows,
  accountProblems,
  backoffMsForStrikes,
  createHealthEngine,
  isAccountClosed,
  isPerAddressCapMessage,
  memoryAllowlist,
  normalizeAccountFields,
  parseExhaustionUntil,
  reconcileHealthFromQuota,
  resolveSlot,
} from "../index.js"

const T0 = Date.parse("2026-11-15T10:00:00Z")
const H = 3_600_000

function rig(slots: Record<string, string | string[]>, profiles: Record<string, object>) {
  const clock = new ManualClock(T0)
  const health = createHealthEngine({ store: new MemoryHealthStore(), clock })
  const deps = {
    slots: new MemorySlotSource(slots),
    profiles: new MemoryProfileSource(profiles),
    allowlist: memoryAllowlist,
    health,
  }
  return { clock, health, deps }
}

describe("health engine over memory ports", () => {
  it("closes an account until the provider's time, then probes, then clears", async () => {
    const { clock, health } = rig({}, {})
    const until = T0 + 3 * H
    const v = await health.mark("a", { reason: "limit", until, untilBasis: "observed" })
    expect(v).toMatchObject({ state: "exhausted", strikes: 1, untilBasis: "observed" })
    expect(isAccountClosed(await health.get("a"))).toBe(true)
    clock.advance(4 * H)
    expect((await health.get("a"))?.state).toBe("probing")
    expect(isAccountClosed(await health.get("a"))).toBe(false)
    expect(await health.clear("a")).toBe(true)
    expect(await health.clear("a")).toBe(false)
    expect(await health.get("a")).toBeUndefined()
  })

  it("backs off by strikes, and a failure while closed keeps the strike count", async () => {
    const { clock, health } = rig({}, {})
    const first = await health.mark("a", { reason: "x" })
    expect(first.strikes).toBe(1)
    expect(Date.parse(first.until) - T0).toBe(backoffMsForStrikes(1))
    const again = await health.mark("a", { reason: "x" })
    expect(again.strikes).toBe(1)
    clock.advance(backoffMsForStrikes(1) + 1)
    const trial = await health.mark("a", { reason: "x" })
    expect(trial.strikes).toBe(2)
    expect(backoffMsForStrikes(99)).toBe(24 * H)
  })

  it("clamps an absurd provider time and never shortens a closed account", async () => {
    const { health } = rig({}, {})
    const far = await health.mark("a", { reason: "x", until: T0 + 400 * 24 * H, untilBasis: "observed" })
    expect(Date.parse(far.until) - T0).toBe(45 * 24 * H)
    const short = await health.mark("a", { reason: "x", until: T0 + H, untilBasis: "observed" })
    expect(short.until).toBe(far.until)
  })

  it("serialises concurrent writes: no entry is lost", async () => {
    const { health } = rig({}, {})
    await Promise.all(["a", "b", "c", "d"].map(id => health.mark(id, { reason: "x" })))
    expect((await health.list()).map(v => v.profileRef).sort()).toEqual(["a", "b", "c", "d"])
  })

  it("a quota reader at 0% closes it, headroom clears it", async () => {
    const { health } = rig({}, {})
    const reset = new Date(T0 + 5 * H).toISOString()
    await reconcileHealthFromQuota(health, "a", [{ remainingPct: 0, resetsAt: reset }], T0)
    expect((await health.get("a"))?.untilBasis).toBe("provider")
    await reconcileHealthFromQuota(health, "a", [{ remainingPct: 40 }], T0)
    expect(await health.get("a")).toBeUndefined()
  })
})

describe("exhaustion messages", () => {
  it("reads relative, retry-after and clock forms", () => {
    expect(parseExhaustionUntil("usage limit reached (weekly, resets in 1d 9h)", T0)).toBe(T0 + 33 * H)
    expect(parseExhaustionUntil("Retry-After: 12", T0)).toBe(T0 + 12_000)
    expect(parseExhaustionUntil("try again in 2 minutes", T0)).toBe(T0 + 120_000)
    expect(parseExhaustionUntil("nothing useful", T0)).toBeUndefined()
    expect(parseExhaustionUntil(undefined, T0)).toBeUndefined()
  })
  it("flags a per-address cap, which is not a wallet", () => {
    expect(isPerAddressCapMessage("Free usage limit reached")).toBe(true)
    expect(isPerAddressCapMessage("usage limit reached")).toBe(false)
  })
})

describe("slot resolution over memory ports", () => {
  it("passes a plain id through", async () => {
    const { deps } = rig({}, {})
    expect(await resolveSlot("my-profile", deps)).toEqual({ profileRef: "my-profile" })
  })

  it("picks the first eligible account and skips an exhausted one", async () => {
    const { deps, health } = rig({ pool: ["a", "b", "c"] }, { a: {}, b: {}, c: {} })
    expect(await resolveSlot("slot:pool", deps)).toEqual({ profileRef: "a", slot: "pool" })
    await health.mark("a", { reason: "x" })
    expect((await resolveSlot("slot:pool", deps)).profileRef).toBe("b")
  })

  it("skips an account that refuses the model", async () => {
    const { deps } = rig({ pool: ["a", "b"] }, { a: { models: ["m1"] }, b: {} })
    expect((await resolveSlot("slot:pool", { ...deps, model: "m2" })).profileRef).toBe("b")
    expect((await resolveSlot("slot:pool", { ...deps, model: "m1" })).profileRef).toBe("a")
  })

  it("says when every account is spent, with the nearest return, and never hands one out", async () => {
    const { deps, health } = rig({ pool: ["a", "b"] }, { a: {}, b: {} })
    await health.mark("a", { reason: "x", until: T0 + 5 * H, untilBasis: "observed" })
    await health.mark("b", { reason: "x", until: T0 + 2 * H, untilBasis: "observed" })
    const err = await resolveSlot("slot:pool", deps).catch(e => e)
    expect(err).toBeInstanceOf(AccountSlotExhaustedError)
    expect((err as AccountSlotExhaustedError).retryAfter).toBe(new Date(T0 + 2 * H).toISOString())
  })

  it("explicit errors: unknown, invalid, slot-in-slot, missing, disabled", async () => {
    const { deps } = rig({ one: "gone", off: "d", nested: ["slot:x"] }, { d: { disabled: true } })
    const code = async (ref: string) => ((await resolveSlot(ref, deps).catch(e => e)) as AccountSlotError).code
    expect(await code("slot:nope")).toBe("account_slot_unknown")
    expect(await code("slot:bad.name")).toBe("account_slot_invalid")
    expect(await code("slot:nested")).toBe("account_slot_invalid")
    expect(await code("slot:one")).toBe("account_slot_profile_missing")
    expect(await code("slot:off")).toBe("account_slot_profile_disabled")
  })

  it("a single account that refuses the model is handed back for its own precise error", async () => {
    const { deps } = rig({ one: "a" }, { a: { models: ["m1"] } })
    expect((await resolveSlot("slot:one", { ...deps, model: "other" })).profileRef).toBe("a")
  })

  it("no eligible account for the model in a multi-account slot is an ineligible error", async () => {
    const { deps } = rig({ pool: ["a", "b"] }, { a: { models: ["m1"] }, b: { models: ["m1"] } })
    const err = (await resolveSlot("slot:pool", { ...deps, model: "m2" }).catch(e => e)) as AccountSlotError
    expect(err.code).toBe("account_slot_profile_ineligible")
  })
})

describe("pin store", () => {
  it("keeps a pin until its ttl, then forgets it", async () => {
    const clock = new ManualClock(T0)
    const pins = new MemoryPinStore(clock)
    await pins.set("conv", "a", 1000)
    expect(await pins.get("conv")).toBe("a")
    clock.advance(1001)
    expect(await pins.get("conv")).toBeUndefined()
    await pins.set("conv", "b", 1000)
    await pins.delete("conv")
    expect(await pins.get("conv")).toBeUndefined()
  })
})

describe("account fields", () => {
  it("defaults leave an existing profile unchanged in meaning", () => {
    expect(normalizeAccountFields()).toEqual({
      costBasis: "per_token",
      plane: "central",
      uses: ["product", "batch"],
    })
    expect(normalizeAccountFields({ costBasis: "subscription" })).toEqual({
      costBasis: "subscription",
      plane: "local",
      uses: ["code_agent"],
    })
  })

  it("refuses a central subscription and a plane mismatch", () => {
    expect(accountProblems({ costBasis: "subscription", plane: "central" }, "central")).toContain(
      "a subscription account is local only"
    )
    expect(accountProblems({ costBasis: "per_token" }, "local")).toHaveLength(1)
    expect(accountProblems({ costBasis: "per_token" }, "central")).toEqual([])
  })

  it("allows a use only when listed and the plane matches", () => {
    expect(accountAllows({ uses: ["batch"] }, "batch", "central")).toBe(true)
    expect(accountAllows({ uses: ["batch"] }, "product", "central")).toBe(false)
    expect(accountAllows({ costBasis: "subscription" }, "code_agent", "central")).toBe(false)
    expect(accountAllows({ costBasis: "subscription" }, "code_agent", "local")).toBe(true)
  })
})
