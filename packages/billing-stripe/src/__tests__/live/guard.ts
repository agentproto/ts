/**
 * The one rule that decides whether the live suite may run. Pure: it reads the
 * two variables it needs from the object it is given, and makes no call.
 */
export type LiveDecision = { run: false } | { run: true; key: string }

export function liveDecision(env: Record<string, string | undefined>): LiveDecision {
  // Not opted in: the key is not even looked at.
  if (env.BILLING_LIVE_TESTS !== "1") return { run: false }
  const key = env.STRIPE_SECRET_KEY
  if (!key) throw new Error("live tests: BILLING_LIVE_TESTS=1 but STRIPE_SECRET_KEY is not set: give a test-mode key (sk_test_ or rk_test_)")
  const live = ["sk_live_", "rk_live_"].find(prefix => key.startsWith(prefix))
  // Only the prefix is named: the key never appears in a message.
  if (live !== undefined) throw new Error(`live tests: STRIPE_SECRET_KEY is a live-mode key (${live}...): refused, this suite only runs in test mode`)
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) throw new Error("live tests: STRIPE_SECRET_KEY is neither an sk_test_ nor an rk_test_ key: refused")
  return { run: true, key }
}
