/**
 * A GET that only connects to public addresses, for a caller that must not reach this machine or its network. Every hop is
 * resolved and checked before it is connected to, redirects included, and the connection uses the checked address itself, so a
 * name cannot answer differently the second time.
 */

import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"
import { networkInterfaces } from "node:os"
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"
import { isPubliclyRoutable } from "../webhook-egress/ssrf-fetch.js"

const MAX_REDIRECTS = 10
const MAX_BODY_BYTES = 10 * 1024 * 1024
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

export interface PublicFetchResult { status: number; url: string; body: string }

/** What a request may carry beyond a plain page read. */
export interface PublicRequestInit {
  method?: "GET" | "POST"
  headers?: Record<string, string>
  body?: string
  /** Fail instead of reading more than this many bytes (default 10 MiB). */
  maxBytes?: number
  /** Stop reading, and answer with what came, once this accepts the text read so far (an event stream that never ends). Only for an unencoded body. */
  settled?: (text: string) => boolean
}

export interface PublicRequestResult extends PublicFetchResult { headers: Record<string, string | string[] | undefined> }

export interface PublicFetchDeps {
  /** Every address of a name. Tests replace it. */
  resolve?: (host: string) => Promise<readonly string[]>
  /** Whether an address may be connected to. Tests replace it to reach a local server; nothing else does. */
  admits?: (address: string) => boolean
}

/** An address on the internet that is not one of this machine's own. An IPv6 address must be plain global unicast: the ranges that carry an IPv4 address inside are refused. */
export function isPublicAddress(address: string): boolean {
  if (!isPubliclyRoutable(address)) return false
  if (isIP(address) === 6) {
    const head = parseInt(address.split(":")[0] || "0", 16)
    const second = parseInt(address.split(":")[1] || "0", 16)
    if ((head & 0xe000) !== 0x2000 || head === 0x2002 || (head === 0x2001 && second === 0)) return false
  }
  return !Object.values(networkInterfaces()).some(list => list?.some(i => i.address === address))
}

const resolveAll = async (host: string): Promise<readonly string[]> => (await dnsLookup(host, { all: true, verbatim: false })).map(a => a.address)

/** A name lookup cannot be cancelled: stop waiting for it instead. */
function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(new Error("This operation was aborted"))
    if (signal.aborted) return stop()
    signal.addEventListener("abort", stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}

/** The address to connect to, after checking all those the host has. */
async function addressOf(url: URL, signal: AbortSignal, deps: PublicFetchDeps): Promise<string> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`only http and https addresses can be read here, not ${url.protocol}`)
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const found = isIP(host) !== 0 ? [host] : await untilAborted(signal, (deps.resolve ?? resolveAll)(host))
  const admits = deps.admits ?? isPublicAddress
  if (found.length === 0) throw new Error(`no address found for ${url.hostname}`)
  if (!found.every(a => admits(a))) throw new Error(`${url.hostname} is not a public address: a session of an app can only read public pages`)
  return found[0]!
}

function decode(body: Buffer, encoding: string | undefined): string {
  const options = { maxOutputLength: MAX_BODY_BYTES }
  switch (encoding?.trim().toLowerCase()) {
    case "gzip": case "x-gzip": return gunzipSync(body, options).toString("utf8")
    case "deflate": return inflateSync(body, options).toString("utf8")
    case "br": return brotliDecompressSync(body, options).toString("utf8")
    default: return body.toString("utf8")
  }
}

interface Hop { status: number; location: string | undefined; body: string; headers: PublicRequestResult["headers"] }

function send(url: URL, address: string, signal: AbortSignal, init: PublicRequestInit): Promise<Hop> {
  const limit = init.maxBytes ?? MAX_BODY_BYTES
  return new Promise((resolve, reject) => {
    const secure = url.protocol === "https:"
    const name = url.hostname.replace(/^\[|\]$/g, "")
    const req = (secure ? httpsRequest : httpRequest)({
      host: address,
      port: url.port !== "" ? Number(url.port) : secure ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      // The checked address is what is connected to; the name stays in the Host header and in the certificate check.
      method: init.method ?? "GET",
      headers: {
        host: url.host, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-encoding": "gzip, deflate, br", "user-agent": "node",
        ...init.headers,
        ...(init.body !== undefined ? { "content-length": String(Buffer.byteLength(init.body)) } : {}),
      },
      ...(secure && isIP(name) === 0 ? { servername: name } : {}),
      agent: false,
      signal,
    }, res => {
      const status = res.statusCode ?? 0
      const location = REDIRECTS.has(status) ? res.headers.location : undefined
      if (location !== undefined) { res.resume(); req.destroy(); resolve({ status, location, body: "", headers: res.headers }); return }
      const chunks: Buffer[] = []
      let size = 0
      let done = false
      const encoded = /^(?:gzip|x-gzip|deflate|br)$/i.test(res.headers["content-encoding"]?.trim() ?? "")
      res.on("data", (c: Buffer) => {
        if (done) return
        size += c.length
        if (size > limit) { done = true; req.destroy(); reject(new Error("the page is too large")); return }
        chunks.push(c)
        if (init.settled && !encoded) {
          const text = Buffer.concat(chunks).toString("utf8")
          if (init.settled(text)) { done = true; req.destroy(); resolve({ status, location: undefined, body: text, headers: res.headers }) }
        }
      })
      res.on("error", err => { if (!done) reject(err) })
      res.on("end", () => {
        if (done) return
        try { resolve({ status, location: undefined, body: decode(Buffer.concat(chunks), res.headers["content-encoding"]), headers: res.headers }) } catch (err) { reject(err as Error) }
      })
    })
    req.on("error", err => reject(err))
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

/**
 * A request that only connects to public addresses, redirects included. A 307 or 308 keeps the method and body; any other redirect becomes a
 * bodiless GET, as a browser does. Nothing is sent to a hop that was not checked first.
 */
export async function requestPublic(target: string, signal: AbortSignal, init: PublicRequestInit = {}, deps: PublicFetchDeps = {}): Promise<PublicRequestResult> {
  let url = new URL(target)
  let current = init
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await send(url, await addressOf(url, signal, deps), signal, current)
    if (res.location === undefined) return { status: res.status, url: url.href, body: res.body, headers: res.headers }
    const next = new URL(res.location, url)
    if (next.origin !== url.origin) {
      const { headers: _headers, ...rest } = current
      current = rest
    }
    if (res.status !== 307 && res.status !== 308) {
      const { body: _body, method: _method, ...rest } = current
      current = { ...rest, method: "GET", headers: Object.fromEntries(Object.entries(rest.headers ?? {}).filter(([k]) => !/^content-/i.test(k))) }
    }
    url = next
  }
  throw new Error("too many redirects")
}

export async function fetchPublicPage(target: string, signal: AbortSignal, deps: PublicFetchDeps = {}): Promise<PublicFetchResult> {
  const { status, url, body } = await requestPublic(target, signal, {}, deps)
  return { status, url, body }
}
