/**
 * Contract tests for the per-account unit (the STORE-CONC cases of AIP-74's
 * Storage section), framework-free like the other suites:
 *
 *   for (const c of storeConcurrencyContractCases(ctx)) it(c.name, c.run)
 *
 * A host runs these over its own store at TWO connections to one backing (two
 * pool clients, two database handles: whatever two processes of the host would
 * hold). The cases drive the read-compute-write unit themselves, the way the
 * engine does, without the engine's in-process queue: only the store can
 * serialize them. A read barrier pins the
 * interleaving a lost update needs (both sides read before either writes) on a
 * store that does not serialize, instead of leaving the race to the scheduler;
 * on a store that does, the barrier times out and costs `barrierMs` per case.
 *
 *  - STORE-CONC-DEBITS   two simultaneous debits on one account;
 *  - STORE-CONC-SAME-KEY the same idempotency key from both sides;
 *  - STORE-CONC-ACCOUNTS units on two accounts land whole, a failing one lands nothing;
 *  - STORE-CONC-ISOLATION a unit's staged writes are not visible outside it;
 *  - STORE-CONC-NESTED   the same account joins a running unit, another is refused;
 *  - STORE-CONC-TX       (with `transactional`) the state writes made inside a
 *                        unit join its transaction: a cut leaves nothing.
 *
 * The kit's own suite also plays the debit cases with two real processes over
 * one database file, which is what proves the guarantee crosses a process
 * boundary; the cases here are what a host can run in its own CI.
 */
import type { WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import type { BillingHandle } from "../define-billing-manifest.js"
import { loadBillingManifest } from "../manifest/index.js"
import { accountIdFor, applyPayment, traceOf } from "../payment.js"
import type { BillingStateStore } from "../ports.js"
import type { PaymentFact } from "../settlement.js"
import type { ConformanceCase } from "../testing/conformance.js"
import type { ManualClock } from "../testing/fakes.js"
import { REFERENCE_MANIFEST } from "../testing/reference-manifest.js"
import { canonicalJson } from "./support.js"

export interface StoreConcurrencyContractContext {
  /**
   * A fresh, empty store for one case, as TWO connections to the same backing:
   * what one writes, the other reads, and neither shares an in-process lock
   * with the other.
   */
  store: () => { a: StoragePort; b: StoragePort }
  /** The clock the cases move. */
  clock: ManualClock
  /** The asset the cases mint and debit. */
  asset: string
  /**
   * How long a write waits for the other side's read before it goes on, in
   * milliseconds. Default 250. Raise it for a store whose reads are slow.
   */
  barrierMs?: number
  /**
   * The journal and the state over one transaction, for STORE-CONC-TX: a fresh,
   * empty pair per call. Optional: without it the case is left out. A host
   * whose state store cannot share the journal's transaction leaves it out
   * and accepts the window between the two writes.
   */
  transactional?: () => { storage: StoragePort; state: BillingStateStore }
  /**
   * The manifest STORE-CONC-TX pays on, the rail it declares and the
   * subscription offer it pays. Default: the kit's reference manifest, its
   * `fake` rail and its `plan-month`.
   */
  payment?: { manifest: BillingHandle; rail: string; offerId: string; owner: Record<string, string>; amountMinor: number; currency: string }
}

class StoreConcurrencyContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new StoreConcurrencyContractError(msg)
}
/** Equality of JSON values, whatever the key order a store reads back (a JSONB column reorders keys). */
const eq = (a: unknown, b: unknown, msg: string): void => check(canonicalJson(a) === canonicalJson(b), `${msg}: expected ${canonicalJson(b)}, got ${canonicalJson(a)}`)
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Bind every function of the store to it, so a wrapper can override a few members and pass the rest through. */
function passThrough(inner: StoragePort): StoragePort {
  return new Proxy(inner, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv)
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
}

/**
 * The read barrier over two connections: each side marks when it has read;
 * the FIRST write of each side waits (up to `ms`) for the other side's read.
 * On a store that serializes, the other side is blocked on the unit, never
 * reads, and the wait times out; on a store that does not, both reads happen
 * before either write, which is the race a lost update needs.
 */
