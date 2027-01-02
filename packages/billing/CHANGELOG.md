# @agentproto/billing

## 2.0.1

### Patch Changes

- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1
  - @agentproto/product@1.0.8

## 2.0.0

### Major Changes

- 3902178: Use positive decimal strings for fixed conversion ratios. Preserve the decimal text when deriving billing edges and floor wallet conversions using exact decimal arithmetic.

### Patch Changes

- Updated dependencies [3902178]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/wallet@1.0.0
  - @agentproto/manifest@0.6.0
  - @agentproto/product@1.0.8

## 1.0.4

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0
  - @agentproto/product@1.0.8
  - @agentproto/wallet@0.5.3

## 1.0.3

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0
  - @agentproto/product@1.0.8

## 1.0.2

### Patch Changes

- Updated dependencies [156cf0a]
  - @agentproto/wallet@0.5.2

## 1.0.1

### Patch Changes

- 58c5bfb: Refresh the BILLING schema test fixture from the canonical AIP-74 draft at `bba3ca03`, including the shared `$defs/rate` definition.

## 1.0.0

### Major Changes

- f5b9528: `anchor.creditsPerUnit` and every `fx.<currency>` literal are read from the YAML scalar source text, never as JavaScript floats, so a rate with more than ~17 significant digits stays exact end to end (AIP-74 E4). The parser keeps the raw scalar text and carries it through `deriveManifest` / `ratesDigest`; the zod schema and `BILLING.schema.json` now describe these as decimal text.

### Patch Changes

- c57e486: `debtLotId` and `resolveLimit` now take the canonical asset ref: a lowercase or `aip://49/`-prefixed spelling names the same lot and the same limit as the canonical form. The fiat-asset reads of the journal (payment, reclaim) and the fiat declaration also use the canonical ref.
- 9a2ffc6: Enforce `ConvertEdge.cap` in `planConvert` and require caller-provided window usage when a cap is declared.
- 65db99d: Wire overdraft compensation into every credit-entry path (grant/top-up, renewal includes, transfers, refund-reversal and dispute-win give-backs) so credits landing on an indebted account extinguish the debt in the same commit.
- 4df169c: Add regression tests for compensation repay guards in the SQLite store and for serializable-default migration locking in Postgres.
- Updated dependencies [9a2ffc6]
- Updated dependencies [7e75691]
  - @agentproto/wallet@0.5.1
  - @agentproto/doctype@0.3.0
  - @agentproto/product@1.0.8
  - @agentproto/manifest@0.4.1

## 0.6.0

### Minor Changes

- 7588fb2: Caps can now be corrected after the call. `caps.reserve(event, price)` counts an estimate before the call (same atomic admission as `admit`); `caps.settle(event, price)` replaces it with the real cost once known (a stream cut short settles the cost of the tokens emitted; never refused, it reports the caps now crossed in `overruns`); `caps.release(key)` frees a reservation for a call that did not happen. All three are idempotent per key. New `SettleableCapStore` (`createMemoryCapStore` implements it), new `capSettlementContractCases` for store implementations, and `@agentproto/billing-postgres` gains `PostgresCapStore.settle/release` with migration 0007 (`cap_usage.state`).

### Patch Changes

- 221001e: Mark the `autumn` and `lemonsqueezy` catalog entries as not yet published, as the sandbox catalog already does for its placeholders.
- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [3852d25]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/manifest@0.4.0
  - @agentproto/product@1.0.8

## 0.5.0

### Minor Changes

