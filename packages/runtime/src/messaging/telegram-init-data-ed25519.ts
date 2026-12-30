/**
 * Third-party validation of a Telegram Mini App `initData`: the Ed25519 `signature`, checked with Telegram's own public key and the bot's id.
 * It needs no bot token, so the host holds no secret that could forge a proof (a stolen bot token forges an HMAC proof, never this one).
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *
 * Signed text: `<bot_id>:WebAppData\n` followed by the `key=value` lines of every parameter but `hash` and `signature`, sorted by key and
 * joined with `\n`. The signature is base64url. There is no HMAC fallback here: the HMAC validator of `telegram-init-data.ts` stays what
 * the link tokens use, and is not reached from this file.
 */

import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto"

/** Telegram's production public key for third-party validation (raw Ed25519, 32 bytes, hex). */
export const TELEGRAM_PRODUCTION_PUBLIC_KEY_HEX = "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d"

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo: the raw key follows. */
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/** A raw 32-byte Ed25519 public key as a key object. Throws on any other length. */
export function ed25519PublicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error("an Ed25519 public key is 32 bytes")
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" })
}

const PRODUCTION_KEY = ed25519PublicKeyFromRaw(Buffer.from(TELEGRAM_PRODUCTION_PUBLIC_KEY_HEX, "hex"))

/** Most seconds an `auth_date` may lie in the past. */
export const PROOF_MAX_AGE_SECONDS = 300
/** Most seconds an `auth_date` may lie in the future (clock skew). */
export const PROOF_FUTURE_SKEW_SECONDS = 60
/** Longest `initData` read. Telegram's is about 1 to 2 KB. */
export const MAX_INIT_DATA_CHARS = 8192

export type TelegramProofError =
  | "malformed"
  | "duplicate_parameter"
  | "missing_signature"
  | "bad_signature"
  | "missing_auth_date"
  | "stale"
  | "future"
  | "missing_user"
  | "wrong_bot"

export type TelegramProofResult =
  | {
      ok: true
      /** The account the proof is for, as digits. */
      userId: string
      /** The bot id the signature was made for (one of the accepted ones). */
      botId: string
      authDate: number
      /** Epoch ms after which the proof is refused for age. */
      expiresAtMs: number
      /** sha256 (hex) of the signed text: the identity of this proof. Never the proof itself. */
      proofHash: string
    }
  | { ok: false; error: TelegramProofError }

export interface TelegramProofOptions {
  /** The bot ids the host accepts. Empty: nothing verifies. */
  botIds: readonly string[]
  nowMs: number
  /** Test seam: only a caller in code can set it; no setting or environment variable reaches it. */
  publicKey?: KeyObject
}

const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/
const AUTH_DATE_RE = /^\d{1,12}$/

/** The parameters of a proof, read the one way every check reads them: no line break inside one, none named twice. */
export function readProofParams(initData: string): Map<string, string> | "malformed" | "duplicate_parameter" {
  const params = new Map<string, string>()
  try {
    for (const [key, value] of new URLSearchParams(initData)) {
      // A line break would let one signed text be split into parameters in two ways.
      if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) return "malformed"
      if (params.has(key)) return "duplicate_parameter"
      params.set(key, value)
    }
  } catch {
    return "malformed"
  }
  return params
}

/** The signed parameters, as Telegram signs them: all but `hash` and `signature`, sorted. */
const signedLines = (params: ReadonlyMap<string, string>): string =>
  [...params.entries()]
    .filter(([name]) => name !== "hash" && name !== "signature")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("\n")
const signedText = (botId: string, lines: string): string => `${botId}:WebAppData\n${lines}`
const hashOfSignedText = (text: string): string => createHash("sha256").update(text).digest("hex")

/**
 * The identity of a proof another check has already found authentic (`link-auth`, by the bot token): the very `proofHash` that
 * `verifyTelegramProof` gives for it, and the instant it is too old for every check.
 */
export function proofIdentity(initData: string, botId: string): { proofHash: string; expiresAtMs: number } | undefined {
  const params = readProofParams(initData)
  if (typeof params === "string") return undefined
  const authDate = Number(params.get("auth_date"))
  if (!Number.isFinite(authDate)) return undefined
  return { proofHash: hashOfSignedText(signedText(botId, signedLines(params))), expiresAtMs: (authDate + PROOF_MAX_AGE_SECONDS) * 1000 }
}

/** Checks a proof in full: authentic for one of the accepted bots, not older than 300 s, not more than 60 s ahead, from a named account. */
export function verifyTelegramProof(initData: string, opts: TelegramProofOptions): TelegramProofResult {
  if (typeof initData !== "string" || initData === "" || initData.length > MAX_INIT_DATA_CHARS) return { ok: false, error: "malformed" }
  const read = readProofParams(initData)
  if (typeof read === "string") return { ok: false, error: read }
  const params = read
  const signature = params.get("signature")
  if (signature === undefined || !SIGNATURE_RE.test(signature)) return { ok: false, error: "missing_signature" }
  const signatureBytes = Buffer.from(signature, "base64url")
  // The last character holds 4 unused bits: 16 spellings decode to the same bytes. Only the canonical one counts.
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature) return { ok: false, error: "missing_signature" }
  const lines = signedLines(params)
  const key = opts.publicKey ?? PRODUCTION_KEY
  let matched: { botId: string; text: string } | undefined
  for (const botId of opts.botIds) {
    if (!/^\d{1,20}$/.test(botId)) continue
    const text = signedText(botId, lines)
    let good = false
    try {
      good = verify(null, Buffer.from(text, "utf8"), key, signatureBytes)
    } catch {
      good = false
    }
    if (good && matched === undefined) matched = { botId, text }
  }
  if (matched === undefined) {
    // The same refusal whether the signature is wrong or made for another bot: the caller learns nothing about which bots exist.
    return { ok: false, error: opts.botIds.length === 0 ? "wrong_bot" : "bad_signature" }
  }

  const authDateRaw = params.get("auth_date")
  if (authDateRaw === undefined || !AUTH_DATE_RE.test(authDateRaw)) return { ok: false, error: "missing_auth_date" }
  const authDate = Number(authDateRaw)
  const ageSeconds = opts.nowMs / 1000 - authDate
  if (ageSeconds > PROOF_MAX_AGE_SECONDS) return { ok: false, error: "stale" }
  if (ageSeconds < -PROOF_FUTURE_SKEW_SECONDS) return { ok: false, error: "future" }

  const userRaw = params.get("user")
  if (userRaw === undefined) return { ok: false, error: "missing_user" }
  let id: unknown
  try {
    const parsed = JSON.parse(userRaw) as unknown
    id = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).id : undefined
  } catch {
    return { ok: false, error: "missing_user" }
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return { ok: false, error: "missing_user" }

  return {
    ok: true,
    userId: String(id),
    botId: matched.botId,
    authDate,
    expiresAtMs: (authDate + PROOF_MAX_AGE_SECONDS) * 1000,
    // The signed text alone (the bot id is in it): it names the proof whatever spelling carried the signature.
    proofHash: hashOfSignedText(matched.text),
  }
}
