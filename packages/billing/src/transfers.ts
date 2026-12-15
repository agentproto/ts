/**
 * Parent to child allocation (AIP-74 `transfers`, AIP-49 transfer).
 *
 * Two journals are touched, the parent's (a `transfer` leg out of the lot) and
 * the child's (a `mint` carrying the origin lot's expiry, `expiry: inherit`).
 * Both legs carry deterministic ids derived from the transfer's `ref`, so a
 * replay finishes what a crash left half done: the destination leg is rebuilt
 * from the recorded `out` events and committed before the replay is answered.
 *
 * One operation when the store can commit across accounts (`commitAcross`,
 * amendment A-ATOMIC): both legs land together or not at all, and no reader
 * can observe the value gone from the parent and not yet in the child. On a
 * store without it the two legs are two ordered commits, the parent's first.
 * On both paths a write whose outcome is unknown answers `uncertain`, never a
 * guess: replay the same `ref` to learn what landed and finish the movement.
 */
import { fold, type Lot } from "@agentproto/wallet"
import { serial } from "./payment.js"
import type { BillingDeps, CauseEvent } from "./ports.js"
import { planCompensation } from "./overdraft.js"

export interface TransferRequest {
  kind: "allocate" | "reclaim"
  /** Idempotency reference, also the cause of the entries. */
  ref: string
  parentId: string
  childId: string
  amount: number
  at?: number
}

export interface TransferResult {
  moved: number
  status: "applied" | "replayed" | "refused" | "uncertain"
  reason?: string
}

export async function applyTransfer(deps: BillingDeps, req: TransferRequest): Promise<TransferResult> {
  const t = deps.manifest.transfers
  if (!t || !t.allow.includes(req.kind)) return { moved: 0, status: "refused", reason: `transfer '${req.kind}' is not allowed` }
  return serial(`transfer:${req.ref}`, () =>
    // The ref lane keeps one transfer idempotent; the account lane keeps two
    // transfers on the same source from reading the same lots and racing to
    // the overdraw check. A cross-type pair (an allocate and a reclaim on the
    // same two accounts) still interleaves, but only on the destination mint,
    // which cannot overdraw; the store serializes the rest.
    serial(`transfer-account:${req.kind === "allocate" ? req.parentId : req.childId}`, async () => {
      const now = req.at ?? deps.clock.nowMs()
      const [src, dst] = req.kind === "allocate" ? [req.parentId, req.childId] : [req.childId, req.parentId]
      const outId = (lotId: string) => `${req.ref}:out:${lotId}`
      const srcEvents = (await deps.storage.loadEvents(src)) as CauseEvent[]
      const done = srcEvents.filter(e => e.id.startsWith(`${req.ref}:out:`))
      if (done.length > 0) {
        // Replay after a crash between the two commits: the source leg is in, the
        // destination leg may not be. Rebuild it from the recorded outs (deterministic
        // ids) and commit what is missing, so no value leaves the parent journal unminted.
        const dstEvents = (await deps.storage.loadEvents(dst)) as CauseEvent[]
        const haveIn = new Set(dstEvents.map(e => e.id))
        const srcLots = new Map(fold(srcEvents, now).map(l => [l.id, l]))
        const missing: CauseEvent[] = []
        for (const o of done) {
          const inId = `${req.ref}:in:${o.lotId}`
          if (haveIn.has(inId)) continue
          const srcLot = srcLots.get(o.lotId)
          missing.push({
            id: inId,
            accountId: dst,
            kind: "mint",
            asset: o.asset,
            partitionId: o.partitionId,
            restriction: o.restriction,
            amount: o.amount,
            lotId: inId,
            ...(srcLot?.expiresAt !== undefined ? { expiresAt: srcLot.expiresAt } : {}),
            occurredAt: o.occurredAt,
            cause: req.ref,
            origin: o.origin,
          })
        }
        if (missing.length > 0) {
          try {
            // O3: a crash may have left the destination mint uncommitted; compensate on the replay commit too.
            // Anchor to the landed events' time, not replay time: a lot that expired
            // in between must not change which lots compensate, nor the timestamps.
            const landedAt = Math.min(...missing.map(e => e.occurredAt))
            const toWrite = [...missing, ...planCompensation(dstEvents, missing, req.ref, dst, landedAt)]
            await deps.storage.commit(dst, toWrite)
          } catch {
            return { moved: 0, status: "uncertain" as const, reason: "outcome_unknown" }
          }
        }
        return { moved: 0, status: "replayed" as const }
      }
      const allowed = new Set(t.from ?? [])
      const lots: Lot[] = fold(srcEvents, now)
        .filter(l => l.asset === deps.manifest.primaryAsset && (allowed.size === 0 || allowed.has(l.partitionId)))
        .filter(l => !(l.expiresAt !== undefined && l.expiresAt <= now) && l.remaining - l.reserved > 0)
        .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.createdAt - b.createdAt)
      let need = req.amount
      const out: CauseEvent[] = []
      const into: CauseEvent[] = []
      for (const l of lots) {
        if (need <= 0) break
        const take = Math.min(need, l.remaining - l.reserved)
        out.push({ id: outId(l.id), accountId: src, kind: "transfer", asset: l.asset, partitionId: l.partitionId, restriction: l.restriction, amount: take, lotId: l.id, occurredAt: now, cause: req.ref, origin: req.kind })
        into.push({ id: `${req.ref}:in:${l.id}`, accountId: dst, kind: "mint", asset: l.asset, partitionId: l.partitionId, restriction: l.restriction, amount: take, lotId: `${req.ref}:in:${l.id}`, ...(l.expiresAt !== undefined ? { expiresAt: l.expiresAt } : {}), occurredAt: now, cause: req.ref, origin: req.kind })
        need -= take
      }
      if (need > 0) return { moved: 0, status: "refused" as const, reason: `only ${req.amount - need} available` }
      // One operation on a store that commits across accounts (amendment
      // A-ATOMIC); two ordered commits on a store without it, the source first.
      // The legs keep their deterministic ids either way, so a replay converges
      // to the same answers on both paths.
      // O3: credits landing on the destination (allocate in, reclaim back) extinguish
      // a standing debt in the same commit as the entry that landed them.
      const dstEvents = (await deps.storage.loadEvents(dst)) as CauseEvent[]
      const intoWithComp = [...into, ...planCompensation(dstEvents, into, req.ref, dst, now)]
      const across = deps.storage.commitAcross?.bind(deps.storage)
      try {
        if (across) await across([{ accountId: src, events: out }, { accountId: dst, events: intoWithComp }])
        else {
          await deps.storage.commit(src, out)
          await deps.storage.commit(dst, intoWithComp)
        }
      } catch {
        // The write may have landed before the error: never guess, and never
        // throw past a money write. This covers a lost acknowledgement and a
        // rejection alike: at this boundary the two are indistinguishable, and
        // both converge by replaying the same ref (a rejection replays into the
        // same refusal, a lost acknowledgement into the finished movement).
        return { moved: 0, status: "uncertain" as const, reason: "outcome_unknown" }
      }
      return { moved: req.amount, status: "applied" as const }
    }))
}
