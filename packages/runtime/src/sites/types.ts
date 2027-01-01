/**
 * Sites — the objects and the vocabulary the three site verbs share.
 *
 * A site is one package a caller hands to a hosting service: a directory of
 * files, an entry point inside it and the port the entry listens on. The
 * daemon chooses nothing about a site — not its id, not its hostname, not
 * the zone those live under. It reads the whole `Site` back from the service
 * (`sites/client.ts`) and only ever reports it.
 *
 * Everything here is the wire contract between the daemon and a hosting
 * service. `parseSite` validates a response against it instead of trusting
 * it, so a malformed body fails loudly (`invalid_response`) rather than
 * producing a half-read Site that a caller would act on.
 */

/** Where a site is in its life. `pending` means accepted, not published. */
export type SiteState = "pending" | "live" | "stopped" | "failed"

/** Which database a site was given. The VALUES of a secret never appear. */
export type SiteDatabaseKind = "none" | "postgres"
export type SiteDatabaseState = "none" | "ready" | "asleep"

/**
 * One site, as the hosting service describes it. The service owns every
 * field: the daemon relays this object and never invents a `siteId`.
 */
export interface Site {
  /** `s_` + 20 hex, decided by the service: opaque, never derived from a text. */
  siteId: string
  /** The person who owns it, stable (it comes from the verified token). */
  sub: string
  /** Readable, unique per account. */
  slug: string
  /** Integer, +1 on every publish ATTEMPT, starts at 1. */
  version: number
  state: SiteState
  /**
   * `<account-label>-<slug>.<zone>`, or `<account-label>.<zone>` when the
   * account's first site takes the address itself: readable, unique, and
   * reserved by the service. The daemon relays it and never composes it.
   */
  hostname: string
  /** `https://<hostname>`. */
  url: string
  /** Entry point inside the package, e.g. `server.mjs`. */
  entry: string
  port: number
  /** `sha256:<64 hex>` of the exact archive the service accepted. */
  digest: string
  database: { kind: SiteDatabaseKind; state: SiteDatabaseState }
  /** ISO 8601, UTC. */
  createdAt: string
  publishedAt?: string
  stoppedAt?: string
  /** No secret, no database address, no host path. */
  lastError?: { code: string; message: string }
}

/**
 * Every code this module can raise. The first group is the service's own
 * (`sites/client.ts` maps HTTP status + body onto it, unchanged); the second
 * is raised locally, before any network call, by the validation, the session
 * gate, the archive builder or the approval consume.
 */
export type SiteErrorCode =
  // The hosting service's codes (contract §4.4).
  | "invalid_request"
  | "unauthenticated"
  | "forbidden"
  | "not_allowed"
  | "site_not_found"
  | "slug_taken"
  | "hostname_taken"
  | "version_conflict"
  | "already_stopped"
  | "approval_reused"
  | "approval_required"
  | "approval_mismatch"
  | "approval_expired"
  | "archive_too_large"
  | "invalid_site"
  | "archive_unsafe"
  | "quota_exceeded"
  | "host_full"
  | "provider_failed"
  | "provider_timeout"
  // Raised here, never sent over the wire.
  | "session_not_found"
  | "session_not_owned"
  | "session_required"
  | "source_outside_session"
  | "source_not_local"
  | "site_not_configured"
  | "approvals_unavailable"
  | "approval_not_found"
  | "approval_not_approved"
  | "approval_already_consumed"
  | "approval_refused"
  | "approval_delegated"
  | "digest_mismatch"
  | "entry_not_in_archive"
  | "source_unreadable"
  | "network_error"
  | "invalid_response"

/**
 * A failure a caller can act on: `code` is stable and meant to be matched,
 * `message` says what is missing without saying where it is — never a token,
 * a database address, a host path or the service's base URL.
 */
export class SiteError extends Error {
  readonly code: SiteErrorCode
  /** The HTTP status behind it, when it came from the service. */
  readonly status?: number
  /** Structured detail the service returned (`details`), relayed untrusted. */
  readonly details?: unknown

