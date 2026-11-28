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
  ]
}
