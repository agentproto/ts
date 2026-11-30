/**
 * In-memory stand-ins for the ports and a fake payment provider, for tests and
 * for a provider package's own conformance run. No network, no key, no model.
 */
import { fold, spendableBalance, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { ClockPort, SettlementResult, StoragePort } from "@agentproto/wallet/ports"
import type { OpenReservation } from "../spend/index.js"
import type { AccessRecord, BillingStateStore, DeferredFact, PeriodRecord } from "../ports.js"
import { createHmac, timingSafeEqual } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import type { SettlementEvents } from "../contract/settlement.js"
import type { BillingHandle } from "../define-billing-manifest.js"
import { assertKeyMatchesMode, type RailMode } from "../rails.js"
import { assertReturnUrl } from "../return-url.js"
import type {
  CatalogSyncReport,
  CheckoutOutcome,
  CheckoutRequest,
  PortalRequest,
  RailFact,
  SettlementCapabilities,
  SettlementProvider,
  WebhookRequest,
} from "../settlement.js"

/** A clock the test moves by hand. */
export class ManualClock implements ClockPort {
  constructor(private t: number) {}
  now(): Date {
    return new Date(this.t)
  }
  nowMs(): number {
    return this.t
  }
  set(t: number): void {
    this.t = t
  }
  advance(ms: number): void {
    this.t += ms
  }
}

/**
 * The shared backing of several `InMemoryStorage` connections. One instance is
 * one store; every `InMemoryStorage` built over it is one connection to that
 * store - two connections over one `MemoryStore` simulate two processes, the
 * way the STORE-* storage contract cases play a store where an engine's
 * in-process queue cannot reach.
 */
export class MemoryStore {
  /** Journals by account, in occurrence order. */
  readonly journals = new Map<string, WalletEvent[]>()
  /** The per-account lock queue: the account row a unit or a commit holds. */
  private readonly locks = new Map<string, Promise<void>>()

  async lock(accountId: string): Promise<() => void> {
    const prev = this.locks.get(accountId) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    this.locks.set(accountId, prev.then(() => held))
    await prev
    return release
  }

  apply(accountId: string, events: readonly WalletEvent[]): void {
    this.journals.set(accountId, [...(this.journals.get(accountId) ?? []), ...events])
  }
}

export interface InMemoryStorageOptions {
  /** The shared backing: two connections over one `MemoryStore` share one store. */
  store?: MemoryStore
}

/** Journal in memory: folds on every read and refuses a commit that would overdraw a lot (what the Postgres adapter must do). */
export class InMemoryStorage implements StoragePort {
  private readonly store: MemoryStore
  /** The running unit of this connection: staged events, and the account they belong to. */
  private scope: { account: string; staged: WalletEvent[] } | undefined
  /**
   * Units of this connection run one at a time, the way one database
   * connection runs one transaction: a second unit WAITS for the running one
   * instead of clobbering its scope. A pool-backed adapter gives each unit
   * its own connection and they run in parallel; the per-account
   * serialization they share is unchanged.
   */
  private unitQueue: Promise<void> = Promise.resolve()
  /**
   * The account of the running unit WHOSE CHAIN we are in, or undefined
   * outside every unit: only a call from inside the unit's own async chain is
   * a nested call (it joins the same account, is refused on another); a call
   * from a concurrent, unrelated caller is not nested, whatever the timing,
   * and waits on the connection's queue.
   */
  private readonly unitContext = new AsyncLocalStorage<string>()
  constructor(private readonly clock: ClockPort, opts: InMemoryStorageOptions = {}) {
    this.store = opts.store ?? new MemoryStore()
  }
  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    this.assertInUnit(accountId)
    // Staged writes are visible only inside the running unit's own chain;
    // a reader outside it sees the committed journal only.
    const staged = this.unitContext.getStore() === accountId ? this.scope!.staged : []
    return [...(this.store.journals.get(accountId) ?? []), ...staged]
  }
  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(await this.loadEvents(accountId), this.clock.nowMs())
  }
  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup (A-LOOKUP): the reference has no key index, so it
    // filters the journal; a store with an (account, correlationId) index
    // answers the same events from it (the STORE-KEY-LOOKUP exactness).
    this.assertInUnit(accountId)
    return (await this.loadEvents(accountId)).filter(e => e.correlationId === key)
  }
  /** The condition a Postgres adapter must enforce in the transaction: no lot under its floor, no negative hold. */
  private assertFoldable(journal: readonly WalletEvent[]): void {
    for (const lot of fold(journal, this.clock.nowMs())) {
      if (lot.remaining - lot.reserved < (lot.floor === undefined ? 0 : (lot.floor ?? -Infinity))) throw new Error(`overdraw on lot ${lot.id}`)
      if (lot.reserved < 0) throw new Error(`negative hold on lot ${lot.id}`)
    }
  }
  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    // A write from inside the running unit's own chain enlists in it; the
    // unit flush validates again.
    if (this.unitContext.getStore() !== undefined) {
      this.assertInUnit(accountId)
      this.guard([...(this.store.journals.get(accountId) ?? []), ...this.scope!.staged], events)
      this.scope!.staged.push(...events)
      return
    }
    // A concurrent caller of this connection is not inside the running unit:
    // one transaction at a time, its write waits for the unit to end, then
    // takes the account lock like any bare commit.
    if (this.scope) await this.unitQueue
    const release = await this.store.lock(accountId)
    try {
      this.guard(this.store.journals.get(accountId) ?? [], events)
      this.store.apply(accountId, events)
    } finally {
      release()
    }
  }
  async spendableBalance(accountId: string, asset: string): Promise<number> {
    return spendableBalance(fold(await this.loadEvents(accountId), this.clock.nowMs()), asset, this.clock.nowMs())
  }
  /**
   * One unit per account (STORE-CONC): the account is locked for the whole
   * unit, journal writes inside stage, and a throw drops them. The lock-mode
   * reference; the state-enlisting pair is `InMemoryTransactionalStore`.
   */
  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    // A true nested call, from inside the running unit's own chain: the same
    // account joins it, another account is refused (a unit writes one account).
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined) {
      if (inUnit !== accountId) {
        throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
      }
      return unit()
    }
    // Every other call is a concurrent caller, whatever the timing: one unit
    // at a time on this connection, the second waits, it never clobbers the
    // running one's scope.
    const prev = this.unitQueue
    let open!: () => void
    this.unitQueue = new Promise<void>(resolve => (open = resolve))
    await prev
    try {
      const release = await this.store.lock(accountId)
      this.scope = { account: accountId, staged: [] }
      try {
        const out = await this.unitContext.run(accountId, unit)
        const staged = this.scope.staged
        this.guard(this.store.journals.get(accountId) ?? [], staged)
        this.store.apply(accountId, staged)
        return out
      } finally {
        this.scope = undefined
        release()
      }
    } finally {
      open()
    }
  }
  private assertInUnit(accountId: string): void {
    const inUnit = this.unitContext.getStore()
    if (inUnit !== undefined && inUnit !== accountId) {
      throw new Error(`a unit is open for ${inUnit}: another account (${accountId}) cannot be written inside it`)
    }
  }
  /** The commit guard: duplicate event ids, then a lot created once (STORE-MINT-ONCE), then the shared fold validator. */
  private guard(have: WalletEvent[], events: readonly WalletEvent[]): void {
    const ids = new Set(have.map(e => e.id))
    for (const e of events) if (ids.has(e.id)) throw new Error(`duplicate event id ${e.id}`)
    const lotIds = new Set(have.filter(e => e.kind === "mint" || e.kind === "convert_in").map(e => e.lotId))
    for (const e of events) {
      if (e.kind !== "mint" && e.kind !== "convert_in") continue
      if (lotIds.has(e.lotId)) throw new Error(`lot ${e.lotId} already exists`)
      lotIds.add(e.lotId)
    }
    this.assertRepays(have, events)
    this.assertFoldable([...have, ...events])
  }
  /** STORE-REPAY-GUARD, event by event: a floor negative or null, and a remaining that stays at most 0. */
  private assertRepays(have: readonly WalletEvent[], events: readonly WalletEvent[]): void {
    const seen = [...have]
    for (const e of events) {
      if (e.kind === "repay") {
        const lot = fold(seen, this.clock.nowMs()).find(l => l.id === e.lotId)
        if (!lot) throw new Error(`repay on unknown lot ${e.lotId}`)
        if (lot.floor === undefined || (lot.floor !== null && lot.floor >= 0)) throw new Error(`repay on lot ${lot.id}: its floor is not short`)
        if (lot.remaining + e.amount > 0) throw new Error(`repay on lot ${lot.id} would pass above 0`)
      }
      seen.push(e)
    }
  }
  /**
   * The multi-account commit (amendment A-ATOMIC), the way a transactional
   * adapter must do it: the events of every account land together or none does.
   * Everything is validated on the merged journals first, so a failure writes
   * nothing anywhere. The per-account serialization is one and the same: it
   * takes every touched account's lock (sorted, so two multi-account commits
   * cannot deadlock), which is the lock a `withAccount` unit holds (STORE-CONC),
   * and it is refused inside a running unit, which writes one account.
   */
  async commitAcross(entries: ReadonlyArray<{ accountId: string; events: readonly WalletEvent[] }>): Promise<void> {
    if (this.unitContext.getStore() !== undefined) {
      throw new Error(`a unit is open for ${this.unitContext.getStore()}: a multi-account commit cannot run inside it`)
    }
    // Not inside a unit: a concurrent caller waits for the running unit's
    // transaction first, one at a time on this connection.
    if (this.scope) await this.unitQueue
    const merged = new Map<string, WalletEvent[]>()
    for (const { accountId, events } of entries) merged.set(accountId, [...(merged.get(accountId) ?? []), ...events])
    const releases: (() => void)[] = []
    try {
      for (const accountId of [...merged.keys()].sort()) releases.push(await this.store.lock(accountId))
      const next = new Map<string, WalletEvent[]>()
      for (const [accountId, add] of merged) {
        const have = this.store.journals.get(accountId) ?? []
        // The same guard as `commit`, per account: duplicate event ids, a lot
        // created once, then the fold validator. Validating every leg before
        // applying any is what keeps the failure all-or-nothing.
        this.guard(have, add)
        next.set(accountId, [...have, ...add])
      }
      for (const [accountId, journal] of next) this.store.journals.set(accountId, journal)
    } finally {
      for (const release of releases.reverse()) release()
    }
  }
  /**
   * The open-reservations index (the host application's sweep index): every
   * hold that is still open, across every account, oldest first. In memory it
   * reads the journals; a real store answers from an index of open holds
   * (status, age), never by scanning every journal.
   */
  async listOpenReservations(): Promise<OpenReservation[]> {
    const out: OpenReservation[] = []
    for (const [accountId, events] of this.store.journals) {
      const closed = new Set(events.filter(e => e.kind === "capture" || e.kind === "release").map(e => e.correlationId))
      const seen = new Set<string>()
      for (const e of events) {
        if (e.kind !== "reserve" || !e.correlationId || closed.has(e.correlationId) || seen.has(e.correlationId)) continue
        seen.add(e.correlationId)
        out.push({ accountId, holdId: e.correlationId, occurredAt: e.occurredAt })
      }
    }
    return out.sort((a, b) => a.occurredAt - b.occurredAt)
  }
  /** Spend `amount` of `asset` from the account's lots, oldest expiry first (a test helper, not the coalescing policy). */
  async spend(accountId: string, asset: string, amount: number, id: string): Promise<void> {
    const now = this.clock.nowMs()
    let need = amount
    const events: WalletEvent[] = []
    const lots = (await this.loadLots(accountId))
      .filter(l => l.asset === asset && !(l.expiresAt !== undefined && l.expiresAt <= now) && l.remaining - l.reserved > 0)
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.createdAt - b.createdAt)
    for (const l of lots) {
      if (need <= 0) break
      const take = Math.min(need, l.remaining - l.reserved)
      events.push({ id: `${id}:${l.id}`, accountId, kind: "burn", asset, partitionId: l.partitionId, restriction: l.restriction, amount: take, lotId: l.id, occurredAt: now })
      need -= take
    }
    if (need > 0) throw new Error(`cannot spend ${amount}, ${need} short`)
    await this.commit(accountId, events)
  }
}

