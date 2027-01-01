/**
 * The three routes a hosting service must offer the daemon (contract §4).
 *
 * The client owns no endpoint and no credential: `baseUrl` and `token` come
 * from the site provider's configuration (`sites/adapters.ts`), which is
 * stored per machine. Nothing here retries, decides or caches — a publish is
 * an action, and a caller that wants the same answer twice replays the same
 * `Idempotency-Key`.
 *
 * Every failure is a {@link SiteError} whose `code` is the service's own when
 * it names one, the status' usual meaning otherwise. A message never carries
 * the base URL, a token or a database address: it says what is missing, not
 * where it is.
 */

import { randomUUID } from "node:crypto"

import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import {
  SiteError,
  isKnownSiteErrorCode,
  parseSite,
  type Site,
  type SiteErrorCode,
} from "./types.js"

/** What a publish does: a first site, or a new version of an existing one. */
export type SitePublishAction = "create" | "replace"

/** Wire body of `POST /v1/sites` (contract §3). */
export interface PublishSiteRequest {
  action: SitePublishAction
  slug: string
  /** 0 for a creation, the version being replaced otherwise. Required. */
  expectedVersion: number
  entry: string
  port: number
  digest: string
  /** Base64 of the gzip archive. */
  archive: string
  limits?: { memoryMb?: number; cpus?: number }
  approvalId: string
  /** For the service's audit trail only; never used to authorize. */
  sessionRef?: string
  source: { kind: "files" }
}

export interface PublishSiteOutcome {
  /** The service accepted the package but has not reported it live yet (202). */
  pending: boolean
  site: Site
}

export interface SiteClientOptions {
  /** Configured base of the hosting service, without a trailing slash. */
  baseUrl: string
  /** The person's bearer, resolved by the adapter on every call. */
  token: string | (() => Promise<string>)
  fetch?: FetchLike
  /** Ids and keys. Tests inject a deterministic one. */
  newId?: () => string
  /** Per-call ceiling. The service answers 504 `provider_timeout` on its own. */
  timeoutMs?: number
  /** One line naming the configured auth mode, used in a 401 message only. */
  authHint?: string
}

const DEFAULT_TIMEOUT_MS = 120_000

/**
 * The platform `fetch`, narrowed to {@link FetchLike} without a cast: the
 * init this client sends is a subtype of `RequestInit`, and a `Response`
 * already satisfies the shape. Keeping the narrowing here means the transport
 * stays checkable and no `as unknown as` enters the tree.
 */
export const platformFetch: FetchLike = async (input, init) => {
  const response = await globalThis.fetch(input, init)
  return response
}
const MAX_MESSAGE = 500

/** The code a body-less answer of this status means. */
function codeFromStatus(status: number): SiteErrorCode {
  switch (status) {
    case 400:
      return "invalid_request"
    case 401:
      return "unauthenticated"
    case 403:
      return "forbidden"
    case 404:
      return "site_not_found"
    case 409:
      return "version_conflict"
    case 412:
      return "approval_required"
    case 413:
      return "archive_too_large"
    case 422:
      return "invalid_site"
    case 429:
      return "quota_exceeded"
    case 502:
      return "provider_failed"
    case 504:
      return "provider_timeout"
    default:
      return "invalid_response"
  }
}

/** Fallback text per code: no URL, no host path, no secret. */
function defaultMessage(code: SiteErrorCode, status: number, authHint?: string): string {
  switch (code) {
    case "unauthenticated":
      // Say WHICH configuration is in play: "not authenticated" is not
      // actionable when three auth modes exist.
      return `the hosting service rejected the bearer; the site provider is configured with ${authHint ?? "a credential"}. Check that it is valid for that service, and issued by the issuer and for the client that service expects`
    case "forbidden":
      return "the hosting service refused this account access to that site"
    case "site_not_found":
      return "no such site for this account"
    case "not_allowed":
      return "this account is not allowed to publish sites on this service"
    case "hostname_taken":
      return "the address this site would take is already reserved; pick another slug"
    case "quota_exceeded":
      return "this account has reached its site limit; stop one before publishing another"
    case "host_full":
      return "the hosting machine is full; nothing was written and nothing was replaced"
    case "archive_unsafe":
      return "the service refused the package's contents"
    case "approval_required":
      return "the hosting service wants an approval id on every publish"
    case "provider_failed":
      return "the hosting service could not place the package right now"
    case "provider_timeout":
      return "the hosting service did not answer in time; read the site's state before retrying"
    case "version_conflict":
      return "the site's current version is not the one this publish expected; read it again before republishing"
    default:
      return `the hosting service answered ${status}`
  }
}

