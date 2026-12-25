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
 *                         A reader that meets a name it does not enforce
 *                         refuses the entitlement. `useUntil` and `device` must
 *                         be listed here when present.
 *           useUntil      optional: the app does not start after this date.
 *                         Read, and handed over, only when the caller declares
 *                         it in `enforces`.
 *           device        optional: the one device the entitlement is for.
 *                         Same rule as `useUntil`.
 *
 *           kind          optional: "purchase" (default), "subscription" or
 *                         "trial". Wording only; an unknown value reads as a
 *                         plain license. A subscription or a trial must carry
 *                         `useUntil`.
 *           devices       optional: how many devices the license allows
 *                         (display only).
 *
 * The verdicts come in this order: a `req` that is not a non-empty list of
 * distinct names is `malformed`; another app's entitlement is `wrong-app`; a
 * `req` that names a claim this reader does not know is `unsupported`, without
 * judging the other settings (they may be in a newer shape); then a setting
 * this reader cannot read, or that contradicts `req` or `kind`, is `malformed`;
 * and last a name this reader knows but the caller did not declare is
 * `unsupported`.
 *
 * `req` is the guard that lets the format grow. A caller declares the names it
 * APPLIES in `opts.enforces` (empty by default, and nothing in this package
 * declares any): an entitlement whose `req` names anything else is refused
 * (`unsupported`, "needs a newer agentproto") instead of being read as if the
 * claim were absent. Reading `useUntil` or `device` is not applying them, so
 * they are only present on the result, and in its type, when the caller
 * declared them. An entitlement with no `req`, `useUntil` or `device` is read
 * exactly as before.
 *
 * Three pure functions answer the questions the verifier does not ask:
 * {@link allowsUse}, {@link matchesDevice} and {@link allowsEdition}. A passed
 * `useUntil` does not make an entitlement invalid: it stays authentic and
 * readable, so the host can say when the right of use ended and where to
 * renew it.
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

/** The claims a caller may declare it applies (`opts.enforces`). */
export type EnforcedClaim = "useUntil" | "device"

/** What the licence is for; wording only. */
export type EntitlementKind = "purchase" | "subscription" | "trial"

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
  /** Wording only. Absent when the token carries no `kind` or an unknown one:
   *  read it as a plain license ("purchase"). */
  readonly kind?: EntitlementKind
  /** How many devices the license allows. Display only. */
  readonly devices?: number
}

/**
 * The settings a verified entitlement carries ONLY for the names the caller
 * declared in `enforces`. A caller that declares nothing gets an entitlement
 * whose type has no `useUntil` and no `device`, so it cannot read them and
 * believe it applies them.
 */
export type EntitlementSettings<E extends readonly EnforcedClaim[]> = ("useUntil" extends E[number]
  ? { readonly useUntil: Date | undefined }
  : unknown) &
  ("device" extends E[number] ? { readonly device: string | undefined } : unknown)

export type EntitlementOf<E extends readonly EnforcedClaim[] = readonly []> = Entitlement & EntitlementSettings<E>

export type EntitlementRefusal =
  | "malformed"
  | "algorithm-refused"
  | "unknown-key"
  | "tampered"
  | "wrong-app"
  | "unsupported"

export type EntitlementResult<E extends readonly EnforcedClaim[] = readonly []> =
  | { readonly ok: true; readonly entitlement: EntitlementOf<E> }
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

