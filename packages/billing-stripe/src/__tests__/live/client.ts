/**
 * The only place the live suite builds a Stripe client. It asks the guard
 * itself, so a scenario file run on its own is protected like the whole suite.
 */
import Stripe from "stripe"
import { STRIPE_API_VERSION } from "../../api-version.js"
import { liveDecision } from "./guard.js"

type StripeConstructor = new (key: string, config: Stripe.StripeConfig) => Stripe

export function createLiveStripe(env: Record<string, string | undefined> = process.env, Sdk: StripeConstructor = Stripe): Stripe {
  const decision = liveDecision(env)
  if (!decision.run) throw new Error("live tests: not enabled (BILLING_LIVE_TESTS is not 1): no client is built")
  return new Sdk(decision.key, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2, telemetry: false })
}
