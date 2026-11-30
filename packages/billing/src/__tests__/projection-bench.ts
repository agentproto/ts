/**
 * Manual bench, NOT a vitest file: what ONE preflight and ONE debit cost on an
 * account of several thousand movements, measured before and after the
 * projection lot (the numbers cited in its pull request come from a run of
 * this file). Run it from the package directory (vite-node ships inside
 * vitest, not as its own bin):
 *
 *   node "$(find ../../node_modules/.pnpm -maxdepth 1 -name 'vite-node@*' | head -1)/node_modules/vite-node/vite-node.mjs" src/__tests__/projection-bench.ts
 *
 * The store is a PROJECTED adapter, the shape a production connector keeps
 * (what the plan's base connector will be): the journal is appended once per
 * commit, the lot projection is maintained in the commit itself (`loadLots`
 * is a read of the lots table, never a fold of the journal), every event
 * with a `correlationId` lands in a per-account key index
 * (`loadEventsByKey` is a lookup in that index, never a scan), and the
 * commit guard checks the lots the commit touches (what a lot table gives),
 * not a fold of the whole journal. This isolates the ENGINE's read path —
 * the part the projection lot changes — from the store's own maintenance,
 * which is identical before and after.
 *
 * Scenarios, all on one account seeded with 6 000 movements (1 000 mints,
 * 5 000 burns, spread over 40 days):
 *   preflight        — the check before the call, fresh key per call, writes nothing
 *   debit first      — a first charge (the replay lookup misses, the draw runs), fresh key per call
 *   debit replay     — the same key again and again (the replay lookup hits)
 *   debit daily-cap  — a first charge under a rolling-day rule that asks for a one-day history window
 *
 * Each scenario: 30 warmup calls, then the median of 3 samples of 100 calls.
 */
import type { Lot, WalletEvent } from "@agentproto/wallet"
import { floorOf } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import { canPay } from "../index.js"
import { loadBillingManifestForTest } from "./cases-kit.js"
import { createDebit, createPreflight, createPricer, type DebitRule, type UsageConfig, type UsageEvent } from "../spend/index.js"
import { ManualClock } from "../testing/index.js"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const DAY_MS = 86_400_000
const ASSET = "DEMO_CREDITS"
const PART = "DEMO_CREDITS:purchased"
const ACCOUNT = "acct"
const MINTS = 1_000
const BURNS = 5_000
const LOT_SIZE = 100

// One projected store: journal + maintained lots + a key index, per account.
class ProjectedStorage implements StoragePort {
  private journals = new Map<string, WalletEvent[]>()
  private lots = new Map<string, Map<string, Lot>>()
  private byKey = new Map<string, Map<string, WalletEvent[]>>()
  private locks = new Map<string, Promise<void>>()
  private scope: { account: string; staged: WalletEvent[] } | undefined

  /** Apply one event's lot deltas to a lot map (the fold's per-event half). */
  private apply(lots: Map<string, Lot>, e: WalletEvent): void {
    switch (e.kind) {
      case "mint":
      case "convert_in":
        lots.set(e.lotId, { id: e.lotId, accountId: e.accountId, asset: e.asset, partitionId: e.partitionId, restriction: e.restriction, original: e.amount, remaining: e.amount, reserved: 0, expiresAt: e.expiresAt, floor: e.floor, pegAtGrant: e.pegAtGrant, sourceEventId: e.id, status: "active", createdAt: e.occurredAt })
        break
      case "burn":
      case "convert_out":
      case "transfer": {
        const lot = lots.get(e.lotId)
        if (lot) lot.remaining -= e.amount
        break
      }
      case "repay": {
        const lot = lots.get(e.lotId)
        if (lot) lot.remaining += e.amount
        break
      }
      case "reserve": {
        const lot = lots.get(e.lotId)
        if (lot) lot.reserved += e.amount
        break
      }
      case "capture": {
        const lot = lots.get(e.lotId)
        if (lot) {
          lot.remaining -= e.amount
          lot.reserved -= e.amount
        }
        break
      }
      case "release": {
        const lot = lots.get(e.lotId)
        if (lot) lot.reserved -= e.amount
        break
      }
    }
  }

  private index(accountId: string, events: readonly WalletEvent[]): void {
    let keys = this.byKey.get(accountId)
    for (const e of events) {
      if (e.correlationId === undefined) continue
      keys ??= this.byKey.set(accountId, new Map()).get(accountId)!
      const list = keys.get(e.correlationId) ?? []
      list.push(e)
      keys.set(e.correlationId, list)
    }
  }