function refuse(reason: EntitlementRefusal): { ok: false; reason: EntitlementRefusal; message: string } {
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
const KINDS: readonly string[] = ["purchase", "subscription", "trial"]

/**
 * The settings of signed claims: `undefined` when one is present but not
 * readable (a `kind` that is not a string included), or when `kind`
 * contradicts the fields (`subscription` and `trial` need `useUntil`). An
 * unknown `kind` string is a plain license.
 */
function readSettings(
  claims: Map<string, unknown>,
): { kind?: EntitlementKind; useUntil?: Date; device?: string; devices?: number } | undefined {
  const rawKind = claims.get("kind")
  // Any string is tolerated (an unknown one is a plain license); anything else is unreadable.
  if (claims.has("kind") && typeof rawKind !== "string") return undefined
  const kind = typeof rawKind === "string" && KINDS.includes(rawKind) ? (rawKind as EntitlementKind) : undefined
  const useUntil = claims.has("useUntil") ? integer(claims.get("useUntil"), MAX_SECONDS) : undefined
  const device = claims.has("device") ? text(claims.get("device")) : undefined
  const devices = claims.has("devices") ? integer(claims.get("devices"), MAX_SEATS) : undefined
  if (claims.has("useUntil") && useUntil === undefined) return undefined
  if (claims.has("device") && device === undefined) return undefined
  if (claims.has("devices") && devices === undefined) return undefined
  if ((kind === "subscription" || kind === "trial") && useUntil === undefined) return undefined
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(useUntil !== undefined ? { useUntil: new Date(useUntil * 1000) } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(devices !== undefined ? { devices } : {}),
  }
}

/**
 * The names `req` announces, or `malformed` when it is not a non-empty list of
 * distinct names. No `req` is no name.
 */
function readReq(claims: Map<string, unknown>): readonly string[] | "malformed" {
  if (!claims.has("req")) return []
  const req = claims.get("req")
  if (!Array.isArray(req)) return "malformed"
  const names = req.map(name => text(name))
  if (names.length === 0 || names.some(name => name === undefined) || new Set(names).size !== names.length) {
    return "malformed"
  }
  return names as string[]
}

/** Whether `req` and the claims agree: `useUntil` / `device` present is named in
 *  it, and a name of this reader's own is announced with its field. */
function reqMatchesClaims(claims: Map<string, unknown>, named: readonly string[]): boolean {
  if (REQUIRABLE.some(claim => claims.has(claim) && !named.includes(claim))) return false
  return !named.some(name => REQUIRABLE.includes(name) && !claims.has(name))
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
export async function verifyEntitlement<const E extends readonly EnforcedClaim[] = readonly []>(
  token: string,
  opts: {
    readonly appId: string
    readonly keys: readonly EntitlementKey[]
    /** The claims this caller APPLIES. Empty by default; an entitlement whose
     *  `req` names anything else is refused as `unsupported`. */
    readonly enforces?: E
  },
): Promise<EntitlementResult<E>> {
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
  if (!claims || !entitlement) return refuse("malformed")
  const named = readReq(claims)
  if (named === "malformed") return refuse("malformed")
  if (!isSameApp(entitlement.appId, opts.appId)) return refuse("wrong-app")
  // A name this reader does not know: the other settings may be in a newer
  // shape, so they are not judged.
  if (named.some(name => !REQUIRABLE.includes(name))) return refuse("unsupported")
  const settings = readSettings(claims)
  if (!settings || !reqMatchesClaims(claims, named)) return refuse("malformed")
  const enforces: readonly string[] = opts.enforces ?? []
  if (named.some(name => !enforces.includes(name))) return refuse("unsupported")
  // Only what the caller declared is handed over (a reader that did not
  // declare a name has been refused above whenever the claim is present).
  const read = {
    ...entitlement,
    ...(settings.kind !== undefined ? { kind: settings.kind } : {}),
    ...(settings.devices !== undefined ? { devices: settings.devices } : {}),
    // A declared setting is always a key (its value is `undefined` when the
    // token sets none), so a function that needs it can require it by type.
    ...(enforces.includes("useUntil") ? { useUntil: settings.useUntil } : {}),
    ...(enforces.includes("device") ? { device: settings.device } : {}),
  }
  return { ok: true, entitlement: read as EntitlementOf<E> }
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

/**
 * Whether the right of use is still open at `instant` (`useUntil` included).
 * No `useUntil` means no limit. An invalid `instant` is not allowed. Only an
 * entitlement verified with `enforces: ["useUntil"]` can be passed.
 */
export function allowsUse(entitlement: EntitlementOf<readonly ["useUntil"]>, instant: Date): boolean {
  const at = instant.getTime()
  if (Number.isNaN(at)) return false
  return entitlement.useUntil === undefined || at <= entitlement.useUntil.getTime()
}

/**
 * Whether the entitlement is for this machine: any machine when it names none
 * (even an empty `machine`), otherwise exactly that one. Only an entitlement verified with
 * `enforces: ["device"]` can be passed.
 */
export function matchesDevice(entitlement: EntitlementOf<readonly ["device"]>, machine: string): boolean {
  return entitlement.device === undefined || entitlement.device === machine
}

/** Whether the entitlement's edition is one of the `editions` a listing accepts. */
export function allowsEdition(entitlement: Pick<Entitlement, "edition">, editions: readonly string[]): boolean {
  return editions.includes(entitlement.edition)
}
