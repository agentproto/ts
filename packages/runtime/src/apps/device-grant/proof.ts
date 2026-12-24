/**
 * Proof of possession of a device key (pure: no file, no clock, no network).
 *
 * A page generates an ECDSA P-256 key pair in its own browser origin and keeps
 * the private key non-extractable. To use a device grant it signs a canonical
 * message; the daemon checks the signature against the public key (SPKI, sent
 * with the call, never stored) and that `sha256(spki)` equals the grant's
 * `deviceId`, compared over the whole fingerprint.
 *
 * Message, UTF-8, one field per line:
 *
 *   agentproto-app-device/v1
 *   <usage>        `exchange` | `revoke`
 *   <origin>
 *   <appId>
 *   <ts>           milliseconds since the epoch, decimal
 *   <nonce>        base64url, 16 to 64 characters, used once
 *   <link>...      zero or more free lines, bound by the signature
 *
 * Signature: IEEE-P1363 (r || s, 64 bytes), base64url.
 *
 * Limits, stated plainly: a script running in the page while it is open can
 * ask the browser to sign; non-extractable only stops it from taking the key
 * away. The nonce store lives in memory: after a restart a message still
 * inside its window can be replayed once, which `exchange` and `revoke`
 * tolerate (the first is bounded by the grant, the second is idempotent).
 *
 * There is deliberately no usage for approvals: a signature made by an app's
 * own page does not answer an approval request.
 */

import { createHash, createPublicKey, verify } from "node:crypto"

export const DEVICE_PROOF_PREFIX = "agentproto-app-device/v1"
export const DEVICE_PROOF_USAGES = ["exchange", "revoke"] as const
export type DeviceProofUsage = (typeof DEVICE_PROOF_USAGES)[number]
/** A message is accepted when its `ts` is within this distance of `now`. */
export const DEVICE_PROOF_WINDOW_MS = 60_000

const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const B64URL = /^[A-Za-z0-9_-]+$/

export interface DeviceProofMessage {
  usage: DeviceProofUsage
  origin: string
  appId: string
  ts: number
  nonce: string
  links: string[]
}

export type DeviceProofRefusal =
  | "bad_message"
  | "bad_usage"
  | "key_mismatch"
  | "bad_signature"
  | "stale"
  | "replayed"

export type DeviceProofResult = { ok: true; message: DeviceProofMessage } | { ok: false; reason: DeviceProofRefusal }

export interface VerifyDeviceSignatureInput {
  /** DER SubjectPublicKeyInfo of the device key, as sent with the call. */
  spki: Uint8Array
  /** Whole sha256 hex (64) of `spki`, as written in the grant. */
  deviceId: string
  message: string
  /** base64url, IEEE-P1363. */
  signature: string
  /** Epoch milliseconds, from the caller's clock. */
  now: number
  /** True when this nonce was already used; false the first time, and it is recorded. */
  seenNonce: (nonce: string, expiresAt: number) => boolean
  /** When given, the message must carry exactly these values. */
  expect?: { usage?: DeviceProofUsage; origin?: string; appId?: string }
}

export function deviceIdOf(spki: Uint8Array): string {
  return createHash("sha256").update(spki).digest("hex")
}

export function parseDeviceProofMessage(message: string): DeviceProofMessage | undefined {
  const lines = message.split("\n")
  if (lines.length < 6 || lines[0] !== DEVICE_PROOF_PREFIX) return undefined
  const [, usage, origin, appId, tsText, nonce, ...links] = lines as [string, string, string, string, string, string, ...string[]]
  if (!(DEVICE_PROOF_USAGES as readonly string[]).includes(usage)) return undefined
  if (origin === "" || appId === "" || !/^\d{1,16}$/.test(tsText) || !NONCE.test(nonce)) return undefined
  return { usage: usage as DeviceProofUsage, origin, appId, ts: Number(tsText), nonce, links }
}

export function verifyDeviceSignature(input: VerifyDeviceSignatureInput): DeviceProofResult {
  const parsed = parseDeviceProofMessage(input.message)
  if (parsed === undefined) return { ok: false, reason: "bad_message" }
  const want = input.expect
  if (want?.usage !== undefined && parsed.usage !== want.usage) return { ok: false, reason: "bad_usage" }
  if ((want?.origin !== undefined && parsed.origin !== want.origin) || (want?.appId !== undefined && parsed.appId !== want.appId)) {
    return { ok: false, reason: "bad_message" }
  }
  // The key must be the one the grant names, over the whole fingerprint.
  if (!/^[0-9a-f]{64}$/.test(input.deviceId) || deviceIdOf(input.spki) !== input.deviceId) return { ok: false, reason: "key_mismatch" }
  if (!B64URL.test(input.signature)) return { ok: false, reason: "bad_signature" }
  const sig = Buffer.from(input.signature, "base64url")
  if (sig.length !== 64) return { ok: false, reason: "bad_signature" }
  let good = false
  try {
    const key = createPublicKey({ key: Buffer.from(input.spki), format: "der", type: "spki" })
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return { ok: false, reason: "key_mismatch" }
    good = verify("sha256", Buffer.from(input.message, "utf8"), { key, dsaEncoding: "ieee-p1363" }, sig)
  } catch {
    return { ok: false, reason: "bad_signature" }
  }
  if (!good) return { ok: false, reason: "bad_signature" }
  if (Math.abs(input.now - parsed.ts) > DEVICE_PROOF_WINDOW_MS) return { ok: false, reason: "stale" }
  // The nonce is spent only by a message that is genuine and in its window.
  if (input.seenNonce(parsed.nonce, parsed.ts + DEVICE_PROOF_WINDOW_MS)) return { ok: false, reason: "replayed" }
  return { ok: true, message: parsed }
}

/**
 * In-memory nonce memory for `verifyDeviceSignature`. Entries leave when their
 * window is over. At capacity it answers "seen" (fails closed) rather than
 * forgetting a nonce.
 */
export function createNonceStore(now: () => number, capacity = 10_000): (nonce: string, expiresAt: number) => boolean {
  const seen = new Map<string, number>()
  return (nonce, expiresAt) => {
    const t = now()
    for (const [n, until] of seen) if (until < t) seen.delete(n)
    if (seen.has(nonce) || seen.size >= capacity) return true
    seen.set(nonce, expiresAt)
    return false
  }
}
