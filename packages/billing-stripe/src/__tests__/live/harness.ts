/**
 * What the live scenarios share: a manifest of their own, a provider on the
 * real client, the relay of real events into `verifyWebhook`, and bounded waits.
 *
 * The relay replaces a public endpoint. It finds the real event with
 * `events.list`. Such an event is rendered in the ACCOUNT's default API
 * version, so its body is not re-stamped: the object is read again through the
 * client pinned at `STRIPE_API_VERSION`, put in the event's envelope, and
 * signed with a secret made for this run.
 *
 * This proves that real objects, in the version the adapter reads, become the
 * right facts. It does not prove Stripe's own delivery and signature to your
 * endpoint. A second read gives the CURRENT state of the object, not its state
 * when the event fired: each scenario relays an event before it moves the object on.
 */
import { randomUUID } from "node:crypto"
import type { RailFact, SettlementProvider } from "@agentproto/billing"
import { loadBillingManifest } from "@agentproto/billing/manifest"
import type Stripe from "stripe"
import { STRIPE_API_VERSION } from "../../api-version.js"
import { checkoutMetadata, safeStripeError } from "../../calls.js"
import { refId, type StripeLike } from "../../client.js"
import { createStripeProvider, type StripeProviderConfig } from "../../provider.js"
import { stripeSignatureHeader } from "../../signature.js"
import { STRIPE_REFERENCE_MANIFEST } from "../manifest.js"
import { createLiveStripe } from "./client.js"
import { liveDecision } from "./guard.js"

/** False without `BILLING_LIVE_TESTS=1`: every scenario is then skipped. */
export const LIVE = liveDecision(process.env).run

/** Products and lookup keys of the suite are its own: they collide with nothing else in the account. */
export const PRODUCT_TAG = "billing-live-test"
export const SHOP_ORIGIN = "https://shop.example.com"

const SECOND = 1000
export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export function liveManifest() {
  const source = STRIPE_REFERENCE_MANIFEST.replace("productTag: reference", `productTag: ${PRODUCT_TAG}`)
  if (source === STRIPE_REFERENCE_MANIFEST) throw new Error("live tests: the productTag of the reference manifest was not replaced")
  return loadBillingManifest(source, { strategies: [] })
}

/** Poll `probe` until it gives a value, or fail with what was awaited. */
export async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 120 * SECOND, everyMs = 2 * SECOND): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() >= end) throw new Error(`live tests: timed out after ${timeoutMs / SECOND}s waiting for ${what}`)
    await sleep(everyMs)
  }
}

/** One world per scenario file: its client, its owner id and its webhook secret are new at each run. */
export function liveWorld() {
  const stripe = createLiveStripe()
  const runId = randomUUID().replace(/-/g, "").slice(0, 16)
  // A minute of slack for the difference between this clock and Stripe's.
  const since = Math.floor(Date.now() / SECOND) - 60
  const orgId = `live-${runId}`
  const webhookSecret = `whsec_${randomUUID().replace(/-/g, "")}`
  const manifest = liveManifest()
  const unhandled: string[] = []
  const secretKey = process.env.STRIPE_SECRET_KEY!
  const config = (over: Partial<StripeProviderConfig> = {}): StripeProviderConfig => ({
    secretKey,
    webhookSecret,
    mode: "test",
    client: stripe,
    manifest,
    ownerKeys: ["orgId"],
    allowedReturnOrigins: [SHOP_ORIGIN],
    onUnhandled: (event, reason) => void unhandled.push(`${event.type}: ${reason}`),
    ...over,
  })
  const provider: SettlementProvider = createStripeProvider(config())
  return { stripe, runId, since, orgId, secretKey, webhookSecret, manifest, unhandled, config, provider }
}

export type LiveWorld = ReturnType<typeof liveWorld>

/** The first event of this type since the run began whose object matches. */
export async function findEvent(world: LiveWorld, type: string, matches: string | ((object: Record<string, unknown>) => boolean), timeoutMs?: number): Promise<Stripe.Event> {
  const match = typeof matches === "string" ? (o: Record<string, unknown>) => o.id === matches : matches
  const about = typeof matches === "string" ? matches : "the awaited object"
  return waitFor(
    `a '${type}' event about ${about}`,
    async () => {
      for await (const event of world.stripe.events.list({ type, created: { gte: world.since }, limit: 100 })) {
        if (match(event.data.object as unknown as Record<string, unknown>)) return event
      }
      return undefined
    },
    timeoutMs,
  )
}

