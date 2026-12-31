/**
 * The one error type this package throws, with a stable machine code so a UI
 * can branch on it (e.g. show "scan a new pairing QR" for `revoked`).
 */

export type TunnelClientErrorCode =
  /** The daemon told us (authenticated, inside the E2E channel) that this
   *  pairing was revoked. Terminal: pair again from a new offer. */
  | "revoked"
  /** The offer or stored credential predates pairing protocol v2 (or the
   *  daemon says so). Terminal: upgrade agentproto and pair again. */
  | "protocol_outdated"
  /** The daemon could not be reached (rendezvous dial, another handshake or
   *  greeting failure, or no connection came up within the wait). Retried with
   *  backoff. */
  | "offline"
  /** The rendezvous socket opened, but the daemon did not answer the pairing
   *  handshake before the timeout. No daemon may be parked on this pairing's
   *  route: the computer may be off, or may no longer know this pairing.
   *  Retried with backoff. Distinct from `offline` (dial failure). */
  | "handshake_timeout"
  /** The live connection dropped while this request was in flight. */
  | "disconnected"
  /** `client.close()` was called. */
  | "closed"
  /** The offer URL is malformed or expired. */
  | "invalid_offer"
  /** The pairing handshake over the offer failed (bad daemon signature, spent
   *  offer, fingerprint mismatch, timeout…). */
  | "pairing_failed"
  /** `confirm()` after `cancel()` (or a second `confirm()`). */
  | "cancelled"
  /** The daemon's upstream failed mid-stream (surfaced on the body stream). */
  | "stream_error"

export class TunnelClientError extends Error {
  readonly code: TunnelClientErrorCode
  constructor(code: TunnelClientErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "TunnelClientError"
    this.code = code
  }
}

/** The actionable message for a revoked pairing. */
export function revokedError(daemonName: string): TunnelClientError {
  return new TunnelClientError(
    "revoked",
    `this device was unpaired from ${daemonName}; scan a new pairing QR`,
  )
}

/** The actionable message for an offer / credential from before pair/v2. */
export function outdatedError(what: string, options?: { cause?: unknown }): TunnelClientError {
  return new TunnelClientError(
    "protocol_outdated",
    `${what} uses the retired pair/v1 protocol; upgrade agentproto on the daemon ` +
      "and scan a new pairing QR (`agentproto pair offer --qr`)",
    options,
  )
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") return nonEmptyString(value)
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

function describeError(err: unknown, seen: Set<object>, depth: number): string {
  if (err === null || typeof err !== "object") return String(err)
  if (seen.has(err)) return "…"
  if (depth > 2) return String(err)
  seen.add(err)
  const e = err as Record<string, unknown>
  const name = nonEmptyString(e["name"])
  const message = nonEmptyString(e["message"])
  const code = nonEmptyString(e["code"])
  const syscall = nonEmptyString(e["syscall"])
  const address = nonEmptyString(e["address"])
  const port = scalarString(e["port"])
  const endpoint = address && port ? `${address}:${port}` : address ?? (port ? `:${port}` : undefined)
  const childList = depth < 2 && Array.isArray(e["errors"]) ? e["errors"] : []
  // Ordinary errors with a message keep their previous one-line text. Only
  // aggregate/empty-message errors (and child errors inside them) need the
  // structured fields.
  if (depth === 0 && message && childList.length === 0) return message
  const childTexts = childList.map(child => describeError(child, seen, depth + 1)).filter(Boolean)
  const childCodes = childList
    .map(child =>
      child !== null && typeof child === "object"
        ? nonEmptyString((child as Record<string, unknown>)["code"])
        : undefined,
    )
    .filter((childCode): childCode is string => Boolean(childCode))

  let head: string
  if (message) {
    head = name && name !== "Error" && !message.includes(name) ? `${name}: ${message}` : message
  } else if (name) {
    head = name
  } else {
    head = String(err)
  }

  const details: string[] = []
  if (code && !head.includes(code)) details.push(`code=${code}`)
  if (syscall && !head.includes(syscall)) details.push(`syscall=${syscall}`)
  if (endpoint && !head.includes(endpoint)) details.push(endpoint)
  if (childCodes.length > 0) details.push(`errors=${childCodes.join(",")}`)
  if (childTexts.length > 0) details.push(childTexts.join("; "))
  return details.length > 0 ? `${head} (${details.join(", ")})` : head
}

/**
 * A readable one-line description of any thrown value. `Error.message` is
 * not enough: Node's happy-eyeballs `AggregateError` (all resolved addresses
 * refused) has `message === ""`, with the useful details in `code`,
 * `syscall`, `address`/`port` and `errors[]`.
 */
export function errMsg(err: unknown): string {
  if (typeof err === "string") return err
  return describeError(err, new Set<object>(), 0)
}
