/**
 * Host-side relay that lets a sandbox session (E2B or another remote box) use vault
 * secrets blind, without any real value or broker address reaching the box.
 *
 * The box gets `HTTPS_PROXY` pointing at this relay, a per-session CA file and fake
 * tokens only. The relay authenticates the box with a short-lived token bound to ONE
 * box session (HTTP proxy basic auth: user = session id, password = token; only the
 * SHA-256 of the token is kept here), then tunnels `CONNECT` to the loopback Consigne
 * proxy of a broker session scoped at spawn. TLS interception, header injection and
 * host policy stay in that proxy; this module only authenticates and pipes bytes.
 *
 * Never logged: tokens, proxy credentials, tunnelled bytes, real values.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { connect as netConnect, type Socket } from "node:net"
import type { Duplex } from "node:stream"

/** Turns the relay on (off by default). Needs the agent lane as well. */
export const SANDBOX_RELAY_FLAG_ENV = "AGENTPROTO_SECRETS_SANDBOX_RELAY"
/** Where the relay listens on the host (`host:port`, default `127.0.0.1:0`). Keep it on loopback and publish it through a TCP-capable tunnel. */
export const SANDBOX_RELAY_LISTEN_ENV = "AGENTPROTO_SECRETS_SANDBOX_RELAY_LISTEN"
/** The proxy URL the BOX uses to reach the relay (`https://host:port`, or loopback `http`). Required. */
export const SANDBOX_RELAY_URL_ENV = "AGENTPROTO_SECRETS_SANDBOX_RELAY_URL"

/** Relay token lifetime: a backstop if the daemon dies before it revokes. */
export const SANDBOX_RELAY_TTL_MS = 8 * 3600 * 1000
const MAX_TUNNELS_PER_TOKEN = 64
const UPSTREAM_HEAD_LIMIT = 8192
const UPSTREAM_HEAD_TIMEOUT_MS = 15_000

const truthy = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test(v?.trim() ?? "")

/** Whether the environment asks for the sandbox relay. */
export function sandboxRelayEnabled(env: NodeJS.ProcessEnv): boolean {
  return truthy(env[SANDBOX_RELAY_FLAG_ENV])
}

/** A relay URL carries the box token, so it must be `https` or a loopback `http`. */
export function isSecureProxyUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol === "https:") return true
  if (url.protocol !== "http:") return false
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host === "127.0.0.1" || host === "::1"
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex")

interface Upstream {
  host: string
  port: number
  /** Ready-made `Proxy-Authorization` header value for the broker proxy, if it asked for credentials. */
  auth?: string
}

interface TokenEntry {
  boxSessionId: string
  upstream: Upstream
  expiresAt: number
  tunnels: Set<Socket>
  /** Client-side sockets only (one per tunnel), for the per-token cap. */
  clients: Set<Socket>
}