export class InMemoryBillingState implements BillingStateStore {
  private periods = new Map<string, PeriodRecord>()
  private access = new Map<string, AccessRecord>()
  private payments = new Map<string, string>()
  async putPeriod(p: PeriodRecord): Promise<void> {
    this.periods.set(p.id, { ...p, given: [...p.given], features: [...p.features] })
  }
  async getPeriod(id: string): Promise<PeriodRecord | null> {
    const p = this.periods.get(id)
    return p ? { ...p, given: [...p.given] } : null
  }
  async listPeriods(filter?: { accountId?: string; offerId?: string }): Promise<PeriodRecord[]> {
    return [...this.periods.values()]
      .filter(p => (!filter?.accountId || p.accountId === filter.accountId) && (!filter?.offerId || p.offerId === filter.offerId))
      .map(p => ({ ...p, given: [...p.given] }))
  }
  async putPayment(movement: string, accountId: string): Promise<void> {
    this.payments.set(movement, accountId)
  }
  async paymentAccount(movement: string): Promise<string | null> {
    return this.payments.get(movement) ?? null
  }
  async putAccess(a: AccessRecord): Promise<void> {
    this.access.set(a.id, { ...a })
  }
  async getAccess(id: string): Promise<AccessRecord | null> {
    return this.access.get(id) ?? null
  }
  async listAccess(accountId: string): Promise<AccessRecord[]> {
    return [...this.access.values()].filter(a => a.accountId === accountId)
  }
  private deferred = new Map<string, Map<string, DeferredFact>>()
  async deferFact(paymentMovement: string, fact: DeferredFact): Promise<void> {
    const kept = this.deferred.get(paymentMovement) ?? new Map<string, DeferredFact>()
    kept.set(`${fact.type}:${fact.movement}:${fact.type === "dispute" ? fact.status : ""}`, { ...fact })
    this.deferred.set(paymentMovement, kept)
  }
  async takeDeferred(paymentMovement: string): Promise<DeferredFact[]> {
    const kept = [...(this.deferred.get(paymentMovement)?.values() ?? [])]
    this.deferred.delete(paymentMovement)
    return kept
  }
}

