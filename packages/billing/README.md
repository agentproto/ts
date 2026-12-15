# @agentproto/billing

Reference implementation of [AIP-74](https://agentproto.sh/docs/aip-74), a
**draft**: the schema and the provider contract may still change between minor
versions while the package is `0.x`.

```
BILLING.md  ->  parseBillingManifest  ->  defineBillingManifest  ->  handle (derived rates, edges)
rail event  ->  SettlementProvider.verifyWebhook  ->  handleRailFact  ->  AIP-49 journal
start-up    ->  assertRailEnv, assertRailCapabilities
```

## What is here

| File | Role |
|---|---|
| `schema.ts` | The zod schema of the frontmatter, mirroring `BILLING.schema.json` (see below). |
| `define-billing-manifest.ts` | `defineBillingManifest`: shape check, cross-reference rules (21), normalisation (22), derived rates from `anchor` and `fx` (26), AIP-49 edges, arbitrage check over every declared edge (14). |
| `manifest/` | `parseBillingManifest` (BILLING.md) and `loadBillingManifest`. |
| `payment.ts` | The payment path: check, fact, effect, trace. One unit per account (`StoragePort.withAccount`), the journal and the state in one transaction, idempotent by event id, `traceOf`, `listOwed`. |
| `reclaim.ts` | Refunds (rule 6, never the bonus, cumulative per payment), reversed refunds, and disputes for their amount (freeze, release, reclaim, give back on a late win). |
| `periods.ts` | Paid subscription periods, the include drops (monthly inside a yearly period), `past_due` and grace. |
| `grants.ts`, `payer.ts`, `transfers.ts` | Free credits with deterministic keys, who pays (`self`, `hierarchy/v1`), parent to child allocation: one operation on a store that implements `commitAcross` (amendment A-ATOMIC), two ordered commits with deterministic ids otherwise, and a replay of the same `ref` finishes what a crash left half done. |
| `settlement.ts` | `SettlementProvider`: the AIP-49 `SettlementPort` plus `verifyWebhook` and the required `capabilities`; optional `refund`, `check`, `createCheckout`, `createPortalSession`, `syncCatalog`. The facts (`RailFact`). No second settlement interface. |
| `capabilities.ts` | `assertRailCapabilities`: the start-up check of the offers against what their rails can do. |
| `return-url.ts` | `assertReturnUrl`: the allow list of return origins every provider applies before a checkout or a portal call. |
| `webhook.ts` | `handleRailFact` / `handleWebhook`: the dispatch of every fact, and the facts kept until their payment lands. |
| `registry.ts` | The provider registry, mounted with `makeProviderFamily()` of `@agentproto/provider-kit`; builds a package through its `createProvider` when it exports one. |
| `rails.ts` | Rail variable names, the start-up guard (rule 24), `test` / `live` mode. |
| `spend/` | The spend primitives: `createPricer` (`price`), `createDebit` (`debit`), `createShadow` (`shadow`), `createPreflight` (`preflight`), `createCaps` (`caps`), `createHolds` (`hold`, `settle`, `release`, `sweep`, and the global `listOpenReservations` / `sweepAll` over the store's open-reservations index). Mechanisms only, with neutral defaults. |
| `reference/` | The reference implementation of the storage ports, in memory (`@agentproto/billing/reference`): `InMemoryStorage` over a shared `MemoryStore` (the journal, one instance per connection), `InMemoryTransactionalStore` (journal and state in one transaction), `InMemoryBillingState`, `MemoryOverdraftStore`. Every write runs `assertCommitGuard`. |
| `testing/` | `ManualClock`, `FakeSettlementProvider`, a reference manifest and the framework-free BILL-* cases. Re-exports the reference stores for older imports. |
| `contract/` | The contract cases a host or a provider package runs in its CI: spend, holds, `settlementProviderContractCases` (SET-*), the storage itself (`storageContractCases`, the STORE-* guarantees at two connections over one store: the commit guard, the mint of 0, the reserve bounded by the capacity, the floor, the cut mid-write, the re-read, the kept origin of every movement, the cap counters, the expiry computed at the read), the per-account unit (`storeConcurrencyContractCases`, STORE-CONC at two connections, and STORE-CONC-TX for a state that joins the journal's transaction), the state (`billingStateContractCases`), the account-limit log (`overdraftStoreContractCases`), cap admission (`capAdmissionContractCases`), the store's global sweep (`storeContractCases`, STORE-SWEEP, for a store that keeps the open-reservations index) and the transfers between two accounts (TRANSFER). |

No payment provider lives here. A provider is its own package, `@agentproto/billing-<slug>`, that the registry imports by slug (`BILLING_CATALOG` names the expected ones). The Stripe one is [`@agentproto/billing-stripe`](../billing-stripe): webhooks and money facts, checkout, billing portal, refunds and catalog sync, built through `createProvider` with `providerOptions.stripe`. The other entries of the catalog have no package yet.

## Writing a payment provider

A provider implements `SettlementProvider` and declares what its rail can do in `capabilities` (required). Each flag is honest: `true` means the method exists and works, `false` that it is absent or answers `unsupported`.

- **Start-up.** `assertRailCapabilities(manifest, providers)` refuses a manifest that sells an offer its rail cannot serve, naming the offer, the rail and the flag: a subscription on a rail without `subscriptions`, a trial without `trials`, `amountMinor: buyer` without `buyerAmount`, `discounts: allow` without `discounts`, and any offer whose refund path cannot run (`refunds: "none"`, unless `moneyFacts: "delegated"` names in `moneyFactsFrom` a provider that refunds). A `prepaid-pool` offer is sold on the rail of its conversion, every other offer on every declared rail.
- **Facts.** `verifyWebhook` returns one `RailFact` or null: `payment`, `refund` (once it succeeded), `refund_reversed`, `dispute` (`opened`, `won`, `lost`; an inquiry is no fact), `renewal_failed` (the open period goes `past_due` for the grace), `subscription_ended` (the open period closes, reason `canceled` or `unpaid`; the includes given stay). A payment the rail cannot tie to one offer and one payer is still reported, with `unsupported: <reason>`: the core refuses it, mints the money alone and lists it as owed, gives no credit.
- **Checkout and portal.** `createCheckout` returns one of four outcomes (`redirect`, `charged`, `invoice_sent`, `no_payment`) and writes nothing: only the verified webhook writes. It carries `owner` to the payment fact; `payer` is the payer as the rail knows them. Call `assertReturnUrl(url, allowedOrigins)` on every return URL before any call to the rail.
- **Catalog.** `syncCatalog(manifest, { dryRun })` projects the offers and reports `created`, `updated`, `unchanged` and the `degradations` (what the rail cannot carry, by offer and field). It never deletes at the rail; a dry run only reads.
- **Registry.** A package that needs parameters exports `createProvider(ctx)`, with `ctx.env`, `ctx.options` (`BillingRegistryOptions.providerOptions[slug]`) and `ctx.providers(slug)` to reach another provider lazily (a cycle throws). `check()`, when present, is what the registry's `check` answers.
- **Contract cases.** Run `settlementProviderContractCases` in the package's CI with a factory of signed requests in the rail's own vocabulary (`events`). A case whose scenario is missing fails; list it in `unsupported` only when its capability is off.

```ts
import { settlementProviderContractCases } from "@agentproto/billing/contract-tests"
for (const c of settlementProviderContractCases({ provider, stores, clock, events, secrets, returnUrls, misconfigured, railWrites })) it(c.name, c.run)
```

## Storage: implement the ports, run the suite

This package does not store anything and does not say where billing data
lives. A host implements the ports over its own persistence, whatever it is,
and proves the implementation with the contract cases:

| Port | What it holds | Suite |
|---|---|---|
| `StoragePort` (`@agentproto/wallet/ports`) | The journal and its lot projection | `storageContractCases`, `storeConcurrencyContractCases`, `transferContractCases` (with `commitAcross`), `storeContractCases` (with `listOpenReservations`) |
| `BillingStateStore` | Periods, accesses, the payment link, deferred facts | `billingStateContractCases`; STORE-CONC-TX when it joins the journal's transaction |
| `BillingOverdraftStore` | The account-limit log | `overdraftStoreContractCases` |
| `CapMeter` (`@agentproto/billing/spend`) | The cap counters | STORE-CAP-COUNTER (`caps` in the storage context), `capAdmissionContractCases` |

Before every write (a `commit`, each leg of a `commitAcross`, the flush of a
unit), call `assertCommitGuard(journal, events, clock.nowMs())`: an event id
writes once, a lot is created once, the repay guard, and each event in order
leaves every lot within its floor with no negative hold. It throws a
`CommitGuardError` whose `code` names the clause. A store that also enforces
these in its own persistence keeps both; the storage cases check they agree.

```ts
import { storageContractCases, storeConcurrencyContractCases, billingStateContractCases, overdraftStoreContractCases } from "@agentproto/billing/contract-tests"
// Two connections to one fresh store per case: two processes of the host would hold the same.
const store = () => ({ a: myStorage(connA), b: myStorage(connB) })
for (const c of storageContractCases({ store, clock, asset: "credits", caps })) it(c.name, c.run)
for (const c of storeConcurrencyContractCases({ store, clock, asset: "credits", transactional: () => myJournalAndState() })) it(c.name, c.run)
for (const c of billingStateContractCases({ state: () => myState() })) it(c.name, c.run)
for (const c of overdraftStoreContractCases({ store: () => myLimitLog() })) it(c.name, c.run)
```

`@agentproto/billing/reference` is the in-memory implementation that passes
all of it: the specification in code, the wiring to copy (journal and state in
one transaction is `InMemoryTransactionalStore`), and a usable store for one
process that needs no durability.

## One unit per account

Every read-compute-write of the kit — a payment, a refund, a dispute, a debit, a hold, a grant, an include drop, a drain of kept facts — runs inside `StoragePort.withAccount(accountId, unit)`: ONE unit per account, serialized by the store across every connection and every process that share it (AIP-49 amendment, STORE-CONC). The engine's own in-process queue (`serial`) stays, but only as an optimization: it stops at the process boundary, while the unit holds wherever the store lives. A transfer between two accounts is the one read-compute-write left outside the units on purpose: it is A-ATOMIC territory (`transfers.ts`), one `commitAcross` operation on a store that implements it, or two ordered commits whose per-account guard refuses a stale plan as `uncertain` instead of letting it double-spend.

What this buys, concretely: two simultaneous debits on one account both answer (the second draws from a fresh read, never from a stale plan the storage guard must refuse), the same idempotency key played from two processes charges once and replays the second time, and the state writes made inside the unit — the period a payment opens, the payment-to-account link, deferred facts — commit in the SAME transaction as the journal, so a crash between them leaves no payment effect without its period: the unit leaves nothing, and a replay applies the payment whole.

A host provides the unit: hold a lock on the account for the unit's duration in one transaction, or check the journal's version at flush and re-run the unit body when it moved. The lock is the recommendation; the wallet's own test adapter implements both mechanisms, the reference stores of this kit are lock-only. A connection runs one transaction at a time, so the reference stores run ONE unit at a time per connection and a second unit WAITS for the running one; a store with a pool of connections gives each unit its own and the units run in parallel. A host's state store enlists by sharing the storage's transaction; `InMemoryTransactionalStore` (`@agentproto/billing/reference`) is the wiring to copy. The holds answer `uncertain` on a unit that fails: the write may have landed, and `reconcile` tells what the journal proves.

## What a call reads

No call replays the whole journal (AIP-74 rule 57: a large account is bounded by a recovery point, never by a window). The spend engines read the smallest thing that answers, all inside the account's unit:

- `preflight`'s affordability check (`canPay`) reads the lot projection the store maintains (`loadLots`), not a fold of the journal: the check costs the projection's size, whatever the journal's size.
- `debit`'s replay check asks the store's targeted lookup `loadEventsByKey(accountId, key)` (AIP-49 amendment A-LOOKUP) for what THIS key already wrote — never a scan of the journal — and plans its draw on `loadLots`.
- The history a debit rule sees is the window the rule declared; a rule that declares none reads nothing and a rule that asks for the whole journal gets it (`history: {}`).

A storage adapter MUST implement `loadEventsByKey` like every other member of `StoragePort`: the events whose `correlationId` is the key, in occurrence order, exactly what a scan would find (a store answers from an index when it keeps one, and filters the journal when it does not), and the unit's staged writes are visible to it inside a `withAccount` unit of the same account.

## Facts that arrive before their payment

Webhooks are not ordered. A refund, a refund reversal or a dispute that names a payment the store does not know yet is kept when the `BillingStateStore` implements the two optional methods `deferFact(paymentMovement, fact)` and `takeDeferred(paymentMovement)`: `handleRailFact` answers `deferred`, and applies the kept facts, in the order of their dates, right after their payment is applied through `handleRailFact` (`outcome.deferred`). `InMemoryBillingState` implements them.

A store without them keeps the previous behaviour: the outcome is `unknown_payment` and nothing is written. **The host must then keep such a fact and replay it once the payment is known**, or the credits of a refunded or disputed payment are never taken back. A payment applied with `applyPayment` directly, outside `handleRailFact`, does not apply the kept facts either.

A kept fact whose payment never comes (a refund of another product on a shared rail account) stays in the store: purge it on your own schedule.

Subscription facts are not kept: a `renewal_failed` or `subscription_ended` with no open period is `no_period`, nothing written, and applies when the rail sends it again. Known limit: a `renewal_failed` is applied to the period open when it arrives. A failed attempt delivered after the payment that retried it marks that new, paid period `past_due`; features stay on through the grace, and the next renewal payment closes it as `renewed`.

## The schema

`schema.ts` is written by hand, not emitted by `scripts/scaffold-aip.mjs`: the scaffolder cannot render the draft's `if/then/else` rules or its external `$ref`s, and its output for them does not type-check under zod 4. `src/__tests__/fixtures.test.ts` runs the zod schema and `BILLING.schema.json` (copied under `src/__fixtures__/`, source in `SOURCE.md`) on the four example files and 20 mutations of each, and requires the same verdict. When the draft is vendored under `specs/resources/aip-74/`, switch to the scaffolder.

## Gaps in `@agentproto/wallet` and `@agentproto/product` (not changed here)

- `WalletEvent` has no `cause` or `origin` (AIP-49 amendment, agentproto/agentproto#171). The payment path writes them on every event; a storage adapter that keeps the typed fields only loses `traceOf`.
- `ConvertEdge` has no `excludes`. The derived edge carries it on `DerivedConversion`; the host applies it. `cap` is enforced by `planConvert`; when an edge declares `cap`, the caller must pass `consumedInWindow` (window state is owned by the caller/journal, not the pure planner).
- No `expire` verb: expiry is `expiresAt` on the lot, a `top-up` grant burns the remainder.
- `@agentproto/product` types `prepaid-pool` as unit price only and has no `subscription` (AIP-55 amendment, agentproto/agentproto#172): `offerToProduct` handles `one-time` and names the gap for the rest.
- `StoragePort.commitAcross` (amendment A-ATOMIC) is optional: a transfer between two accounts is one operation on a store that implements it, and two ordered commits (idempotent by id, the source first) on a store without it.

## Reading of the draft where it is silent

- A yearly period gives its includes monthly (twelve drops), which is what rule 7 ("even if scheduled") needs; other intervals give them once.
- `rollover: none` expires the remainder at the end of the drop's window; the last drop also covers the offer's grace (includes continue during it, rule 17).
- A failed check writes the fiat mint alone: the money was received, so its lot stays open and `listOwed` reads it from the journal.
- Tax in the paid amount is burned with the effect (the fiat lot closes); with `taxBasis: net` the conversion input is the net amount.
- `affordability: balance` counts holds as owned, `spendable` removes them.
- An oracle rate with no value passed to `defineBillingManifest` is skipped by the arbitrage check.

## Writing an overlay

The kit knows how to price an event from a cost and one anchor rate, how to spend on the journal, and how to record an event without spending it. It does not know your packs, bonuses, expiries, caps, overdraft policy, fees or per-product prices. Those are **your rules**, and they live in one **overlay**: a package of yours that sits on the kit's primitives and is shared by every app of yours. Do not copy a rule app by app, and do not ask the kit to carry it.

**Money is not pluggable like the rest.** The core keeps invariants nobody can bypass: a key charges once (idempotence), an amount a rule returns can only be lower than the one requested, a lot is never drawn below its `floor` (0 for a prepaid lot), and a rule that throws or answers badly refuses the spend. Your rules are **pure functions that decide** an amount or a refusal; the core **executes** the decision. A rule receives a frozen snapshot (`DebitContext`: the request, what the account can pay, the history window the rule declared) and never a handle that can write.

The shape of an overlay:

1. **Configuration, not code.** Put every value in one object: category margins and floors (`UsageConfig`), caps, limits, what a shortfall does (`shortfall`, no default). The kit has no value of its own for any of them (floor 0, margin 1).
2. **Rules are named and ordered.** `rules: [{ name, decide }]` on `createDebit`. A rule passes with `undefined`, refuses with `{ refuse }` (stops the run) or lowers the amount with `{ amount }` (the next rule sees the lowered amount). The result names the deciding rule (`decidedBy`) and lists the others (`trace`). Order matters and is yours to choose. A rule that reads history declares the window it needs (`history: { sinceMs, limit }`): it sees exactly that slice of the account's journal, nothing more — a rule that declares no window sees an empty history and costs the journal no read, and a rule that wants the whole journal asks for it explicitly (`history: {}`). The whole journal is never the default view: an account of thousands of movements gives a windowed rule its window, not a copy of everything.
3. **Data stays data.** A bonus on a pack and an expiry are declared in `BILLING.md` (`conversions[].bonus`, `expires`) and executed by the payment path; a fee at cost is a category with `margin: at-cost` whose measured cost your code computes; a price book plugs in as `priceBook`. None of these needs a hook.
4. **Keep every write keyed** by the action's key, so a replay writes once.
5. **Stay on the journal.** Prepaid or postpaid is the `floor` of the lots you mint, not a mode of a spend.
6. **Run the contract tests in your CI** and again at every bump of the kit version:

```ts
import { spendContractCases } from "@agentproto/billing/contract-tests"
for (const c of spendContractCases({ stores, clock, manifest })) it(c.name, c.run)
```

A complete, tested example (a rolling-day cap and a per-call maximum as two named rules) is in `src/__tests__/overlay-example.ts`, run by `overlay-example.test.ts`. Its core:

```ts
const dailyCap: DebitRule = {
  name: "daily-cap",
  history: { sinceMs: DAY_MS }, // the window the rule needs: one day of burns
  decide: ctx => (spentInLastDay(ctx.history) + ctx.requested > cap ? { refuse: "daily cap reached" } : undefined),
}
const debit = createDebit({ storage, clock }, { asset, rules: [dailyCap, perCallMax] })
await debit.debit({ accountId, key, amount: pricer.price(event).minor, shortfall: "refuse" })
```

### Preflight and caps

Two more mechanisms read the `usage` section; neither writes to the journal.

- `createPreflight(...).preflight(event)` prices the event, resolves the payer **of its category** and asks whether that payer can cover the amount. Per category: `payer` (`inherit`, or `self`, `hierarchy/v1`, `x-<vendor>:<name>`) and `preflight` (`none`, `balance` or `spendable`; absent follows `defaults.preflight`, then the manifest's `payer.affordability`). It fails closed: no price, no payer or not enough balance answers `ok: false` with a `reason`. A passing preflight reserves nothing; `hold` does.
- `usage.caps` are ceilings, with three shapes: a per-action `alert`, a per-account ceiling over a sliding `window`, and a platform-wide ceiling. `createCaps(...).check(event, price)` answers which caps fired and whether one refuses; `record(event, price)` counts an allowed call (once per key). Each cap names its unit, with no default: `credits` (charged) or `providerCost` (what the provider billed, in the anchor currency). Replays: `account` and `platform` caps are replay-safe with any meter; `action` caps are replay-safe only when your `CapMeter` implements the optional `has(key)`, and then a replay of an already-recorded action skips all action-scope caps, `alert` ones too (it alerts once per action, not once per retry). The spend history is a port (`CapMeter`; `createMemoryCapMeter` is the reference), because the journal holds credits and not provider cost.

**Margin or fixed price, per category, never imposed.** A usage category sets a `margin` (a multiplier on the cost) or a `fixedPrice` (credits per action, no cost needed), not both. The kit has no common margin, no common floor and no default ceiling: `marginFloor` is checked only where the app wrote one, and a `fixedPrice` category can sit beside margin categories (an image at 3 credits next to an LLM at cost x 2). A cost that is known still feeds the report, so the real margin of a fixed price is visible.

The hooks the kit offers are only those two or more real products need: `priceBook` (a catalogue of model prices), `rules` on `debit`, `lotFilter` (which lots may pay), the `sink` and `alert` of `shadow`. Everything else is configuration.
