/**
 * Which addresses `page_render` will let the browser reach.
 *
 * `http` and `https` only, no credentials in the URL, and neither port 22, 23
 * nor 6379. The daemon resolves the name itself and refuses a name that is
 * local by construction (`.local`, `.internal`, `.localhost`, `localhost`) or
 * that answers with a local, link-local or private address.
 *
 * Every hop is checked, not only the first: the daemon follows the page's HTTP
 * redirects itself, before the browser is launched, and refuses a chain that
 * lands on a refused address — a public page that bounces to `http://127.0.0.1/`
 * is refused rather than handed to Chrome. The final URL is what Chrome gets,
 * and the addresses that were cleared are pinned with `--host-resolver-rules`,
 * so a name that re-resolves to a private address between the check and the
 * load (DNS rebinding) still goes where the check said.
 *
 * Limit, the same order as the file limit: a redirect Chrome sees that the
 * daemon did not cannot be filtered, because no Chrome flag expresses "no
 * redirect to a private address". A session the daemon confines without a
 * network is not protected by this filter at all — it is refused every URL
 * (`strict`, or `network: "deny"`), and the rule, not the filter, is the
 * guarantee there.
 */
import { lookup as dnsLookup } from "node:dns/promises"
import { RenderError } from "./errors.js"
import type { RenderDecision } from "./job.js"

/** Redirects followed before giving up. */
export const MAX_REDIRECTS = 5

const DENIED_PORTS = new Set([22, 23, 6379])

export interface LookupAddress {
  address: string
  family: number
}

export type LookupFn = (hostname: string) => Promise<readonly LookupAddress[]>

type FetchLike = (url: string, init: { redirect: "manual"; signal?: AbortSignal }) => Promise<{
  status: number
  headers: { get(name: string): string | null }
  body?: { cancel(): Promise<void> } | null
}>

/** The daemon's own fetch, narrowed to what a redirect walk reads. */
const defaultFetch: FetchLike = async (url, init) => {
  const response = await fetch(url, init)
  return {
    status: response.status,
    headers: response.headers,
    body: response.body === null ? null : { cancel: () => response.body?.cancel() ?? Promise.resolve() },
  }
}

export interface ResolvedRenderUrl {
  /** The URL the browser is pointed at: the end of the checked redirect chain. */
  url: string
  /** hostname → address to pin for this launch. */
  hostPins: Record<string, string>
}

export interface ResolveRenderUrlOptions {
  raw: string
  /** `defaults.render.allowPrivateUrls`: a workstation rendering pages served locally. */
  allowPrivate: boolean
  signal?: AbortSignal
  lookup?: LookupFn
  fetch?: FetchLike
  maxRedirects?: number
}

/**
 * The same policy, one request at a time: the document, but also every image,
 * stylesheet, frame, script and XHR the page asks for. The engine suspends each
 * request and asks this; the hosts it has already judged are remembered for the
 * rest of the render, so a page with forty images costs one lookup.
 */
export function createRequestPolicy(opts: {
  allowPrivate: boolean
  lookup?: LookupFn
}): (raw: string) => Promise<RenderDecision> {
  const decided = new Map<string, Promise<RenderDecision>>()
  return async raw => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return { allow: false, reason: `"${raw}" is not a URL this renderer loads` }
    }
    const key = url.origin
    const cached = decided.get(key)
    if (cached) return cached
    const pending = (async (): Promise<RenderDecision> => {
      try {
        await checkHop(url, { allowPrivate: opts.allowPrivate, lookup: opts.lookup ?? defaultLookup })
        return { allow: true }
      } catch (err) {
        return { allow: false, reason: err instanceof Error ? err.message : String(err) }
      }
    })()
    decided.set(key, pending)
    return pending
  }
}