  constructor(code: SiteErrorCode, message: string, extra: { status?: number; details?: unknown } = {}) {
    super(message)
    this.name = "SiteError"
    this.code = code
    if (extra.status !== undefined) this.status = extra.status
    if (extra.details !== undefined) this.details = extra.details
  }
}

/** Codes the service documents; anything else is relayed verbatim. */
const KNOWN_CODES = new Set<string>([
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "not_allowed",
  "site_not_found",
  "slug_taken",
  "hostname_taken",
  "version_conflict",
  "already_stopped",
  "approval_reused",
  "approval_required",
  "approval_mismatch",
  "approval_expired",
  "archive_too_large",
  "invalid_site",
  "archive_unsafe",
  "quota_exceeded",
  "host_full",
  "provider_failed",
  "provider_timeout",
])

export function isKnownSiteErrorCode(code: string): code is SiteErrorCode {
  return KNOWN_CODES.has(code)
}

// ── bounds ────────────────────────────────────────────────────────────

/** Largest decompressed package the service accepts (20 MiB). */
export const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
/** Most entries one package may carry. */
export const MAX_ARCHIVE_ENTRIES = 2000
/** Port range an entry point may listen on. */
export const MIN_SITE_PORT = 1024
export const MAX_SITE_PORT = 65535

/**
 * A slug is the readable half of a site's address, and a person approves it:
 * lower-case ASCII letters, digits and inner hyphens, 1 to 40 characters, and
 * it may neither start nor end with a hyphen. No accent, no space, no leading
 * dot or underscore — the daemon refuses all of them BEFORE a card is opened,
 * because the service only sees the package once the approval is spent, and a
 * person must never approve a name that cannot be served. A slug is never
 * silently corrected: what is refused is refused.
 *
 * An EMPTY slug is allowed, and is the one case that is not a name: an
 * account's first site may take the account's own address, with no name in
 * front of it. A second such site is not a rule to enforce here — the service
 * refuses the address it has already reserved.
 */
const SLUG_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)?$/

/** The longest slug either side accepts. */
export const MAX_SLUG_LENGTH = 40

/** Names a hosting service keeps for itself. */
export const RESERVED_SLUGS: readonly string[] = ["www", "admin", "api", "mail"]

/** A full name: at least one dot, no trailing dot, no underscore labels. */
const HOSTNAME_PATTERN =
  /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/

/**
 * The service's own id: opaque (`s_` + 20 hex), never derived from a text, so
 * two sites can never collide and a site can never be named after a demo.
 */
const SITE_ID_PATTERN = /^s_[0-9a-f]{20}$/

export function isSiteId(value: string): boolean {
  return SITE_ID_PATTERN.test(value)
}

export function assertSiteId(value: string): string {
  if (!isSiteId(value)) {
    throw new SiteError(
      "invalid_site",
      'siteId must be the one the service returned on publish: "s_" followed by 20 lower-case hex characters.',
    )
  }
  return value
}

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value) && !value.startsWith("_") && !RESERVED_SLUGS.includes(value)
}

export function assertSlug(value: string): string {
  if (!isValidSlug(value)) {
    throw new SiteError(
      "invalid_site",
      `slug ${JSON.stringify(value)} is not usable: leave it empty for a first site that takes the account's own address, or give 1 to ${MAX_SLUG_LENGTH} characters of lower-case ASCII letters, digits and inner hyphens, with no accent, no space and no leading or trailing hyphen, and none of the names a host keeps for itself (${RESERVED_SLUGS.join(", ")}). It is refused as written, never corrected.`,
    )
  }
  return value
}

export function isValidHostname(value: string): boolean {
  return HOSTNAME_PATTERN.test(value)
}

export function assertHostname(value: string): string {
  if (!isValidHostname(value)) {
    throw new SiteError("invalid_response", `the service returned a hostname that is not a plain lower-case name`)
  }
  return value
}

export function isDigest(value: string): boolean {
  return DIGEST_PATTERN.test(value)
}

export function assertDigest(value: string): string {
  if (!isDigest(value)) {
    throw new SiteError(
      "invalid_site",
      `digest must be "sha256:" followed by 64 lower-case hex characters — it is the identity of the exact archive.`,
    )
  }
  return value
}

