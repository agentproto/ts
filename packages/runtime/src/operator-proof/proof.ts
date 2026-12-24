/**
 * The operator proof: what a client sends instead of the secret.
 *
 * Form: `v1.<unix seconds>.<hex HMAC-SHA256>`. The HMAC key is the SHA-256 of
 * the secret (the hash the daemon keeps); the message binds the version, the
 * time, the host and port dialled, the method, the path with its query, and
 * the SHA-256 of the body. The secret itself never leaves the client, so a
 * local listener that receives a request learns a proof that is good for that
 * one request only: not for another port, path, method or body, and not after
 * the time window.
 *
 * A proof that was captured can be replayed unchanged, within the window, to
 * the same daemon for the same request. That is the whole residual.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto"

export const PROOF_VERSION = "v1"
/** Accepted clock difference between client and daemon, in seconds. */
export const PROOF_WINDOW_SECONDS = 60

export interface ProofBinding {
  method: string
  /** Host the client dialled, without brackets, lower case. */
  host: string
  port: number
  /** Path with its query, exactly as sent on the request line. */
  target: string
  /** SHA-256 of the body, hex. */
  bodySha256: string
}

export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
export const EMPTY_BODY_SHA256 = sha256Hex("")

function mac(key: Buffer, seconds: number, b: ProofBinding): Buffer {
  const message = [PROOF_VERSION, String(seconds), b.host.toLowerCase(), String(b.port), b.method.toUpperCase(), b.target, b.bodySha256].join("\n")
  return createHmac("sha256", key).update(message).digest()
}

/** The proof for one request. `key` is the SHA-256 of the secret. */
export function signOperatorProof(key: Buffer, b: ProofBinding, nowMs: number = Date.now()): string {
  const seconds = Math.floor(nowMs / 1000)
  return `${PROOF_VERSION}.${seconds}.${mac(key, seconds, b).toString("hex")}`
}

/** Check a proof against the binding the daemon observed. Constant time on the MAC. */
export function verifyOperatorProof(key: Buffer, proof: string, b: ProofBinding, nowMs: number = Date.now()): boolean {
  const parts = proof.split(".")
  if (parts.length !== 3 || parts[0] !== PROOF_VERSION) return false
  if (!/^\d{1,12}$/.test(parts[1]!) || !/^[0-9a-f]{64}$/.test(parts[2]!)) return false
  const seconds = Number(parts[1])
  if (Math.abs(Math.floor(nowMs / 1000) - seconds) > PROOF_WINDOW_SECONDS) return false
  return timingSafeEqual(mac(key, seconds, b), Buffer.from(parts[2]!, "hex"))
}

export const keyOfSecret = (secret: string): Buffer => createHash("sha256").update(secret, "utf8").digest()

/** Could this proof still be valid for some request? Well formed and inside the time window: judged before any body is read. */
export function plausibleProof(proof: string, nowMs: number = Date.now()): boolean {
  const parts = proof.split(".")
  if (parts.length !== 3 || parts[0] !== PROOF_VERSION) return false
  if (!/^\d{1,12}$/.test(parts[1]!) || !/^[0-9a-f]{64}$/.test(parts[2]!)) return false
  return Math.abs(Math.floor(nowMs / 1000) - Number(parts[1])) <= PROOF_WINDOW_SECONDS
}
