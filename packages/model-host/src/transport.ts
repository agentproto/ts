/**
 * Transport: what a driver receives instead of a key. A transport performs an
 * already-authenticated request (signature included) on behalf of a driver.
 * Drivers never see, hold or log a credential.
 *
 * Level 1: the transport reads the credential from its own environment.
 * Level 2: the transport goes through a relay that holds the credential and
 * signs; the transport only carries an opaque placeholder token. Drivers do not
 * change between levels.
 */
import { ModelHostError } from "./errors"

export interface TransportRequest {
  method: "GET" | "POST" | "PUT" | "DELETE"
  /** Path relative to the provider API root. */
  path: string
  query?: Readonly<Record<string, string>>
  /** Non-credential headers only. */
  headers?: Readonly<Record<string, string>>
  body?: unknown
  /** Required for every creation. */
  idempotencyKey?: string
  timeoutMs?: number
}

export interface TransportResponse {
  status: number
  headers: Readonly<Record<string, string>>
  body: unknown
}

export interface Transport {
  request(req: TransportRequest): Promise<TransportResponse>
}

/** Where a transport is asked to act (no credential in it). */
export interface TransportScope {
  provider: string
  reserve: string
}

export type TransportFactory = (scope: TransportScope) => Transport

const FORBIDDEN_HEADERS = ["authorization", "proxy-authorization", "x-api-key", "api-key", "cookie", "x-auth-token"]

/** Throws `invalid_request` if a driver tries to pass a credential through the request. */
export function assertNoCredentials(req: TransportRequest): void {
  for (const k of Object.keys(req.headers ?? {})) {
    if (FORBIDDEN_HEADERS.includes(k.toLowerCase())) {
      throw new ModelHostError("invalid_request", { message: `credential header "${k}" is forbidden in a driver request` })
    }
  }
}

/** Header names are kept, values are masked: safe to log. */
export function redactHeaders(h: Readonly<Record<string, string>> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k, FORBIDDEN_HEADERS.includes(k.toLowerCase()) ? "[redacted]" : v]))
}

/** Placeholder tokens carry this prefix; a real key can never be wired in by mistake. */
export const RELAY_PLACEHOLDER_PREFIX = "relay_placeholder_"

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { forEach(cb: (v: string, k: string) => void): void }; text(): Promise<string> }>

/**
 * A transport that talks to a signing relay with a placeholder token. The relay
 * replaces the placeholder with the real credential on the wire.
 */
export function createRelayTransport(opts: { relayBaseUrl: string; placeholderToken: string; fetchImpl: FetchLike }): Transport {
  if (!opts.placeholderToken.startsWith(RELAY_PLACEHOLDER_PREFIX)) {
    throw new ModelHostError("credentials_invalid", {
      message: `relay transport only accepts placeholder tokens (prefix "${RELAY_PLACEHOLDER_PREFIX}")`,
    })
  }
  const base = opts.relayBaseUrl.replace(/\/+$/, "")
  return {
    async request(req) {
      assertNoCredentials(req)
      const qs = req.query && Object.keys(req.query).length ? `?${new URLSearchParams(req.query).toString()}` : ""
      const headers: Record<string, string> = {
        ...(req.headers ?? {}),
        authorization: `Bearer ${opts.placeholderToken}`,
        "content-type": "application/json",
      }
      if (req.idempotencyKey) headers["idempotency-key"] = req.idempotencyKey
      const ctrl = req.timeoutMs ? new AbortController() : undefined
      const timer = ctrl ? setTimeout(() => ctrl.abort(), req.timeoutMs) : undefined
      try {
        const res = await opts.fetchImpl(`${base}${req.path}${qs}`, {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: ctrl?.signal,
        })
        const text = await res.text()
        const outHeaders: Record<string, string> = {}
        res.headers.forEach((v, k) => (outHeaders[k.toLowerCase()] = v))
        let body: unknown = text
        try {
          body = text ? JSON.parse(text) : undefined
        } catch {
          /* keep text */
        }
        return { status: res.status, headers: outHeaders, body }
      } catch (cause) {
        throw new ModelHostError("network_error", { cause, message: "relay request failed" })
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}
