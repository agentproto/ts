# @agentproto/wallet

## 1.0.0

### Major Changes

- 3902178: Use positive decimal strings for fixed conversion ratios. Preserve the decimal text when deriving billing edges and floor wallet conversions using exact decimal arithmetic.

## 0.5.3

### Patch Changes

- Updated dependencies [16ee026]
  - @agentproto/doctype@0.4.0

## 0.5.2

### Patch Changes

- 156cf0a: `selectLotsForSpend` no longer treats a lot whose partition has no spec as spendable on the asset's `spendableOn`; such a lot is excluded from spend plans.

## 0.5.1

### Patch Changes

- 9a2ffc6: Enforce `ConvertEdge.cap` in `planConvert` and require caller-provided window usage when a cap is declared.
- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0

## 0.5.0

### Minor Changes

- f63b3f4: The billing ports are self-sufficient for an implementer: agentproto ships the ports, the logic and the contract suite, and names no database.

  - `assertCommitGuard(have, events, nowMs)` (wallet, re-exported by billing): the guard every `StoragePort` write runs, as a pure function with a typed `CommitGuardError` (`duplicate_event`, `lot_exists`, `repay`, `overdraw`, `negative_hold`). It judges each event in commit order, not the net of the commit, and refuses an event id repeated inside one commit. The reference stores use it, so they now refuse what a store with row constraints refuses.
  - `@agentproto/billing/reference`: the in-memory stores (`InMemoryStorage`, `MemoryStore`, `InMemoryTransactionalStore`, `InMemoryBillingState`, `MemoryOverdraftStore`) as a public reference implementation. `@agentproto/billing/testing` keeps re-exporting them.
  - New contract suites in `@agentproto/billing/contract-tests`: `storeConcurrencyContractCases` (STORE-CONC at two connections, and STORE-CONC-TX for a state store that joins the journal's transaction), `billingStateContractCases` and `overdraftStoreContractCases`. `storageContractCases` gains STORE-EVENT-ONCE and STORE-GUARD-ORDER: a host store that validates only the net of a commit now fails them.

- f63b3f4: Billing storage ports are self-sufficient: `@agentproto/wallet` exports the pure `assertCommitGuard`/`CommitGuardError` every `StoragePort` write runs, `@agentproto/billing/reference` ships the in-memory reference stores, and `@agentproto/billing/contract-tests` adds the per-account unit (`storeConcurrencyContractCases`), state and account-limit-log contract suites. `@agentproto/billing-postgres` only updates its in-memory comparison test to expect the shared per-event guard.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2

## 0.4.0

### Minor Changes

- 2bd50ce: The `repay` journal verb (AIP-49 amendment, AIP-74 O5): it raises a short lot's remaining and nothing else. The storage guard STORE-REPAY-GUARD refuses a repay on a lot whose floor is not negative or null, and one that would pass the remaining above 0. Reference storages enforce it, and the storage contract gains the case.
- 74c625f: Add global open-reservation sweep and one-operation cross-account transfers
- 1e4fb2d: **Breaking (pre-1.0 minor).** StoragePort `commit`: the storage guard moves from "never below 0" to "never below the lot's floor", and a lot is created once. A conformant adapter now refuses a commit that would drive any lot's `remaining − reserved` below that lot's floor (an absent floor is still 0, so a normal lot cannot go short; `floor: null` disables the guard for that lot, leaving the host's own logic as the only bound), and refuses a `mint` / `convert_in` event whose `lotId` already exists in the projection (STORE-MINT-ONCE) instead of silently replacing the lot in the fold. Position and capacity are now stated in the port contract: the position (`remaining − reserved`) may be negative on a short lot, while the capacity (`remaining − reserved − floor`) bounds the reserve, so a hold that does not fit the capacity is refused, never silently absorbed. The port comment also stops naming the host's own repository (private-names guard stays green and keeps it out). The fold, coalescing and authorize paths are unchanged, and nothing in the kit re-creates a lot, so a kit-driven path never trips the mint-once refusal. New storage contract cases STORE-FLOOR, STORE-FLOOR-NULL, STORE-CAPACITY, STORE-CAPACITY-SHORT and STORE-MINT-ONCE pin the adapter side against the kit's reference in-memory adapter.

  Migration for a host: a storage adapter that enforced the old `remaining − reserved < 0` guard must move its bound to the lot's floor (`floorOf`: absent → 0, a number → itself, `null` → no guard), or the short lots it mints can never be drawn; an adapter that silently overwrote an existing lot on a re-mint must now refuse that commit and write nothing. A host that mints unbounded short lots (`floor: null`) gets no lower bound from the port and must enforce its own.

- 1fa5e9f: **Breaking (pre-1.0 minor).** No call replays the whole journal any more (AIP-74 rule 57: a large account is bounded by a recovery point, never by a window). Three reads change:

  - `StoragePort` gains the targeted lookup `loadEventsByKey(accountId, key)` (AIP-49 amendment A-LOOKUP): every event of the account whose `correlationId` is that key, in occurrence order — exactly what a scan of the journal would find, whatever its size (pinned by the new `STORE-KEY-LOOKUP` contract case), and visible to the unit's staged writes inside a `withAccount` of the same account. The check before the call (`canPay`, what `preflight` runs) reads the lot projection the store maintains (`loadLots`) instead of folding the journal; `debit` finds a key it already charged through the targeted lookup instead of scanning, and plans its draw on `loadLots`.
  - The history a debit rule sees is the window the rule declares: `history: { sinceMs?, limit? }` on the rule itself. A rule that declares no window sees `ctx.history === []` and costs the journal no read at all; a rule that wants the whole journal asks for it explicitly (`history: {}`) — the whole is asked for, never the default. Each rule sees exactly its own window, frozen like every other field of the context.

  Measured on the committed bench (`packages/billing/src/__tests__/projection-bench.ts`: a projected store — lot projection maintained in the commit, key index, per-lot commit guard — over one account of 6 000 movements in 1 000 lots; 100 calls per scenario, 30 warmup, median of 3 samples, 3 runs): the pre-call check 188 → 124 µs/call; a first debit 324 → 216 µs/call; the replay of an already-charged key 60 → 4 µs/call (~15×, the lookup answers and nothing else is read); a debit under a rolling-day rule that asks for a one-day window 7 962 → 800 µs/call (~10×, the rule's window is cloned, not the journal). Before the change the same rule received a frozen clone of the whole journal on every call.

  Migration for a host: a storage adapter MUST implement `loadEventsByKey` — answer from an index on (account, `correlationId`) when the store keeps one, or filter the journal when it does not; the answer MUST be exactly what a full read of the journal filtered by `correlationId` gives, and the lookup joins a `withAccount` unit of the same account like every other read. A debit rule that reads `ctx.history` MUST declare the window it needs (`history: { sinceMs, limit }`); without a declaration it sees an empty history, and the journal is not read for it. Rules that do not read history need no change.

- 5d45a08: **Breaking (pre-1.0 minor).** `StoragePort` gains the one unit of work per account: `withAccount(accountId, unit)`, where the engine's whole read-compute-write for one account runs, serialized against every other unit and every bare `commit` on the same account across every connection and process that shares the store. The billing engine now runs inside it: `applyPayment`, the refund and dispute paths, `drainDeferred`, `debit`, the holds' `hold`/`settle`/`release`, `applyGrant` and `runDueIncludes` all read, compute and write in the unit, so a stale read can no longer double-charge one key (STORE-CONC-SAME-KEY) or refuse a debit the account could serve (STORE-CONC-DEBITS). The state writes made inside the unit — subscription periods, the payment-to-account link, deferred facts — enlist in its transaction when the host's state store shares the storage's database, so a cut between the journal and the state can no longer leave a payment effect without its period (STORE-CONC-CUT, STORE-CONC-TX): the unit leaves nothing, and a replay applies the payment whole. The engine's in-process queue stays, as an optimization that stops at the process boundary; it is no longer the guarantee. New storage contract cases STORE-CONC, STORE-CONC-COMMIT, STORE-CONC-VERSION, STORE-CONC-ACROSS and STORE-CONC-SERIAL pin the adapter side on the reference in-memory adapter over a shared `MemoryStore` (two connections, one store); the wallet's reference test adapter implements both serialization mechanisms, `lock` (the account held for the whole unit, what production adapters do with `SELECT ... FOR UPDATE`) and `version` (optimistic, the unit body re-run on a moved journal version), while the stores the billing kit ships are lock-only, the recommendation. Measured on that adapter, 400 units, median of 3: one contended account 99,635 units/s for `lock` against 17,823 for `version` (5,880 retries re-run for 400 units, and with the default retry budget of 5 a unit lost its race six times in a row and the operation failed outright); 8 accounts 591,643 against 366,622 (392 retries); uncontended, identical. The lock is the default and the recommendation; `version` stays available for a store that cannot hold a row for a unit's duration. `holds` answers `uncertain` on any unit failure, the one honest answer when the write may have landed; the lost-acknowledgement harness of the HOLD-8 to HOLD-14 contract cases moves to the unit boundary, where an ambiguous outcome now lives. The cases and their invariants are unchanged.

  Migration for a host: a storage adapter MUST implement `withAccount` — hold the account row for the unit's whole duration in one transaction (read, commit, release), or run the body against a journal version and re-run it when the version moved at flush; either way two units on one account never interleave and the engine never writes on a stale read. A state store that shares the storage's database SHOULD enlist its writes in the running unit's transaction (the wiring of the reference `InMemoryTransactionalStore`); a store that cannot keeps the older replay-repairs semantics and accepts the window between the journal commit and the state write. A host that already serialises per account with a row lock keeps its behaviour: the port now names what it was already doing.

### Patch Changes

- bcb4cc2: Replace host product name with generic wording in wallet port docs
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1

## 0.3.1

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.
  - @agentproto/doctype@0.2.0

## 0.3.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0

## 0.2.0

### Minor Changes

- cb81038: AIP-49: add a generic `qualify` partition-policy rule. `{ kind: "qualify", key, allow }` makes a lot spendable only when the spend context's caller-asserted `qualifiers[key]` is one of `allow` (`"*"` = any value, qualifier still required). Fail-closed on a spend, neutral on a pure balance read, never changes quantity, and ANDs with `spendOn`/`expire`. `PolicyContext` gains optional `qualifiers`, and `spendableLotUnderPolicy` / `spendableBalanceUnderPolicy` accept an optional trailing `qualifiers` argument. The rule is accepted by `defineAsset`'s schema and the vendored `ASSET.schema.json`.
- cb81038: AIP-49: add a generic `qualify` partition-policy rule. `{ kind: "qualify", key, allow }` makes a lot spendable only when the spend context's caller-asserted `qualifiers[key]` is one of `allow` (`"*"` = any value, qualifier still required). It is fail-closed on a spend (a missing qualifier is ineligible), neutral on a pure balance read, never changes the quantity, and ANDs with `spendOn`/`expire`. `PolicyContext` gains optional `qualifiers`, and `spendableLotUnderPolicy` / `spendableBalanceUnderPolicy` accept an optional trailing `qualifiers` argument. The rule is accepted by `defineAsset`'s schema and vendored `ASSET.schema.json`.

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4

## 0.1.4

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3

## 0.1.3

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.1.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2

## 0.1.1

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

## 0.1.0

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1