  private guard(have: ReadonlyMap<string, Lot>, events: readonly WalletEvent[]): void {
    // The per-lot guard of a projected store, what a lots table gives a real
    // adapter: the affected lots only, never a fold of the whole journal
    // (the reference in-memory adapter folds — a store with a lot table
    // checks the rows the commit touches).
    const touched = new Map<string, Lot>()
    const exists = new Set(have.keys())
    for (const e of events) {
      if (e.kind === "mint" || e.kind === "convert_in") {
        if (exists.has(e.lotId)) throw new Error(`lot ${e.lotId} already exists`)
        exists.add(e.lotId)
        continue
      }
      const base = have.get(e.lotId)
      if (base && !touched.has(e.lotId)) touched.set(e.lotId, { ...base })
    }
    for (const e of events) this.apply(touched, e)
    for (const lot of touched.values()) if (lot.remaining - lot.reserved < floorOf(lot.floor)) throw new Error(`overdraw on lot ${lot.id}`)
  }

  private effective(accountId: string): WalletEvent[] {
    const staged = this.scope && this.scope.account === accountId ? this.scope.staged : []
    return [...(this.journals.get(accountId) ?? []), ...staged]
  }

  private async lock<T>(accountId: string, body: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(accountId) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    this.locks.set(accountId, prev.then(() => held))
    await prev
    try {
      return await body()
    } finally {
      release()
    }
  }

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    return this.effective(accountId)
  }

  /** The maintained projection, as COPIES, with the unit's staged deltas applied. */
  private effectiveLots(accountId: string): Map<string, Lot> {
    const out = new Map<string, Lot>()
    for (const lot of this.lots.get(accountId)?.values() ?? []) out.set(lot.id, { ...lot })
    if (this.scope && this.scope.account === accountId) for (const e of this.scope.staged) this.apply(out, e)
    return out
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    // A read of the maintained projection — the unit's staged deltas included
    // on copies, so the flush stays the one writer of the stored lots.
    return [...this.effectiveLots(accountId).values()]
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup: the key index, never a scan of the journal. A
    // store without an index filters the journal — same answer, its cost.
    const staged = this.scope && this.scope.account === accountId ? this.scope.staged.filter(e => e.correlationId === key) : []
    return [...(this.byKey.get(accountId)?.get(key) ?? []), ...staged]
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    if (this.scope) {
      if (this.scope.account !== accountId) throw new Error(`unit is for account ${this.scope.account}`)
      this.guard(this.effectiveLots(accountId), events)
      this.scope.staged.push(...events)
      return
    }
    await this.lock(accountId, async () => {
      this.guard(this.effectiveLots(accountId), events)
      const journal = this.journals.get(accountId) ?? []
      this.journals.set(accountId, [...journal, ...events])
      const lots = this.lots.get(accountId) ?? new Map()
      for (const e of events) this.apply(lots, e)
      this.lots.set(accountId, lots)
      this.index(accountId, events)
    })
  }

  async spendableBalance(accountId: string, asset: string): Promise<number> {
    let total = 0
    for (const lot of await this.loadLots(accountId)) {
      if (lot.asset !== asset) continue
      if (lot.expiresAt !== undefined && lot.expiresAt <= NOW) continue
      total += lot.remaining - lot.reserved
    }
    return total
  }

  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    if (this.scope) {
      if (this.scope.account !== accountId) throw new Error(`unit is for account ${this.scope.account}`)
      return unit()
    }
    return this.lock(accountId, async () => {
      this.scope = { account: accountId, staged: [] }
      try {
        const out = await unit()
        const staged = this.scope.staged
        // No re-validation at the flush: the lock (the account row) is held
        // for the whole unit, and every staged write was guarded when the
        // commit that staged it ran — the two serialization mechanisms of
        // the reference adapter are not this bench's subject.
        const journal = this.journals.get(accountId) ?? []
        this.journals.set(accountId, [...journal, ...staged])
        const lots = this.lots.get(accountId) ?? new Map()
        for (const e of staged) this.apply(lots, e)
        this.lots.set(accountId, lots)
        this.index(accountId, staged)
        return out
      } finally {
        this.scope = undefined
      }
    })
  }
}

