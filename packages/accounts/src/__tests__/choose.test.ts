import { describe, expect, it } from "vitest"
import {
  AllAccountsRestingError,
  ManualClock,
  MemoryHealthStore,
  MemoryPinStore,
  NoEligibleAccountError,
  chooseAccount,
  createHealthEngine,
  decideSwitch,
  rankAccounts,
  rendezvousScore,
} from "../index.js"

const T0 = Date.parse("2026-12-12T10:00:00Z")
const ACCOUNTS = ["a", "b", "c", "d"]
const CONVERSATIONS = Array.from({ length: 10_000 }, (_, i) => `conv-${i}`)

function rig() {
  const clock = new ManualClock(T0)
  const health = createHealthEngine({ store: new MemoryHealthStore(), clock })
  const pins = new MemoryPinStore(clock)
  const choose = (conversationId: string | undefined, over: object = {}) =>
    chooseAccount(
      { accounts: ACCOUNTS, health, pins, pinTtlMs: 3_600_000, scope: "p|m", conversationId, ...over },
      clock
    )
  return { clock, health, pins, choose }
}

describe("rendez-vous score", () => {
  it("is stable, and depends on both the conversation and the account", () => {
    expect(rendezvousScore("c1", "a")).toBe(rendezvousScore("c1", "a"))
    expect(rendezvousScore("c1", "a")).not.toBe(rendezvousScore("c1", "b"))
    expect(rankAccounts("c1", ACCOUNTS)).toEqual(rankAccounts("c1", [...ACCOUNTS].reverse()))
  })

  it("spreads 10 000 conversations roughly evenly over four accounts", () => {
    const counts: Record<string, number> = { a: 0, b: 0, c: 0, d: 0 }
    for (const c of CONVERSATIONS) counts[rankAccounts(c, ACCOUNTS)[0]!]!++
    for (const n of Object.values(counts)) {
      expect(n).toBeGreaterThan(2200)
      expect(n).toBeLessThan(2800)
    }
  })
})

describe("account falls, account returns", () => {
  it("a fall moves only the conversations of that account; its return moves nothing already pinned", async () => {
    const { health, choose } = rig()
    const before = new Map<string, string>()
    for (const c of CONVERSATIONS) before.set(c, (await choose(c)).account)

    await health.mark("b", { reason: "limit", until: T0 + 3_600_000, untilBasis: "observed" })
    const during = new Map<string, string>()
    let moved = 0
    let movedFromOthers = 0
    for (const c of CONVERSATIONS) {
      const r = await choose(c)
      during.set(c, r.account)
      if (r.account !== before.get(c)) {
        moved++
        if (before.get(c) !== "b") movedFromOthers++
        expect(r.pin).toBe("moved")
      } else expect(r.pin).toBe("hit")
    }
    expect(movedFromOthers).toBe(0)
    expect(moved).toBe([...before.values()].filter(a => a === "b").length)

    // b is back: the pins keep every conversation where it is now
    await health.clear("b")
    let changed = 0
    for (const c of CONVERSATIONS) if ((await choose(c)).account !== during.get(c)) changed++
    expect(changed).toBe(0)
  })

  it("without pins, a returning account takes back exactly its own conversations", async () => {
    const { health, pins, choose } = rig()
    const first = new Map<string, string>()
    for (const c of CONVERSATIONS.slice(0, 2000)) first.set(c, (await choose(c)).account)
    await health.mark("b", { reason: "x", until: T0 + 3_600_000, untilBasis: "observed" })
    await health.clear("b")
    for (const c of CONVERSATIONS.slice(0, 2000)) await pins.delete(`p|m\u0000${c}`)
    for (const c of CONVERSATIONS.slice(0, 2000)) expect((await choose(c)).account).toBe(first.get(c))
  })
})

describe("calls without a conversation", () => {
  it("are not pinned and go to the least loaded healthy account", async () => {
    const { health, pins, choose } = rig()
    const load = (a: string) => ({ a: 5, b: 1, c: 3, d: 2 })[a] ?? 0
    const r = await choose(undefined, { load })
    expect(r).toMatchObject({ account: "b", pin: "none" })
    await health.mark("b", { reason: "x" })
    expect((await choose(undefined, { load })).account).toBe("d")
    expect(await pins.get("p|m\u0000undefined")).toBeUndefined()
  })

  it("spread evenly when nothing is loaded and ties break by id", async () => {
    const { choose } = rig()
    expect((await choose(undefined)).account).toBe("a")
  })
})

