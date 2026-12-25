/**
 * App entitlement — the signed right of use a publisher hands to a buyer,
 * read and verified offline.
 *
 * EXPERIMENTAL: the token format may change without a deprecation period.
 *
 * An entitlement is a compact JWS signed with Ed25519, so any publisher can
 * issue one with a common JOSE library:
 *
 *   header  { "alg": "EdDSA" (or "Ed25519"),
 *             "typ": "agentproto-entitlement+jwt",
 *             "kid": "<id of the publisher key>" }   — no other member
 *   claims  jti           license id
 *           sub           buyer id
 *           iat           issue date (whole seconds since the epoch)
 *           app           app id
 *           edition       edition bought
 *           seats         number of seats
 *           updatesUntil  end of the update window (same unit as `iat`)
 *           catalog       https address of the publisher's catalog
 *           req           optional: names of the claims a reader MUST enforce.
 *                         A reader that meets a name it does not know refuses
 *                         the entitlement. `useUntil` and `device` must be
 *                         listed here when present.
 *           useUntil      reserved: the app does not start after this date.
 *           device        reserved: the one device the entitlement is for.
 *
 * `req` is the guard that lets the format grow: this reader does not enforce
 * any named claim yet, so it refuses every entitlement that carries a well
 * formed `req` (`unsupported`, "needs a newer agentproto") instead of reading
 * it as if the claim were absent. An entitlement with no `req`, `useUntil` or
 * `device` is read exactly as before.
 *
 * The end of the update window does NOT expire the entitlement: it limits the
 * versions it covers ({@link coversRelease}). `exp` and `nbf` are refused, so
 * that no issuer believes an entitlement can lapse.
 *
 * Nothing here touches the network or decides which publisher to trust: a
 * successful verification only says that one of the supplied keys signed the
 * token for that app. The caller's part of the contract:
 *
 *   - pass the keys of ONE publisher only, one it knows is entitled to
 *     provide `opts.appId`;
 *   - check that the entitlement's `catalogUrl` is the source those keys came
 *     from.
 */

import { canonicalAppId, isSameApp } from "@agentproto/apps"
import { nodeCryptoProvider } from "@agentproto/secrets/pairing"
import { httpsUrl, parseReleaseDate, text, type EntitlementKey } from "./entitlement-keys.js"

export type { EntitlementKey }

export const ENTITLEMENT_TOKEN_TYPE = "agentproto-entitlement+jwt"

/** Longest token accepted, in characters. */
export const ENTITLEMENT_MAX_CHARS = 8192

export interface Entitlement {
  readonly licenseId: string
  /** Current id of the app, even when the token names a former one. */
  readonly appId: string
  readonly edition: string
  readonly seats: number
  readonly buyerId: string
  readonly issuedAt: Date
  readonly updatesUntil: Date
  readonly catalogUrl: string
  readonly keyId: string
}

export type EntitlementRefusal =
  | "malformed"
  | "algorithm-refused"
  | "unknown-key"
  | "tampered"
  | "wrong-app"
  | "unsupported"

export type EntitlementResult =
  | { readonly ok: true; readonly entitlement: Entitlement }
  | { readonly ok: false; readonly reason: EntitlementRefusal; readonly message: string }

// Fixed strings: a refusal never repeats anything read from the token.
const MESSAGES: Readonly<Record<EntitlementRefusal, string>> = {
  malformed: "the entitlement is not a well-formed token",
  "algorithm-refused": "the entitlement is not signed with Ed25519",
  "unknown-key": "the entitlement is signed with a key this publisher does not list",
  tampered: "the entitlement signature does not verify: it was modified or signed by someone else",
  "wrong-app": "the entitlement was issued for another app",
  unsupported: "the entitlement needs a newer agentproto",
}

const ALGORITHMS: ReadonlySet<unknown> = new Set(["EdDSA", "Ed25519"])
const HEADER_MEMBERS: ReadonlySet<string> = new Set(["alg", "typ", "kid"])
const BASE64URL = /^[A-Za-z0-9_-]*$/
/** 9999-12-31T23:59:59Z. */
const MAX_SECONDS = 253_402_300_799
const MAX_SEATS = 1_000_000

function refuse(reason: EntitlementRefusal): EntitlementResult {
  return { ok: false, reason, message: MESSAGES[reason] }
}

/** Decode unpadded base64url, `undefined` unless `text` is its one canonical
 *  spelling (no padding, no foreign character, no stray trailing bits). */
function decodeSegment(text: string): Buffer | undefined {
  if (!BASE64URL.test(text)) return undefined
  const bytes = Buffer.from(text, "base64url")
  return bytes.toString("base64url") === text ? bytes : undefined
}

function parseObject(bytes: Buffer): Map<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    return new Map(Object.entries(value))
  } catch {
    return undefined
  }
}

function integer(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max ? value : undefined
}

