/**
 * Contract tests for a transfer between two accounts (the `transfers` of a
 * manifest, agencies' allocate and reclaim), framework-free like the HOLD-*
 * cases:
 *
 *   for (const c of transferContractCases(ctx)) it(c.name, c.run)
 *
 * The suite proves the one-operation law on whichever commit path the store
 * offers: through `commitAcross` (amendment A-ATOMIC) when the store
 * implements it, and through the two ordered commits when it does not. On
 * both paths a cut between the two writes never creates or loses credits: the
 * value is either in a balance or in a recorded leg with a deterministic id,
 * and a replay of the same reference converges to exactly one movement.
 */
import type { WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import type { BillingDeps, BillingStateStore, CauseEvent } from "../ports.js"
import type { BillingHandle } from "../define-billing-manifest.js"
import { applyTransfer } from "../transfers.js"
import type { ConformanceCase } from "../testing/conformance.js"
import { InMemoryBillingState, type ManualClock } from "../testing/fakes.js"
import { noAcross } from "./support.js"

export interface TransfersContractContext {
  /** A fresh, empty journal for one case. May or may not implement `commitAcross`: both paths are exercised. */
  stores: () => { storage: StoragePort }
  /** A clock the cases may move. */
  clock: ManualClock
  /** A manifest whose `transfers` allows `allocate` and `reclaim` (the kit's reference manifest works). */
  manifest: BillingHandle
  /** Optional state store; the kit's in-memory one when omitted. */
  state?: BillingStateStore
}

/** One entry of a multi-account commit: the account's journal and the events to append. */
export type AcrossEntry = { accountId: string; events: readonly WalletEvent[] }

const T0 = Date.UTC(2026, 10, 20, 12, 0, 0)

class TransferContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new TransferContractError(msg)
}
const eq = (a: unknown, b: unknown, msg: string): void => check(Object.is(a, b), `${msg}: expected ${String(b)}, got ${String(a)}`)