describe("two instances", () => {
  it("on the same stores make the same choice", async () => {
    const clock = new ManualClock(T0)
    const health = createHealthEngine({ store: new MemoryHealthStore(), clock })
    const pins = new MemoryPinStore(clock)
    const make = () => (c: string) =>
      chooseAccount({ accounts: ACCOUNTS, health, pins, pinTtlMs: 1000, scope: "s", conversationId: c }, clock)
    const one = make()
    const two = make()
    await health.mark("a", { reason: "x" })
    for (const c of CONVERSATIONS.slice(0, 500)) expect((await one(c)).account).toBe((await two(c)).account)
  })

  it("on separate stores diverge as soon as an account rests (the limit that needs shared state)", async () => {
    const clock = new ManualClock(T0)
    const mk = () => {
      const health = createHealthEngine({ store: new MemoryHealthStore(), clock })
      const pins = new MemoryPinStore(clock)
      return {
        health,
        choose: (c: string) =>
          chooseAccount({ accounts: ACCOUNTS, health, pins, pinTtlMs: 1000, scope: "s", conversationId: c }, clock),
      }
    }
    const one = mk()
    const two = mk()
    const sample = CONVERSATIONS.slice(0, 500)
    for (const c of sample) {
      await one.choose(c)
      await two.choose(c)
    }
    await one.health.mark("a", { reason: "x", until: T0 + 3_600_000, untilBasis: "observed" })
    let diverged = 0
    for (const c of sample) if ((await one.choose(c)).account !== (await two.choose(c)).account) diverged++
    expect(diverged).toBeGreaterThan(0)
  })
})

describe("refusals and rest", () => {
  it("hard refusals apply to the full list before any choice", async () => {
    const { choose } = rig()
    const r = await choose("c1", { refuse: (a: string) => (a === rankAccounts("c1", ACCOUNTS)[0] ? "model not allowed" : undefined) })
    expect(r.account).toBe(rankAccounts("c1", ACCOUNTS)[1])
    const err = await choose("c1", { refuse: () => "disabled" }).catch(e => e)
    expect(err).toBeInstanceOf(NoEligibleAccountError)
  })

  it("every account resting is an explicit error with the nearest return", async () => {
    const { health, choose } = rig()
    for (const [i, a] of ACCOUNTS.entries())
      await health.mark(a, { reason: "x", until: T0 + (i + 1) * 60_000, untilBasis: "observed" })
    const err = (await choose("c1").catch(e => e)) as AllAccountsRestingError
    expect(err).toBeInstanceOf(AllAccountsRestingError)
    expect(err.code).toBe("all_accounts_resting")
    expect(err.retryAfterSeconds).toBe(60)
  })

  it("a pin expires with its time to live", async () => {
    const { clock, choose } = rig()
    expect((await choose("c1")).pin).toBe("new")
    expect((await choose("c1")).pin).toBe("hit")
    clock.advance(3_600_001)
    expect((await choose("c1")).pin).toBe("new")
  })
})

describe("switch budget", () => {
  const base = { prefixTokens: 50_000, alreadySwitched: false }
  it("waits when the wait is short and the prefix is big", () => {
    expect(decideSwitch({ ...base, retryAfterSeconds: 5 })).toEqual({ action: "wait", seconds: 5 })
  })
  it("switches when the wait is long, unknown, or the prefix small", () => {
    expect(decideSwitch({ ...base, retryAfterSeconds: 60 })).toMatchObject({ action: "switch", reason: "rate_limited", prefixTokensRepaid: 50_000 })
    expect(decideSwitch({ ...base })).toMatchObject({ action: "switch" })
    expect(decideSwitch({ prefixTokens: 500, alreadySwitched: false, retryAfterSeconds: 2 })).toMatchObject({ action: "switch" })
  })
  it("at most one switch per request, except on a hard error", () => {
    expect(decideSwitch({ ...base, alreadySwitched: true, retryAfterSeconds: 60 })).toEqual({ action: "fail" })
    expect(decideSwitch({ ...base, alreadySwitched: true, hardError: true })).toMatchObject({ action: "switch", reason: "hard_error" })
  })
  it("thresholds are route settings", () => {
    expect(decideSwitch({ ...base, retryAfterSeconds: 20, maxWaitSeconds: 30 })).toMatchObject({ action: "wait" })
    expect(decideSwitch({ prefixTokens: 900, alreadySwitched: false, retryAfterSeconds: 2, minPrefixTokens: 500 })).toMatchObject({ action: "wait" })
  })
})
