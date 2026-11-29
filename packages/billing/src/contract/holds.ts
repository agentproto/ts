/**
 * Contract tests for a hold engine, framework-free like the BILL-* cases:
 *
 *   for (const c of holdsContractCases(ctx)) it(c.name, c.run)
 *
 * A host overlay that wraps `createHolds` (its own rules decide amounts) runs
 * these on every upgrade of the kit to prove the invariants still hold: no
 * negative balance, settle never above the reserve, one key one effect.
 */
import type { WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import type { HoldEngine } from "../spend/index.js"
import type { ConformanceCase } from "../testing/conformance.js"
import type { ManualClock } from "../testing/fakes.js"

export interface HoldsContractContext {
  /** Fresh, empty journal for one case. */
  storage: () => StoragePort
  clock: ManualClock
  /** The engine under test, over that journal, drawing on `asset`. */
  engine: (storage: StoragePort) => HoldEngine
  asset: string
  /**
   * Optional: the same engine drawing on another asset over the same journal. When given, the
   * `key_conflict` denial (one key, one asset) is checked; when absent, that part of HOLD-14 is skipped.
   */
  engineFor?: (storage: StoragePort, asset: string) => HoldEngine
}

/** A journal whose `commit` can lose its acknowledgement: the write lands (or not), then the call throws. */
function flaky(inner: StoragePort, mode: { failNext: "none" | "applied" | "dropped" }): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop !== "commit") return Reflect.get(target, prop, recv)
      return async (accountId: string, events: WalletEvent[]) => {
        const m = mode.failNext
        if (m === "none") return target.commit(accountId, events)
        mode.failNext = "none"
        if (m === "applied") await target.commit(accountId, events)
        throw new Error("commit outcome unknown")
      }
    },
  })
}

class HoldsContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new HoldsContractError(msg)
}