async function readAgain(stripe: Stripe, object: { object?: unknown; id?: unknown }): Promise<object> {
  const id = String(object.id)
  switch (object.object) {
    case "checkout.session":
      return stripe.checkout.sessions.retrieve(id)
    case "invoice":
      return stripe.invoices.retrieve(id)
    case "subscription":
      return stripe.subscriptions.retrieve(id)
    case "refund":
      return stripe.refunds.retrieve(id)
    case "dispute":
      return stripe.disputes.retrieve(id)
    default:
      throw new Error(`live tests: no way to read a '${String(object.object)}' again`)
  }
}

/** The envelope of a real event around its object read again at `STRIPE_API_VERSION`. */
export async function rebuildEvent(world: LiveWorld, event: Stripe.Event) {
  const object = (await readAgain(world.stripe, event.data.object as { object?: unknown; id?: unknown })) as Record<string, unknown>
  return { id: event.id, object: "event", type: event.type, created: event.created, livemode: event.livemode, api_version: STRIPE_API_VERSION as string, data: { object } }
}

/** A webhook request for `body`, signed with this run's secret (or another one, or at another time). */
export function signed(world: LiveWorld, body: string, opts: { secret?: string; at?: number } = {}) {
  const at = opts.at ?? Math.floor(Date.now() / SECOND)
  return { body, headers: { "stripe-signature": stripeSignatureHeader(body, opts.secret ?? world.webhookSecret, at) } }
}

/** Find a real event, rebuild it, sign it and pass it to the provider. */
export async function relay(world: LiveWorld, type: string, matches: Parameters<typeof findEvent>[2], timeoutMs?: number): Promise<{ fact: RailFact | null; object: Record<string, unknown> }> {
  const event = await rebuildEvent(world, await findEvent(world, type, matches, timeoutMs))
  const fact = await world.provider.verifyWebhook(signed(world, JSON.stringify(event)))
  return { fact, object: event.data.object }
}

/** A test-mode card payment made with plain API objects (the refund and dispute scenarios need no checkout). */
export async function payByCard(world: LiveWorld, amountMinor: number, paymentMethod = "pm_card_visa"): Promise<Stripe.PaymentIntent> {
  const intent = await world.stripe.paymentIntents.create({
    amount: amountMinor,
    currency: "eur",
    payment_method: paymentMethod,
    confirm: true,
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
    metadata: { agentproto_live_run: world.runId },
  })
  if (intent.status !== "succeeded") throw new Error(`live tests: payment intent ${intent.id} is '${intent.status}', not 'succeeded'`)
  return intent
}

/**
 * Complete a Checkout Session without a browser.
 *
 * UNDOCUMENTED ENDPOINT: `/v1/payment_pages/...` is not part of the public API.
 * It is what the fixtures of the open-source stripe-cli use to trigger
 * `checkout.session.completed` and `checkout.session.async_payment_succeeded`.
 * Stripe may change it at any time. It is kept to this one function, and any
 * failure is thrown: a session that was not completed never passes.
 */
export async function completeCheckout(world: LiveWorld, sessionId: string, paymentMethod: string, expectedAmountMinor: number): Promise<void> {
  const path = `/v1/payment_pages/${encodeURIComponent(sessionId)}`
  try {
    await world.stripe.rawRequest("GET", path)
    await world.stripe.rawRequest("POST", `${path}/confirm`, { payment_method: paymentMethod, expected_amount: expectedAmountMinor })
  } catch (e) {
    throw new Error(`live tests: completing checkout session ${sessionId} through the undocumented /v1/payment_pages endpoint failed: ${safeStripeError(e, [world.secretKey])}`)
  }
  await waitFor(`checkout session ${sessionId} to be complete`, async () => ((await world.stripe.checkout.sessions.retrieve(sessionId)).status === "complete" ? true : undefined), 60 * SECOND)
}

/** `createCheckout` for an offer of this run's owner. */
export async function startCheckout(world: LiveWorld, offerId: string): Promise<{ url: string; sessionId: string }> {
  const out = await world.provider.createCheckout!({
    offerId,
    owner: { orgId: world.orgId },
    accountId: world.orgId,
    successUrl: `${SHOP_ORIGIN}/ok`,
    cancelUrl: `${SHOP_ORIGIN}/back`,
  })
  if (out.outcome !== "redirect" || !out.ref) throw new Error(`live tests: createCheckout gave '${out.outcome}', not a redirect with a session id`)
  return { url: out.url, sessionId: out.ref }
}

