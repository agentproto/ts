/**
 * Holds on the AIP-49 journal: reserve before a metered action, settle at the
 * real cost capped to what was reserved, release when the action fails or the
 * process dies. Verbs are the journal's own: `reserve`, `capture`, `release`.
 *
 *   hold        -> `reserve` on the lots that can pay (owned first, the overdraft last, then soonest expiry, then oldest)
 *   settle      -> `capture` min(actual, reserved), `release` the rest (one commit)
 *   release     -> `release` everything that is still held
 *   sweep       -> release the holds a crash left open, on one account
 *   sweepAll    -> the same, on every account at once, through the store's
 *                  open-reservations index (the host application's sweep index);
 *                  `listOpenReservations` is the same index as a query
 *   reconcile   -> what the journal proves about one hold (never a guess)
 *
 * Invariants the host's rules cannot bypass (the host decides amounts, this executes):
 *   - a hold never takes more than the account can spend (no negative balance);
 *   - settle never captures more than was reserved, whatever the caller passes;
 *     the reserved amounts are read from the journal, not from the `HoldRef`;
 *   - one key, one effect: replaying hold, settle or release writes nothing twice;
 *   - a write whose outcome is unknown (the journal threw) answers `uncertain`:
 *     never authorizes work, never counts as paid or given back. Replay with the
 *     same key, or `reconcile`, to learn what landed.
 *
 * Every event id derives from the caller's `key`, so a replay of any step
 * writes nothing twice. Nothing here prices anything: the caller converts
 * usage into minor units of the asset.
 */