interface ErrorBody {
  code?: string
  message?: string
  details?: unknown
}

function readErrorBody(text: string): ErrorBody {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }
  if (typeof parsed !== "object" || parsed === null) return {}
  const error = (parsed as { error?: unknown }).error
  if (typeof error !== "object" || error === null) return {}
  const raw = error as Record<string, unknown>
  return {
    ...(typeof raw.code === "string" ? { code: raw.code } : {}),
    ...(typeof raw.message === "string" ? { message: raw.message } : {}),
    ...(raw.details !== undefined ? { details: raw.details } : {}),
  }
}

function cut(message: string): string {
  return message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`
}

export class SiteClient {
  private readonly baseUrl: string
  private readonly tokenSource: string | (() => Promise<string>)
  private readonly fetchImpl: FetchLike
  private readonly newId: () => string
  private readonly timeoutMs: number
  private readonly authHint: string | undefined

  constructor(opts: SiteClientOptions) {
    this.baseUrl = opts.baseUrl
    this.tokenSource = opts.token
    this.fetchImpl = opts.fetch ?? platformFetch
    this.newId = opts.newId ?? (() => randomUUID())
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.authHint = opts.authHint
  }

  /** `POST /v1/sites` — 201 first publish, 200 republish, 202 not settled yet. */
  async publish(
    request: PublishSiteRequest,
    opts: { idempotencyKey?: string; requestId?: string } = {},
  ): Promise<PublishSiteOutcome> {
    const body = await this.call("POST", "/v1/sites", {
      body: JSON.stringify(request),
      idempotencyKey: opts.idempotencyKey ?? this.newId(),
      requestId: opts.requestId ?? this.newId(),
      accepted: [200, 201, 202],
    })
    const site = parseSite(body.site)
    // A 202 describes a site that is not live yet; a 200 that carries a
    // `pending` site is the same news, never a success.
    return { pending: body.status === 202 || site.state === "pending", site }
  }

  /** `GET /v1/sites/{siteId}` — the owner only, 404 for anyone else. */
  async status(siteId: string): Promise<Site> {
    const body = await this.call("GET", `/v1/sites/${encodeURIComponent(siteId)}`, {
      requestId: this.newId(),
      accepted: [200],
    })
    return parseSite(body.site)
  }

  /**
   * `POST /v1/sites/{siteId}/stop` — body `{ approvalId, expectedVersion }`,
   * the data stays. The same approval the daemon consumed is what the service
   * records, along with the version it was given for, so a stop can never
   * happen on the daemon's word alone nor land on a version nobody approved.
   */
  async stop(siteId: string, approvalId: string, expectedVersion: number): Promise<Site> {
    const body = await this.call("POST", `/v1/sites/${encodeURIComponent(siteId)}/stop`, {
      body: JSON.stringify({ approvalId, expectedVersion }),
      requestId: this.newId(),
      accepted: [200],
    })
    return parseSite(body.site)
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    opts: {
      body?: string
      idempotencyKey?: string
      requestId: string
      accepted: readonly number[]
    },
  ): Promise<{ site?: unknown; status: number }> {
    const token = typeof this.tokenSource === "string" ? this.tokenSource : await this.tokenSource()
    const url = joinUrl(this.baseUrl, path)
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          // The service refuses a Content-Encoding on a publish route, so
          // none is ever set: the body is the plain JSON described above.
          "x-request-id": opts.requestId,
          ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        // A redirect would send the package to a second server; refuse it
        // instead of following it.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch {
      // The URL is deliberately absent: it is machine configuration.
      throw new SiteError("network_error", "the hosting service could not be reached")
    }

    const text = await response.text()
    if (!opts.accepted.includes(response.status)) {
      const error = readErrorBody(text)
      const code: SiteErrorCode =
        error.code && isKnownSiteErrorCode(error.code) ? error.code : codeFromStatus(response.status)
      // A blank message is no message: fall back to what the status means.
      const said = error.message !== undefined && error.message.trim() !== "" ? error.message : undefined
      throw new SiteError(
        code,
        cut(said ?? defaultMessage(code, response.status, this.authHint)),
        {
          status: response.status,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new SiteError("invalid_response", "the hosting service answered with something that is not JSON", {
        status: response.status,
      })
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new SiteError("invalid_response", "the hosting service answered with an unexpected body", {
        status: response.status,
      })
    }
    return { ...(parsed as { site?: unknown }), status: response.status }
  }
}
