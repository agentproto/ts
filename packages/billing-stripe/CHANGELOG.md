# @agentproto/billing-stripe

## 0.1.12

### Patch Changes

- @agentproto/billing@2.0.1

## 0.1.11

### Patch Changes

- Updated dependencies [3902178]
  - @agentproto/billing@2.0.0

## 0.1.10

### Patch Changes

- 849279b: README: record the last run of the opt-in test-mode suite, and what it did not exercise. No code change.
- 05ace92: Add an opt-in suite (`test:live`) that replays the adapter against your own Stripe account in test mode, and document how to set up the webhook endpoint. No change to the adapter.
- Updated dependencies [16ee026]
  - @agentproto/billing@1.0.4

## 0.1.9

### Patch Changes

- @agentproto/billing@1.0.3

## 0.1.8

### Patch Changes

- @agentproto/billing@1.0.2

## 0.1.7

### Patch Changes

- Updated dependencies [58c5bfb]
  - @agentproto/billing@1.0.1

## 0.1.6

### Patch Changes

- Updated dependencies [c57e486]
- Updated dependencies [f5b9528]
- Updated dependencies [9a2ffc6]
- Updated dependencies [65db99d]
- Updated dependencies [4df169c]
  - @agentproto/billing@1.0.0

## 0.1.5

### Patch Changes

- Updated dependencies [7588fb2]
- Updated dependencies [221001e]
- Updated dependencies [386d931]
  - @agentproto/billing@0.6.0

## 0.1.4

### Patch Changes

- e24c060: Weekly dependency refresh (minor-patch).

## 0.1.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [5416e15]
- Updated dependencies [f63b3f4]
- Updated dependencies [0223ee2]
- Updated dependencies [f63b3f4]
  - @agentproto/billing@0.5.0

## 0.1.2

### Patch Changes

- 21db58d: `billing-stripe` conformance rules: add SET-24 and SET-25, covering a refund and a dispute that arrive after part of the purchase has been consumed. Both assert the core's reclaim floor takes back only what is left of the payment (never the bonus, never below zero) and that the journal keeps the cause trace with its origin. SET-24 documents that its floor lives in the core (the naive translation names the same refund), and SET-25 additionally covers the dispute's freeze on open, the trace origins, and the late win reinstating only the amount the loss took.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [5d764ac]
- Updated dependencies [2245d66]
- Updated dependencies [9605304]
- Updated dependencies [2bd50ce]
- Updated dependencies [1ca1547]
- Updated dependencies [1ca1547]
- Updated dependencies [1ca1547]
- Updated dependencies [279ec60]
- Updated dependencies [16dacba]
- Updated dependencies [1f4fe0d]
- Updated dependencies [b51a500]
- Updated dependencies [15498cc]
- Updated dependencies [42097ac]
- Updated dependencies [74c625f]
- Updated dependencies [1fa5e9f]
- Updated dependencies [5d45a08]
- Updated dependencies [d4fc593]
  - @agentproto/billing@0.4.0

## 0.1.1

### Patch Changes

- Updated dependencies [e2af7df]
- Updated dependencies [0c6e25b]
- Updated dependencies [63857a4]
- Updated dependencies [da4ecfa]
- Updated dependencies [42ab0c0]
  - @agentproto/billing@0.3.0

## 0.1.0

### Minor Changes

- 58713bc: `@agentproto/billing-stripe`, call side: checkout, billing portal, refunds, catalog sync and the full provider factory.

  - **`createCheckout`**: return URLs checked against `allowedReturnOrigins`, owner keys, offer, quantity, buyer-amount bounds and trial all checked before any call; the price found by lookup key (refused when it drifted from the manifest) or `price_data` for a buyer amount; `agentproto_offer` and every `agentproto_owner_<key>` on the session and on `subscription_data.metadata`; promotion codes only with `discounts: allow`; trial days from `subscription.trial`.
  - **`createPortalSession`**: `billingPortal.sessions.create` with a checked return URL and the payer's customer id.
  - **`refund`**: `refunds.create` with `ref` as the idempotency key; a movement that is not `stripe:pi_...` is refused without a call; a refusal by Stripe comes back as `{ ok: false, error }` with every credential masked.
  - **`syncCatalog`** and the pure **`toStripeCatalog`**: one product per offer under a stable id, prices found by lookup key, a changed price replaced by a new one that takes the key over, never a delete, idempotent writes, `dryRun` read-only, degradations named by offer and field.
  - **`check()`** also reads `accounts.retrieveCurrent()` against `expectAccount` for the mode.
  - **Capabilities**: `refunds: "partial"`, `checkout`, `portal`, `catalogSync` on; `assertRailCapabilities` accepts a manifest on this rail. Every SET-* contract case runs, none declared unsupported.
  - **Options**: `createStripeProvider` now requires `manifest` and `allowedReturnOrigins`, and takes `expectAccount`, `automaticTax` and `rail`. `createProvider` is async: without a `client` it imports the `stripe` peer and builds it at `STRIPE_API_VERSION`, with a clear message when the package is missing.

  `@agentproto/billing`: the README points to the Stripe provider package.

- 57eb5e3: New package: the Stripe settlement provider of `@agentproto/billing`, webhook side.

  - **Signature** verified with `node:crypto` (`t=`, every `v1`, constant time, 300 s tolerance); `STRIPE_API_VERSION` pinned to the installed SDK's version, an event of another version throws.
  - **Mode guard**: `check()` refuses a key of the other mode; an event whose `livemode` disagrees throws.
  - **Money facts**, one source event per payment: paid checkouts, subscription invoices (payment read with `invoicePayments.list`; an invoice not paid by exactly one payment intent becomes one `unsupported` fact, listed as owed), refunds from `refund.*` only, disputes by one rule on their status, `renewal_failed` and `subscription_ended`. Payments outside `agentproto_offer` / `offerNamespace` give no fact. `onUnhandled` is required.
  - **Capabilities** honest for this version: no refund, checkout, portal, catalog sync nor off-session charge yet (`charge`/`pay` answer `unsupported`).
  - The SET-* contract cases run against it; fixtures are built by hand from Stripe's public reference, not recorded.

### Patch Changes

- Updated dependencies [8813d9e]
- Updated dependencies [bf015f6]
- Updated dependencies [bc39e63]
- Updated dependencies [912935b]
- Updated dependencies [58713bc]
- Updated dependencies [243e055]
- Updated dependencies [495ce4b]
  - @agentproto/billing@0.2.0