/** A client that passes every call on and records the writes made through it. */
export function countingClient(inner: StripeLike): { client: StripeLike; writes: string[] } {
  const writes: string[] = []
  const client: StripeLike = {
    invoicePayments: { list: p => inner.invoicePayments.list(p) },
    accounts: { retrieveCurrent: () => inner.accounts.retrieveCurrent() },
    refunds: { create: (p, o) => (writes.push("refunds.create"), inner.refunds.create(p, o)) },
    checkout: { sessions: { create: (p, o) => (writes.push("checkout.sessions.create"), inner.checkout.sessions.create(p, o)) } },
    billingPortal: { sessions: { create: (p, o) => (writes.push("billingPortal.sessions.create"), inner.billingPortal.sessions.create(p, o)) } },
    products: {
      list: p => inner.products.list(p),
      create: (p, o) => (writes.push("products.create"), inner.products.create(p, o)),
      update: (id, p, o) => (writes.push("products.update"), inner.products.update(id, p, o)),
    },
    prices: { list: p => inner.prices.list(p), create: (p, o) => (writes.push("prices.create"), inner.prices.create(p, o)) },
  }
  return { client, writes }
}

/**
 * A monthly subscription of `plan-month` for a customer on its own test clock,
 * paid by card. Made with plain API objects, not through Checkout; the
 * metadata is the one `createCheckout` puts on a subscription.
 */
export async function startClockSubscription(world: LiveWorld) {
  const { stripe } = world
  await world.provider.syncCatalog!(world.manifest)
  const lookupKey = `${PRODUCT_TAG}:plan-month`
  const price = (await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1 })).data[0]
  if (!price) throw new Error(`live tests: no price with lookup key '${lookupKey}' after the sync`)
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / SECOND), name: `${PRODUCT_TAG} ${world.runId}` })
  const customer = await stripe.customers.create({ email: `buyer+${world.runId}@example.com`, test_clock: clock.id })
  const card = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id })
  const subscription = await stripe.subscriptions.create({
    customer: customer.id,
    items: [{ price: price.id }],
    default_payment_method: card.id,
    payment_behavior: "error_if_incomplete",
    metadata: checkoutMetadata({ offerId: "plan-month", owner: { orgId: world.orgId } }, ["orgId"]),
  })
  const firstInvoiceId = refId(subscription.latest_invoice)
  const periodEnd = subscription.items.data[0]?.current_period_end
  if (firstInvoiceId === null || periodEnd === undefined) throw new Error(`live tests: subscription ${subscription.id} has no first invoice or no period end`)
  return { clockId: clock.id, customerId: customer.id, subscriptionId: subscription.id, firstInvoiceId, periodEnd }
}

/**
 * Advance a test clock past the period end, then about two more hours: a
 * renewal invoice is drafted at the period end and finalised about an hour
 * later. The clock must be `ready` again after each advance.
 */
export async function advancePastRenewal(world: LiveWorld, clockId: string, periodEnd: number): Promise<void> {
  for (const frozenTime of [periodEnd + 60, periodEnd + 2 * 3600]) {
    await world.stripe.testHelpers.testClocks.advance(clockId, { frozen_time: frozenTime })
    await waitFor(
      `test clock ${clockId} to be ready`,
      async () => {
        const { status } = await world.stripe.testHelpers.testClocks.retrieve(clockId)
        if (status === "internal_failure") throw new Error(`live tests: test clock ${clockId} failed to advance`)
        return status === "ready" ? true : undefined
      },
      300 * SECOND,
    )
  }
}

export async function renewalInvoiceId(world: LiveWorld, subscriptionId: string): Promise<string> {
  return waitFor(`the renewal invoice of ${subscriptionId}`, async () => {
    const invoices = await world.stripe.invoices.list({ subscription: subscriptionId, limit: 10 })
    return invoices.data.find(i => i.billing_reason === "subscription_cycle")?.id
  })
}

/** Billing details of a made-up buyer, for the payment methods a checkout is confirmed with. */
export const BUYER = {
  email: "buyer@example.com",
  name: "Live Test Buyer",
  address: { line1: "1 Example Street", postal_code: "94080", city: "Example City", state: "CA", country: "US" },
}
