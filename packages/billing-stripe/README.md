# @agentproto/billing-stripe

The Stripe settlement provider of [`@agentproto/billing`](../billing) (AIP-74). **Webhook side**: it verifies Stripe webhooks, guards the mode, and turns the money events into the facts the core applies to the AIP-49 journal. **Call side**: checkout, billing portal, refunds and catalog sync. Nothing is written to the journal by this package: the core writes, from the verified fact only. A checkout writes nothing either: its money arrives by webhook.

```ts
import Stripe from "stripe"
import { STRIPE_API_VERSION, createStripeProvider } from "@agentproto/billing-stripe"
import { handleWebhook, railMode } from "@agentproto/billing"

const provider = createStripeProvider({
  secretKey: process.env.STRIPE_SECRET_KEY,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  mode: railMode(process.env.STRIPE_MODE),
  client: new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: STRIPE_API_VERSION }),
  manifest, // the loaded billing manifest
  ownerKeys: ["orgId"], // the manifest's payer.owner
  allowedReturnOrigins: ["https://shop.example.com"],
  expectAccount: { test: "acct_...", live: "acct_..." },
  onUnhandled: async (event, reason) => alerts.insert({ eventId: event.id, type: event.type, reason }),
})

await provider.syncCatalog!(manifest) // once per deploy; { dryRun: true } to see what it would do
const out = await provider.createCheckout!({ offerId: "pack-20", owner: { orgId }, accountId, successUrl, cancelUrl })

// In the webhook route, with the RAW body (not a re-serialised JSON):
await handleWebhook(deps, provider, { body: rawBody, headers })
```

Through the registry, `createProvider(ctx)` reads `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_MODE` from `ctx.env`, and the other options (`manifest`, `ownerKeys`, `allowedReturnOrigins`, `onUnhandled`, and the optional `client`, `offerNamespace`, `expectAccount`, `automaticTax`, `rail`) from `providerOptions.stripe`. Without a `client`, it imports `stripe` and builds it with the key at `STRIPE_API_VERSION`; when `stripe` is not installed, it fails with a message that says so. The manifest rail it serves must have the id `stripe` (`rail` picks it when several rails exist): facts, movements and refunds all name that rail, so another id is refused at construction. A Stripe error raised by a checkout, a portal session, a catalog sync or a refund leaves as text without any credential (`safeStripeError`); a refusal made before any call keeps its message.

`stripe` is an optional peer dependency: the code only calls a structural client (`StripeLike`: `invoicePayments.list`, `accounts.retrieveCurrent`, `refunds.create`, `checkout.sessions.create`, `billingPortal.sessions.create`, `products.list`, `products.create`, `products.update`, `prices.list`, `prices.create`; never a delete), which the SDK satisfies (a type test checks so).

## Setting up the webhook endpoint

- **API version.** Create the endpoint with `api_version` equal to `STRIPE_API_VERSION` (exported by this package). An event of any other version is refused with an exception.
- **Event types.** Subscribe only to the types the adapter handles: the exported `HANDLED_EVENT_TYPES`. In particular, do not add `invoice.created`: when an endpoint that listens to it does not answer successfully, Stripe holds back finalising invoices, renewal invoices included.
- **Payment methods.** In this API version the Checkout Session create parameters have no `payment_method_types`. The adapter names no payment method, so Stripe offers the ones it computes from your account's settings. The parameter the SDK types give to narrow that set is `allowed_payment_method_types` (next to `excluded_payment_method_types` and `payment_method_configuration`); `createCheckout` sets none of them.

```ts
import { HANDLED_EVENT_TYPES, STRIPE_API_VERSION } from "@agentproto/billing-stripe"

await stripe.webhookEndpoints.create({
  url: "https://shop.example.com/webhooks/stripe",
  api_version: STRIPE_API_VERSION,
  enabled_events: [...HANDLED_EVENT_TYPES],
})
```

## What this version does

