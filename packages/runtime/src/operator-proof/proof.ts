/**
 * The operator proof: what a client sends instead of the secret.
 *
 * Form: `v1.<unix seconds>.<hex HMAC-SHA256>`, or, for a call that reaches the
 * daemon over a paired device's channel, `v2.<unix seconds>.paired:<code>.<hex HMAC-SHA256>`
 * where the label is part of what is signed. A v2 proof makes the call `paired`,
 * never `operator`: it proves the call came through a paired device's channel,
 * not that the operator wanted it. The HMAC key is the SHA-256 of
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
export const PROOF_VERSION_ORIGIN = "v2"
/**
 * What the origin label of a v2 proof looks like: `paired:<short code>`. Nothing
 * else can be signed or accepted; in particular `local` is not an origin, a v1
 * proof is what a call made on this machine carries.
 */
export const ORIGIN_SHAPE = /^paired:[a-z0-9]{1,16}$/

/** What a valid proof says about the caller: the operator's own tool on this machine, or a paired device's channel. */
export type ProofCheck = { kind: "operator" } | { kind: "paired"; origin: string }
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

function mac(key: Buffer, seconds: number, b: ProofBinding, origin?: string): Buffer {
  const fields = [origin === undefined ? PROOF_VERSION : PROOF_VERSION_ORIGIN, String(seconds), b.host.toLowerCase(), String(b.port), b.method.toUpperCase(), b.target, b.bodySha256]
  if (origin !== undefined) fields.push(origin)
  return createHmac("sha256", key).update(fields.join("\n")).digest()
}

/** The proof for one request. `key` is the SHA-256 of the secret; `origin` marks a call relayed from a paired device. */
export function signOperatorProof(key: Buffer, b: ProofBinding, nowMs: number = Date.now(), origin?: string): string {
  const seconds = Math.floor(nowMs / 1000)
  if (origin === undefined) return `${PROOF_VERSION}.${seconds}.${mac(key, seconds, b).toString("hex")}`
  if (!ORIGIN_SHAPE.test(origin)) throw new Error("operator proof: malformed origin label")
  return `${PROOF_VERSION_ORIGIN}.${seconds}.${origin}.${mac(key, seconds, b, origin).toString("hex")}`
}

/**
 * Check a proof against the binding the daemon observed. Constant time on the
 * MAC. Returns what the proof says (`operator`, or `paired` with the origin it
 * was signed with), or undefined when it does not hold.
 */
export function checkOperatorProof(key: Buffer, proof: string, b: ProofBinding, nowMs: number = Date.now()): ProofCheck | undefined {
  const parts = proof.split(".")
  const withOrigin = parts[0] === PROOF_VERSION_ORIGIN
  if (parts.length !== (withOrigin ? 4 : 3) || (!withOrigin && parts[0] !== PROOF_VERSION)) return undefined
  const [seconds, origin, tag] = withOrigin ? [parts[1]!, parts[2]!, parts[3]!] : [parts[1]!, undefined, parts[2]!]
  if (!/^\d{1,12}$/.test(seconds) || !/^[0-9a-f]{64}$/.test(tag)) return undefined
  if (origin !== undefined && !ORIGIN_SHAPE.test(origin)) return undefined
  if (Math.abs(Math.floor(nowMs / 1000) - Number(seconds)) > PROOF_WINDOW_SECONDS) return undefined
  if (!timingSafeEqual(mac(key, Number(seconds), b, origin), Buffer.from(tag, "hex"))) return undefined
  return origin === undefined ? { kind: "operator" } : { kind: "paired", origin }
}

/** True only for the operator's own proof (v1). A paired device's proof (v2) is not one: read `checkOperatorProof` for it. */
export function verifyOperatorProof(key: Buffer, proof: string, b: ProofBinding, nowMs: number = Date.now()): boolean {
  return checkOperatorProof(key, proof, b, nowMs)?.kind === "operator"
}

export const keyOfSecret = (secret: string): Buffer => createHash("sha256").update(secret, "utf8").digest()

/** Could this proof still be valid for some request? Well formed (either form) and inside the time window: judged before any body is read. */
export function plausibleProof(proof: string, nowMs: number = Date.now()): boolean {
  const parts = proof.split(".")
  const withOrigin = parts[0] === PROOF_VERSION_ORIGIN
  if (parts.length !== (withOrigin ? 4 : 3) || (!withOrigin && parts[0] !== PROOF_VERSION)) return false
  if (withOrigin && !ORIGIN_SHAPE.test(parts[2]!)) return false
  if (!/^\d{1,12}$/.test(parts[1]!) || !/^[0-9a-f]{64}$/.test(parts[parts.length - 1]!)) return false
  return Math.abs(Math.floor(nowMs / 1000) - Number(parts[1])) <= PROOF_WINDOW_SECONDS
}
