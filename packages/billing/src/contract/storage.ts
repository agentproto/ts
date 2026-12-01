/**
 * Contract tests for the storage itself (the STORE-* cases of the Storage
 * section of AIP-74), framework-free like the HOLD-* cases:
 *
 *   for (const c of storageContractCases(ctx)) it(c.name, c.run)
 *
 * A host runs these over its own store - whatever persistence backs its
 * journal, at two connections, the way two processes share one store - to
 * prove the guarantees the engine leans on but cannot hold itself: the commit
 * guard (`assertCommitGuard`: an event id once, a lot created once, each event
 * judged in order), the floor, the capacity bound on a reserve, the
 * all-or-nothing of a cut write, the stability of a re-read, the survival of
 * every event field, the atomicity of the cap counters and the read-side
 * computation of expiry. The cases are written against the `StoragePort`
 * contract, never against a particular implementation's details.
 *
 * The per-account unit at two connections (STORE-CONC) is its own suite,
 * `storeConcurrencyContractCases`; the global sweep (STORE-SWEEP) is
 * `storeContractCases`. Not here: the replay of migrations (clause 9: a
 * migration is played by the host's own migrator, outside this kit - the host
 * proves it there).
 */
import { fold, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import { debtLotId, planCompensation } from "../overdraft.js"
import type { CapEntry, CapMeter } from "../spend/index.js"
import type { ConformanceCase } from "../testing/conformance.js"
import type { ManualClock } from "../testing/fakes.js"
import { flaky, flakyUnit, type FlakyMode } from "./support.js"

export interface StorageContractContext {
  /**
   * A fresh, empty store for one case, as TWO connections to the same backing:
   * what one connection writes, the other reads. The cases play both, the way
   * two processes share one database.
   */
  store: () => { a: StoragePort; b: StoragePort }
  /** The clock the cases move. */
  clock: ManualClock
  /** The asset the cases mint. */
  asset: string
  /**
   * The host's cap counters (clause 1 of the Storage section), as two meters
   * over one backing. Optional: without it the STORE-CAP-COUNTER case is left
   * out of the returned list.
   */
  caps?: () => { a: CapMeter; b: CapMeter }
}

class StorageContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new StorageContractError(msg)
}
/** Deep equality that does not care about key order (a JSONB round-trip reorders none, but a driver might). */
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v !== null && typeof v === "object"
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, w]) => [k, canon(w)]))
    : v
const eq = (a: unknown, b: unknown, msg: string): void => {
  const x = JSON.stringify(canon(a))
  const y = JSON.stringify(canon(b))
  check(x === y, `${msg}: expected ${y}, got ${x}`)
}