/** IPv4/v6 literals in a local, link-local or private range (and the unspecified address). */
export function isPrivateAddress(address: string): boolean {
  const plain = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address
  if (plain.includes(":")) {
    const lower = plain.toLowerCase()
    if (lower === "::" || lower === "::1") return true
    // IPv4-mapped: judge the embedded v4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
    if (mapped) return isPrivateAddress(mapped[1] as string)
    const first = lower.split(":").find(part => part.length > 0) ?? ""
    const group = Number.parseInt(first, 16)
    if (Number.isNaN(group)) return false
    if ((group & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((group & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    return false
  }
  const octets = plain.split(".").map(Number)
  if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  if (a === 0 || a === 127) return true // this network, loopback
  if (a === 10) return true
  if (a === 169 && b === 254) return true // link-local
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

const IS_IP_LITERAL = /^[\d.]+$|:/

function defaultLookup(hostname: string): Promise<readonly LookupAddress[]> {
  return dnsLookup(hostname, { all: true, verbatim: true })
}

function refusal(reason: string): RenderError {
  return new RenderError("render:url_denied", reason)
}

/**
 * Check one URL: scheme, credentials, port, name shape, and the addresses it
 * resolves to. Returns the address to pin the name to.
 */
async function checkHop(
  url: URL,
  opts: { allowPrivate: boolean; lookup: LookupFn },
): Promise<{ host: string; pin: string } | { host: string; pin?: undefined }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw refusal(`only http and https are rendered, got "${url.protocol}"`)
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw refusal("a URL with credentials in it is refused")
  }
  const port = url.port.length > 0 ? Number(url.port) : url.protocol === "https:" ? 443 : 80
  if (DENIED_PORTS.has(port)) throw refusal(`port ${port} is refused`)

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (host.length === 0) throw refusal("the URL names no host")
  if (!opts.allowPrivate) {
    if (host === "localhost" || host.endsWith(".localhost")) throw refusal(`"${host}" is a local name`)
    if (host.endsWith(".local") || host.endsWith(".internal")) {
      throw refusal(`"${host}" is a local name`)
    }
  }
  if (IS_IP_LITERAL.test(host)) {
    if (!opts.allowPrivate && isPrivateAddress(host)) {
      throw refusal(`"${host}" is a private or local address`)
    }
    return { host }
  }
  let addresses: readonly LookupAddress[]
  try {
    addresses = await opts.lookup(host)
  } catch (err) {
    throw refusal(`"${host}" does not resolve: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (addresses.length === 0) throw refusal(`"${host}" does not resolve`)
  if (!opts.allowPrivate) {
    const blocked = addresses.find(a => isPrivateAddress(a.address))
    if (blocked) throw refusal(`"${host}" resolves to ${blocked.address}, a private or local address`)
  }
  const pin = addresses.find(a => a.family === 4) ?? addresses[0]
  return pin === undefined ? { host } : { host, pin: pin.address }
}

/**
 * The URL `page_render` will load, after every refusal: scheme, credentials,
 * port, name, the address every hop resolves to, and the redirect chain.
 * Throws {@link RenderError} with `render:url_denied`.
 */
export async function resolveRenderUrl(opts: ResolveRenderUrlOptions): Promise<ResolvedRenderUrl> {
  const lookup = opts.lookup ?? defaultLookup
  const doFetch = opts.fetch ?? defaultFetch
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS
  let current: URL
  try {
    current = new URL(opts.raw)
  } catch {
    throw refusal(`"${opts.raw}" is not a valid URL`)
  }
  const hostPins: Record<string, string> = {}
  const visited = new Set<string>()
  let redirects = 0
  for (;;) {
    const checked = await checkHop(current, { allowPrivate: opts.allowPrivate, lookup })
    if (checked.pin !== undefined) hostPins[checked.host] = checked.pin
    const key = current.toString()
    if (visited.has(key)) throw refusal(`the redirect chain loops back to ${key}`)
    visited.add(key)
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await doFetch(key, {
        redirect: "manual",
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    } catch (err) {
      if (opts.signal?.aborted) throw new RenderError("render:timeout", "the page did not answer before the timeout")
      throw refusal(`"${current.origin}" did not answer: ${err instanceof Error ? err.message : String(err)}`)
    }
    // The body is not read: only the status and the Location matter here, and the
    // browser fetches the page itself.
    await response.body?.cancel().catch(() => undefined)
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null
    if (location === null) return { url: key, hostPins }
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw refusal(`the page redirects to an unreadable location (${location})`)
    }
    redirects += 1
    if (redirects > maxRedirects) throw refusal(`the page redirects more than ${maxRedirects} times`)
    current = next
  }
}