- **Signature.** The public `Stripe-Signature` scheme, with `node:crypto`: HMAC-SHA256 of `${t}.${body}`, constant-time comparison, 300 s tolerance. Every `v1` of the header is read (several appear while a secret is rolled); any one that matches is enough; other schemes are ignored. A wrong, missing or stale signature throws, and nothing is written.
- **API version.** `STRIPE_API_VERSION` (`2026-11-18.endive`) is the API version this adapter reads, equal to the one `stripe@23` pins (a test compares the two against this package's own dev dependency). Whatever SDK version your host installs, set the webhook endpoint to `STRIPE_API_VERSION` and pass it as `apiVersion` to the client: an event of another version throws. The peer range is `stripe >=23.0.0` for that reason.
- **Mode and account.** `check()` refuses a missing key or webhook secret, and a key whose prefix (`sk_test_`, `rk_test_`, `sk_live_`, `rk_live_`) does not match `STRIPE_MODE`. With `expectAccount` set for the mode, it reads `accounts.retrieveCurrent()` and refuses a key of another account, or a restricted key that cannot read its account (give it that read access). An event whose `livemode` does not match the mode throws.
- **Scope.** A payment event without `metadata.agentproto_offer` gives no fact, nor does one outside `offerNamespace` when it is set: another product's payment is not listed as owed. Refunds and disputes carry no such metadata: they are emitted, and the core answers `unknown_payment` for another product's.
- **Payer.** Each key `k` of `ownerKeys` is read from `metadata.agentproto_owner_<k>`.
- **`onUnhandled` (required).** Called for every recognised money event that does not become an applicable fact. **Persist an alert there** (a table, a queue, a ticket), not a log line. When money arrived on the rail (an invoice settled by several payments), the journal itself keeps a trace too: the fact is marked `unsupported`, the core refuses it and lists the money as owed. When there is no usable movement (a refund without a payment intent, an invoice with both inclusive and exclusive taxes, a checkout total that holds shipping), `onUnhandled` is the only trace. Throwing there fails the webhook, so Stripe delivers it again.

### One source event per payment

| Payment | Source event | Fact |
|---|---|---|
| Checkout `mode: payment`, paid at once | `checkout.session.completed` with `payment_status: paid` | `payment`, movement `stripe:<payment_intent>`, amount `amount_total`, tax `total_details.amount_tax` (exclusive when `amount_total = amount_subtotal - discount + tax`), discount `total_details.amount_discount` |
| Checkout, delayed method | `checkout.session.async_payment_succeeded` | the same; `completed` with `unpaid` and `async_payment_failed` give nothing |
| Checkout that needed no payment | `checkout.session.completed` with `no_payment_required` | `payment` at 0, movement `stripe:<session id>` |
| Subscription, first payment and renewals | `invoice.paid` with `parent.subscription_details` | `payment`: offer and payer from `parent.subscription_details.metadata`, tax the sum of `total_taxes[].amount` (behaviour from `total_taxes[].tax_behavior`), discount the sum of `total_discount_amounts[].amount`, movement `stripe:<payment_intent>` read with `invoicePayments.list` (the event body does not carry the payments; a failed read throws, so Stripe retries) |
| Invoice at 0 (trial, full discount) | `invoice.paid` with `amount_paid: 0` | `payment` at 0, movement `stripe:<invoice id>`, no API read |
| Invoice not paid by exactly one payment intent equal to `amount_paid` | `invoice.paid` | one `payment` marked `unsupported`, movement `stripe:<invoice id>`: refused by the core, listed as owed, plus `onUnhandled` |
| Proration invoice | `invoice.paid` (`billing_reason: subscription_update`) | `payment` as is: the core refuses it (not the price) and lists it as owed |
| `payment_intent.succeeded`, `charge.succeeded`, `invoice.payment_succeeded`, `invoice_payment.paid`, a `mode: subscription` checkout | | none |

### Other facts

| Event | Fact |
|---|---|
| `refund.created`, `refund.updated`, `refund.failed` at `succeeded` | `refund`, movement `stripe:<re_...>`, payment `stripe:<payment_intent>`, the amount of this refund |
| the same at `failed` or `canceled` | `refund_reversed` |
| the same at `pending` or `requires_action` | none |
| `charge.refunded`, `charge.refund.updated` | none (`charge.refunded` carries a cumulative amount) |
| `charge.dispute.created`, `.updated`, `.closed`, `.funds_withdrawn`, `.funds_reinstated` | one rule on `dispute.status`: `warning_*` none; `needs_response`, `under_review`, `appeal_needs_response`, `appeal_under_review` `opened`; `won`, `prevented` `won`; `lost` `lost`. Movement `stripe:<dispute id>`, payment `stripe:<payment_intent>`, the dispute's amount and currency |
| `invoice.payment_failed` with `parent.subscription_details` | `renewal_failed`, movement `stripe:<invoice id>` |
| `customer.subscription.deleted` | `subscription_ended` at `ended_at`, reason `unpaid` when `cancellation_details.reason` is `payment_failed`, else `canceled` |
| anything else | none |

A scheduled cancellation (`customer.subscription.updated` with `cancel_at_period_end`) gives nothing: it can be undone, and the core already cuts the features at the period's end. If the account is set to keep unpaid subscriptions instead of deleting them, no `subscription_ended` is sent: the period closes through `sweepGrace` with the reason `grace_expired`. The features are cut either way.

## Calls

- **`createCheckout(req)`.** Everything that can be refused is refused before any call to Stripe: a success or cancel URL whose origin is not in `allowedReturnOrigins`, a missing owner key, an offer that is not sold on this rail or is outside `offerNamespace`, a quantity other than 1 (one payment buys one offer), an amount outside the offer's `minMinor` / `maxMinor` (buyer-chosen amounts), another amount on a fixed price, and a trial Stripe cannot carry. The mode follows the offer (`subscription`, else `payment`); a fixed price is the price found by its lookup key, refused when it is missing or differs from the manifest (run `syncCatalog`); a buyer amount is sent as `price_data`. The session carries `agentproto_offer` and every `agentproto_owner_<key>`, and so does `subscription_data.metadata` in subscription mode (the invoices read them there). `allow_promotion_codes` only on an offer with `discounts: allow`; `subscription_data.trial_period_days` from `subscription.trial`; `customer` from `payer.ref`, else `customer_email` from `payer.email`; `client_reference_id` is the account. The outcome is always `redirect`.
- **`createPortalSession(req)`.** `billingPortal.sessions.create` with the checked return URL; `payer.ref` (the Stripe customer id) is required.
- **`refund(movement, amountMinor, ref)`.** `refunds.create({ payment_intent, amount }, { idempotencyKey: ref })`: the same `ref` twice is one refund at Stripe. A movement that is not `stripe:pi_...` (an invoice, a session at 0) is refused without a call. A refusal by Stripe (more than what is left, say) comes back as `{ ok: false, error }` with Stripe's code and message, every credential masked. The money fact of the refund still comes by webhook, once it has succeeded.
- **`syncCatalog(manifest, { dryRun })`.** `toStripeCatalog(manifest)` is a pure projection (exported): one product per offer under a stable id (`ap_<productTag>_<offer>`), one price per fixed-amount offer with the lookup key `rail.stripe.lookupKey` when the offer keeps an existing one, else `<productTag>:<offer>` (the bare offer id without a `productTag`), `agentproto_offer` in the metadata of both. The sync reads the products by id and the prices by lookup key, creates what is missing, reactivates an archived product, and replaces a price that changed with a new one that takes the lookup key over (`transfer_lookup_key`); the old price is kept for the subscriptions still billing on it. Nothing is ever deleted; writes carry an idempotency key derived from their content; a dry run only reads and returns the same report. Degradations, by offer and field: included credits (`includes`) and their `includes.rollover`, the `conversion.bonus` (the core mints them from the payment fact), `subscription.anchor: calendar` (Stripe bills from the payment date), `subscription.onUpgrade: prorate` (a proration invoice is refused by the core and listed as owed), a `subscription.trial` that is not a whole number of days (its checkout is refused), a billing interval past Stripe's three years and a vendor price model (not sold on Stripe), an offer outside `offerNamespace`.
- **`automaticTax: { taxBehavior }`.** Enables Stripe Tax on every checkout, and sets that tax behaviour on the prices the sync writes. The payment fact reads the tax back either way.

## Capabilities

`oneTimePayments`, `buyerAmount`, `subscriptions`, `trials`, `discounts`, `checkout`, `portal`, `catalogSync`, `refundReversals`, `disputes`, `taxReported`: yes. `refunds: "partial"`, `moneyFacts: "self"`, `balanceAuthority: "journal"`. Each flag matches a method that exists (SET-6), and `assertRailCapabilities` accepts a manifest on this rail.

Not served, and declared so:

- `offSessionCharge: false`: `charge()` and `pay()` answer `{ ok: false, error: "unsupported" }`. The AIP-49 port gives `charge` no offer and no payer, so an off-session payment could not be tied to one.
- `payouts: false`, `remoteHolds: false`.

## Tests

- The SET-* contract cases of `@agentproto/billing/contract-tests` run against this provider, with the kit's in-memory stores, in test and live mode. None is declared unsupported.
- Each Stripe rule of the webhook side (two `v1`, mode, secrets, SET-13 to SET-23, the failed invoice payment read) and of the call side (no secret in refund and account errors, the expected account, return URLs, two syncs and a dry run, owner keys, the refund movement and idempotency key) is written once against a provider maker, and runs against this adapter and against a naive version kept in the tests (a direct switch on the event type; calls made at once, without the checks), on which each must fail, or say why it does not.
- **The fixtures are built by hand from Stripe's public API reference, not recorded** from an account: ids are invented and consistent within a set, and requests are signed in the test with a secret made for each run. The calls of these tests go to an in-memory Stripe double, never to Stripe. A test refuses a fixture with a name of the repository's private list, an e-mail outside `example.com`, or a `stripe.com` URL. To check the adapter against Stripe itself, run the suite below with your own account.

### The opt-in suite against your own account (test mode)

`src/__tests__/live/` replays the adapter against a Stripe account in **test mode**. `pnpm test` never collects it. In a checkout of the repository, with the workspace dependencies built:

```sh
BILLING_LIVE_TESTS=1 STRIPE_SECRET_KEY=sk_test_... pnpm --filter @agentproto/billing-stripe test:live
```

Without `BILLING_LIVE_TESTS=1` every scenario is skipped and the key is not looked at. With it, a live-mode key (`sk_live_`, `rk_live_`), no key, or a key of another kind stops the run before any call. A restricted test key (`rk_test_`) needs the permissions of everything listed below.

**Scenarios:** account and mode (`check()`); catalog dry run and two syncs; paid checkout; partial refund, then the rest; delayed payment by SEPA debit (it takes several minutes); subscription and renewal on a test clock; failed renewal, then cancellation; dispute, opened then lost; signature refusals on a real event; billing portal session.

**What the account needs:** SEPA Direct Debit enabled, for the delayed payment. A customer portal configuration: the suite creates one only when the account has none; if the portal session still reports that there is no default configuration, save the portal settings once in the Dashboard.

**How events are read:** no public endpoint is needed. The suite finds each real event with `events.list`, reads its object again through a client pinned at `STRIPE_API_VERSION` (the listed event is rendered in the account's default version), puts it in the event's envelope and signs it with a secret made for the run.

**Last run:** 2026-12-25, test mode, API version `2026-11-18.endive`, `stripe` SDK 23.3.0. Nine of the ten scenarios passed: account and mode; catalog; paid checkout; partial refund, then the rest; subscription and renewal; failed renewal, then cancellation; dispute, opened then lost; signature refusals; portal session. The delayed payment (SEPA debit) was **not** run: SEPA Direct Debit was off on that account. The portal session used a configuration the account already had; creating one through the API was not exercised.

**What it does not cover:**

- Stripe's own delivery and signature to your endpoint.
- The state of an object at the time of its event: it is read again, so it is the current one.
- The hosted pages in a browser. A checkout session is completed through `/v1/payment_pages`, an **undocumented** endpoint that the open-source stripe-cli fixtures use (so far run with a card only); Stripe may change it, and the checkout scenarios then fail.
- Custom domains: the checkout and portal scenarios expect `checkout.stripe.com` and `billing.stripe.com`, and fail on an account that uses its own.
- A checkout in `subscription` mode (the subscriptions are created with the API, with the same metadata), buyer-chosen amounts, trials, promotion codes, automatic tax.
- A reversed refund, a won dispute, and what your account does after Stripe's last retry (cancel, or keep the subscription `unpaid`).

**What it leaves in the account** (nothing is deleted): one product per offer of its reference manifest (`ap_billing-live-test_<offer>`) and their prices (lookup keys `billing-live-test:<offer>`), reused by later runs; per run, checkout sessions, payment methods, payment intents, refunds, a dispute closed as lost, customers, subscriptions, invoices and test clocks (Stripe expires test clocks and what is on them); possibly one portal configuration. The events of a run are also delivered to the webhook endpoints your account has in test mode.

## License

Apache-2.0