export function transferContractCases(ctx: TransfersContractContext): ConformanceCase[] {
  const asset = ctx.manifest.primaryAsset
  const parentId = "parent"
  const childId = "child"
  const P = 10_000
  const AMOUNT = 4_000

  /** A fresh world: the parent holds `P` of the asset in the first partition a transfer may draw. */
  async function world(storage?: StoragePort) {
    ctx.clock.set(T0)
    const t = ctx.manifest.transfers
    check(t, "the manifest declares no transfers: this suite needs `transfers.allow` with allocate and reclaim")
    const raw = ctx.stores().storage
    const base = storage ?? raw
    const partition = t!.from?.[0] ?? "main"
    await base.commit(parentId, [{ id: "mint:1", accountId: parentId, kind: "mint", asset, partitionId: partition, restriction: [], amount: P, lotId: "lot:1", occurredAt: T0 }])
    const deps: BillingDeps = { manifest: ctx.manifest, storage: base, clock: ctx.clock, state: ctx.state ?? new InMemoryBillingState() }
    const bal = (accountId: string) => base.spendableBalance(accountId, asset)
    return { storage: base, raw, deps, bal, partition }
  }

  const allocate = (ref: string, deps: BillingDeps, amount = AMOUNT) =>
    applyTransfer(deps, { kind: "allocate", ref, parentId, childId, amount })

  /**
   * Conservation, at any instant and on any path: every minor unit is either in
   * a balance or in a source leg whose destination leg has not landed yet.
   */
  async function conserved(bal: (id: string) => Promise<number>, storage: StoragePort, ref: string): Promise<boolean> {
    const out = (await storage.loadEvents(parentId)).filter(e => e.kind === "transfer" && (e as CauseEvent).cause === ref)
    const ins = await storage.loadEvents(childId)
    let inFlight = 0
    for (const o of out) {
      if (!ins.some(e => e.id === `${ref}:in:${o.lotId}`)) inFlight += o.amount
    }
    return (await bal(parentId)) + (await bal(childId)) + inFlight === P
  }

  /** A store seen without `commitAcross`: the two-commit path, whatever the real store can do. */
  const fallbackDeps = (deps: BillingDeps): BillingDeps => ({ ...deps, storage: noAcross(deps.storage) })

  /** A store that dies at a chosen point of the two-commit path. */
  function cutTwoCommit(storage: StoragePort, at: "before-source" | "between"): StoragePort {
    const cut = Object.create(storage) as StoragePort
    cut.commit = async (accountId: string, events: readonly WalletEvent[]) => {
      if (at === "before-source" && accountId === parentId) throw new Error("cut before the source leg")
      if (at === "between" && accountId === childId) throw new Error("cut between the two writes")
      return storage.commit(accountId, events)
    }
    return cut
  }

  /** A store whose single atomic commit dies before or after it lands. */
  function cutAcross(storage: StoragePort, at: "before" | "after"): StoragePort {
    const cut = Object.create(storage) as StoragePort & { commitAcross(entries: readonly AcrossEntry[]): Promise<void> }
    cut.commitAcross = async entries => {
      if (at === "before") throw new Error("cut before the atomic commit")
      await storage.commitAcross!(entries)
      throw new Error("cut after the atomic commit")
    }
    return cut
  }

  /** A store that counts its multi-account commits (the engine's engine-room, not a behaviour). */
  function countingAcross(storage: StoragePort): { storage: StoragePort; calls: () => number } {
    let calls = 0
    const counted = Object.create(storage) as StoragePort & { commitAcross(entries: readonly AcrossEntry[]): Promise<void> }
    counted.commitAcross = async entries => {
      calls++
      return storage.commitAcross!(entries)
    }
    return { storage: counted, calls: () => calls }
  }

  return [
    {
      name: "TRANSFER-1 an allocate and a reclaim move the value exactly once, on whichever commit path the store offers, and a replay writes nothing",
      run: async () => {
        const { storage, raw, deps, bal } = await world()
        const atomic = typeof (raw as { commitAcross?: unknown }).commitAcross === "function"
        // One operation: on a store that can commit across accounts, the transfer goes through it, and a replay does not.
        const counted = atomic ? countingAcross(storage) : undefined
        const use: BillingDeps = counted ? { ...deps, storage: counted.storage } : fallbackDeps(deps)
        const first = await allocate("a1", use)
        eq(first.status, "applied", "the first allocate")
        eq(first.moved, AMOUNT, "moved by the first allocate")
        eq(await bal(parentId), P - AMOUNT, "parent after the allocate")
        eq(await bal(childId), AMOUNT, "child after the allocate")
        if (counted) eq(counted.calls(), 1, "multi-account commits for one allocate")
        const replay = await allocate("a1", use)
        eq(replay.status, "replayed", "the replayed allocate")
        eq(replay.moved, 0, "moved by the replay")
        eq(await bal(parentId), P - AMOUNT, "parent after the replay")
        eq(await bal(childId), AMOUNT, "child after the replay")
        if (counted) eq(counted.calls(), 1, "multi-account commits after the replay")
        eq((await storage.loadEvents(childId)).filter(e => e.id.startsWith("a1:in:")).length, 1, "destination legs written")
        const back = await applyTransfer(use, { kind: "reclaim", ref: "r1", parentId, childId, amount: 1_000 })
        eq(back.status, "applied", "the reclaim")
        eq(await bal(childId), AMOUNT - 1_000, "child after the reclaim")
        const refused = await allocate("a2", use, P * 100)
        eq(refused.status, "refused", "an allocate above the parent's holdings")
        check(await conserved(bal, storage, "a2"), "a refused transfer still holds every unit")
      },
    },
    {
      name: "TRANSFER-2 a cut between the two writes never creates or loses credits: every cut point converges by replay",
      run: async () => {
        // The two-commit path, on every store: the source leg can land alone, but
        // the value stays recorded, and one replay finishes the movement.
        for (const at of ["before-source", "between"] as const) {
          const w = await world()
          const cut = await allocate("cut", fallbackDeps({ ...w.deps, storage: cutTwoCommit(w.storage, at) }))
          eq(cut.status, "uncertain", `a cut ${at} on the two-commit path`)
          eq(cut.moved, 0, "moved by a cut transfer")
          check(await conserved(w.bal, w.storage, "cut"), `the units were not all accounted for after a cut ${at}`)
          const retry = await allocate("cut", w.deps)
          eq(retry.status, at === "between" ? "replayed" : "applied", `the replay after a cut ${at}`)
          eq(await w.bal(parentId), P - AMOUNT, `parent after the replay of a cut ${at}`)
          eq(await w.bal(childId), AMOUNT, `child after the replay of a cut ${at}`)
          eq((await w.storage.loadEvents(childId)).filter(e => e.id.startsWith("cut:in:")).length, 1, `destination legs after the replay of a cut ${at}`)
          const again = await allocate("cut", w.deps)
          eq(again.status, "replayed", `the second replay after a cut ${at}`)
          check(await conserved(w.bal, w.storage, "cut"), `the units were not all accounted for after the replay of a cut ${at}`)
        }
        // The one-operation path, only on a store that implements it: the cut is
        // before or after the whole transfer, never inside it.
        if (typeof (ctx.stores().storage as { commitAcross?: unknown }).commitAcross === "function") {
          for (const at of ["before", "after"] as const) {
            const { storage, deps, bal } = await world()
            const res = await allocate("one", { ...deps, storage: cutAcross(storage, at) })
            eq(res.status, "uncertain", `a cut ${at} the atomic commit`)
            check(await conserved(bal, storage, "one"), `the units were not all accounted for after a cut ${at} the atomic commit`)
            eq(await bal(parentId), at === "before" ? P : P - AMOUNT, `parent after a cut ${at} the atomic commit`)
            eq(await bal(childId), at === "before" ? 0 : AMOUNT, `child after a cut ${at} the atomic commit`)
            const retry = await allocate("one", deps)
            eq(retry.status, at === "before" ? "applied" : "replayed", `the replay after a cut ${at} the atomic commit`)
            eq(await bal(parentId), P - AMOUNT, `parent after the replay of a cut ${at} the atomic commit`)
            eq(await bal(childId), AMOUNT, `child after the replay of a cut ${at} the atomic commit`)
            eq((await storage.loadEvents(childId)).filter(e => e.id.startsWith("one:in:")).length, 1, `destination legs after the replay of a cut ${at} the atomic commit`)
          }
        }
      },
    },
  ]
}
