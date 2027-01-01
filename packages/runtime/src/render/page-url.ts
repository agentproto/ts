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
 * The walk connects to the address it cleared, never to a second resolution:
 * the request carries the name in `Host` (and in `servername` for https) but
 * goes to the checked address, so a name that answers publicly to the check and
 * locally to the request (DNS rebinding) reaches nothing it was not cleared for.
 *
 * Limits, in the same order as the file limits:
 *  - a redirect Chrome follows that the daemon did not see cannot be filtered,
 *    because no Chrome flag expresses "no redirect to a private address";
 *  - the loads the page makes on its own are checked one by one, before each is
 *    fetched, but the PIN only covers the document: a subresource host is
 *    resolved again by Chrome when it connects, so a name whose answer changes
 *    between the check and that load can still land on a private address. The
 *    check is what makes the common case honest (a page pointing at
 *    127.0.0.1 or at `router.internal` is refused, and `blocked` counts it); a
 *    connection-time guarantee there would need every load to go through the
 *    daemon, which the engine does not do.
 *  - a session the daemon confines without a network is not protected by this
 *    filter at all — it is refused every URL (`strict`, or `network: "deny"`),
 *    and the rule, not the filter, is the guarantee there.
 */
import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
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

type FetchInit = {
  redirect: "manual"
  signal?: AbortSignal
  /** The address the policy cleared for this host: connect there, not to a fresh lookup. */
  address?: string
}

type FetchLike = (url: string, init: FetchInit) => Promise<{
  status: number
  headers: { get(name: string): string | null }
  body?: { cancel(): Promise<void> } | null
}>

/**
 * One request, connected to `address` while asking for the URL as the page named
 * it: the name stays in `Host`, and in `servername` for https, so a virtual host
 * and a certificate behave as they would for a real visitor. The address is the
 * one {@link checkHop} cleared, so a name that re-resolves between the check and
 * this request (DNS rebinding) cannot send the daemon somewhere else.
 */
