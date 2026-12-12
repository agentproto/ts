/**
 * The cap store: the counters of A-CAP (AIP-74 clause 11, CAP4) with the one
 * atomic operation a refusing cap needs. `CapMeter` stays the read side (sum, has);
 * `BillingCapStore` adds `admit` (check and count in one operation across
 * processes) and `get` (the stored row of a key, hash included).
 */
import { canonical, decimalOfNumber, type Decimal } from "../decimal.js"
import type { CapEntry, CapMeasure, CapMeter, CapQuery } from "./caps.js"

/** A refusing cap of scope `account` or `platform`, resolved by the caller for this action. */
export interface CapAdmissionCap {
  id: string
  scope: "account" | "platform"
  measure: CapMeasure
  /** `max` or `above`: the sum including the candidate may equal it, not exceed it. */
  limit: number
  /** Window start (ms), lower boundary INCLUDED; 0 counts all history. */
  since: number
  /** Only these categories, in the candidate and in the history. Absent: all. */
  categories?: readonly string[]
}

export interface CapAdmission {
  /** Action (idempotency) key. */
  key: string
  accountId: string
  categoryId: string
  /** The admission clock (ms): stored as `admitted_at`, never the database's now(). */
  at: number
  credits: number
  providerCost: number
  requestHash: string
  /** Count this admission as a reservation at an estimate, to be `settle`d or `release`d later. */
  reserve?: boolean
  /** Every applicable refusing cap of scope account or platform. Empty: the action is only recorded. */
  caps: readonly CapAdmissionCap[]
}

/** Where a counted action stands: `reserved` (counted at an estimate), `settled` (counted at its real cost), `released` (counted at 0, the call did not happen). Absent = `settled`. */
export type CapEntryState = "reserved" | "settled" | "released"

/** A counted action with the hash it was admitted under. */
export interface CapRecordedEntry extends CapEntry {
  requestHash: string
  /** Absent for an action admitted outright (`settled`); present for a reservation and for a released one. */
  state?: CapEntryState
}

export type CapAdmitResult =
  /** Admitted and counted once. `replayed`: the key was already admitted, nothing was evaluated or counted again. */
  | { status: "admitted"; replayed: boolean; entry: CapRecordedEntry }
  /** A refusing cap would be crossed: nothing was written. */
  | { status: "refused"; capId: string; value: number; limit: number }
  /** The key is admitted under another request hash: refused as a conflict, nothing changed. */
  | { status: "conflict"; storedHash: string }

export interface BillingCapStore extends CapMeter {
  /**
   * CAP4: for the given caps, check and count this admission as ONE atomic operation across
   * processes and connections, serialized per shared scope (platform admissions of different
   * accounts included). A replay of an admitted key with the same hash answers the stored row before
   * any cap is evaluated; the same key with another hash is a conflict; a refusal writes nothing.
   */
  admit(admission: CapAdmission): Promise<CapAdmitResult>
  /** The stored row of an action key, or null (a refused attempt leaves nothing). */
  get(key: string): Promise<CapRecordedEntry | null>
}

/** The real cost of a reserved action, known once the call ended. */
export interface CapSettlement {
  key: string
  credits: number
  providerCost: number
}

export type CapSettleResult =
  /** The row now counts the real cost. `replayed`: it was already settled at these exact amounts. `previous`: what it counted before. */
  | { status: "settled"; replayed: boolean; previous: { credits: number; providerCost: number }; entry: CapRecordedEntry }
  | { status: "not_found" }
  /** Settled at other amounts, or released: nothing changed. */
  | { status: "conflict"; state: CapEntryState }

export type CapReleaseResult =
  | { status: "released"; replayed: boolean; previous: { credits: number; providerCost: number } }
  | { status: "not_found" }
  /** Already settled: a real cost cannot be released. */
  | { status: "conflict"; state: CapEntryState }

/**
 * A cap store that can correct a reservation after the fact. `admit` with `reserve: true` counts an
 * estimate; `settle` replaces it with the real cost (never refused: the money is spent, so it reports
 * what it did and the engine reports the caps now crossed); `release` drops it to 0 when the call
 * did not happen. Each is idempotent per key and atomic with the admissions that read the same totals.
 * The row keeps its admission time: a settled cost sits where its reservation sat in the window.
 */
export interface SettleableCapStore extends BillingCapStore {
  settle(settlement: CapSettlement): Promise<CapSettleResult>
  release(key: string): Promise<CapReleaseResult>
}

/** A measure as the canonical decimal string of the request hash and of the stored numeric. */
export function capDecimal(n: number): string {
  const d = decimalOfNumber(n)
  if (d === null) throw new RangeError(`Invalid cap measure: ${String(n)} (expected a finite number, 0 or more)`)
  return canonical(d)
}

/**
 * The request hash (clause 11): SHA-256, lowercase hex, over the UTF-8 text of account, category,
 * credits, provider cost in that order joined by a newline, each measure a canonical decimal string
 * (no exponent, no plus sign, no trailing zeros: `1.50` is `1.5`, zero is `0`).
 */