- f63b3f4: The billing ports are self-sufficient for an implementer: agentproto ships the ports, the logic and the contract suite, and names no database.

  - `assertCommitGuard(have, events, nowMs)` (wallet, re-exported by billing): the guard every `StoragePort` write runs, as a pure function with a typed `CommitGuardError` (`duplicate_event`, `lot_exists`, `repay`, `overdraw`, `negative_hold`). It judges each event in commit order, not the net of the commit, and refuses an event id repeated inside one commit. The reference stores use it, so they now refuse what a store with row constraints refuses.
  - `@agentproto/billing/reference`: the in-memory stores (`InMemoryStorage`, `MemoryStore`, `InMemoryTransactionalStore`, `InMemoryBillingState`, `MemoryOverdraftStore`) as a public reference implementation. `@agentproto/billing/testing` keeps re-exporting them.
  - New contract suites in `@agentproto/billing/contract-tests`: `storeConcurrencyContractCases` (STORE-CONC at two connections, and STORE-CONC-TX for a state store that joins the journal's transaction), `billingStateContractCases` and `overdraftStoreContractCases`. `storageContractCases` gains STORE-EVENT-ONCE and STORE-GUARD-ORDER: a host store that validates only the net of a commit now fails them.

- f63b3f4: Billing storage ports are self-sufficient: `@agentproto/wallet` exports the pure `assertCommitGuard`/`CommitGuardError` every `StoragePort` write runs, `@agentproto/billing/reference` ships the in-memory reference stores, and `@agentproto/billing/contract-tests` adds the per-account unit (`storeConcurrencyContractCases`), state and account-limit-log contract suites. `@agentproto/billing-postgres` only updates its in-memory comparison test to expect the shared per-event guard.

### Patch Changes

- 5416e15: The state, overdraft and STORE-CONC contract suites compare records whatever their key order. A store that keeps records in a JSONB column reads them back with keys reordered, and `billingStateContractCases` failed it on STATE-ACCESS although the record was the same.
- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [f63b3f4]
- Updated dependencies [0223ee2]
- Updated dependencies [f63b3f4]
  - @agentproto/wallet@0.5.0
  - @agentproto/doctype@0.2.2
  - @agentproto/product@1.0.8
  - @agentproto/provider-kit@0.7.2

## 0.4.0

### Minor Changes

- 2245d66: Atomic cap admission (AIP-74 clause 11, A-CAP CAP4): `BillingCapStore` (`admit`, `get` on top of `CapMeter`), `createMemoryCapStore`, the canonical `capRequestHash` (SHA-256 over account, category, credits, provider cost), `CapsEngine.admit` (stored decision on replay before any cap, conflict on a changed hash, action cap refusal without a write, one atomic check-and-count for account and platform caps, alert-only actions recorded too), the `capAdmissionContractCases` suite, and in `@agentproto/billing-postgres` `PostgresCapStore` with migration 0005 (`cap_usage`, `cap_guard`).

  `CapsEngine` gains the required `admit` method: a type-level change for an external implementer of that exported interface, deliberately `minor` because `createCaps` is its only producer.

- 9605304: AIP-74 E4, E5, E7. `defineBillingManifest(def, { fxRates })` takes the host's rates as decimal strings only (canonical form, a number or an invalid value is refused, collisions, anchor key and unused keys refused, `fxRates` wins over `fx`), and the handle carries `ratesDigest`. `BillingDeps.quotes` (`{ get(movement), timeoutMs? }`) lets a host freeze a rate: a fact strictly before `expiresAt` converts at the quoted rate, any unusable quote is ignored, and a failing `get` gives `{ status: "uncertain", reason: "quote_unavailable" }` with nothing written (`webhookStatus` answers 503). Conversions compute on exact decimals with one floor, from the rates as the engine holds them. Precision: rates supplied through `fxRates` (strings) are exact at any length; the literals of the file (`anchor.creditsPerUnit`, `fx`) are still read as JavaScript numbers, so they are exact only up to about 17 significant digits. Reading them from the source text of the YAML scalar is a dedicated follow-up. A payment amount above the safe integer range is refused and owed (rule 4).
- 2bd50ce: The `repay` journal verb (AIP-49 amendment, AIP-74 O5): it raises a short lot's remaining and nothing else. The storage guard STORE-REPAY-GUARD refuses a repay on a lot whose floor is not negative or null, and one that would pass the remaining above 0. Reference storages enforce it, and the storage contract gains the case.
- 1ca1547: Overdraft limits follow AIP-74 as amended by agentproto#214: a manifest limit is an integer from 0 to 9007199254740991 or the word `unlimited` (never `null`, `Unlimited`, -1 or a fraction; a map whose keys normalise to one asset is refused), and a limit absent at every tier is 0 (prepaid), even when `overdraft` names the asset. `resolveLimit` / `accountLimit` return `number | "unlimited"`: the smallest open offer that carries a value wins and an integer beats `unlimited`, a 0 masks an `unlimited` below it, an account `unlimited` beats a bounded offer. New pure `spendCapacity` (O1). A limit on a fiat asset is refused (agentproto#215, rules 21 and 22: the fiat form is exactly three letters A-Z after normalisation, no ISO list; `usd` and `aip://49/usd` included), and so are a declared non-fiat asset of fiat form (`GEM`, standard internal) and a declared iso4217 asset that is not of fiat form (`EURO`). `hasFiatForm` is that one test. `periodIsOpen` does not read `startAt` (a renewal is written, and its predecessor closed, before the new period starts), `accountLimit` does.
- 1ca1547: Overdraft in the manifest and the payment path (AIP-74 O3, O8, O11, O12): an optional `overdraft` block (per asset limits) at the application and the offer tier, validated against the declared assets; `resolveLimit` / `accountLimit` walk account, open offers (smallest wins), application, and count a dispute as 0; `debtLotId` and `planCompensation` extinguish a standing debt in the same commit as the payment that lands credits (burn on owned unrestricted lots, expiring first, plus a `repay` on the debt lot).
- 279ec60: Asset refs follow AIP-74 rule 22 as amended by agentproto#216: one normalisation (the `aip://49/` prefix in lower case only, ASCII-only upper case, a full match of `^[A-Z0-9][A-Z0-9_]{1,79}$`), any other ref is rejected by the parser. New exported `canonicalAssetRef` and an ASCII-only `normalizeCurrency`; declared refs (assets, primaryAsset, conversions) go through it too, `isFiatRef` is `hasFiatForm`, `entryRatio` no longer folds `uſd` to USD; `hasFiatForm` tests the normalised ASCII ref (`uſd` is not fiat, `3M` is not). `manifestProblems` rejects a limit key or a declared asset that is not a ref, refuses two keys of one asset in two spellings, and the zod `assetRef` / `partitionId` follow the schema. The rule 21 message now reads "an asset of standard X has the fiat form". The account-limit store follows the same rule: `normalizeLimitAsset` calls `canonicalAssetRef` and refuses any other ref with the new `InvalidLimitAssetError` (a `RangeError`, code `INVALID_LIMIT_ASSET`), no trimming; `app_credits`, `APP_CREDITS` and `aip://49/app_credits` are one history.
- 16dacba: An account limit on a fiat asset is refused (AIP-74 O8, rule 22 fiat form: exactly three letters A-Z after normalisation): `appendAccountLimit` throws `FiatAssetLimitError` for a value, `unlimited` or a removal and writes nothing, in `MemoryOverdraftStore` and `PostgresOverdraftStore`; migration 0004 adds the matching CHECK on `account_limit.asset`. Reads of a fiat asset answer absent (`undefined`, `[]`).
- 1f4fe0d: **Breaking (pre-1.0 minor).** `debit` and `holds` draw lots in one shared order: owned lots first, overdraft lots last (a lot with a negative floor, `null` being the unbounded one), then soonest expiry, then oldest. The order was expiry then oldest, separately copied in each engine; a debt lot older than the owned credits could be drawn first. The order now lives in one function, `drawOrder` (with `availableOn`, `ownedOn` and `isOverdraftLot`), exported from `@agentproto/billing/spend`, and the check before the call shares it: `canPay` (what `preflight` runs) counts the payer's lots through the same function, so the affordability check and the draw it authorizes read the journal one way. New case `BILL-OVERDRAFT-ORDER`.

  Migration for a host: nothing to do unless an account already holds lots with a negative floor next to owned lots of the same asset. Amounts never change, only which lot a burn or reserve lands on: owned credits are consumed before any overdraft headroom, where an older debt lot used to be drawn before newer owned credits. Code that attributes spend by lot id (reports, expiries, per-lot restrictions) can see a different lot charged for the same amount.

- b51a500: `@agentproto/billing-postgres` gains the production adapters of the journal and the state: `PostgresStoragePort` (the AIP-49 `StoragePort` over migration 0001: journal append, lot projection, one unit per account under the account row lock, `commitAcross` with sorted locks, the table constraints as the floor guard) and `PostgresBillingStateStore` (the `BillingStateStore` over migration 0002, enlisted in the running unit's transaction when built with the storage). `@agentproto/billing/testing` now exports `REFERENCE_MANIFEST`, so a store's own suite can run the transfer and BILL cases.
- 15498cc: R8 minimal contract for the overdraft limit: `BillingOverdraftStore` (get, append, list history; the author `setBy` and a safe-integer `setAt` are required) with the limit written as an integer (0 prepaid) or the word `"unlimited"` (never null, AIP-74 O8), and an entry that removes the account tier, an in-memory reference store, and `@agentproto/billing-postgres` with migration 0003 (append-only `account_limit` history behind the account row lock) and `PostgresOverdraftStore.forPool` / `forUnit` (the latter joins a running unit and refuses another account).
- 42097ac: The storage contract suite of AIP-74's Storage section, exported from `@agentproto/billing/contract-tests` as `storageContractCases`: the guarantees a store must keep itself, each case played on TWO connections over one store, the way two processes share one database. New cases: STORE-MINT-ZERO (a mint of amount 0 is accepted, creates its lot, and is bounded by its floor like any lot), STORE-RESERVE-SHORT (a reserve on a lot drawn below zero is accepted up to its capacity, never past it, and a null floor carries no bound), STORE-FLOOR, STORE-CUT (a cut mid-write leaves the journal whole or empty, never half, at the commit, the unit and the multi-account commit), STORE-REREAD (two reads without a write agree, on every connection), STORE-ORIGIN (every field of an event survives the write, and the fold of the stored journal equals the stored lots), STORE-CAP-COUNTER (the host's cap meter counts a key once and loses no concurrent add, so a refusal it feeds holds across connections) and STORE-EXPIRY (computed at the read from the clock, without a job). A host runs them against its real store: the kit's reference adapter gained a shared `MemoryStore` backing (`new InMemoryStorage(clock, { store })` gives one connection, several over the same store simulate several processes) and now enforces a lot created once (`STORE-MINT-ONCE`) as the storage port contract says, like `InMemoryTransactionalStore`.
- 74c625f: Add global open-reservation sweep and one-operation cross-account transfers
- 1fa5e9f: **Breaking (pre-1.0 minor).** No call replays the whole journal any more (AIP-74 rule 57: a large account is bounded by a recovery point, never by a window). Three reads change:

  - `StoragePort` gains the targeted lookup `loadEventsByKey(accountId, key)` (AIP-49 amendment A-LOOKUP): every event of the account whose `correlationId` is that key, in occurrence order — exactly what a scan of the journal would find, whatever its size (pinned by the new `STORE-KEY-LOOKUP` contract case), and visible to the unit's staged writes inside a `withAccount` of the same account. The check before the call (`canPay`, what `preflight` runs) reads the lot projection the store maintains (`loadLots`) instead of folding the journal; `debit` finds a key it already charged through the targeted lookup instead of scanning, and plans its draw on `loadLots`.
  - The history a debit rule sees is the window the rule declares: `history: { sinceMs?, limit? }` on the rule itself. A rule that declares no window sees `ctx.history === []` and costs the journal no read at all; a rule that wants the whole journal asks for it explicitly (`history: {}`) — the whole is asked for, never the default. Each rule sees exactly its own window, frozen like every other field of the context.

  Measured on the committed bench (`packages/billing/src/__tests__/projection-bench.ts`: a projected store — lot projection maintained in the commit, key index, per-lot commit guard — over one account of 6 000 movements in 1 000 lots; 100 calls per scenario, 30 warmup, median of 3 samples, 3 runs): the pre-call check 188 → 124 µs/call; a first debit 324 → 216 µs/call; the replay of an already-charged key 60 → 4 µs/call (~15×, the lookup answers and nothing else is read); a debit under a rolling-day rule that asks for a one-day window 7 962 → 800 µs/call (~10×, the rule's window is cloned, not the journal). Before the change the same rule received a frozen clone of the whole journal on every call.

  Migration for a host: a storage adapter MUST implement `loadEventsByKey` — answer from an index on (account, `correlationId`) when the store keeps one, or filter the journal when it does not; the answer MUST be exactly what a full read of the journal filtered by `correlationId` gives, and the lookup joins a `withAccount` unit of the same account like every other read. A debit rule that reads `ctx.history` MUST declare the window it needs (`history: { sinceMs, limit }`); without a declaration it sees an empty history, and the journal is not read for it. Rules that do not read history need no change.

- 5d45a08: **Breaking (pre-1.0 minor).** `StoragePort` gains the one unit of work per account: `withAccount(accountId, unit)`, where the engine's whole read-compute-write for one account runs, serialized against every other unit and every bare `commit` on the same account across every connection and process that shares the store. The billing engine now runs inside it: `applyPayment`, the refund and dispute paths, `drainDeferred`, `debit`, the holds' `hold`/`settle`/`release`, `applyGrant` and `runDueIncludes` all read, compute and write in the unit, so a stale read can no longer double-charge one key (STORE-CONC-SAME-KEY) or refuse a debit the account could serve (STORE-CONC-DEBITS). The state writes made inside the unit — subscription periods, the payment-to-account link, deferred facts — enlist in its transaction when the host's state store shares the storage's database, so a cut between the journal and the state can no longer leave a payment effect without its period (STORE-CONC-CUT, STORE-CONC-TX): the unit leaves nothing, and a replay applies the payment whole. The engine's in-process queue stays, as an optimization that stops at the process boundary; it is no longer the guarantee. New storage contract cases STORE-CONC, STORE-CONC-COMMIT, STORE-CONC-VERSION, STORE-CONC-ACROSS and STORE-CONC-SERIAL pin the adapter side on the reference in-memory adapter over a shared `MemoryStore` (two connections, one store); the wallet's reference test adapter implements both serialization mechanisms, `lock` (the account held for the whole unit, what production adapters do with `SELECT ... FOR UPDATE`) and `version` (optimistic, the unit body re-run on a moved journal version), while the stores the billing kit ships are lock-only, the recommendation. Measured on that adapter, 400 units, median of 3: one contended account 99,635 units/s for `lock` against 17,823 for `version` (5,880 retries re-run for 400 units, and with the default retry budget of 5 a unit lost its race six times in a row and the operation failed outright); 8 accounts 591,643 against 366,622 (392 retries); uncontended, identical. The lock is the default and the recommendation; `version` stays available for a store that cannot hold a row for a unit's duration. `holds` answers `uncertain` on any unit failure, the one honest answer when the write may have landed; the lost-acknowledgement harness of the HOLD-8 to HOLD-14 contract cases moves to the unit boundary, where an ambiguous outcome now lives. The cases and their invariants are unchanged.

  Migration for a host: a storage adapter MUST implement `withAccount` — hold the account row for the unit's whole duration in one transaction (read, commit, release), or run the body against a journal version and re-run it when the version moved at flush; either way two units on one account never interleave and the engine never writes on a stale read. A state store that shares the storage's database SHOULD enlist its writes in the running unit's transaction (the wiring of the reference `InMemoryTransactionalStore`); a store that cannot keeps the older replay-repairs semantics and accepts the window between the journal commit and the state write. A host that already serialises per account with a row lock keeps its behaviour: the port now names what it was already doing.

### Patch Changes

- 5d764ac: Migration 0006 holds rule 22 of AIP-74 at the `account_limit` table (CHECK `account_limit_asset_form`, `^[A-Z0-9][A-Z0-9_]{1,79}$`, with a guard that fails clearly on existing lines that are not in the stored form), with real Postgres tests of the table and of the migration chain in table prefix mode, a runner guard test under `default_transaction_isolation=serializable`, and documentation on isolation and on the cap guards. `@agentproto/billing`: documentation only (why `CapsEngine.check` keeps its floating point tolerance while `admit` compares exactly).
- 1ca1547: An offer's overdraft tier now applies only while its period is open (`periodIsOpen`: `active` before its end, `past_due` before its grace ends, never `closed`); `activeFeatures` uses the same definition. The `overdraft` limit is bounded by `Number.MAX_SAFE_INTEGER` in the JSON schema fixture, as in zod. New storage contract case STORE-COMP-COMMIT.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [2bd50ce]
- Updated dependencies [bcb4cc2]
- Updated dependencies [74c625f]
- Updated dependencies [1e4fb2d]
- Updated dependencies [1fa5e9f]
- Updated dependencies [5d45a08]
- Updated dependencies [d4fc593]
  - @agentproto/wallet@0.4.0
  - @agentproto/doctype@0.2.1
  - @agentproto/product@1.0.7
  - @agentproto/provider-kit@0.7.1

## 0.3.0

### Minor Changes

- e2af7df: **Breaking (pre-1.0 minor).** Holds: add the `uncertain` outcome and `HoldEngine.reconcile`. Breaks code that implements or wraps `HoldEngine` (the port gains a required `reconcile(accountId, holdId)` method) and for exact-shape checks on results: `HoldResult` now carries `status` (`reserved`, `denied`, `uncertain`; `ok` is unchanged and is `true` only for `reserved`), `SettleResult` carries `status` (`confirmed`, `released`, `uncertain`). When the journal write throws, `hold` and `settle`/`release` answer `uncertain` instead of throwing: it never authorizes work and never counts as paid or given back; replay with the same key or call `reconcile`, which reports `reserved`, `confirmed`, `released` or `absent` from the journal. `sweep` skips holds whose close was uncertain. `holdsContractCases` gains HOLD-8 to HOLD-10; HOLD-1 to HOLD-7 are unchanged, and hosts that wrap the engine must now implement `reconcile` to run the suite.
- 63857a4: **Breaking (pre-1.0 minor).** `settle` and `release` on a hold that nothing wrote now answer `status: "absent"` (zero `charged` and `released`, nothing written) instead of `released`, so they agree with `reconcile`, which already answers `absent` for such a hold; `released` is kept for a real release, which carries a release entry. The type `SettleResult["status"]` gains `"absent"`.

  Migration for a host: a `switch` or comparison on `SettleResult.status` must handle `"absent"`. Treat it like a hold that was never opened: nothing was reserved, nothing was captured, nothing was given back, and the usage you passed comes back as `overrun` for you to debit through your own path. Code that counted `released` as "the reserve went back" must no longer count `absent` as that. A host that implements `HoldEngine` itself returns `absent` in the same case to keep passing `holdsContractCases`.

  `holdsContractCases` gains HOLD-11 (settle and release on an absent hold), HOLD-12 (`reconcile` answers `released` and `confirmed`), HOLD-13 (a sweep whose close stays uncertain) and HOLD-14 (the `denied` reasons `invalid_amount`, `insufficient_funds`, `key_conflict`). `HoldsContractContext` gains an optional `engineFor(storage, asset)`; without it the `key_conflict` part of HOLD-14 is skipped.

- da4ecfa: add `preflight` (per-category payer and balance check) and `caps` (per-action, per-account and platform ceilings, in credits or provider cost) to `@agentproto/billing/spend`, and the matching `usage` fields in `BILLING.md`
- 42ab0c0: add `createModelCatalogPriceBook` (`@agentproto/model-catalog/pricebook`): the provider cost of a metered event as a price book for a usage pricer; add the opaque `detail` field to billing's `UsageEvent` so a price book can read structured usage (token counts)

### Patch Changes

- 0c6e25b: Fix a double mint: a payment fact of an already recorded movement that names another owner is now a `conflict` (nothing is written), as rule 2 of AIP-74 requires. `applyPayment` looked for the movement's fiat mint only on the account of the new fact, so the same movement with another owner minted a second time on the other account. The movement's recorded account is now read first (`state.paymentAccount`). Not breaking: the `conflict` outcome keeps its shape and gains two optional fields, `recordedAccountId` and `receivedAccountId`; a host that treats `conflict` as an alert needs no change. New conformance case `BILL-PAY-OWNER`.

  New conformance case `BILL-PAY-COUPON-100` pins rule 42: a payment brought to zero by a 100 % coupon is a full-price payment (a zero-amount fiat lot, a full period, its includes), not a trial, and the core does not limit how many trials one owner opens. The reference manifest gains one offer, `plan-promo-trial`, for it.
  - @agentproto/product@1.0.6

## 0.2.0

### Minor Changes

- 8813d9e: **Breaking (pre-1.0 minor).** The payment provider contract a real rail adapter needs: declared capabilities, checkout and portal, typed catalog sync, subscription facts, a provider factory, facts kept until their payment, and the SET-* contract cases.

  - **Capabilities.** `SettlementProvider.capabilities` (`SettlementCapabilities`) is required. `assertRailCapabilities(manifest, providers)` refuses at start-up a manifest that sells an offer its rail cannot serve (subscriptions, trials, buyer amount, discounts, a refund path or a delegation through `moneyFactsFrom`), naming the offer, the rail and the flag. The registry listing (`BillingProviderInfo`) carries the capabilities.
  - **Checkout and portal.** Optional `createCheckout(req)` with four outcomes (`redirect`, `charged`, `invoice_sent`, `no_payment`), none of which writes, and `createPortalSession(req)`. Requests may name the `payer` as the rail knows them. `assertReturnUrl(url, allowedOrigins)` is the shared allow list of return origins, checked before any call.
  - **Catalog.** `syncCatalog(manifest, { dryRun })` takes the whole manifest and returns a `CatalogSyncReport` (`created`, `updated`, `unchanged`, `degradations`).
  - **Subscription facts.** `RenewalFailedFact` (`renewal_failed`, to `failRenewal`) and `SubscriptionEndedFact` (`subscription_ended`, to the new `endSubscription`: the open period closes with `closedReason` `canceled` or `unpaid`, the includes given stay) join `RailFact`; `handleRailFact` dispatches them, `no_period` when there is no open period.
  - **Unsupported payments.** `PaymentFact.unsupported` names why the rail cannot tie a payment to one offer and one payer: the core refuses it, the money is listed as owed, no credit is given.
  - **Facts before their payment.** `BillingStateStore` gains two optional methods, `deferFact` and `takeDeferred`. With them, a refund, a refund reversal or a dispute received before its payment is kept (`deferred`) and applied, in date order, right after the payment is applied through `handleRailFact`. `InMemoryBillingState` implements them.
  - **Disputes out of order.** `opened` and `won` always write a marker: a `won` before its `opened`, or an `opened` with nothing to freeze seen again later, no longer freezes credits.
  - **Registry.** A package may export `createProvider(ctx)` (`env`, `options` from `BillingRegistryOptions.providerOptions`, lazy `providers(slug)` with a cycle guard). `SettlementProvider.check()`, when present, is what the registry's `check` answers.
  - **Contract cases.** `settlementProviderContractCases` in `./contract-tests`: SET-1 to SET-3, SET-5 to SET-13, SET-21, SET-22, driven by a factory of signed requests in the provider's own vocabulary. A missing scenario fails unless declared `unsupported` with its capability off.
  - `FakeSettlementProvider` implements all of it, signs its webhooks with an HMAC, keeps its secrets in private fields, and gives its `events()` factory.

  Migration:

  - A provider must declare `capabilities`; without it, it no longer type-checks. A `syncCatalog(projection: unknown): Promise<void>` must become `syncCatalog(manifest, opts?): Promise<CatalogSyncReport>`.
  - Code that switches on `RailFact.type` or `FactOutcome.type` must handle `renewal_failed` and `subscription_ended`; code that switches on a refund, refund reversal or dispute outcome must handle `deferred`; `FactOutcome` of a payment may carry `deferred`. `PeriodRecord.closedReason` adds `canceled` and `unpaid`.
  - A host whose `BillingStateStore` does not implement `deferFact` / `takeDeferred` keeps the previous behaviour: a refund, a refund reversal or a dispute received before its payment returns `unknown_payment` and writes nothing. That host must keep such facts and replay them once the payment is known. Kept facts apply only when the payment goes through `handleRailFact`, not `applyPayment` called directly.
  - `FakeSettlementProvider` signatures are now an HMAC of the body: build test requests with `signed()` or `events()`, not by copying the webhook secret into the header.

- bf015f6: **Breaking (pre-1.0 minor).** Fix six defects of the settlement path that a real payment rail hits on day one.

  - **A first fact no longer freezes a payment.** The replay is decided on the effect, not on the fiat mint: a payment refused and listed as owed (offer missing in the first event, say) is completed once by a valid fact of the same movement, same amount and same currency, giving the same journal as the complete fact alone. A fact of the same movement with another amount or currency writes nothing and returns the new `conflict` outcome with both versions.
  - **Amount checks follow how rails bill.** `PaymentFact` gains `taxBehavior` (`inclusive` by default, or `exclusive`: the tax is on top of the price) and `discountMinor`. The price is compared with `amountMinor - (exclusive ? taxMinor : 0) + discountMinor`. A discount is accepted only on an offer with `discounts: allow`. A zero payment opens a trial period on a subscription offer with `subscription.trial` (an ISO 8601 duration), and is refused elsewhere. Proration is still not accepted.
  - **A partial refund no longer closes the period.** Refunds and lost disputes of one payment add up; credits are taken back for the slice each one adds, the total capped at the payment, and the subscription period closes only once the whole payment is taken back.
  - **Reversed refunds.** New fact `RefundReversedFact` (`type: "refund_reversed"`) and `applyRefundReversal`: a refund that failed or was canceled after it succeeded gives back the credits it took (same partitions and expiries) and reopens the period. `handleRailFact` dispatches it.
  - **Disputes carry an amount.** `DisputeFact` gains `amountMinor` and `currency`. `opened` freezes the credits that amount stands for (no longer the whole account), `lost` takes back that share, `won` after `lost` gives the credits back and reopens the period, and several disputes of one payment are each handled by their own movement. An inquiry that moves no money is not a dispute: a rail returns no fact for it.
  - **Refund idempotency.** `SettlementProvider.refund(movement, amountMinor, ref)` takes the caller's reference, used as the idempotency key at the rail, so two refunds of the same amount on one payment are two refunds.
  - Dispute movements are kept as the rail gives them (`stripe:dp_...`); no prefix is checked.

  Migration:

  - A provider must fill `amountMinor` and `currency` on every `DisputeFact`, emit no fact for a dispute inquiry, emit `RefundFact` only once a refund succeeded, and emit `RefundReversedFact` when it later fails or is canceled.
  - A provider's `refund` takes a third argument `ref` and must use it as the rail's idempotency key; a caller must pass a reference unique to each refund it asks for.
  - Code that switches on `PaymentOutcome.status` must handle `conflict`. The case "incomplete fact, then complete fact" now returns `applied` for the second fact (it was `replayed`).
  - The new refund marker is `<refund movement>:refund:<amountMinor>` on the payment's fiat lot (it was `<refund movement>:refund` on a credit lot). Refunds written by an earlier version do not count toward the cumulative share.
  - `BILLING.md` gains two optional offer fields, `discounts` and `subscription.trial`; existing manifests are unchanged.

- bc39e63: Add `@agentproto/billing/spend` (`createHolds`: reserve before a metered action, settle at the real cost capped to the reserve, release on failure, sweep the holds a crash left open, all idempotent by key, on the AIP-49 `reserve`/`capture`/`release` verbs) and `guardVoiceCall` in `@agentproto/voice` (authorize before the call opens, poll a balance checkpoint with warn and cutoff, settle in a `finally`).

  Contract tests a host overlay runs on every upgrade are exported: `holdsContractCases` (`@agentproto/billing/contract-tests`) and `voiceBillingGateConformanceCases` (`@agentproto/voice/testing`).

- 912935b: Add `price`, `debit` and `shadow` to `@agentproto/billing/spend`, and the contract tests at `@agentproto/billing/contract-tests`. `createPricer` turns a metered event into minor units of the primary asset from a usage category (measured, fixed or catalog cost) with one rate derived from the manifest anchor and an unpriced event that fails closed (margins and floors come from the host's configuration; the kit has no value of its own). `createDebit` spends on the journal's `burn` verb, idempotent by key, with a shortfall behaviour the caller names (`refuse` or `absorb`, no default) and named, ordered, pure `rules` that decide an amount or a refusal, which the core executes (a rule can only lower the amount, never write the journal; the result names the rule that decided). `createShadow` prices and records an event outside the journal and refuses to start without a pricer or a sink. `spendContractCases` is an exported suite of the invariants no rule can lift, to run in a host's CI at every kit bump.
- 243e055: Read the optional `usage` section of `BILLING.md` (categories as data: `match`, `cost` measured / catalog / fixed, `margin` or `at-cost`, `marginFloor`, `floorMinor`) into the manifest handle, through the zod schema and the vendored `BILLING.schema.json` (kept in step by the drift test). A category that writes its own rate is refused, as are duplicate ids, `at-cost` with a `marginFloor` above 1 and a fixed cost in a currency with no rate. The handle's `usage` feeds `createPricer`.
- 495ce4b: Add `usageReport` (`@agentproto/billing/spend`): per-category charged, cost and real margin from shadow entries (one count per event key, unpriced events apart, categories under their `marginFloor` named, an opaque `credentialSource` split), and the BILL-USE conformance cases (`billingUsageConformanceCases`, `@agentproto/billing/testing`, AIP-74 rules 29 to 35). `usageProblems` now refuses a category that writes its own rate.

### Patch Changes

- 58713bc: `@agentproto/billing-stripe`, call side: checkout, billing portal, refunds, catalog sync and the full provider factory.

  - **`createCheckout`**: return URLs checked against `allowedReturnOrigins`, owner keys, offer, quantity, buyer-amount bounds and trial all checked before any call; the price found by lookup key (refused when it drifted from the manifest) or `price_data` for a buyer amount; `agentproto_offer` and every `agentproto_owner_<key>` on the session and on `subscription_data.metadata`; promotion codes only with `discounts: allow`; trial days from `subscription.trial`.
  - **`createPortalSession`**: `billingPortal.sessions.create` with a checked return URL and the payer's customer id.
  - **`refund`**: `refunds.create` with `ref` as the idempotency key; a movement that is not `stripe:pi_...` is refused without a call; a refusal by Stripe comes back as `{ ok: false, error }` with every credential masked.
  - **`syncCatalog`** and the pure **`toStripeCatalog`**: one product per offer under a stable id, prices found by lookup key, a changed price replaced by a new one that takes the key over, never a delete, idempotent writes, `dryRun` read-only, degradations named by offer and field.
  - **`check()`** also reads `accounts.retrieveCurrent()` against `expectAccount` for the mode.
  - **Capabilities**: `refunds: "partial"`, `checkout`, `portal`, `catalogSync` on; `assertRailCapabilities` accepts a manifest on this rail. Every SET-* contract case runs, none declared unsupported.
  - **Options**: `createStripeProvider` now requires `manifest` and `allowedReturnOrigins`, and takes `expectAccount`, `automaticTax` and `rail`. `createProvider` is async: without a `client` it imports the `stripe` peer and builds it at `STRIPE_API_VERSION`, with a clear message when the package is missing.

  `@agentproto/billing`: the README points to the Stripe provider package.
  - @agentproto/product@1.0.5

## 0.1.0

### Minor Changes

- 8c6c692: Add `@agentproto/billing`: the BILLING.md parser and `defineBillingManifest`, the payment path on the AIP-49 wallet journal (one-time and subscription includes, drops, rollover, reclaim), the `SettlementProvider` contract, the provider registry, and the `BILL-*` conformance cases. No payment provider ships in this package.
- 692dd3b: Publish `@agentproto/billing` and `@agentproto/voice-assemblyai` to npm at 0.1.0: drop `"private": true` and add the standard `publishConfig.access: "public"` that every published `@agentproto/*` package carries. (`@agentproto/voice` was already made publishable in #2806.) Both ship their built `dist/` (`files: dist, README.md, LICENSE`), and their workspace dependencies (`@agentproto/provider-kit`, `@agentproto/doctype`, `@agentproto/product`, `@agentproto/wallet`) are already on npm, so `workspace:*` resolves at publish. First release for the two names; changesets bump `0.0.0` → `0.1.0` (minor).

### Patch Changes

- 9141b07: Replace the `AIP-BILLING` placeholder with the real number `AIP-74` in the package docs, comments and fixtures, and re-sync the fixture schema with the vendored AIP-74 BILLING schema.
- a1eabc8: `canPay` now counts the headroom of a lot minted with a `floor` (a bounded short position, or `null` for an unbounded one), the same bound the journal enforces on commit. Before, it summed `remaining` only, so an account the journal would let spend down to its floor read as unable to pay, and a postpaid-style lot at zero could never pass the affordability check.
- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/wallet@0.3.1
  - @agentproto/doctype@0.2.0
  - @agentproto/product@1.0.5