function connectToAddress(
  raw: string,
  address: string,
  signal: AbortSignal | undefined,
): ReturnType<FetchLike> {
  const url = new URL(raw)
  const https = url.protocol === "https:"
  const send = https ? httpsRequest : httpRequest
  const port = url.port.length > 0 ? Number(url.port) : https ? 443 : 80
  return new Promise((resolve, reject) => {
    const request = send(
      {
        host: address,
        port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { host: url.host, accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        ...(https ? { servername: url.hostname } : {}),
        ...(signal === undefined ? {} : { signal }),
      },
      response => {
        resolve({
          status: response.statusCode ?? 0,
          headers: {
            get: (name: string) => {
              const value = response.headers[name.toLowerCase()]
              return Array.isArray(value) ? value.join(", ") : value ?? null
            },
          },
          // Only the status and the Location matter: the browser fetches the page.
          body: {
            cancel: async () => {
              response.destroy()
            },
          },
        })
      },
    )
    request.on("error", reject)
    request.end()
  })
}

/** The daemon's own fetch, narrowed to what a redirect walk reads. */
const defaultFetch: FetchLike = async (url, init) => {
  if (init.address !== undefined) return connectToAddress(url, init.address, init.signal)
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

/** The four octets of a dotted-quad, or null when the text is not one. */
function ipv4Bytes(text: string): [number, number, number, number] | null {
  const parts = text.split(".")
  if (parts.length !== 4) return null
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return null
  return octets as [number, number, number, number]
}

/**
 * A dotted-quad that is not a public unicast address: this network (0/8),
 * private (10/8, 172.16/12, 192.168/16), shared address space (100.64/10),
 * loopback (127/8), link-local (169.254/16), and the ranges nothing ever serves
 * a page from — multicast (224/4) and reserved/broadcast (240/4).
 */
function ipv4IsPrivate([a, b]: [number, number, number, number]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

/**
 * The 16 bytes of an IPv6 literal, or null. Accepts what a URL carries
 * (`[::ffff:7f00:1]`), what a resolver answers (`::ffff:127.0.0.1`), and the
 * compressed, expanded or dotted-tail spellings of either.
 */
function ipv6Bytes(text: string): Uint8Array | null {
  let body = text
  if (body.startsWith("[") && body.endsWith("]")) body = body.slice(1, -1)
  if (body.length === 0 || body.includes("%")) return null

  // A dotted-quad tail is two hextets: fold it in so one parser reads both forms.
  const lastColon = body.lastIndexOf(":")
  const tail = body.slice(lastColon + 1)
  if (tail.includes(".")) {
    const quad = ipv4Bytes(tail)
    if (!quad) return null
    body = `${body.slice(0, lastColon + 1)}${((quad[0] << 8) | quad[1]).toString(16)}:${((quad[2] << 8) | quad[3]).toString(16)}`
  }

  const halves = body.split("::")
  if (halves.length > 2) return null
  const hextets = (part: string | undefined): number[] | null => {
    if (part === undefined || part.length === 0) return []
    const out: number[] = []
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null
      out.push(Number.parseInt(group, 16))
    }
    return out
  }
  const head = hextets(halves[0])
  const rest = halves.length === 2 ? hextets(halves[1]) : null
  if (head === null || rest === null && halves.length === 2) return null
  let groups: number[]
  if (rest === null) {
    if (head.length !== 8) return null
    groups = head
  } else {
    const zeros = 8 - head.length - rest.length
    if (zeros < 0) return null
    groups = [...head, ...new Array<number>(zeros).fill(0), ...rest]
  }
  const bytes = new Uint8Array(16)
  groups.forEach((group, index) => {
    bytes[index * 2] = group >> 8
    bytes[index * 2 + 1] = group & 0xff
  })
  return bytes
}

/** An IPv6 address that is not a public unicast address, judged from its bytes. */
function ipv6IsPrivate(bytes: Uint8Array): boolean {
  const embeddedV4 = (offset: number): boolean =>
    ipv4IsPrivate([bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!])
  const zeros = (from: number, to: number): boolean => bytes.subarray(from, to).every(byte => byte === 0)

  // `::` (unspecified) and `::1` (loopback).
  if (zeros(0, 15) && bytes[15]! <= 1) return true
  // `::ffff:a.b.c.d`, writable in hex (`::ffff:7f00:1`) — what `new URL()` produces.
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return embeddedV4(12)
  // `::a.b.c.d`, the deprecated IPv4-compatible form (`::7f00:1`).
  if (zeros(0, 12)) return embeddedV4(12)
  // NAT64 `64:ff9b::/96`, which wraps an IPv4 address the same way.
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeros(4, 12)) {
    return embeddedV4(12)
  }
  // 6to4 `2002::/16`, with the IPv4 address in the next four bytes.
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return embeddedV4(2)
  // `fc00::/7` unique local.
  if ((bytes[0]! & 0xfe) === 0xfc) return true
  // `fe80::/10` link-local, and the deprecated `fec0::/10` site-local.
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return true
  // `ff00::/8` multicast: no page is served from it, as with IPv4 224/4.
  if (bytes[0] === 0xff) return true
  return false
}

/**
 * Whether an address is one a page is never rendered from: loopback, link-local,
 * private, shared, multicast or reserved — in IPv4, IPv6, and in every form that
 * WRAPS one of them (IPv4-mapped, IPv4-compatible, NAT64, 6to4), which is what a
 * URL and a resolver actually hand over (`new URL("http://[::ffff:127.0.0.1]/")`
 * carries `::ffff:7f00:1`). Judged from the bytes, never from the spelling.
 *
 * Text that is not an address at all counts as refused: a filter that cannot
 * place an address must not pass it.
 */
export function isPrivateAddress(address: string): boolean {
  const plain = address.trim()
  const quad = ipv4Bytes(plain)
  if (quad) return ipv4IsPrivate(quad)
  const bytes = ipv6Bytes(plain)
  if (bytes === null) return true
  return ipv6IsPrivate(bytes)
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
        ...(checked.pin === undefined ? {} : { address: checked.pin }),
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