import { fold, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import { serial } from "../payment.js"
import { planCompensation } from "../overdraft.js"
import type { CauseEvent } from "../ports.js"
import { availableOn, drawOrder } from "./order.js"

export interface HoldDeps {
  storage: StoragePort
  clock: ClockPort
}

export interface HoldOptions {
  /** The asset the hold draws on (minor units). */
  asset: string
  /** Narrows which lots may be held (e.g. by partition). Default: every live lot of the asset. */
  lotFilter?: (lot: Lot) => boolean
  /** Share of the reserve spent from which `checkpoint` answers `warn`. Default: never warns (the policy is the host's). */
  warnAt?: number
  /** Share of the reserve spent from which `checkpoint` answers `cutoff`. Default 1: the reserve is spent. */
  cutoffAt?: number
  /** When the account cannot cover the whole amount, hold what it has if that is at least this much. Default: all or nothing. */
  minToStart?: number
}

export interface HoldDraw {
  lotId: string
  partitionId: string
  restriction: WalletEvent["restriction"]
  amount: number
}

/** What the caller keeps between `hold` and `settle`. Serializable. */
export interface HoldRef {
  holdId: string
  accountId: string
  asset: string
  reserved: number
  draws: HoldDraw[]
  createdAt: number
}

/**
 * One open reservation, wherever it is: the store's index answers one for
 * every hold that is still open, on any account.
 */
export interface OpenReservation {
  accountId: string
  /** The hold's idempotency key: the `correlationId` of its reserve events. */
  holdId: string
  /** When the reservation was taken: the first reserve event's `occurredAt`. */
  occurredAt: number
}

/**
 * The store's index of open reservations, the sweep index of the host
 * application: every hold that is still open, across every account. A store
 * answers from an index (status, age) and never by scanning the journals; a
 * store without it keeps the per-account `sweep` and answers `unsupported` to
 * the global verbs.
 */
export interface ReservationsIndex {
  /** Every open reservation across every account, oldest first. */
  listOpenReservations(): Promise<OpenReservation[]>
}

/** `unsupported`: the store keeps no open-reservations index. */
export type OpenReservationsResult = { status: "ok"; reservations: OpenReservation[] } | { status: "unsupported" }

/** The holds a global sweep closed. `unsupported`: the store keeps no open-reservations index. */
export type SweepAllResult = { status: "ok"; swept: OpenReservation[] } | { status: "unsupported" }

/**
 * `ok` stays the single gate for starting work: only `status: "reserved"` has `ok: true`.
 * `uncertain` (the journal threw, the write may or may not have landed) is `ok: false`.
 */
export type HoldResult =
  | { ok: true; status: "reserved"; hold: HoldRef; replayed: boolean }
  | { ok: false; status: "denied"; reason: "insufficient_funds" | "invalid_amount" | "key_conflict" }
  | { ok: false; status: "uncertain"; reason: "outcome_unknown" }

export interface SettleResult {
  /**
   * `confirmed`: money was captured; `released`: nothing was captured, the reserve went back;
   * `absent`: nothing was ever reserved under this key, nothing was written (not a release: `reconcile`
   * agrees, it answers `absent` too; the usage is `overrun`, still to be debited by the caller);
   * `uncertain`: the journal threw and the outcome is unknown. Then `charged`, `released` and
   * `overrun` are 0 and prove nothing: replay with the same hold, or `reconcile`.
   */
  status: "confirmed" | "released" | "absent" | "uncertain"
  /** Captured: min(actual, reserved). */
  charged: number
  /** Given back to the account. */
  released: number
  /** Usage above the reserve, never captured here: the caller debits it (or absorbs it) through its own path. */
  overrun: number
  replayed: boolean
}

/** What the journal proves about a hold. `absent`: no event carries this key. */
export interface ReconcileResult {
  status: "reserved" | "confirmed" | "released" | "absent"
}

export type CheckpointAction = "continue" | "warn" | "cutoff"

export interface HoldEngine {
  /** `key` must be unique per hold (it is the idempotency key): the same key again replays the first hold, on another asset it is refused with `key_conflict`. */
  hold(req: { accountId: string; key: string; amount: number }): Promise<HoldResult>
  /** Pure: where `spent` stands against what is reserved. A hold of 0 never warns or cuts. */
  checkpoint(hold: HoldRef, spent: number): { action: CheckpointAction; spent: number; reserved: number }
  settle(hold: HoldRef, actual: number): Promise<SettleResult>
  release(hold: HoldRef): Promise<SettleResult>
  /** Release every hold on the account that is still open and older than `olderThanMs`. Returns their keys. */
  sweep(accountId: string, opts: { olderThanMs: number }): Promise<string[]>
  /** The open reservations of every account, oldest first, read through the store's index. `unsupported` when the store keeps no index. */
  listOpenReservations(): Promise<OpenReservationsResult>
  /**
   * Release every hold older than `olderThanMs` on EVERY account, and return what was closed.
   * `unsupported` when the store keeps no open-reservations index: the per-account `sweep` still works.
   */
  sweepAll(opts: { olderThanMs: number }): Promise<SweepAllResult>
  /** The state of one hold, read from the journal by its key. Proof only: a hold nothing wrote is `absent`, never assumed. */
  reconcile(accountId: string, holdId: string): Promise<ReconcileResult>
}

const reserveId = (key: string, lotId: string) => `${key}:reserve:${lotId}`
const captureId = (key: string, lotId: string) => `${key}:capture:${lotId}`
const releaseId = (key: string, lotId: string) => `${key}:release:${lotId}`

function drawsOf(events: WalletEvent[], key: string): HoldDraw[] {
  return events
    .filter(e => e.kind === "reserve" && e.correlationId === key)
    .map(e => ({ lotId: e.lotId, partitionId: e.partitionId, restriction: e.restriction, amount: e.amount }))
}

export function createHolds(deps: HoldDeps, opts: HoldOptions): HoldEngine {
  const warnAt = opts.warnAt
  const cutoffAt = opts.cutoffAt ?? 1
  // A metered action is the cost of the agent existing, never a chosen payment: always passive.
  const intent = "passive" as const
  const lane = (accountId: string) => `spend:${accountId}`

  // The store's open-reservations index, when it keeps one (the host application's sweep index).
  const openList = (): Promise<OpenReservation[] | undefined> => {
    const s = deps.storage as Partial<ReservationsIndex>
    return typeof s.listOpenReservations === "function" ? s.listOpenReservations.call(deps.storage) : Promise.resolve(undefined)
  }

  async function close(hold: HoldRef, actual: number): Promise<SettleResult> {
    // Invariant: never guess an amount. A non-number would capture 0 or everything.
    if (typeof actual !== "number" || Number.isNaN(actual)) throw new RangeError("settle: actual must be a number")
    return serial(lane(hold.accountId), async () => {
      // One unit per account (STORE-CONC); a unit that fails answers
      // `uncertain`, the one honest answer when the write may have landed.
      try {
        return await deps.storage.withAccount(hold.accountId, async () => {
          const events = await deps.storage.loadEvents(hold.accountId)
          const mine = events.filter(e => e.correlationId === hold.holdId)
          const done = mine.filter(e => e.kind === "capture" || e.kind === "release")
          if (done.length > 0) {
            const charged = done.filter(e => e.kind === "capture").reduce((s, e) => s + e.amount, 0)
            const released = done.filter(e => e.kind === "release").reduce((s, e) => s + e.amount, 0)
            return { status: charged > 0 ? "confirmed" : "released", charged, released, overrun: Math.max(0, Math.floor(actual) - charged), replayed: true }
          }
          const reserved = drawsOf(mine, hold.holdId)
          const total = reserved.reduce((s, d) => s + d.amount, 0)
          if (total === 0) return { status: "absent", charged: 0, released: 0, overrun: Math.max(0, Math.floor(actual)), replayed: false }
          const now = deps.clock.nowMs()
          let toCapture = Math.min(Math.max(0, Math.floor(actual)), total)
          const out: WalletEvent[] = []
          for (const d of reserved) {
            const cap = Math.min(toCapture, d.amount)
            toCapture -= cap
            const rel = d.amount - cap
            const base = { accountId: hold.accountId, asset: hold.asset, partitionId: d.partitionId, restriction: d.restriction, lotId: d.lotId, correlationId: hold.holdId, intent, occurredAt: now }
            if (cap > 0) out.push({ ...base, id: captureId(hold.holdId, d.lotId), kind: "capture", amount: cap })
            if (rel > 0) out.push({ ...base, id: releaseId(hold.holdId, d.lotId), kind: "release", amount: rel })
          }
          // O3: a hold that settles into owned credits compensates a standing debt in the same commit (same write).
          const toWrite = [...(out as CauseEvent[]), ...planCompensation(events as CauseEvent[], out as CauseEvent[], hold.holdId, hold.accountId, now)]
          await deps.storage.commit(hold.accountId, toWrite)
          const charged = out.filter(e => e.kind === "capture").reduce((s, e) => s + e.amount, 0)
          return { status: charged > 0 ? "confirmed" : "released", charged, released: total - charged, overrun: Math.max(0, Math.floor(actual) - charged), replayed: false }
        })
      } catch {
        // The write may have landed before the error: say so instead of guessing.
        return { status: "uncertain", charged: 0, released: 0, overrun: 0, replayed: false }
      }
    })
  }

  return {
    async hold({ accountId, key, amount }) {
      if (!Number.isFinite(amount) || amount <= 0) return { ok: false, status: "denied", reason: "invalid_amount" }
      const want = Math.floor(amount)
      return serial(lane(accountId), async () => {
        // One unit per account (STORE-CONC); a unit that fails answers
        // `uncertain`: the reservation may have landed, and no work may be
        // authorized on it.
        try {
          return await deps.storage.withAccount(accountId, async () => {
            const events = await deps.storage.loadEvents(accountId)
            const have = events.filter(e => e.kind === "reserve" && e.correlationId === key)
            if (have.length > 0) {
              // One key, one hold: a key already used for another asset is a caller bug, never a replay.
              if (have.some(e => e.asset !== opts.asset)) return { ok: false as const, status: "denied" as const, reason: "key_conflict" as const }
              const draws = drawsOf(have, key)
              return { ok: true as const, status: "reserved" as const, replayed: true, hold: { holdId: key, accountId, asset: opts.asset, reserved: draws.reduce((s, d) => s + d.amount, 0), draws, createdAt: have[0]!.occurredAt } }
            }
            const now = deps.clock.nowMs()
            const lots = fold(events, now)
              .filter(l => l.asset === opts.asset && availableOn(l, now) > 0 && (opts.lotFilter?.(l) ?? true))
              .sort(drawOrder)
            const spendable = lots.reduce((s, l) => s + availableOn(l, now), 0)
            const take = spendable >= want ? want : opts.minToStart !== undefined && spendable >= opts.minToStart && spendable > 0 ? spendable : 0
            if (take === 0) return { ok: false as const, status: "denied" as const, reason: "insufficient_funds" as const }
            let need = take
            const out: WalletEvent[] = []
            for (const l of lots) {
              if (need <= 0) break
              const part = Math.min(need, availableOn(l, now))
              out.push({ id: reserveId(key, l.id), accountId, kind: "reserve", asset: l.asset, partitionId: l.partitionId, restriction: l.restriction, amount: part, lotId: l.id, correlationId: key, intent, occurredAt: now })
              need -= part
            }
            await deps.storage.commit(accountId, out)
            const draws = drawsOf(out, key)
            return { ok: true as const, status: "reserved" as const, replayed: false, hold: { holdId: key, accountId, asset: opts.asset, reserved: take, draws, createdAt: now } }
          })
        } catch {
          // The reservation may have landed: never authorize work on it; replay the key or reconcile.
          return { ok: false as const, status: "uncertain" as const, reason: "outcome_unknown" as const }
        }
      })
    },

    checkpoint(hold, spent) {
      const reserved = hold.reserved
      if (reserved <= 0) return { action: "continue", spent, reserved }
      if (spent >= reserved * cutoffAt) return { action: "cutoff", spent, reserved }
      if (warnAt !== undefined && spent >= reserved * warnAt) return { action: "warn", spent, reserved }
      return { action: "continue", spent, reserved }
    },

    settle: (hold, actual) => close(hold, actual),
    release: hold => close(hold, 0),

    async reconcile(accountId, holdId) {
      const mine = (await deps.storage.loadEvents(accountId)).filter(e => e.correlationId === holdId)
      if (mine.some(e => e.kind === "capture")) return { status: "confirmed" }
      if (mine.some(e => e.kind === "release")) return { status: "released" }
      if (mine.some(e => e.kind === "reserve")) return { status: "reserved" }
      return { status: "absent" }
    },

    async sweep(accountId, { olderThanMs }) {
      const now = deps.clock.nowMs()
      const events = await deps.storage.loadEvents(accountId)
      const closed = new Set(events.filter(e => e.kind === "capture" || e.kind === "release").map(e => e.correlationId))
      const open = new Map<string, WalletEvent[]>()
      for (const e of events) {
        if (e.kind !== "reserve" || !e.correlationId || closed.has(e.correlationId)) continue
        open.set(e.correlationId, [...(open.get(e.correlationId) ?? []), e])
      }
      const swept: string[] = []
      for (const [key, evs] of open) {
        if (now - evs[0]!.occurredAt < olderThanMs) continue
        const draws = drawsOf(evs, key)
        const r = await close({ holdId: key, accountId, asset: evs[0]!.asset, reserved: draws.reduce((s, d) => s + d.amount, 0), draws, createdAt: evs[0]!.occurredAt }, 0)
        // A hold its owner settled between our read and the close is not ours to report.
        // An uncertain close (the journal keeps failing) leaves the hold open and is not reported either:
        // call `reconcile` on the key to learn its state.
        if (!r.replayed && r.status !== "uncertain") swept.push(key)
      }
      return swept
    },

    async listOpenReservations() {
      const listed = await openList()
      return listed ? { status: "ok" as const, reservations: listed } : { status: "unsupported" as const }
    },

    async sweepAll({ olderThanMs }) {
      const listed = await openList()
      if (!listed) return { status: "unsupported" as const }
      const now = deps.clock.nowMs()
      const swept: OpenReservation[] = []
      for (const o of listed) {
        if (now - o.occurredAt < olderThanMs) continue
        // The index is a projection: what the journal proves wins. Nothing
        // reserved under the key, or a hold its owner already closed, is not
        // ours to sweep; `close` still replays against the journal, so a hold
        // settled between the listing and the close is not reported either.
        const mine = (await deps.storage.loadEvents(o.accountId)).filter(e => e.correlationId === o.holdId)
        const first = mine.find(e => e.kind === "reserve")
        if (!first || mine.some(e => e.kind === "capture" || e.kind === "release")) continue
        const draws = drawsOf(mine, o.holdId)
        const r = await close({ holdId: o.holdId, accountId: o.accountId, asset: first.asset, reserved: draws.reduce((s, d) => s + d.amount, 0), draws, createdAt: first.occurredAt }, 0)
        if (!r.replayed && r.status !== "uncertain") swept.push(o)
      }
      return { status: "ok" as const, swept }
    },
  }
}