/** Parse the broker proxy URL; refused unless it is a loopback address. */
export function parseLoopbackProxy(raw: string): Upstream | undefined {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (url.protocol !== "http:" || !(host === "127.0.0.1" || host === "localhost" || host === "::1")) return undefined
  const port = Number(url.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined
  const auth =
    url.username || url.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`
      : undefined
  return { host, port, ...(auth ? { auth } : {}) }
}

/** Token registry + tunnelling. One instance per daemon; tests build their own. */
export class SandboxRelay {
  private readonly entries = new Map<string, TokenEntry>()
  private server: Server | undefined
  private now: () => number

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now
  }

  /** Mint a token bound to `boxSessionId`. The raw token is returned once. */
  register(boxSessionId: string, upstreamProxyUrl: string, ttlMs: number = SANDBOX_RELAY_TTL_MS): { token: string } | undefined {
    const upstream = parseLoopbackProxy(upstreamProxyUrl)
    if (!upstream) return undefined
    const token = randomBytes(24).toString("base64url")
    this.entries.set(hashToken(token), {
      boxSessionId,
      upstream,
      expiresAt: this.now() + ttlMs,
      tunnels: new Set(),
      clients: new Set(),
    })
    return { token }
  }

  /** Revoke every token of a box session and cut its open tunnels. Idempotent. */
  revokeSession(boxSessionId: string): void {
    for (const [hash, entry] of this.entries) {
      if (entry.boxSessionId !== boxSessionId) continue
      this.entries.delete(hash)
      for (const s of entry.tunnels) s.destroy()
      entry.tunnels.clear()
    }
  }

  /** Number of live tokens (tests, diagnostics). */
  size(): number {
    return this.entries.size
  }

  /** Authenticate a `Proxy-Authorization` header: token valid, unexpired and bound to the session named in it. */
  authenticate(header: string | undefined): TokenEntry | undefined {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(header ?? "")
    if (!m) return undefined
    const decoded = Buffer.from(m[1]!, "base64").toString("utf8")
    const sep = decoded.indexOf(":")
    if (sep <= 0) return undefined
    const user = decoded.slice(0, sep)
    const token = decoded.slice(sep + 1)
    const entry = this.entries.get(hashToken(token))
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(hashToken(token))
      for (const s of entry.tunnels) s.destroy()
      return undefined
    }
    const a = Buffer.from(user)
    const b = Buffer.from(entry.boxSessionId)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined
    return entry
  }

  /** `CONNECT host:port` from the box: authenticate, then tunnel to the broker proxy. */
  handleConnect(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const client = socket as Socket
    let refused = false
    const refuse = (status: number, reason: string): void => {
      refused = true
      client.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    const entry = this.authenticate(req.headers["proxy-authorization"] as string | undefined)
    if (!entry) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="relay"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      )
      return
    }
    const target = req.url ?? ""
    if (!/^[A-Za-z0-9.\-_[\]:]{1,255}:\d{1,5}$/.test(target)) {
      refuse(400, "Bad Request")
      return
    }
    if (entry.clients.size >= MAX_TUNNELS_PER_TOKEN) {
      refuse(429, "Too Many Requests")
      return
    }
    const upstream = netConnect({ host: entry.upstream.host, port: entry.upstream.port })
    entry.tunnels.add(client)
    entry.clients.add(client)
    entry.tunnels.add(upstream)
    const done = (): void => {
      entry.tunnels.delete(client)
      entry.clients.delete(client)
      entry.tunnels.delete(upstream)
      // A refusal is flushed by `end()`, which closes the socket itself once written.
      if (!refused) client.destroy()
      upstream.destroy()
    }
    client.on("error", done)
    client.on("close", done)
    upstream.on("error", () => {
      if (!client.writableEnded && !client.destroyed) refuse(502, "Bad Gateway")
      done()
    })
    upstream.on("close", done)
    upstream.setTimeout(UPSTREAM_HEAD_TIMEOUT_MS, () => {
      refuse(504, "Gateway Timeout")
      done()
    })
    upstream.on("connect", () => {
      upstream.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
          (entry.upstream.auth ? `Proxy-Authorization: ${entry.upstream.auth}\r\n` : "") +
          "\r\n",
      )
    })
    let buf = Buffer.alloc(0)
    const onHead = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf("\r\n\r\n")
      if (end < 0) {
        if (buf.length > UPSTREAM_HEAD_LIMIT) {
          refuse(502, "Bad Gateway")
          done()
        }
        return
      }
      upstream.off("data", onHead)
      upstream.setTimeout(0)
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.subarray(0, end).toString("latin1"))?.[1]
      if (status !== "200") {
        // The broker's refusal (host not allowed, session closed) is relayed as a status only.
        refuse(status === "403" || status === "407" ? 403 : 502, status === "403" || status === "407" ? "Forbidden" : "Bad Gateway")
        done()
        return
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      const rest = buf.subarray(end + 4)
      if (rest.length > 0) client.write(rest)
      if (head.length > 0) upstream.write(head)
      client.pipe(upstream)
      upstream.pipe(client)
    }
    upstream.on("data", onHead)
  }

  /** Start the relay listener. Plain requests (non-CONNECT) are refused: only HTTPS tunnels are relayed. */
  async listen(host: string, port: number): Promise<{ port: number; close(): Promise<void> }> {
    if (this.server) throw new Error("sandbox relay already listening")
    const server = createServer((_req, res) => {
      res.writeHead(405, { "content-type": "text/plain", "cache-control": "no-store" })
      res.end("CONNECT only")
    })
    server.on("connect", (req, socket, head) => this.handleConnect(req, socket, head))
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, host, () => resolve())
    })
    this.server = server
    const addr = server.address()
    return {
      port: typeof addr === "object" && addr ? addr.port : port,
      close: async () => {
        this.server = undefined
        for (const e of this.entries.values()) for (const s of e.tunnels) s.destroy()
        this.entries.clear()
        server.closeAllConnections()
        await new Promise<void>(r => server.close(() => r()))
      },
    }
  }
}