export interface FakeSettlementProviderOptions {
  /** Origins `createCheckout` and `createPortalSession` accept for their return URLs. Default: none. */
  allowedReturnOrigins?: readonly string[]
  /** The rail's secret key. `fk_test_...` or `fk_live_...` gives its mode, read by `check()`. */
  secretKey?: string
  /** The rail's mode. Default `test`. An event whose `livemode` disagrees throws. */
  mode?: RailMode
  /** Owner keys a checkout must carry. Default `["orgId"]`, the reference manifest's. */
  ownerKeys?: readonly string[]
  /** Override declared capabilities (to test a start-up check). */
  capabilities?: Partial<SettlementCapabilities>
}

const FAKE_CAPABILITIES: SettlementCapabilities = {
  oneTimePayments: true,
  buyerAmount: true,
  subscriptions: true,
  trials: true,
  discounts: true,
  moneyFacts: "self",
  refunds: "partial",
  refundReversals: true,
  disputes: true,
  checkout: true,
  portal: true,
  catalogSync: true,
  offSessionCharge: true,
  payouts: false,
  taxReported: true,
  balanceAuthority: "journal",
  remoteHolds: false,
}

/**
 * A payment provider with no network. Webhook bodies are JSON `{ type, ... }`;
 * the signature header is `x-fake-signature: hex(HMAC-SHA256(webhook secret, body))`.
 * Like a real rail it sends SEVERAL events for one money movement: both
 * `payment_intent.succeeded` and `charge.succeeded` normalise to the same movement.
 * `events()` is its factory of signed requests for `settlementProviderContractCases`.
 * Secrets live in private fields: `JSON.stringify` of the provider never shows them.
 */
