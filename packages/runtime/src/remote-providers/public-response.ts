/**
 * "Is this public URL answering yet?" — the readiness check of a tunnel whose
 * URL is announced before it is reachable.
 *
 * DNS goes through {@link PublicDns} (a lookup, then a pinned HTTPS request)
 * so the system resolver never sees a name that is not published yet. The request is a HEAD,
 * so an origin that streams its response cannot hold the check open.
 *
 * Any status sent from behind the edge counts, a 401 or a 502 (origin down)
 * included: the question is whether the tunnel is reachable, not whether the
 * service behind it is healthy. 520-526 and 530 are the Cloudflare edge saying
 * it cannot reach the tunnel.
 */

import { DNS_NOT_VISIBLE, type PublicDns } from "./dns-resolver.js"

const REQUEST_TIMEOUT_MS = 5_000
const MAX_DELAY_MS = 5_000

const isEdgeError = (status: number): boolean => (status >= 520 && status <= 526) || status === 530

export interface WaitForPublicResponseOptions {
  publicDns: PublicDns
  /** Total budget before giving up. */
  timeoutMs: number
  /** First retry delay; grows up to 5 s. */
  initialDelayMs: number
  /** Stop waiting: the tunnel was stopped or its process is gone. */
  isAborted: () => boolean
}

export type PublicResponse = { ok: true } | { ok: false; reason: string }

async function probeOnce(url: string, publicDns: PublicDns): Promise<PublicResponse> {
  const { hostname } = new URL(url)
  const dns = await publicDns.resolve(hostname)
  if (dns.kind === "no-answer") return { ok: false, reason: DNS_NOT_VISIBLE }
  const addresses = dns.kind === "answer" ? dns.addresses : await publicDns.systemLookup(hostname)
  const address = addresses[0]
  if (!address) return { ok: false, reason: DNS_NOT_VISIBLE }
  const res = await publicDns.pinnedFetch(hostname, address)(`${url}/`, {
    method: "HEAD",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  return isEdgeError(res.status) ? { ok: false, reason: `HTTP ${res.status} from the edge` } : { ok: true }
}

export async function waitForPublicResponse(
  url: string,
  opts: WaitForPublicResponseOptions,
): Promise<PublicResponse> {
  const deadline = Date.now() + opts.timeoutMs
  let delay = opts.initialDelayMs
  for (;;) {
    let result: PublicResponse
    try {
      result = await probeOnce(url, opts.publicDns)
    } catch (err) {
      result = { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
    const remaining = deadline - Date.now()
    if (result.ok || remaining <= 0 || opts.isAborted()) return result
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)))
    if (opts.isAborted()) return result
    delay = Math.min(MAX_DELAY_MS, Math.ceil(delay * 1.6))
  }
}