function barrier(a: StoragePort, b: StoragePort, ms: number): { a: StoragePort; b: StoragePort } {
  const read = { a: false, b: false }
  const armed = { a: true, b: true }
  const wrap = (inner: StoragePort, me: "a" | "b", peer: "a" | "b"): StoragePort => {
    const base = passThrough(inner)
    const reading = <A extends unknown[], R>(f: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      const out = await f(...args)
      read[me] = true
      return out
    }
    const waitPeer = async (): Promise<void> => {
      if (!armed[me]) return
      armed[me] = false
      for (const deadline = Date.now() + ms; !read[peer] && Date.now() < deadline; ) await sleep(5)
    }
    return new Proxy(base, {
      get(target, prop, recv) {
        const v = Reflect.get(target, prop, recv)
        if (prop === "loadEvents" || prop === "loadLots" || prop === "loadEventsByKey" || prop === "spendableBalance") {
          return reading(v as (...a: unknown[]) => Promise<unknown>)
        }
        if (prop === "commit") {
          return async (accountId: string, events: readonly WalletEvent[]) => {
            await waitPeer()
            return inner.commit(accountId, events)
          }
        }
        return v
      },
    })
  }
  return { a: wrap(a, "a", "b"), b: wrap(b, "b", "a") }
}

export function storeConcurrencyContractCases(ctx: StoreConcurrencyContractContext): ConformanceCase[] {
  const ms = ctx.barrierMs ?? 250
  const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)
  const ACCT = "acct"
  const mint = (id: string, accountId: string, lotId: string, amount: number): WalletEvent => ({
    id, accountId, kind: "mint", asset: ctx.asset, partitionId: `${ctx.asset}:general`, restriction: [], amount, lotId, occurredAt: ctx.clock.nowMs(),
  })
  const ids = async (s: StoragePort, accountId: string) => (await s.loadEvents(accountId)).map(e => e.id)

  /**
   * One debit as the engine runs it, as a unit on one connection: look the key
   * up, plan the draw from the lots the unit reads, write the burns. The cases
   * drive the unit themselves instead of an engine: two engines in one process
   * share the engine's in-process queue, which would serialize them where the
   * store does not.
   */
  const draw = (s: StoragePort, key: string, amount: number) =>
    s.withAccount(ACCT, async () => {
      const done = (await s.loadEventsByKey(ACCT, key)).filter(e => e.kind === "burn")
      if (done.length > 0) return { charged: done.reduce((sum, e) => sum + e.amount, 0), shortfall: 0, replayed: true }
      const lots = (await s.loadLots(ACCT)).filter(l => l.asset === ctx.asset && l.remaining - l.reserved > 0)
      let need = Math.min(amount, lots.reduce((sum, l) => sum + l.remaining - l.reserved, 0))
      const charged = need
      const burns: WalletEvent[] = []
      for (const l of lots) {
        if (need <= 0) break
        const part = Math.min(need, l.remaining - l.reserved)
        burns.push({ id: `${key}:burn:${l.id}`, accountId: ACCT, kind: "burn", asset: l.asset, partitionId: l.partitionId, restriction: l.restriction, amount: part, lotId: l.id, correlationId: key, occurredAt: ctx.clock.nowMs() })
        need -= part
      }
      if (burns.length > 0) await s.commit(ACCT, burns)
      return { charged, shortfall: amount - charged, replayed: false }
    })
  /** Two connections behind the read barrier, over a journal seeded with one lot. */
  async function twoSides(balance: number) {
    ctx.clock.set(T0)
    const raw = ctx.store()
    await raw.a.commit(ACCT, [mint("seed", ACCT, "L", balance)])
    return { raw, ...barrier(raw.a, raw.b, ms) }
  }
  /** A unit's answer, or the error it threw, as a value the case can report. */
  type Drawn = { charged: number; shortfall: number; replayed: boolean }
  const settle = (p: Promise<Drawn>): Promise<Drawn | { thrown: string }> => p.catch((e: unknown) => ({ thrown: String((e as Error)?.message ?? e) }))
  const answered = (r: Drawn | { thrown: string }): r is Drawn => !("thrown" in r)
  const burnsOf = async (s: StoragePort, filter: (e: WalletEvent) => boolean = () => true) =>
    (await s.loadEvents(ACCT)).filter(e => e.kind === "burn" && filter(e)).reduce((sum, e) => sum + e.amount, 0)

  const cases: ConformanceCase[] = [
    {
      name: "STORE-CONC-DEBITS two simultaneous debits on one account from two connections both answer, and the lot is never drawn below its floor",
      run: async () => {
        const w = await twoSides(10_000)
        const [x, y] = await Promise.all([settle(draw(w.a, "a", 6_000)), settle(draw(w.b, "b", 6_000))])
        // A stale read makes one of them fail (the guard refuses the plan) or
        // overdraw (no guard): a store that serializes answers both.
        check(answered(x) && answered(y), `both debits must answer: a=${JSON.stringify(x)} b=${JSON.stringify(y)}`)
        if (!answered(x) || !answered(y)) return
        eq(x.charged + y.charged, 10_000, "the two charges together")
        eq(x.shortfall + y.shortfall, 2_000, "the two shortfalls together")
        eq(await burnsOf(w.raw.b), 10_000, "the burns in the journal")
        eq(await w.raw.b.spendableBalance(ACCT, ctx.asset), 0, "the balance after both debits")
      },
    },
    {
      name: "STORE-CONC-SAME-KEY the same idempotency key from two connections charges once and replays once",
      run: async () => {
        const w = await twoSides(20_000)
        const [x, y] = await Promise.all([settle(draw(w.a, "k", 6_000)), settle(draw(w.b, "k", 6_000))])
        check(answered(x) && answered(y), `both calls must answer: a=${JSON.stringify(x)} b=${JSON.stringify(y)}`)
        if (!answered(x) || !answered(y)) return
        eq([x.replayed, y.replayed].sort(), [false, true], "one charge and one replay")
        eq([x.charged, y.charged], [6_000, 6_000], "both report the one charge")
        eq(await burnsOf(w.raw.b, e => e.correlationId === "k"), 6_000, "the burns of the key in the journal")
      },
    },
    {
      name: "STORE-CONC-ACCOUNTS units on two accounts started together both land whole, and a unit that throws lands nothing while the other lands",
      run: async () => {
        ctx.clock.set(T0)
        const { a, b } = ctx.store()
        await Promise.all([
          a.withAccount("acct-1", async () => { await a.commit("acct-1", [mint("e1", "acct-1", "L1", 100)]) }),
          a.withAccount("acct-2", async () => { await a.commit("acct-2", [mint("e2", "acct-2", "L2", 50)]) }),
        ])
        eq(await ids(b, "acct-1"), ["e1"], "the first account")
        eq(await ids(b, "acct-2"), ["e2"], "the second account")
        const results = await Promise.allSettled([
          a.withAccount("acct-1", async () => {
            await a.commit("acct-1", [mint("e3", "acct-1", "L3", 10)])
            throw new Error("unit failed")
          }),
          b.withAccount("acct-2", async () => { await b.commit("acct-2", [mint("e4", "acct-2", "L4", 10)]) }),
        ])
        eq(results.map(r => r.status), ["rejected", "fulfilled"], "the failing unit rejects, the other answers")
        eq(await ids(b, "acct-1"), ["e1"], "the failing unit's account")
        eq(await ids(a, "acct-2"), ["e2", "e4"], "the other account")
      },
    },
    {
      name: "STORE-CONC-ISOLATION a unit's staged writes are visible inside it and to no reader outside it until it ends",
      run: async () => {
        ctx.clock.set(T0)
        const { a, b } = ctx.store()
        await a.commit(ACCT, [mint("m1", ACCT, "L", 100)])
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        let inside: string[] = []
        let staged!: () => void
        const stagedSeen = new Promise<void>(resolve => (staged = resolve))
        const unit = a.withAccount(ACCT, async () => {
          await a.commit(ACCT, [mint("m2", ACCT, "M", 50)])
          inside = await ids(a, ACCT)
          staged()
          await gate
        })
        try {
          await Promise.race([stagedSeen, unit])
          eq(inside, ["m1", "m2"], "the unit's own read sees its staged write")
          // A reader on the other connection either answers the committed
          // journal or waits for the unit (a store whose read takes the
          // account lock): both keep the staged write out of its sight.
          const outside = await Promise.race([ids(b, ACCT), sleep(ms * 4).then(() => "blocked" as const)])
          check(outside === "blocked" || JSON.stringify(outside) === JSON.stringify(["m1"]), `a reader outside the unit saw ${JSON.stringify(outside)}`)
        } finally {
          release()
          await unit
        }
        eq(await ids(b, ACCT), ["m1", "m2"], "the journal once the unit ended")
      },
    },
    {
      name: "STORE-CONC-NESTED a unit for the same account inside a running unit joins it, and a write for another account inside it is refused",
      run: async () => {
        ctx.clock.set(T0)
        const { a, b } = ctx.store()
        await a.withAccount(ACCT, async () => {
          await a.commit(ACCT, [mint("m1", ACCT, "L", 100)])
          await a.withAccount(ACCT, async () => { await a.commit(ACCT, [mint("m2", ACCT, "M", 10)]) })
        })
        eq(await ids(b, ACCT), ["m1", "m2"], "the nested unit joined the running one, and both writes landed with it")
        // Another account inside the unit is refused. Whether the refusal also
        // aborts the unit is the store's choice: what must not happen is a
        // write on the other account, or half of the unit.
        let refusedOther = false
        await a.withAccount(ACCT, async () => {
          await a.commit(ACCT, [mint("m3", ACCT, "N", 1)])
          try {
            await a.commit("other", [mint("o1", "other", "O", 1)])
          } catch (e) {
            refusedOther = true
            throw e
          }
        }).catch(() => undefined)
        check(refusedOther, "a write for another account inside a running unit was accepted")
        eq(await ids(b, "other"), [], "the other account")
        eq(await ids(b, ACCT), ["m1", "m2"], "the unit whose write for another account was refused")
      },
    },
  ]

  if (ctx.transactional) {
    const pair = ctx.transactional
    cases.push({
      name: "STORE-CONC-TX the state writes made inside a unit join its transaction: a cut between the journal and the state leaves nothing at all, and the replay applies the payment whole",
      run: async () => {
        ctx.clock.set(T0)
        const p = ctx.payment ?? { manifest: loadBillingManifest(REFERENCE_MANIFEST), rail: "fake", offerId: "plan-month", owner: { orgId: "acme" }, amountMinor: 500, currency: "EUR" }
        const accountId = accountIdFor(p.manifest, p.owner)
        const { storage, state } = pair()
        let cut = true
        // The cut: the state write of the period fails inside the unit.
        const cutState = new Proxy(state, {
          get(target, prop, recv) {
            const v = Reflect.get(target, prop, recv)
            if (prop === "putPeriod") {
              return async (period: unknown) => {
                if (cut) throw new Error("cut between journal and state")
                return (v as (x: unknown) => Promise<void>).call(target, period)
              }
            }
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v
          },
        })
        const fact: PaymentFact = {
          type: "payment", movement: `${p.rail}:pi_conc_tx`, rail: p.rail, offerId: p.offerId, owner: p.owner,
          amountMinor: p.amountMinor, taxMinor: 0, currency: p.currency, paidAt: ctx.clock.nowMs(),
        }
        const deps = { manifest: p.manifest, storage, clock: ctx.clock, state: cutState }
        let threw = false
        try {
          await applyPayment(deps, fact)
        } catch {
          threw = true
        }
        check(threw, "the cut payment did not fail")
        eq((await storage.loadEvents(accountId)).map(e => e.id), [], "the journal after the cut")
        eq(await state.paymentAccount(fact.movement), null, "the payment link after the cut")
        eq((await state.listPeriods({ accountId })).length, 0, "the periods after the cut")
        cut = false
        const again = await applyPayment(deps, fact)
        eq(again.status, "applied", "the replay")
        eq(await state.paymentAccount(fact.movement), accountId, "the payment link after the replay")
        eq((await state.getPeriod(fact.movement))?.status, "active", "the period after the replay")
        const trace = await traceOf(storage, accountId, fact.movement)
        check(trace.length > 0, "the replay wrote no effect")
        const replay = await applyPayment(deps, fact)
        eq(replay.status, "replayed", "a second replay")
        eq((await traceOf(storage, accountId, fact.movement)).length, trace.length, "the effect after a second replay")
      },
    })
  }

  return cases
}
