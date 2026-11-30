/**
 * Contract tests for a store that keeps the open-reservations index (the host
 * application's sweep index), framework-free like the HOLD-* cases:
 *
 *   for (const c of storeContractCases(ctx)) it(c.name, c.run)
 *
 * A host whose store implements `listOpenReservations` runs these to prove the
 * global half of the hold engine: the index answers for every account at once,
 * and a global sweep closes exactly the holds that are still open and old,
 * wherever they are. A store without the index does not run this suite: the
 * engine answers `unsupported` to the global verbs and the per-account `sweep`
 * keeps working (the kit's own tests cover that side).
 */
import type { StoragePort } from "@agentproto/wallet/ports"
import type { HoldEngine, OpenReservation, ReservationsIndex } from "../spend/index.js"
import type { ConformanceCase } from "../testing/conformance.js"
import type { ManualClock } from "../testing/fakes.js"
import { flaky, type FlakyMode } from "./support.js"

export interface StoreContractContext {
  /**
   * Fresh, empty journal for one case. The store MUST implement the
   * open-reservations index (`listOpenReservations`): that capability is what
   * this suite proves.
   */
  storage: () => StoragePort & ReservationsIndex
  clock: ManualClock
  /** The engine under test, over that journal, drawing on `asset`. */
  engine: (storage: StoragePort & ReservationsIndex) => HoldEngine
  asset: string
}

class StoreContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new StoreContractError(msg)
}

export function storeContractCases(ctx: StoreContractContext): ConformanceCase[] {
  const T = () => ctx.clock.nowMs()
  async function world() {
    const storage = ctx.storage()
    check(typeof storage.listOpenReservations === "function", "the store keeps no open-reservations index: this suite is for a store that does")
    const engine = ctx.engine(storage)
    const mint = (accountId: string, amount: number) =>
      storage.commit(accountId, [{ id: `mint:${accountId}`, accountId, kind: "mint", asset: ctx.asset, partitionId: "main", restriction: [], amount, lotId: `lot:${accountId}`, occurredAt: T() }])
    return { storage, engine, mint, bal: (accountId: string) => storage.spendableBalance(accountId, ctx.asset) }
  }
  const hold = (engine: HoldEngine, accountId: string, key: string, amount: number) => engine.hold({ accountId, key, amount })
  const byAccount = (rs: OpenReservation[]) => rs.map(r => `${r.accountId}:${r.holdId}`).sort()
  const sweptIds = (rs: OpenReservation[]) => rs.map(r => `${r.accountId}:${r.holdId}`).sort()

  return [
    {
      name: "STORE-SWEEP-1 the index lists the open reservations of every account, and a global sweep closes exactly the old open ones",
      run: async () => {
        const { storage, engine, mint, bal } = await world()
        await mint("a", 100)
        await mint("b", 100)
        await mint("c", 100)
        check((await hold(engine, "a", "orphan", 30)).ok, "hold on a refused")
        const done = await hold(engine, "b", "done", 20)
        check(done.ok, "hold on b refused")
        if (!done.ok) return
        await engine.settle(done.hold, 20)
        ctx.clock.advance(30 * 60_000)
        check((await hold(engine, "c", "fresh", 10)).ok, "hold on c refused")
        ctx.clock.advance(30 * 60_000)
        const listed = await engine.listOpenReservations()
        check(listed.status === "ok", `the global query answered ${JSON.stringify(listed)} over a store with an index`)
        if (listed.status !== "ok") return
        check(byAccount(listed.reservations).join(",") === "a:orphan,c:fresh", `the index listed ${JSON.stringify(listed.reservations)}`)
        const swept = await engine.sweepAll({ olderThanMs: 45 * 60_000 })
        check(swept.status === "ok", `the global sweep answered ${JSON.stringify(swept)} over a store with an index`)
        if (swept.status !== "ok") return
        check(sweptIds(swept.swept).join(",") === "a:orphan", `the sweep closed ${JSON.stringify(swept.swept)}`)
        check((await bal("a")) === 100 && (await bal("b")) === 80 && (await bal("c")) === 90, `balances after the sweep: a=${await bal("a")} b=${await bal("b")} c=${await bal("c")}`)
        const after = await engine.listOpenReservations()
        check(after.status === "ok" && byAccount(after.reservations).join(",") === "c:fresh", `after the sweep the index lists ${JSON.stringify(after.status === "ok" ? after.reservations : after)}`)
        const again = await engine.sweepAll({ olderThanMs: 45 * 60_000 })
        check(again.status === "ok" && again.swept.length === 0, `a second sweep closed ${JSON.stringify(again.status === "ok" ? again.swept : again)}`)
        // The per-account sweep still answers on the same store.
        const local = await engine.sweep("c", { olderThanMs: 1 })
        check(local.join(",") === "fresh", `the per-account sweep answered ${JSON.stringify(local)}`)
        check((await bal("c")) === 100, "the per-account sweep did not give the reserve back")
      },
    },
    {
      name: "STORE-SWEEP-2 the global sweep never undoes a capture that landed, and an uncertain close stays open until a later sweep",
      run: async () => {
        const mode: FlakyMode = { failNext: "none" }
        const { storage, engine, mint, bal } = await world()
        const flakyStore = flaky(storage, mode)
        const flakyEngine = ctx.engine(flakyStore as StoragePort & ReservationsIndex)
        await mint("a", 100)
        await mint("b", 100)
        const lost = await hold(flakyEngine, "a", "landed", 40)
        check(lost.ok, "hold on a refused")
        if (!lost.ok) return
        mode.failNext = "applied"
        const settle = await flakyEngine.settle(lost.hold, 40)
        check(settle.status === "uncertain", `the settle answered ${JSON.stringify(settle)}`)
        ctx.clock.advance(3_600_000)
        const sweptCapture = await flakyEngine.sweepAll({ olderThanMs: 1 })
        check(sweptCapture.status === "ok" && sweptCapture.swept.length === 0, `the sweep closed ${JSON.stringify(sweptCapture.status === "ok" ? sweptCapture.swept : sweptCapture)}: a capture that landed must never be undone`)
        check((await bal("a")) === 60, `the capture was undone: a=${await bal("a")}`)
        const orphan = await hold(flakyEngine, "b", "orphan", 30)
        check(orphan.ok, "hold on b refused")
        ctx.clock.advance(3_600_000)
        mode.failNext = "dropped"
        const sweptDropped = await flakyEngine.sweepAll({ olderThanMs: 1 })
        check(sweptDropped.status === "ok" && sweptDropped.swept.length === 0, `a sweep whose close was dropped reported ${JSON.stringify(sweptDropped.status === "ok" ? sweptDropped.swept : sweptDropped)}`)
        check((await bal("b")) === 70, `the balance moved although nothing was written: b=${await bal("b")}`)
        const listed = await flakyEngine.listOpenReservations()
        check(listed.status === "ok" && byAccount(listed.reservations).includes("b:orphan"), `the index lost the hold whose close was dropped: ${JSON.stringify(listed.status === "ok" ? listed.reservations : listed)}`)
        const again = await flakyEngine.sweepAll({ olderThanMs: 1 })
        check(again.status === "ok" && sweptIds(again.swept).join(",") === "b:orphan", `the next sweep closed ${JSON.stringify(again.status === "ok" ? again.swept : again)}`)
        check((await bal("b")) === 100, "the next sweep did not give the reserve back")
      },
    },
  ]
}