export async function capRequestHash(input: { accountId: string; categoryId: string; credits: number; providerCost: number }): Promise<string> {
  const text = [input.accountId, input.categoryId, capDecimal(input.credits), capDecimal(input.providerCost)].join("\n")
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("")
}

/** The hash is the one of the fields it covers: a caller cannot store a row whose hash says otherwise. */
export async function assertAdmissionHash(a: { accountId: string; categoryId: string; credits: number; providerCost: number; requestHash: string }): Promise<void> {
  if (a.requestHash !== (await capRequestHash(a))) throw new RangeError("Invalid request hash: it is not the canonical SHA-256 of account, category, credits and provider cost")
}

const toDecimal = (n: number): Decimal => {
  const d = decimalOfNumber(n)
  if (d === null) throw new RangeError(`Invalid cap measure: ${String(n)}`)
  return d
}

/** Exact comparison of a sum of numbers with a limit, in scaled integers (no float noise, no epsilon). */
export function exceeds(values: readonly number[], limit: number): boolean {
  const ds = [...values, limit].map(toDecimal)
  const scale = Math.max(...ds.map(d => d.scale))
  const at = (d: Decimal) => d.int * 10n ** BigInt(scale - d.scale)
  const total = ds.slice(0, -1).reduce((t, d) => t + at(d), 0n)
  return total > at(ds[ds.length - 1]!)
}

/** Reference implementation: single process, atomic because nothing awaits between the check and the write. */
export function createMemoryCapStore(): SettleableCapStore {
  const rows = new Map<string, CapRecordedEntry>()
  const sumOf = (q: CapQuery): number => {
    let t = 0
    for (const e of rows.values()) {
      if (e.at < q.since) continue
      if (q.accountId !== undefined && e.accountId !== q.accountId) continue
      if (q.categories && !q.categories.includes(e.categoryId)) continue
      if (q.excludeKey !== undefined && e.key === q.excludeKey) continue
      t += q.measure === "credits" ? e.credits : e.providerCost
    }
    return t
  }
  return {
    async add(entry) {
      // the hash first: no await between the existence check and the write, so a key is recorded once
      const requestHash = await capRequestHash(entry)
      if (rows.has(entry.key)) return
      rows.set(entry.key, { ...entry, requestHash })
    },
    has: key => rows.has(key),
    sum: sumOf,
    async get(key) {
      const row = rows.get(key)
      return row ? { ...row } : null
    },
    async admit(a) {
      await assertAdmissionHash(a)
      const stored = rows.get(a.key)
      if (stored) return stored.requestHash === a.requestHash ? { status: "admitted", replayed: true, entry: { ...stored } } : { status: "conflict", storedHash: stored.requestHash }
      for (const cap of a.caps) {
        const mine = cap.measure === "credits" ? a.credits : a.providerCost
        const values: number[] = [mine]
        for (const e of rows.values()) {
          if (e.at < cap.since) continue
          if (cap.scope === "account" && e.accountId !== a.accountId) continue
          if (cap.categories && !cap.categories.includes(e.categoryId)) continue
          values.push(cap.measure === "credits" ? e.credits : e.providerCost)
        }
        if (exceeds(values, cap.limit)) return { status: "refused", capId: cap.id, value: values.reduce((t, v) => t + v, 0), limit: cap.limit }
      }
      const entry: CapRecordedEntry = { key: a.key, accountId: a.accountId, categoryId: a.categoryId, at: a.at, credits: a.credits, providerCost: a.providerCost, requestHash: a.requestHash, ...(a.reserve ? { state: "reserved" as const } : {}) }
      rows.set(a.key, entry)
      return { status: "admitted", replayed: false, entry: { ...entry } }
    },
    async settle(s) {
      capDecimal(s.credits)
      capDecimal(s.providerCost)
      const row = rows.get(s.key)
      if (!row) return { status: "not_found" }
      const previous = { credits: row.credits, providerCost: row.providerCost }
      if (row.state === "reserved") {
        const { state: _reserved, ...rest } = row
        const settled: CapRecordedEntry = { ...rest, credits: s.credits, providerCost: s.providerCost } // settled = no state
        rows.set(s.key, settled)
        return { status: "settled", replayed: false, previous, entry: { ...settled } }
      }
      if (row.state === undefined && row.credits === s.credits && row.providerCost === s.providerCost) return { status: "settled", replayed: true, previous, entry: { ...row } }
      return { status: "conflict", state: row.state ?? "settled" }
    },
    async release(key) {
      const row = rows.get(key)
      if (!row) return { status: "not_found" }
      const previous = { credits: row.credits, providerCost: row.providerCost }
      if (row.state === "reserved") {
        rows.set(key, { ...row, credits: 0, providerCost: 0, state: "released" })
        return { status: "released", replayed: false, previous }
      }
      if (row.state === "released") return { status: "released", replayed: true, previous }
      return { status: "conflict", state: "settled" }
    },
  }
}
