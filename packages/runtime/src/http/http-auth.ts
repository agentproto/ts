/**
 * Bearer auth options of the HTTP server and the token-matching helpers.
 * Moved verbatim out of `http-server.ts`, which re-exports them.
 */
import { createHash, timingSafeEqual } from "node:crypto"
import { nonLoopbackBindAuthError } from "./bind-address.js"

export { isLoopbackBindAddress, nonLoopbackBindAuthError } from "./bind-address.js"

export interface AuthOptions {
  mode: "none" | "bearer"
  token?: string
  /**
   * sha256 (hex) of the bearer token, for a gate restored after a restart
   * from persisted state that only keeps the hash. Used when `token` is unset.
   */
  tokenHash?: string
}

/**
 * Whether `presented` (a raw token, no `Bearer ` prefix) satisfies a bearer
 * `auth`: compares against `token`, or its sha256 against `tokenHash`.
 */
export function bearerTokenMatches(
  auth: AuthOptions,
  presented: string | undefined,
): boolean {
  if (auth.mode !== "bearer" || !presented) return false
  if (auth.token !== undefined) return presented === auth.token
  if (auth.tokenHash === undefined) return false
  const got = Buffer.from(createHash("sha256").update(presented).digest("hex"))
  const want = Buffer.from(auth.tokenHash)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** `Authorization` header value → raw bearer token, or undefined. */
export function bearerFromHeader(header: string | undefined): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined
}

/**
 * Auth can be a fixed value (set at startup) or a getter (re-read on
 * every request). The getter form lets `remote_enable` flip bearer on
 * at runtime without restarting the gateway.
 */
export type AuthSource = AuthOptions | (() => AuthOptions)

/**
 * Startup guard and auth reader of the HTTP server: throws when a non-loopback
 * bind has no effective bearer credential, else returns the reader the server
 * calls to get the current auth.
 */
export function guardedAuthReader(bind: string | undefined, source: AuthSource = { mode: "none" }): () => AuthOptions {
  const read = (): AuthOptions => (typeof source === "function" ? source() : source)
  const atStart = read()
  const error = nonLoopbackBindAuthError({
    bind: bind ?? "127.0.0.1",
    authConfigured: atStart.mode === "bearer" && Boolean(atStart.token || atStart.tokenHash),
    fixCommand: "agentproto serve --auth-token <token>",
    fixConfigKey: "daemon.authToken (or pass auth token to startHttpServer)",
  })
  if (error) throw new Error(error)
  return read
}