export class FakeSettlementProvider implements SettlementProvider {
  readonly id: string
  readonly name = "Fake rail"
  readonly env: { secretKey: string; webhookSecret: string; mode: string }
  readonly capabilities: SettlementCapabilities
  readonly refunds: { movement: string; amountMinor: number; ref: string }[] = []
  readonly checkouts: { ref: string; offerId: string; owner: Record<string, string>; accountId: string }[] = []
  readonly portals: { accountId: string; returnUrl: string }[] = []
  /** Offer id to the projection pushed by `syncCatalog`. */
  readonly catalog = new Map<string, string>()
  /** Write calls made to the "rail" (refunds, checkouts, portal sessions, catalog writes). */
  railWrites = 0
  readonly #webhookSecret: string
  readonly #secretKey: string | undefined
  readonly #mode: RailMode
  readonly #allowedReturnOrigins: readonly string[]
  readonly #ownerKeys: readonly string[]
  constructor(webhookSecret: string, id = "fake", opts: FakeSettlementProviderOptions = {}) {
    this.id = id
    const up = id.toUpperCase()
    this.env = { secretKey: `${up}_SECRET_KEY`, webhookSecret: `${up}_WEBHOOK_SECRET`, mode: `${up}_MODE` }
    this.capabilities = { ...FAKE_CAPABILITIES, ...opts.capabilities }
    this.#webhookSecret = webhookSecret
    this.#secretKey = opts.secretKey
    this.#mode = opts.mode ?? "test"
    this.#allowedReturnOrigins = opts.allowedReturnOrigins ?? []
    this.#ownerKeys = opts.ownerKeys ?? ["orgId"]
  }
  async charge(p: { accountId: string; amountMinor: number; asset: string; ref: string }): Promise<SettlementResult> {
    return { ok: true, externalRef: `${this.id}:pi_${p.ref}`, network: this.id }
  }
  async pay(): Promise<SettlementResult> {
    return { ok: false, error: "the fake rail does not pay out" }
  }
  async refund(movement: string, amountMinor: number, ref: string): Promise<SettlementResult> {
    // `ref` is the idempotency key, as at a real rail: the same ref is the same refund.
    const known = this.refunds.findIndex(r => r.ref === ref)
    if (known >= 0) return { ok: true, externalRef: `${this.id}:re_${known + 1}` }
    this.refunds.push({ movement, amountMinor, ref })
    this.railWrites++
    return { ok: true, externalRef: `${this.id}:re_${this.refunds.length}` }
  }
  async check(): Promise<{ ok: boolean; reason?: string }> {
    if (this.#secretKey === undefined) return { ok: true }
    const keyMode: RailMode | null = this.#secretKey.startsWith("fk_live_") ? "live" : this.#secretKey.startsWith("fk_test_") ? "test" : null
    if (keyMode === null) return { ok: false, reason: `rail '${this.id}': the key is not a fake rail key` }
    try {
      assertKeyMatchesMode(this.#mode, keyMode, this.id)
    } catch (e) {
      return { ok: false, reason: (e as Error).message }
    }
    return { ok: true }
  }
  async createCheckout(req: CheckoutRequest): Promise<CheckoutOutcome> {
    assertReturnUrl(req.successUrl, this.#allowedReturnOrigins)
    assertReturnUrl(req.cancelUrl, this.#allowedReturnOrigins)
    for (const k of this.#ownerKeys) if (typeof req.owner[k] !== "string" || req.owner[k] === "") throw new Error(`checkout: owner key '${k}' is missing`)
    const ref = `cs_${this.checkouts.length + 1}_${req.accountId}`
    this.checkouts.push({ ref, offerId: req.offerId, owner: { ...req.owner }, accountId: req.accountId })
    this.railWrites++
    return { outcome: "redirect", url: `https://checkout.example.com/${ref}`, ref }
  }
  async createPortalSession(req: PortalRequest): Promise<{ url: string }> {
    assertReturnUrl(req.returnUrl, this.#allowedReturnOrigins)
    this.portals.push({ accountId: req.accountId, returnUrl: req.returnUrl })
    this.railWrites++
    return { url: `https://portal.example.com/${encodeURIComponent(req.accountId)}` }
  }
  async syncCatalog(manifest: BillingHandle, opts: { dryRun?: boolean } = {}): Promise<CatalogSyncReport> {
    const report: CatalogSyncReport = { created: [], updated: [], unchanged: [], degradations: [] }
    for (const offer of manifest.derived.offers.values()) {
      const projection = JSON.stringify(offer.price)
      const had = this.catalog.get(offer.id)
      const bucket = had === undefined ? report.created : had === projection ? report.unchanged : report.updated
      bucket.push(offer.id)
      if (!opts.dryRun && had !== projection) {
        this.catalog.set(offer.id, projection)
        this.railWrites++
      }
      // What the fake rail cannot carry, named.
      const conv = offer.convert ? manifest.derived.conversions.get(offer.convert) : undefined
      if (conv?.bonus) report.degradations.push({ offerId: offer.id, field: "conversion.bonus", reason: "the rail sells the price; the bonus lot is minted by the core" })
      if (offer.subscription?.anchor === "calendar") report.degradations.push({ offerId: offer.id, field: "subscription.anchor", reason: "the rail bills from the payment date" })
    }
    return report
  }
  #sign(body: string): string {
    return createHmac("sha256", this.#webhookSecret).update(body).digest("hex")
  }
  /** Build a signed request for an event. */
  signed(body: Record<string, unknown>): WebhookRequest {
    const text = JSON.stringify(body)
    return { body: text, headers: { "x-fake-signature": this.#sign(text) } }
  }
  /** The factory of signed requests the SET-* contract cases need. */
  events(): SettlementEvents {
    const intent = (paymentMovement: string) => paymentMovement.slice(`${this.id}:`.length)
    const live = this.#mode === "live"
    return {
      payment: s => this.signed({ type: "payment_intent.succeeded", intent: `pi_${s.ref}`, offerId: s.offerId, owner: s.owner, amountMinor: s.amountMinor, currency: s.currency, at: s.at, livemode: live }),
      paymentIncomplete: s => this.signed({ type: "charge.succeeded", intent: `pi_${s.ref}`, owner: s.owner, amountMinor: s.amountMinor, currency: s.currency, at: s.at, livemode: live }),
      checkoutCompleted: s => this.signed({ type: "checkout.completed", session: s.checkoutRef, amountMinor: s.amountMinor, currency: s.currency, at: s.at, livemode: live }),
      refund: s => this.signed({ type: "charge.refunded", intent: intent(s.paymentMovement), refund: `re_${s.ref}`, amountMinor: s.amountMinor, at: s.at }),
      refundPending: s => this.signed({ type: "refund.pending", intent: intent(s.paymentMovement), refund: `re_${s.ref}`, amountMinor: s.amountMinor, at: s.at }),
      refundFailed: s => this.signed({ type: "refund.failed", intent: intent(s.paymentMovement), refund: `re_${s.ref}`, amountMinor: s.amountMinor, at: s.at }),
      dispute: s => this.signed({ type: `dispute.${s.status}`, intent: intent(s.paymentMovement), dispute: `dp_${s.ref}`, amountMinor: s.amountMinor, currency: s.currency, at: s.at }),
      inquiry: s => this.signed({ type: "dispute.opened", status: "warning_needs_response", intent: intent(s.paymentMovement), dispute: `dp_${s.ref}`, amountMinor: s.amountMinor, currency: s.currency, at: s.at }),
      renewalFailed: s => this.signed({ type: "invoice.payment_failed", invoice: `in_${s.ref}`, offerId: s.offerId, owner: s.owner, at: s.at }),
      subscriptionEnded: s => this.signed({ type: "subscription.deleted", subscription: `sub_${s.ref}`, offerId: s.offerId, owner: s.owner, reason: s.reason, at: s.at }),
      noMoney: s => this.signed({ type: "customer.updated", id: s.ref, at: s.at }),
      badSignature: s => ({ body: JSON.stringify({ type: "payment_intent.succeeded", intent: `pi_${s.ref}`, at: s.at }), headers: { "x-fake-signature": "0".repeat(64) } }),
      wrongMode: s => this.signed({ type: "payment_intent.succeeded", intent: `pi_${s.ref}`, offerId: s.offerId, owner: s.owner, amountMinor: s.amountMinor, currency: s.currency, at: s.at, livemode: !live }),
    }
  }
  async verifyWebhook(raw: WebhookRequest): Promise<RailFact | null> {
    const given = Buffer.from(String(raw.headers["x-fake-signature"] ?? ""), "utf8")
    const expected = Buffer.from(this.#sign(raw.body), "utf8")
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("webhook signature mismatch")
    const e = JSON.parse(raw.body) as Record<string, unknown> & { type: string; intent?: string; refund?: string; dispute?: string; status?: string }
    if (typeof e.livemode === "boolean" && e.livemode !== (this.#mode === "live")) throw new Error(`rail '${this.id}' is in ${this.#mode} mode: event of the other mode refused`)
    const at = Number(e.at ?? Date.now())
    switch (e.type) {
      case "payment_intent.succeeded":
      case "charge.succeeded":
      case "invoice.paid":
        return {
          type: "payment",
          movement: `${this.id}:${e.intent}`,
          rail: this.id,
          // An event without the offer is an incomplete fact: the core refuses it and lists the money as owed.
          offerId: e.offerId === undefined ? "" : String(e.offerId),
          owner: (e.owner ?? {}) as Record<string, string>,
          amountMinor: Number(e.amountMinor),
          taxMinor: Number(e.taxMinor ?? 0),
          ...(e.taxBehavior !== undefined ? { taxBehavior: e.taxBehavior as "inclusive" | "exclusive" } : {}),
          ...(e.discountMinor !== undefined ? { discountMinor: Number(e.discountMinor) } : {}),
          ...(typeof e.unsupported === "string" ? { unsupported: e.unsupported } : {}),
          currency: String(e.currency),
          paidAt: at,
        }
      case "checkout.completed": {
        const session = this.checkouts.find(c => c.ref === e.session)
        if (!session) return null
        return {
          type: "payment",
          movement: `${this.id}:pi_${session.ref}`,
          rail: this.id,
          offerId: session.offerId,
          owner: { ...session.owner },
          amountMinor: Number(e.amountMinor),
          taxMinor: 0,
          currency: String(e.currency),
          paidAt: at,
        }
      }
      case "charge.refunded":
        return { type: "refund", movement: `${this.id}:${e.refund}`, rail: this.id, paymentMovement: `${this.id}:${e.intent}`, amountMinor: Number(e.amountMinor), at }
      case "refund.pending":
        // A refund that may still fail is not a fact yet.
        return null
      case "refund.failed":
        return { type: "refund_reversed", movement: `${this.id}:${e.refund}`, rail: this.id, paymentMovement: `${this.id}:${e.intent}`, amountMinor: Number(e.amountMinor), at }
      case "dispute.opened":
      case "dispute.won":
      case "dispute.lost":
        // An inquiry moves no money: no fact, so nothing is frozen.
        if (typeof e.status === "string" && e.status.startsWith("warning_")) return null
        return {
          type: "dispute",
          movement: `${this.id}:${e.dispute}`,
          rail: this.id,
          paymentMovement: `${this.id}:${e.intent}`,
          status: e.type.slice("dispute.".length) as "opened" | "won" | "lost",
          amountMinor: Number(e.amountMinor),
          currency: String(e.currency),
          at,
        }
      case "invoice.payment_failed":
        return { type: "renewal_failed", movement: `${this.id}:${e.invoice}`, rail: this.id, offerId: String(e.offerId), owner: (e.owner ?? {}) as Record<string, string>, at }
      case "subscription.deleted":
        return {
          type: "subscription_ended",
          movement: `${this.id}:${e.subscription}`,
          rail: this.id,
          offerId: String(e.offerId),
          owner: (e.owner ?? {}) as Record<string, string>,
          reason: e.reason === "unpaid" ? "unpaid" : "canceled",
          at,
        }
      default:
        return null
    }
  }
}
