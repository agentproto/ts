/**
 * The environment variables only the host sets for a call: who is calling (session and app), the call's token, the receipt of the approval it was
 * started on. A tool or a service never takes one from the host process's own environment: the host hands it, for the call, the
 * ones that call has, and the others are absent.
 *
 * This is the one list. Whoever builds an environment for a tool or a service out of the host's removes these names first, and
 * whoever makes the host set a new per-call variable adds it here (the host's own tests fail when one is missing).
 */
export const RESERVED_HOST_ENV: readonly string[] = [
  "AGENTPROTO_APP_CALL_TOKEN",
  "AGENTPROTO_CALLER_SESSION_ID",
  "AGENTPROTO_APP_APPROVAL_ID",
  "AGENTPROTO_CALLER_APP_ID",
  "AGENTPROTO_CALLER_APP_PROVED",
]

const reserved = new Set(RESERVED_HOST_ENV)

/** Whether `name` is a variable only the host sets for a call. */
export function isReservedHostEnv(name: string): boolean {
  return reserved.has(name)
}

/** A copy of `env` without the reserved names. */
export function withoutReservedHostEnv<T extends Record<string, string | undefined>>(env: T): Partial<T> {
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(env)) if (!reserved.has(k)) (out as Record<string, string | undefined>)[k] = v
  return out
}
