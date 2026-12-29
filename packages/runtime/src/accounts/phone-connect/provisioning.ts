/**
 * The client side of the provisioning authorization of the phone-connect door.
 *
 * The door's tunnel is made by a provisioning service that owns the zone. This
 * machine holds no Cloudflare credential and no administration secret. What it
 * holds, for the length of one opening, is an authorization the service gave it:
 *
 *   POST   {provisionerUrl}/v1/authorizations
 *          body  { botId, installationId, openingId, proof, possession }
 *          200   { authorization, expiresAt }              (expiresAt: ISO time)
 *   DELETE {provisionerUrl}/v1/authorizations/current      (Bearer <authorization>)
 *          2xx | 404 | 401  (all mean: it no longer works)
 *
 * - `proof` is the fresh, signed Telegram proof of the paired owner, given by the
 *   private gesture that opens the door. The service verifies it for this bot.
 * - `possession` is the installation's signature over `openingId` and a digest
 *   of `proof`, made with the key the installation registered when it paired.
 *   Without it a proof alone, seen by someone else, buys nothing.
 * - The authorization is short (it ends at most a few minutes after the lease it
 *   allows), revocable, and bound by the service to that one installation: it
 *   may reserve the one dedicated tunnel of the installation and delete it, and
 *   nothing else. See docs/design/phone-connect-provisioning.md.
 *
 * The authorization lives in memory only. It is never written to a file, never
 * logged, and never part of an error message. No call follows a redirect: the
 * proof and the authorization go to the configured service and nowhere else.
 */

import { createHash } from "node:crypto"

import type { FetchLike } from "../../remote-providers/cloudflare-api.js"

export interface ProvisioningAuthorization {
  /** SECRET. Memory only. */
  readonly token: string
  /** Epoch milliseconds after which the service refuses it. */
  readonly expiresAt: number
}

export interface ExchangeInput {
  readonly provisionerUrl: string
  readonly botId: string
  readonly installationId: string
  /** A new identifier for this opening, chosen by the host. The service binds the authorization to it. */
  readonly openingId: string
  /** The fresh signed proof of the paired owner. */
  readonly proof: string
  /** Signs `(openingId, digest of proof)` with the installation's registered key. */
  readonly sign: (payload: string) => Promise<string>
  readonly fetch?: FetchLike
  readonly now?: () => number
  /** The exchange gives up after this long. Default 15 s. */
  readonly timeoutMs?: number
}

export class ProvisioningAuthorizationError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(`phone-connect: provisioning authorization refused (${status}, ${code})`)
    this.name = "ProvisioningAuthorizationError"
    this.status = status
    this.code = code
  }
}

/** The global fetch, without a cast. */
const DEFAULT_TIMEOUT_MS = 15_000

export const defaultFetch: FetchLike = (url, init) => globalThis.fetch(url, init)

function base(url: string): string {
  const u = new URL(url)
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]"
  if (u.protocol !== "https:" && !loopback) throw new Error("phone-connect: the provisioning service must use https")
  return url.replace(/\/$/, "")
}

/** Digest the possession signature covers, so the signature does not carry the proof itself. */
export function proofDigest(proof: string): string {
  return createHash("sha256").update(proof, "utf8").digest("base64url")
}

export async function exchangeProvisioningAuthorization(input: ExchangeInput): Promise<ProvisioningAuthorization> {
  const fetchImpl = input.fetch ?? defaultFetch
  const now = input.now ?? Date.now
  const url = `${base(input.provisionerUrl)}/v1/authorizations`
  const possession = await input.sign(`${input.openingId}.${proofDigest(input.proof)}`)
  const res = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: { accept: "application/json", "content-type": "application/json" },
    signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    body: JSON.stringify({
      botId: input.botId,
      installationId: input.installationId,
      openingId: input.openingId,
      proof: input.proof,
      possession,
    }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: unknown }
    throw new ProvisioningAuthorizationError(res.status, typeof body.error === "string" ? body.error.slice(0, 64) : `http_${res.status}`)
  }
  const body = (await res.json().catch(() => ({}))) as { authorization?: unknown; expiresAt?: unknown }
  const expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN
  if (typeof body.authorization !== "string" || body.authorization === "" || !Number.isFinite(expiresAt) || expiresAt <= now()) {
    throw new ProvisioningAuthorizationError(502, "bad_response")
  }
  return { token: body.authorization, expiresAt }
}

/** Revokes an authorization. Never throws: an authorization that cannot be revoked ends by itself. */
export async function revokeProvisioningAuthorization(
  provisionerUrl: string,
  auth: ProvisioningAuthorization,
  fetchImpl: FetchLike = defaultFetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${base(provisionerUrl)}/v1/authorizations/current`, {
      method: "DELETE",
      redirect: "error",
      headers: { authorization: `Bearer ${auth.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    return res.ok || res.status === 404 || res.status === 401
  } catch {
    return false
  }
}