// The seed: MINTS lots of LOT_SIZE, then BURNS burns of 1, five per lot, all
// spread over 40 days so a one-day history window covers only a small tail.
async function seed(store: ProjectedStorage): Promise<void> {
  const span = 40 * DAY_MS
  const at = (i: number, of: number) => NOW - span + Math.floor((i * span) / of)
  const events: WalletEvent[] = []
  for (let i = 0; i < MINTS; i++) {
    events.push({ id: `seed-mint-${i}`, accountId: ACCOUNT, kind: "mint", asset: ASSET, partitionId: PART, restriction: [], amount: LOT_SIZE, lotId: `L${i}`, occurredAt: at(i, MINTS) })
  }
  for (let i = 0; i < BURNS; i++) {
    events.push({ id: `seed-burn-${i}:burn:L${Math.floor(i / 5)}`, accountId: ACCOUNT, kind: "burn", asset: ASSET, partitionId: PART, restriction: [], amount: 1, lotId: `L${Math.floor(i / 5)}`, correlationId: `seed-${i}`, occurredAt: at(MINTS + i, MINTS + BURNS) })
  }
  // Commit in chunks: the seed is not what this bench measures, and the
  // journal array copy of each append is the honest per-commit cost.
  for (let i = 0; i < events.length; i += 500) await store.commit(ACCOUNT, events.slice(i, i + 500))
}

async function measure(name: string, calls: number, run: (i: number) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < 30; i++) await run(i)
  const samples: number[] = []
  for (let s = 0; s < 3; s++) {
    const t0 = performance.now()
    for (let i = 0; i < calls; i++) await run(s * calls + i)
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  const median = samples[1]!
  const perCallUs = (median / calls) * 1_000
  console.log(`${name.padEnd(22)} ${(median.toFixed(1) + " ms").padStart(10)} / ${calls} calls   ${perCallUs.toFixed(0).padStart(7)} µs/call`)
}

async function main(): Promise<void> {
  const manifest = loadBillingManifestForTest("demo")
  const usage: UsageConfig = { categories: [{ id: "llm", match: { kind: "llm" }, cost: { source: "measured" }, margin: 1 }] }
  const clock = new ManualClock(NOW)
  const store = new ProjectedStorage()
  await seed(store)
  const events = await store.loadEvents(ACCOUNT)
  const lots = await store.loadLots(ACCOUNT)
  console.log(`projected store: ${events.length} movements, ${lots.length} lots, spendable ${await store.spendableBalance(ACCOUNT, ASSET)} minor\n`)

  const pricer = createPricer({ manifest, usage })
  const preflight = createPreflight({ manifest, storage: store, clock, pricer, directory: { get: async id => (id === ACCOUNT ? { id, parentId: null } : null) } })
  const event = (key: string): UsageEvent => ({ kind: "llm", key, accountId: ACCOUNT, providerCost: { amount: 1, currency: "USD" } })

  const plain = createDebit({ storage: store, clock }, { asset: ASSET })
  const capped = createDebit({ storage: store, clock }, {
    asset: ASSET,
    rules: [{
      name: "daily-cap",
      history: { sinceMs: DAY_MS },
      decide: ctx => {
        const since = ctx.now - DAY_MS
        const spent = ctx.history.filter(e => e.kind === "burn" && e.occurredAt > since).reduce((s, e) => s + e.amount, 0)
        return spent + ctx.requested > 500 ? { refuse: "daily cap reached" } : undefined
      },
    } satisfies DebitRule],
  })

  await measure("preflight", 100, async i => preflight.preflight(event(`p${i}`)))
  await measure("debit first", 100, async i => plain.debit({ accountId: ACCOUNT, key: `d${i}`, amount: 1, shortfall: "absorb" }))
  await measure("debit replay", 100, async () => plain.debit({ accountId: ACCOUNT, key: "same-key", amount: 1, shortfall: "absorb" }))
  await measure("debit daily-cap", 100, async i => capped.debit({ accountId: ACCOUNT, key: `c${i}`, amount: 1, shortfall: "absorb" }))

  // Correctness of the projection, asserted so the numbers are not from a
  // broken store: the lots table and a fold of the journal must agree.
  const { fold } = await import("@agentproto/wallet")
  const folded = fold(events, NOW)
  const live = lots
  if (folded.length !== live.length) throw new Error(`projection drift: ${folded.length} folded lots against ${live.length} stored`)
  for (const l of folded) {
    const s = live.find(x => x.id === l.id)
    if (!s || s.remaining !== l.remaining || s.reserved !== l.reserved) throw new Error(`projection drift on lot ${l.id}`)
  }
  // The replay lookup finds exactly what a scan would.
  const scan = (await store.loadEvents(ACCOUNT)).filter(e => e.correlationId === "seed-42")
  if ((await store.loadEventsByKey(ACCOUNT, "seed-42")).length !== scan.length) throw new Error("key lookup disagrees with a scan")
  console.log("\nprojection agrees with the fold; the key lookup agrees with a scan")
}

await main()