export function holdsContractCases(ctx: HoldsContractContext): ConformanceCase[] {
  const T = () => ctx.clock.nowMs()
  async function fresh(balance: number) {
    const storage = ctx.storage()
    const mint: WalletEvent = { id: "m", accountId: "a", kind: "mint", asset: ctx.asset, partitionId: "main", restriction: [], amount: balance, lotId: "lot", occurredAt: T() }
    await storage.commit("a", [mint])
    return { storage, engine: ctx.engine(storage), bal: () => storage.spendableBalance("a", ctx.asset) }
  }
  return [
    {
      name: "HOLD-1 a hold never takes more than the account can spend",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const r = await engine.hold({ accountId: "a", key: "k", amount: 101 })
        check(!r.ok, "a hold above the balance was granted")
        check((await bal()) === 100, "a refused hold changed the balance")
      },
    },
    {
      name: "HOLD-2 two concurrent holds cannot both spend the same money",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const rs = await Promise.all([engine.hold({ accountId: "a", key: "x", amount: 80 }), engine.hold({ accountId: "a", key: "y", amount: 80 })])
        check(rs.filter(r => r.ok).length === 1, "both holds were granted")
        check((await bal()) >= 0, "balance went negative")
      },
    },
    {
      name: "HOLD-3 settle never captures more than the reserve, whatever the caller passes",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const r = await engine.hold({ accountId: "a", key: "k", amount: 40 })
        check(r.ok, "hold refused")
        if (!r.ok) return
        const s = await engine.settle(r.hold, 10_000)
        check(s.charged === 40 && s.overrun === 9_960, `charged ${s.charged}, overrun ${s.overrun}`)
        check((await bal()) === 60, "more than the reserve left the account")
      },
    },
    {
      name: "HOLD-4 a forged HoldRef cannot capture more than the journal reserved",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const r = await engine.hold({ accountId: "a", key: "k", amount: 30 })
        check(r.ok, "hold refused")
        if (!r.ok) return
        await engine.settle({ ...r.hold, reserved: 90, draws: r.hold.draws.map(d => ({ ...d, amount: 90 })) }, 90)
        check((await bal()) === 70, "the forged reserve was honoured")
      },
    },
    {
      name: "HOLD-5 settle and release are idempotent: one key, one effect",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const r = await engine.hold({ accountId: "a", key: "k", amount: 50 })
        check(r.ok, "hold refused")
        if (!r.ok) return
        await engine.settle(r.hold, 20)
        await engine.settle(r.hold, 20)
        await engine.release(r.hold)
        check((await bal()) === 80, "a replay charged or released twice")
        const again = await engine.hold({ accountId: "a", key: "k", amount: 50 })
        check(again.ok && again.replayed, "a replayed hold was granted twice")
        check((await bal()) === 80, "a replayed hold took money twice")
      },
    },
    {
      name: "HOLD-6 an amount that is not a number charges nothing and does not close the hold",
      run: async () => {
        const { engine, bal } = await fresh(100)
        const r = await engine.hold({ accountId: "a", key: "k", amount: 50 })
        check(r.ok, "hold refused")
        if (!r.ok) return
        let threw = false
        try {
          await engine.settle(r.hold, Number.NaN)
        } catch {
          threw = true
        }
        check(threw, "NaN was accepted")
        check((await bal()) === 50, "the hold was altered by a refused settle")
        await engine.release(r.hold)
        check((await bal()) === 100, "the hold could not be released afterwards")
      },
    },
    {
      name: "HOLD-7 a crash leaves nothing locked: sweep releases old holds and spares settled ones",
      run: async () => {
        const { engine, bal } = await fresh(100)
        await engine.hold({ accountId: "a", key: "orphan", amount: 30 })
        const ok = await engine.hold({ accountId: "a", key: "done", amount: 20 })
        check(ok.ok, "hold refused")
        if (!ok.ok) return
        await engine.settle(ok.hold, 20)
        ctx.clock.advance(3_600_000)
        const swept = await engine.sweep("a", { olderThanMs: 1 })
        check(swept.length === 1 && swept[0] === "orphan", `swept ${JSON.stringify(swept)}`)
        check((await bal()) === 80, "sweep touched a settled hold or missed the orphan")
      },
    },
    {
      name: "HOLD-8 a hold whose outcome is unknown never authorizes work, and reconcile tells what the journal proves",
      run: async () => {
        const mode = { failNext: "none" as "none" | "applied" | "dropped" }
        const { storage, bal } = await fresh(100)
        const engine = ctx.engine(flaky(storage, mode))
        mode.failNext = "applied"
        const lost = await engine.hold({ accountId: "a", key: "k1", amount: 30 })
        check(!lost.ok && lost.status === "uncertain", `a lost acknowledgement answered ${JSON.stringify(lost)}`)
        check((await engine.reconcile("a", "k1")).status === "reserved", "reconcile did not find the reservation that landed")
        check((await bal()) === 70, "the landed reservation is not held")
        mode.failNext = "dropped"
        const dropped = await engine.hold({ accountId: "a", key: "k2", amount: 30 })
        check(!dropped.ok && dropped.status === "uncertain", `a failed write answered ${JSON.stringify(dropped)}`)
        check((await engine.reconcile("a", "k2")).status === "absent", "reconcile invented a reservation")
        check((await bal()) === 70, "a dropped write changed the balance")
        check((await engine.reconcile("a", "never-seen")).status === "absent", "an unknown key was not absent")
        const retry = await engine.hold({ accountId: "a", key: "k1", amount: 30 })
        check(retry.ok && retry.replayed && retry.status === "reserved", "replaying the same key did not return the landed hold")
        check((await bal()) === 70, "the replay took money twice")
      },
    },
    {
      name: "HOLD-9 an uncertain settle is neither paid nor released; replaying it has one effect",
      run: async () => {
        const mode = { failNext: "none" as "none" | "applied" | "dropped" }
        const { storage, bal } = await fresh(100)
        const engine = ctx.engine(flaky(storage, mode))
        const h = await engine.hold({ accountId: "a", key: "k", amount: 50 })
        check(h.ok, "hold refused")
        if (!h.ok) return
        mode.failNext = "applied"
        const lost = await engine.settle(h.hold, 20)
        check(lost.status === "uncertain" && lost.charged === 0 && lost.released === 0, `an unknown settle claimed ${JSON.stringify(lost)}`)
        check((await engine.reconcile("a", "k")).status === "confirmed", "reconcile did not prove the capture that landed")
        const again = await engine.settle(h.hold, 20)
        check(again.status === "confirmed" && again.replayed && again.charged === 20, `replay answered ${JSON.stringify(again)}`)
        check((await bal()) === 80, "the replay charged twice or not at all")
        const h3 = await engine.hold({ accountId: "a", key: "k3", amount: 10 })
        check(h3.ok, "hold refused")
        if (!h3.ok) return
        mode.failNext = "dropped"
        const dropSettle = await engine.settle(h3.hold, 10)
        check(dropSettle.status === "uncertain", "a failed settle was reported as done")
        check((await engine.reconcile("a", "k3")).status === "reserved", "reconcile closed a hold whose settle never landed")
        const retried = await engine.settle(h3.hold, 10)
        check(retried.status === "confirmed" && retried.charged === 10 && !retried.replayed, `the retried settle answered ${JSON.stringify(retried)}`)
        check((await bal()) === 70, "the retried settle did not capture exactly once")
        const h2 = await engine.hold({ accountId: "a", key: "k2", amount: 10 })
        check(h2.ok, "hold refused")
        if (!h2.ok) return
        mode.failNext = "dropped"
        const dropped = await engine.release(h2.hold)
        check(dropped.status === "uncertain", "a failed release was reported as done")
        check((await engine.reconcile("a", "k2")).status === "reserved", "reconcile closed a hold that is still open")
        const done = await engine.release(h2.hold)
        check(done.status === "released" && done.released === 10 && (await bal()) === 70, "the retried release did not give the money back once")
      },
    },
    {
      name: "HOLD-10 sweep reconciles before it releases: a settle that landed unacknowledged is never undone",
      run: async () => {
        const mode = { failNext: "none" as "none" | "applied" | "dropped" }
        const { storage, bal } = await fresh(100)
        const engine = ctx.engine(flaky(storage, mode))
        const h = await engine.hold({ accountId: "a", key: "k", amount: 40 })
        check(h.ok, "hold refused")
        if (!h.ok) return
        mode.failNext = "applied"
        const lost = await engine.settle(h.hold, 40)
        check(lost.status === "uncertain", "the settle was not uncertain")
        ctx.clock.advance(3_600_000)
        const swept = await engine.sweep("a", { olderThanMs: 1 })
        check(swept.length === 0, `sweep released ${JSON.stringify(swept)} a hold that was already captured`)
        check((await bal()) === 60, "sweep undid a capture that landed")
      },
    },
    {
      name: "HOLD-11 a settle or release on a hold nothing wrote answers `absent` and writes nothing",
      run: async () => {
        const { storage, engine } = await fresh(100)
        const ghost = { holdId: "ghost", accountId: "a", asset: ctx.asset, reserved: 40, draws: [], createdAt: T() }
        const before = (await storage.loadEvents("a")).length
        const s = await engine.settle(ghost, 25)
        check(s.status === "absent" && s.charged === 0 && s.released === 0 && !s.replayed, `settle on an absent hold answered ${JSON.stringify(s)}`)
        const r = await engine.release(ghost)
        check(r.status === "absent" && r.charged === 0 && r.released === 0, `release on an absent hold answered ${JSON.stringify(r)}`)
        check(s.overrun === 25, `the usage of an absent hold came back as overrun ${s.overrun}, expected 25`)
        const frac = await engine.settle(ghost, 25.9)
        check(frac.status === "absent" && frac.overrun === 25, `a fractional usage came back as overrun ${frac.overrun}: it is rounded down like on a real hold`)
        const neg = await engine.settle(ghost, -3)
        check(neg.status === "absent" && neg.overrun === 0, `a negative usage came back as overrun ${neg.overrun}`)
        check((await storage.loadEvents("a")).length === before, "a settle on an absent hold wrote to the journal")
        check((await engine.reconcile("a", "ghost")).status === "absent", "reconcile invented the absent hold")
        // A real release is not absent: it carries a release entry.
        const h = await engine.hold({ accountId: "a", key: "real", amount: 10 })
        check(h.ok, "hold refused")
        if (!h.ok) return
        check((await engine.release(h.hold)).status === "released", "a real release was not `released`")
        // The replay of a settle rounds the usage down like the first call.
        const h2 = await engine.hold({ accountId: "a", key: "frac", amount: 10 })
        check(h2.ok, "hold refused")
        if (!h2.ok) return
        const first = await engine.settle(h2.hold, 5.5)
        const again = await engine.settle(h2.hold, 5.5)
        check(first.overrun === 0 && again.overrun === 0 && again.replayed, `a fractional usage left overrun ${first.overrun} then ${again.overrun}`)
      },
    },
    {
      name: "HOLD-12 reconcile answers `released` once a hold gave its reserve back, `confirmed` once it captured",
      run: async () => {
        const { engine } = await fresh(100)
        const a = await engine.hold({ accountId: "a", key: "rel", amount: 10 })
        const b = await engine.hold({ accountId: "a", key: "zero", amount: 10 })
        const c = await engine.hold({ accountId: "a", key: "part", amount: 10 })
        check(a.ok && b.ok && c.ok, "hold refused")
        if (!a.ok || !b.ok || !c.ok) return
        check((await engine.reconcile("a", "rel")).status === "reserved", "an open hold was not `reserved`")
        await engine.release(a.hold)
        check((await engine.reconcile("a", "rel")).status === "released", "a released hold was not `released`")
        const z = await engine.settle(b.hold, 0)
        check(z.status === "released", `a settle of 0 answered ${z.status}`)
        check((await engine.reconcile("a", "zero")).status === "released", "a settle of 0 was not `released`")
        await engine.settle(c.hold, 4)
        check((await engine.reconcile("a", "part")).status === "confirmed", "a partial capture was not `confirmed`")
      },
    },
    {
      name: "HOLD-13 a sweep whose close stays uncertain leaves the hold open, reports nothing, and a later sweep releases it",
      run: async () => {
        const mode = { failNext: "none" as "none" | "applied" | "dropped" }
        const { storage, bal } = await fresh(100)
        const engine = ctx.engine(flaky(storage, mode))
        const h = await engine.hold({ accountId: "a", key: "orphan", amount: 30 })
        check(h.ok, "hold refused")
        ctx.clock.advance(3_600_000)
        mode.failNext = "dropped"
        const swept = await engine.sweep("a", { olderThanMs: 1 })
        check(swept.length === 0, `an uncertain close was reported as swept: ${JSON.stringify(swept)}`)
        check((await engine.reconcile("a", "orphan")).status === "reserved", "the hold was closed although the write was dropped")
        check((await bal()) === 70, "the balance moved although nothing was written")
        const again = await engine.sweep("a", { olderThanMs: 1 })
        check(again.length === 1 && again[0] === "orphan", `the next sweep answered ${JSON.stringify(again)}`)
        check((await bal()) === 100, "the next sweep did not give the reserve back")
      },
    },
    {
      name: "HOLD-14 a denied hold names its reason and writes nothing: invalid_amount, insufficient_funds, key_conflict",
      run: async () => {
        const { storage, engine, bal } = await fresh(100)
        const n = (await storage.loadEvents("a")).length
        for (const amount of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
          const r = await engine.hold({ accountId: "a", key: `bad${amount}`, amount })
          check(!r.ok && r.status === "denied" && r.reason === "invalid_amount", `amount ${amount} answered ${JSON.stringify(r)}`)
        }
        const poor = await engine.hold({ accountId: "a", key: "big", amount: 1_000 })
        check(!poor.ok && poor.status === "denied" && poor.reason === "insufficient_funds", `an unaffordable hold answered ${JSON.stringify(poor)}`)
        check((await storage.loadEvents("a")).length === n && (await bal()) === 100, "a denied hold wrote to the journal")
        if (ctx.engineFor) {
          const first = await engine.hold({ accountId: "a", key: "shared", amount: 10 })
          check(first.ok, "hold refused")
          const other = await ctx.engineFor(storage, `${ctx.asset}-other`).hold({ accountId: "a", key: "shared", amount: 10 })
          check(!other.ok && other.status === "denied" && other.reason === "key_conflict", `a key reused on another asset answered ${JSON.stringify(other)}`)
          check((await bal()) === 90, "a key conflict changed the balance")
        }
      },
    },
  ]
}