function readClaims(claims: Map<string, unknown>, keyId: string): Entitlement | undefined {
  if (claims.has("exp") || claims.has("nbf")) return undefined
  const licenseId = text(claims.get("jti"))
  const buyerId = text(claims.get("sub"))
  const appId = text(claims.get("app"))
  const edition = text(claims.get("edition"))
  const seats = integer(claims.get("seats"), MAX_SEATS)
  const issuedAt = integer(claims.get("iat"), MAX_SECONDS)
  const updatesUntil = integer(claims.get("updatesUntil"), MAX_SECONDS)
  const catalogUrl = httpsUrl(claims.get("catalog"))
  if (
    licenseId === undefined ||
    buyerId === undefined ||
    appId === undefined ||
    edition === undefined ||
    seats === undefined ||
    issuedAt === undefined ||
    updatesUntil === undefined ||
    catalogUrl === undefined
  ) {
    return undefined
  }
  return {
    licenseId,
    appId: canonicalAppId(appId),
    edition,
    seats,
    buyerId,
    issuedAt: new Date(issuedAt * 1000),
    updatesUntil: new Date(updatesUntil * 1000),
    catalogUrl,
    keyId,
  }
}

/** The claims that, when present, must be named in `req`. */
const REQUIRABLE: readonly string[] = ["useUntil", "device"]

/**
 * The `req` guard, applied to claims whose signature has verified:
 * `malformed` when `req` is not a non-empty list of distinct names, or when
 * `useUntil` / `device` is present without being named in it;
 * `unsupported` for any other `req`, since no name is known yet; `undefined`
 * when the claims carry none of these.
 */
function requirementsRefusal(claims: Map<string, unknown>): EntitlementRefusal | undefined {
  const req = claims.get("req")
  if (claims.has("req")) {
    const names = Array.isArray(req) ? req.map(name => text(name)) : []
    if (
      !Array.isArray(req) ||
      names.length === 0 ||
      names.some(name => name === undefined) ||
      new Set(names).size !== names.length
    ) {
      return "malformed"
    }
  }
  const named = Array.isArray(req) ? req : []
  if (REQUIRABLE.some(claim => claims.has(claim) && !named.includes(claim))) return "malformed"
  return claims.has("req") ? "unsupported" : undefined
}

/** Ed25519 verification against one caller-supplied key: `undefined` when the
 *  key itself is unusable. */
async function verifyWith(
  publicKey: string,
  signed: Buffer,
  signature: Buffer,
): Promise<boolean | undefined> {
  let spki: Buffer
  try {
    spki = Buffer.from(publicKey, "base64")
    await nodeCryptoProvider.ed25519ValidatePublicKey(spki)
  } catch {
    return undefined
  }
  return nodeCryptoProvider.ed25519Verify(spki, signed, signature)
}

/**
 * Verify `token` against the publisher's `keys`, for the app `appId`. `keys`
 * belong to a single publisher entitled to provide that app, and the caller
 * still compares `catalogUrl` with their source.
 *
 * Never throws on a bad token. The claims are not even parsed until the
 * signature has verified; before that only the header is read, to refuse the
 * token or to pick a key among the caller's own.
 */
export async function verifyEntitlement(
  token: string,
  opts: { readonly appId: string; readonly keys: readonly EntitlementKey[] },
): Promise<EntitlementResult> {
  if (typeof token !== "string" || token.length > ENTITLEMENT_MAX_CHARS) return refuse("malformed")
  const [headerPart, payloadPart, signaturePart, ...rest] = token.split(".")
  if (
    headerPart === undefined ||
    payloadPart === undefined ||
    signaturePart === undefined ||
    rest.length > 0
  ) {
    return refuse("malformed")
  }
  const headerBytes = decodeSegment(headerPart)
  const payload = decodeSegment(payloadPart)
  const signature = decodeSegment(signaturePart)
  const header = headerBytes && parseObject(headerBytes)
  if (!header || !payload || !signature) return refuse("malformed")

  const alg = header.get("alg")
  if (typeof alg !== "string") return refuse("malformed")
  if (!ALGORITHMS.has(alg)) return refuse("algorithm-refused")
  const keyId = text(header.get("kid"))
  if (
    header.get("typ") !== ENTITLEMENT_TOKEN_TYPE ||
    keyId === undefined ||
    [...header.keys()].some(member => !HEADER_MEMBERS.has(member))
  ) {
    return refuse("malformed")
  }

  const signed = Buffer.from(`${headerPart}.${payloadPart}`, "ascii")
  let usable = false
  let verified = false
  for (const key of opts.keys) {
    if (key.keyId !== keyId) continue
    const outcome = await verifyWith(key.publicKey, signed, signature)
    if (outcome === undefined) continue
    usable = true
    verified ||= outcome
  }
  if (!usable) return refuse("unknown-key")
  if (!verified) return refuse("tampered")

  const claims = parseObject(payload)
  const entitlement = claims && readClaims(claims, keyId)
  if (!entitlement) return refuse("malformed")
  const guard = requirementsRefusal(claims)
  if (guard === "malformed") return refuse(guard)
  if (!isSameApp(entitlement.appId, opts.appId)) return refuse("wrong-app")
  if (guard !== undefined) return refuse(guard)
  return { ok: true, entitlement }
}

/**
 * Whether a version released on `releaseDate` is within the entitlement's
 * update window (end included). A date that is not strictly written is not
 * covered.
 */
export function coversRelease(
  entitlement: Pick<Entitlement, "updatesUntil">,
  releaseDate: string,
): boolean {
  const released = parseReleaseDate(releaseDate)
  return released !== undefined && released <= entitlement.updatesUntil.getTime()
}