/**
 * The entry point is a path inside the package: relative, no `..`, no
 * leading slash, no backslash, no empty segment. It is handed to the hosting
 * machine as the file it runs, so anything ambiguous is refused here rather
 * than there.
 */
export function assertEntry(value: string): string {
  const refuse = (why: string): never => {
    throw new SiteError("invalid_site", `entry ${JSON.stringify(value)} is not usable: ${why}`)
  }
  if (value.length === 0) refuse("it is empty")
  if (value.length > 255) refuse("it is longer than 255 characters")
  if (value.startsWith("/")) refuse("it is absolute")
  if (value.includes("\\")) refuse("use forward slashes")
  if (value.includes("\0")) refuse("it contains a NUL byte")
  const segments = value.split("/")
  for (const segment of segments) {
    if (segment === "") refuse("it has an empty path segment")
    if (segment === "." || segment === "..") refuse("it walks out of the package")
  }
  return value
}

export function assertPort(value: number): number {
  if (!Number.isInteger(value) || value < MIN_SITE_PORT || value > MAX_SITE_PORT) {
    throw new SiteError(
      "invalid_site",
      `port must be an integer between ${MIN_SITE_PORT} and ${MAX_SITE_PORT}.`,
    )
  }
  return value
}

// ── reading the service's answer ───────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const STATES: readonly SiteState[] = ["pending", "live", "stopped", "failed"]

/**
 * Validate one `Site` off the wire. Throws `invalid_response` naming the
 * field that is wrong — never echoing a value that could carry a secret.
 */
export function parseSite(value: unknown): Site {
  const bad = (what: string): never => {
    throw new SiteError("invalid_response", `the service returned a site without a valid ${what}`)
  }
  if (!isRecord(value)) bad("body")
  const raw = value as Record<string, unknown>
  const str = (key: string): string => {
    const v = raw[key]
    return typeof v === "string" && v.length > 0 ? v : bad(key)
  }
  const siteId = assertSiteId(str("siteId"))
  const sub = str("sub")
  const slug = str("slug")
  const hostname = str("hostname")
  const url = str("url")
  const entry = str("entry")
  const digest = str("digest")
  const createdAt = str("createdAt")
  const state = raw.state
  if (typeof state !== "string" || !STATES.includes(state as SiteState)) bad("state")
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) bad("version")
  if (typeof raw.port !== "number" || !Number.isInteger(raw.port)) bad("port")
  assertDigest(digest)
  assertHostname(hostname)
  const database = isRecord(raw.database) ? raw.database : undefined
  const kind = database?.kind === "postgres" ? "postgres" : "none"
  const dbState = database?.state === "ready" || database?.state === "asleep" ? database.state : "none"
  const site: Site = {
    siteId,
    sub,
    slug,
    version: raw.version as number,
    state: state as SiteState,
    hostname,
    url,
    entry,
    port: raw.port as number,
    digest,
    database: { kind, state: dbState },
    createdAt,
  }
  if (typeof raw.publishedAt === "string" && raw.publishedAt.length > 0) site.publishedAt = raw.publishedAt
  if (typeof raw.stoppedAt === "string" && raw.stoppedAt.length > 0) site.stoppedAt = raw.stoppedAt
  const lastError = isRecord(raw.lastError) ? raw.lastError : undefined
  if (lastError && typeof lastError.code === "string" && typeof lastError.message === "string") {
    site.lastError = { code: lastError.code, message: lastError.message }
  }
  return site
}

/**
 * The projection the tools return: the same object minus nothing today, kept
 * as its own function so a later field (a secret-shaped one) cannot leak by
 * being spread into a response.
 */
export function compactSite(site: Site): Record<string, unknown> {
  return {
    siteId: site.siteId,
    slug: site.slug,
    version: site.version,
    state: site.state,
    hostname: site.hostname,
    url: site.url,
    entry: site.entry,
    port: site.port,
    digest: site.digest,
    database: site.database,
    createdAt: site.createdAt,
    ...(site.publishedAt ? { publishedAt: site.publishedAt } : {}),
    ...(site.stoppedAt ? { stoppedAt: site.stoppedAt } : {}),
    ...(site.lastError ? { lastError: site.lastError } : {}),
  }
}