export function storageContractCases(ctx: StorageContractContext): ConformanceCase[] {
  const ACCT = "acct"
  const OTHER = "other"
  const T = () => ctx.clock.nowMs()
  const ev = (kind: WalletEvent["kind"], amount: number, lotId: string, over: Partial<WalletEvent> = {}): WalletEvent => ({
    id: `${kind}:${lotId}:${amount}`,
    accountId: ACCT,
    kind,
    asset: ctx.asset,
    partitionId: `${ctx.asset}:general`,
    restriction: [],
    amount,
    lotId,
    occurredAt: T(),
    ...over,
  })
  const ids = (storage: StoragePort, accountId = ACCT) => storage.loadEvents(accountId).then(es => es.map(e => e.id).join(","))
  /**
   * A commit the store must refuse: it rejects, and leaves the journal exactly
   * as it was. Both halves are the guarantee - a store that accepts what it
   * must refuse is broken, and so is one that refuses but half-lands the write.
   */
  async function refused(write: () => Promise<unknown>, storage: StoragePort, what: string): Promise<void> {
    const before = await ids(storage)
    let threw = false
    try {
      await write()
    } catch {
      threw = true
    }
    check(threw, `${what}: the store accepted what it must refuse`)
    eq(await ids(storage), before, `${what}: the refused write changed the journal`)
  }

  const cases: ConformanceCase[] = [
    {
      name: "STORE-MINT-ZERO a mint of amount 0 is accepted, creates its lot, and is bounded by its floor like any lot",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 0, "S", { id: "m0", floor: -100 })])
        const s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        check(s !== undefined, "a mint of 0 created no lot: the store refused it")
        if (!s) return
        eq([s.original, s.remaining, s.reserved], [0, 0, 0], "the empty lot's numbers")
        eq(s.floor, -100, "the empty lot's floor")
        eq(s.sourceEventId, "m0", "the empty lot's source event")
        // Its id is taken once as any mint's (STORE-MINT-ONCE): a second
        // lot-creating event on it is refused and writes nothing.
        await refused(() => a.commit(ACCT, [ev("mint", 5, "S", { id: "m1" })]), b, "a second mint on the empty lot")
        // The same through the multi-account commit, when the store has one:
        // a leg that recreates an existing lot refuses the WHOLE commit, and
        // no leg of it lands anywhere.
        const commitAcross = a.commitAcross?.bind(a)
        if (commitAcross) {
          const otherBefore = await b.loadEvents(OTHER)
          await refused(
            () => commitAcross([
              { accountId: OTHER, events: [ev("mint", 50, "M", { id: "om1", accountId: OTHER })] },
              { accountId: ACCT, events: [ev("mint", 1, "S", { id: "om2" })] },
            ]),
            b,
            "a multi-account commit that recreates the empty lot",
          )
          eq(await b.loadEvents(OTHER), otherBefore, "the refused multi-account commit landed a leg on the other account")
        }
        // Bounded by its floor like any lot: within, accepted (drawing the
        // empty lot negative, the point of minting it); past, refused.
        await a.commit(ACCT, [ev("burn", 100, "S", { id: "b1" })])
        await refused(() => a.commit(ACCT, [ev("burn", 1, "S", { id: "b2" })]), b, "a burn past the empty lot's floor")
        const after = (await b.loadLots(ACCT)).find(l => l.id === "S")
        check(after !== undefined, "the empty lot vanished")
        if (after) eq(after.remaining, -100, "the empty lot drawn down to its floor")
      },
    },
    {
      name: "STORE-REPAY-GUARD a repay raises a short lot back towards zero, never past it, and never touches a whole lot",
      run: async () => {
        const { a, b } = ctx.store()
        const remaining = async (lot: string) => (await b.loadLots(ACCT)).find(l => l.id === lot)?.remaining
        // A short lot (null floor) drawn to -300: a repay within the debt is accepted.
        await a.commit(ACCT, [ev("mint", 0, "D", { id: "d0", floor: null })])
        await a.commit(ACCT, [ev("burn", 300, "D", { id: "d1" })])
        await a.commit(ACCT, [ev("repay", 100, "D", { id: "d2" })])
        eq(await remaining("D"), -200, "the repaid short lot")
        // Past zero: refused, and nothing lands.
        await refused(() => a.commit(ACCT, [ev("repay", 300, "D", { id: "d3" })]), b, "a repay that would pass above 0")
        eq(await remaining("D"), -200, "the refused repay changed the lot")
        // Exactly to zero: accepted (at most 0). A bounded negative floor counts as short too.
        await a.commit(ACCT, [ev("repay", 200, "D", { id: "d4" })])
        eq(await remaining("D"), 0, "the debt settled to zero")
        await a.commit(ACCT, [ev("mint", 0, "B", { id: "bb0", floor: -500 })])
        await a.commit(ACCT, [ev("burn", 50, "B", { id: "bb1" })])
        await a.commit(ACCT, [ev("repay", 50, "B", { id: "bb2" })])
        eq(await remaining("B"), 0, "the bounded short lot settled")
        // A whole lot (floor 0): nothing to repay, refused even for 1.
        await a.commit(ACCT, [ev("mint", 100, "W", { id: "w0" })])
        await refused(() => a.commit(ACCT, [ev("repay", 1, "W", { id: "w1" })]), b, "a repay on a whole lot")
        // A lot with a negative floor but a positive remaining is not a debt: refused.
        await a.commit(ACCT, [ev("mint", 100, "P", { id: "p0", floor: -50 })])
        await refused(() => a.commit(ACCT, [ev("repay", 1, "P", { id: "p1" })]), b, "a repay on a lot holding credits")
        // A lot that does not exist: refused.
        await refused(() => a.commit(ACCT, [ev("repay", 1, "NOPE", { id: "n1" })]), b, "a repay on an unknown lot")
        // The same inside one commit: the guard judges each event in order, the second one crosses zero.
        await a.commit(ACCT, [ev("burn", 100, "D", { id: "d5" })])
        await refused(() => a.commit(ACCT, [ev("repay", 60, "D", { id: "d6" }), ev("repay", 60, "D", { id: "d7" })]), b, "two repays that together cross zero")
      },
    },
    {
      name: "STORE-COMP-COMMIT the commit of a compensation (the credits landing, the burn on that lot, the repay on the debt lot) lands whole under the repay guard, and a repay past the debt refuses all of it",
      run: async () => {
        const { a, b } = ctx.store()
        const debt = debtLotId(ACCT, ctx.asset)
        await a.commit(ACCT, [ev("mint", 0, debt, { id: "c0", floor: null }), ev("burn", 300, debt, { id: "c1" })])
        // The credits an entry lands, and what the engine writes beside them in the SAME commit (AIP-74 O3).
        const landed = [ev("mint", 1000, "BOUGHT", { id: "c2" })]
        const comp = planCompensation(await b.loadEvents(ACCT), landed, "pay-1", ACCT, T())
        eq(comp.map(e => [e.kind, e.lotId, e.amount]), [["burn", "BOUGHT", 300], ["repay", debt, 300]], "the planned compensation")
        await a.commit(ACCT, [...landed, ...comp])
        const lots = await b.loadLots(ACCT)
        eq(lots.find(l => l.id === debt)?.remaining, 0, "the debt lot after the compensation")
        eq(lots.find(l => l.id === "BOUGHT")?.remaining, 700, "the bought lot after the compensation")
        // The same commit shape with a repay larger than the debt left: refused as a whole, the credits included.
        await refused(
          () => a.commit(ACCT, [ev("mint", 500, "MORE", { id: "c3" }), ev("burn", 500, "MORE", { id: "c4" }), ev("repay", 500, debt, { id: "c5" })]),
          b,
          "a compensation repaying more than the debt",
        )
      },
    },
    {
      name: "STORE-RESERVE-SHORT a reserve on a lot drawn below zero is accepted up to its capacity, never past it, and a null floor carries no bound",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 100, "S", { id: "m1", floor: -1000 })])
        await a.commit(ACCT, [ev("burn", 150, "S", { id: "b1" })])
        // The lot is drawn below zero: legitimate state (the floor is the
        // bound, not zero). Its capacity is remaining − floor = 950, its
        // remaining −50: a reserve is bounded by the capacity, never by the
        // remaining (position and capacity are two numbers).
        await a.commit(ACCT, [ev("reserve", 850, "S", { id: "r1" })])
        const s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        check(s !== undefined, "the short lot vanished")
        if (!s) return
        eq([s.remaining, s.reserved], [-50, 850], "the reserve on the drawn lot")
        // What is already reserved counts against the room: exactly the
        // remainder of the capacity is accepted, one more is refused and
        // writes nothing.
        await a.commit(ACCT, [ev("reserve", 100, "S", { id: "r2" })])
        await refused(() => a.commit(ACCT, [ev("reserve", 1, "S", { id: "r3" })]), b, "a reserve past the capacity")
        // A lot whose floor is null carries no bound at all: the guard holds
        // nothing for it, on the reserve as on the draw.
        await a.commit(ACCT, [ev("mint", 0, "U", { id: "m2", floor: null })])
        await a.commit(ACCT, [ev("reserve", 5000, "U", { id: "r4" })])
        await a.commit(ACCT, [ev("burn", 4000, "U", { id: "b2" })])
        const u = (await b.loadLots(ACCT)).find(l => l.id === "U")
        check(u !== undefined, "the unbounded lot vanished")
        if (u) eq([u.remaining, u.reserved], [-4000, 5000], "the null-floor lot carries no bound")
      },
    },
    {
      name: "STORE-FLOOR a lot is never drawn below its floor: to the floor is accepted, past it is refused and writes nothing, whatever the floor",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 100, "S", { id: "m1", floor: -100 })])
        await a.commit(ACCT, [ev("burn", 150, "S", { id: "b1" })])
        let s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        check(s !== undefined, "the short lot vanished")
        if (s) eq(s.remaining, -50, "a lot drawn below zero")
        await a.commit(ACCT, [ev("burn", 50, "S", { id: "b2" })])
        s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        if (s) eq(s.remaining, -100, "drawn down exactly to its floor")
        await refused(() => a.commit(ACCT, [ev("burn", 1, "S", { id: "b3" })]), b, "one past the floor")
        // A normal lot (floor absent, bound 0) still cannot go short.
        await a.commit(ACCT, [ev("mint", 100, "T", { id: "m2" })])
        await a.commit(ACCT, [ev("burn", 100, "T", { id: "b4" })])
        await refused(() => a.commit(ACCT, [ev("burn", 1, "T", { id: "b5" })]), b, "a normal lot going short")
        // A null floor removes the lower bound entirely: however far it is
        // drawn, the commit is accepted.
        await a.commit(ACCT, [ev("mint", 10, "U", { id: "m3", floor: null })])
        await a.commit(ACCT, [ev("burn", 5000, "U", { id: "b6" })])
        const u = (await b.loadLots(ACCT)).find(l => l.id === "U")
        check(u !== undefined, "the unbounded lot vanished")
        if (u) eq(u.remaining, -4990, "the unbounded lot")
      },
    },
    {
      name: "STORE-EVENT-ONCE an event id writes once: a commit that repeats a stored id, or repeats one inside itself, is refused whole and writes nothing",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 10, "S", { id: "m1" }), ev("burn", 3, "S", { id: "s1" })])
        await refused(() => a.commit(ACCT, [ev("burn", 3, "S", { id: "s1" })]), b, "a replayed event id")
        await refused(() => b.commit(ACCT, [ev("burn", 1, "S", { id: "s2" }), ev("burn", 1, "S", { id: "s1" })]), a, "a commit whose second event repeats a stored id")
        await refused(() => a.commit(ACCT, [ev("burn", 1, "S", { id: "s3" }), ev("burn", 1, "S", { id: "s3" })]), b, "a commit that repeats an id inside itself")
        const s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        if (s) eq(s.remaining, 7, "the lot after the refused replays")
      },
    },
    {
      name: "STORE-GUARD-ORDER the guard judges each event in commit order, not the net of the commit: a burn on a held lot before its release is refused, the other order is accepted",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 100, "S", { id: "m1" }), ev("reserve", 100, "S", { id: "r1", correlationId: "h1" })])
        // After the burn alone, the lot holds 100 reserved on 0 remaining: the
        // net of the commit is fine, the state between its two events is not.
        await refused(
          () => a.commit(ACCT, [ev("burn", 100, "S", { id: "b1" }), ev("release", 100, "S", { id: "rel1", correlationId: "h1" })]),
          b,
          "a burn on a held lot before its release",
        )
        await a.commit(ACCT, [ev("release", 100, "S", { id: "rel1", correlationId: "h1" }), ev("burn", 100, "S", { id: "b1" })])
        const s = (await b.loadLots(ACCT)).find(l => l.id === "S")
        check(s !== undefined, "the lot vanished")
        if (s) eq([s.remaining, s.reserved], [0, 0], "the lot after release then burn")
      },
    },
    {
      name: "STORE-CUT a cut mid-write leaves the journal whole or empty, never half, and the store takes the next write",
      run: async () => {
        const { a, b } = ctx.store()
        const mode: FlakyMode = { failNext: "none" }
        await a.commit(ACCT, [ev("mint", 100, "S", { id: "m1" })])
        const cutA = flaky(a, mode)
        let threw = false
        // The acknowledgement is lost after the write landed: the journal
        // holds the WHOLE commit, both events, never one of them.
        mode.failNext = "applied"
        try {
          await cutA.commit(ACCT, [ev("burn", 30, "S", { id: "b1" }), ev("burn", 20, "S", { id: "b2" })])
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2", "a cut after the write: the journal holds the whole commit")
        // The acknowledgement is lost before the write: NOTHING of the
        // commit landed, and the store is not poisoned.
        mode.failNext = "dropped"
        threw = false
        try {
          await cutA.commit(ACCT, [ev("burn", 30, "S", { id: "b3" }), ev("burn", 20, "S", { id: "b4" })])
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2", "a cut before the write: nothing of the commit landed")
        await a.commit(ACCT, [ev("burn", 1, "S", { id: "b5" })])
        eq(await ids(b), "m1,b1,b2,b5", "the next write after the cuts")
        // The same at the unit boundary: a unit whose acknowledgement is lost
        // staged its writes whole or not at all, and the account is free.
        const unitA = flakyUnit(a, mode)
        mode.failNext = "dropped"
        threw = false
        try {
          await unitA.withAccount(ACCT, async () => {
            await unitA.commit(ACCT, [ev("burn", 1, "S", { id: "u1" })])
          })
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2,b5", "a dropped unit staged nothing")
        mode.failNext = "applied"
        threw = false
        try {
          await unitA.withAccount(ACCT, async () => {
            await unitA.commit(ACCT, [ev("burn", 2, "S", { id: "u2" })])
          })
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2,b5,u2", "a landed unit staged its writes whole")
        // The multi-account commit, when the store has it (A-ATOMIC): both
        // legs land or none does, at the same cut.
        if (typeof a.commitAcross !== "function") return
        const across = new Proxy(a, {
          get(target, prop, recv) {
            if (prop !== "commitAcross") return Reflect.get(target, prop, recv)
            return async (entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>) => {
              const m = mode.failNext
              if (m === "none") return target.commitAcross!(entries)
              mode.failNext = "none"
              if (m === "applied") await target.commitAcross!(entries)
              throw new Error("commitAcross outcome unknown")
            }
          },
        })
        mode.failNext = "dropped"
        threw = false
        try {
          await across.commitAcross!([{ accountId: ACCT, events: [ev("burn", 1, "S", { id: "x1" })] }, { accountId: OTHER, events: [ev("mint", 50, "M", { id: "x2", accountId: OTHER })] }])
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2,b5,u2", "a dropped multi-account commit landed no leg")
        eq((await b.loadEvents(OTHER)).length, 0, "the other account's leg landed alone")
        mode.failNext = "applied"
        threw = false
        try {
          await across.commitAcross!([{ accountId: ACCT, events: [ev("burn", 1, "S", { id: "x1" })] }, { accountId: OTHER, events: [ev("mint", 50, "M", { id: "x2", accountId: OTHER })] }])
        } catch {
          threw = true
        }
        check(threw, "a lost acknowledgement must surface as an unknown outcome")
        eq(await ids(b), "m1,b1,b2,b5,u2,x1", "the landed multi-account commit wrote every leg")
        eq((await b.loadEvents(OTHER)).map(e => e.id).join(","), "x2", "the other account's leg landed with it")
      },
    },
    {
      name: "STORE-REREAD two reads without a write give the same journal and the same lots, on every connection",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 100, "S", { id: "m1", floor: -50, expiresAt: T() + 3_600_000 })])
        await a.commit(ACCT, [ev("burn", 30, "S", { id: "b1" }), ev("reserve", 20, "S", { id: "r1" })])
        const e1 = await a.loadEvents(ACCT)
        const e2 = await a.loadEvents(ACCT)
        const e3 = await b.loadEvents(ACCT)
        eq(e2, e1, "the second read of the journal")
        eq(e3, e1, "the other connection's read of the journal")
        const l1 = await a.loadLots(ACCT)
        const l2 = await b.loadLots(ACCT)
        eq(l2, l1, "the lots read twice, once per connection")
        eq(await b.spendableBalance(ACCT, ctx.asset), await a.spendableBalance(ACCT, ctx.asset), "the balance read twice")
        eq((await a.loadEvents(ACCT)).length, e1.length, "the reads themselves changed the journal")
      },
    },
    {
      name: "STORE-ORIGIN the identity of a movement survives the write: every field of the event reads back identical, and the fold of the journal equals the stored lots",
      run: async () => {
        const { a, b } = ctx.store()
        const mint: WalletEvent = {
          id: "m1",
          accountId: ACCT,
          kind: "mint",
          asset: ctx.asset,
          partitionId: `${ctx.asset}:general`,
          restriction: ["kyc"],
          amount: 100,
          lotId: "S",
          occurredAt: T(),
          correlationId: "sub:42",
          externalRef: "stripe:pi_42",
          settlementNetwork: "stripe",
          intent: "active",
          expiresAt: T() + 3_600_000,
          floor: -100,
          pegAtGrant: 118,
        }
        const burn = ev("burn", 30, "S", { id: "b1", correlationId: "sub:42", externalRef: "stripe:pi_42", intent: "passive" })
        // Exercise both representations of the zero floor.
        const normal = ev("mint", 40, "N", { id: "m2" })
        const zeroFloor = ev("mint", 20, "Z", { id: "m3", floor: 0 })
        await a.commit(ACCT, [mint, burn, normal, zeroFloor])
        const back = await b.loadEvents(ACCT)
        eq(back, [mint, burn, normal, zeroFloor], "the events read back through the other connection")
        // The reconciliation oracle of AIP-49: the fold of the stored journal
        // is the stored lots - the projection is a fold, never a mutated cell.
        // Annex C stores an absent floor as 0. Preserve null for unbounded
        // lots, and sort by id because loadLots has no ordering guarantee.
        const normalize = (lots: Lot[]) => lots
          .map(lot => ({ ...lot, floor: lot.floor === undefined ? 0 : lot.floor }))
          .sort((a, b) => a.id.localeCompare(b.id))
        eq(normalize(fold(back, T())), normalize(await b.loadLots(ACCT)), "the fold of the stored journal equals the stored lots")
      },
    },
    {
      name: "STORE-EXPIRY expiry is computed at the read: the balance moves with the clock alone, no write, no scheduled task",
      run: async () => {
        const { a, b } = ctx.store()
        await a.commit(ACCT, [ev("mint", 100, "E", { id: "m1", expiresAt: T() + 3_600_000 }), ev("mint", 100, "F", { id: "m2" })])
        check((await a.spendableBalance(ACCT, ctx.asset)) === 200, "both lots count before expiry")
        const before = await a.loadEvents(ACCT)
        ctx.clock.advance(7_200_000)
        // No write, no job, no expire verb: the clock alone moved, and the
        // read computes the expiry from `expiresAt`.
        check((await a.spendableBalance(ACCT, ctx.asset)) === 100, "the expired lot still counts: expiry is not computed at the read")
        check((await b.spendableBalance(ACCT, ctx.asset)) === 100, "the other connection still sees the expired lot")
        const lots = await b.loadLots(ACCT)
        eq(lots.find(l => l.id === "E")?.status, "expired", "the expired lot's status at the read")
        eq(lots.find(l => l.id === "F")?.status, "active", "the other lot's status at the read")
        eq(await a.loadEvents(ACCT), before, "the journal changed while only the clock moved")
      },
    },
  ]

  const caps = ctx.caps
  if (caps !== undefined) {
    cases.push({
      name: "STORE-CAP-COUNTER the cap counter counts a key once, loses no concurrent add from either connection, and a refusal it feeds holds across connections",
      run: async () => {
        const { a, b } = caps()
        const entry = (key: string, credits: number): CapEntry => ({ key, accountId: ACCT, categoryId: "llm", at: T(), credits, providerCost: credits / 2 })
        // A key writes once, whichever connection records it: the same key
        // through both meters is one counted action.
        await a.add(entry("k1", 4))
        await b.add(entry("k1", 4))
        eq(await a.sum({ measure: "credits", since: 0 }), 4, "the same key counted twice")
        // Concurrent adds from both connections all land: no lost update —
        // THE target, because a refusal reads this sum from another process.
        await Promise.all([a.add(entry("w1", 4)), b.add(entry("w2", 4))])
        eq(await b.sum({ measure: "credits", since: 0 }), 12, "a concurrent add was lost")
        // The refusal holds: what a cap reads is the window's recorded spend
        // plus the call (a replay of its own key left out), so with every add
        // landed the value crosses the ceiling for every process. A meter that
        // lost one of the concurrent adds would let this call through.
        const value = (await a.sum({ measure: "credits", since: 0, accountId: ACCT, excludeKey: "next" })) + 4
        check(value > 10, `the refusal did not hold: the window summed only ${value - 4} of the 12 recorded`)
        // An alert tolerates the slight simultaneous overshoot this same
        // window can produce (two concurrent calls each pass a ceiling they
        // jointly cross); what the store must not lose is the counter itself.
        if (a.has !== undefined) {
          check((await a.has("k1")) === true, "a recorded key is not known to the meter")
          check((await a.has("never")) === false, "an unrecorded key is known to the meter")
        }
      },
    })
  }

  return cases
}
