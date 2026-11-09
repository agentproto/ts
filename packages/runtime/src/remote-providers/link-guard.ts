/**
 * Link guard — the access gate `TunnelRegistry` installs in front of a
 * target port BEFORE handing it to a tunnel provider (quick/named/ngrok/…).
 *
 * Context: `tunnel_create`'s own doc used to say "this does NOT gate auth —
 * pure passthrough". That was fine when the provider was always
 * `cloudflare-quick` and the URL was a throwaway *.trycloudflare.com link
 * nobody could guess — but it means literally anyone who finds the link (a
 * forwarded message, a leaked screenshot, a crawler that stumbled onto
 * *.trycloudflare.com) gets full access, forever, with no way to revoke it.
 *
 * This module is that gate. It is a tiny reverse proxy that:
 *   - listens on 127.0.0.1 on an ephemeral port and forwards to the real
 *     target ({@link ProviderStartOptions.target} equivalent);
 *   - requires a signed token, either `?t=<token>` on the URL or a cookie
 *     set on the first authenticated hit (so the token never lingers in
 *     browser history / the Referer header after that);
 *   - enforces a TTL — a request after `expiresAt` is rejected even with a
 *     once-valid token;
 *   - can be revoked instantly ({@link LinkGuard.revoke}): every token and
 *     cookie issued so far stops verifying immediately, independent of the
 *     TTL; or one link at a time ({@link LinkGuard.revokeLink}): the
 *     operator can mint several named links with their own expiry
 *     ({@link LinkGuard.createLink}) and cut one without touching the rest;
 *   - stamps every response (including its own 403s) with
 *     `X-Robots-Tag: noindex`, and blocks a dev server's own dangerous
 *     surface (`/@fs/…`, any `*.map` source map) even for an authenticated
 *     viewer — those exist to let compilers log, no tunnel was ever meant to
 *     carry them to a stranger.
 *
 * `TunnelRegistry.create` wires this in front of EVERY provider by default
 * (`access: "public"` is the explicit, logged opt-out — see
 * `tunnel-tools.ts`). The tunnel provider itself (cloudflared, ngrok, …)
 * just forwards to `127.0.0.1:<guard port>` instead of the real target; it
 * never sees the difference.
 *
 * Not covered (documented limitation, not a bug): WebSocket upgrades are not
 * proxied, so a dev server's HMR socket will not work through the guard.
 * Serve a built `dist/` (or `vite preview`) rather than a live dev server —
 * `quick.ts`'s own doc recommends the same thing for an unrelated reason
 * (ingress shadowing).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { PUBLIC_BASE_HEADER, resolvePublicBase, signPublicBase } from "../public-origins.js"

export interface LinkGuardOptions {
  /** The real target this guard forwards authenticated requests to. */
  target: { host: string; port: number }
  /** How long an issued token/cookie stays valid. Default 24h. */
  ttlMs?: number
  onLog?: (line: string) => void
}

export interface LinkGuardHandle {
  /** The guard's own listen port (127.0.0.1). */
  port: number
  /** The current bearer token — append as `?t=<token>` to the public URL. */
  token: string
  /** ISO timestamp the current token stops verifying at. */
  expiresAt: string
}

/** Public view of one guard link. Never carries the token: it is returned
 *  once, by {@link LinkGuard.createLink}, and only its hash is kept. */
export interface GuardLinkInfo {
  /** Stable identifier, safe to display and to pass to `revokeLink`. */
  id: string
  /** Operator-chosen name. Unset for the tunnel's own default link. */
  label?: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  status: "active" | "expired" | "revoked"
}

export interface CreateGuardLinkOptions {
  /** Unique among the links that are still active. */
  label?: string
  /** Lifetime of this link, clamped to [1min, 30d]. Default: the guard's ttl. */
  ttlMs?: number
}

export interface LinkGuard {
  start(): Promise<LinkGuardHandle>
  stop(): Promise<void>
  /**
   * Revoke EVERY link issued so far (the default one and every named one,
   * however many copies are floating around) and mint a fresh default
   * token on a fresh TTL window. Previously issued links and cookies stop
   * verifying on the very next request. Call this from `tunnel_revoke`, or
   * on `tunnel_stop` before tearing the guard down.
   */
  revoke(): LinkGuardHandle
  /**
   * Mint one more link for this tunnel. The returned `token` is the only
   * time it is ever visible; append it as `?t=<token>`. The token is
   * opaque and random: it carries no identity, no claims and no scope, so
   * whoever holds it gets exactly what the tunnel's target serves, nothing
   * tied to the session that asked for it.
   */
  createLink(options?: CreateGuardLinkOptions): GuardLinkInfo & { token: string }
  /** Every link still tracked (active, expired, revoked), oldest first. */
  listLinks(): GuardLinkInfo[]
  /**
   * Revoke one link by id or label without touching the others. Idempotent
   * on an already revoked link; throws when nothing matches.
   */
  revokeLink(idOrLabel: string): GuardLinkInfo
}

/** Bound on tracked links per guard (links are in memory only). Expired and
 *  revoked ones are pruned first when the bound is hit. */
export const MAX_GUARD_LINKS = 100
const MAX_LABEL_LENGTH = 64

export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const MIN_TTL_MS = 60_000
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000

const TTL_UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}
const TTL_PATTERN = /^(\d+)(ms|s|m|h|d)?$/

/** Parse a `ttl` flag ("24h", "7d", "90m", bare = ms) into milliseconds,
 *  clamped to [1min, 30d]. An absent or unparsable value falls back to the
 *  24h default rather than throwing — a malformed ttl is far more likely a
 *  caller typo than intent, and refusing to create the tunnel over it would
 *  be a worse failure mode than a sane default. */
export function parseTtlMs(input?: string): number {
  if (!input) return DEFAULT_TTL_MS
  const match = TTL_PATTERN.exec(input.trim())
  if (!match) return DEFAULT_TTL_MS
  const n = Number(match[1])
  const unit = match[2] ?? "ms"
  const ms = n * (TTL_UNIT_MS[unit] ?? 1)
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms))
}

/** `__Host-` prefix: the browser itself refuses this cookie unless it is
 *  `Secure`, has `Path=/`, and carries no `Domain` attribute — exactly the
 *  three properties below, so a misconfiguration can never silently leak
 *  the cookie to a parent/sibling domain. */
export const COOKIE_NAME = "__Host-ap_tunnel"
const TOKEN_QUERY_PARAM = "t"

/** Dev-server paths that leak the filesystem or source, blocked even for an
 *  authenticated viewer: Vite's raw-filesystem passthrough, and any source
 *  map (`.js.map`, `.css.map`, …, with or without a trailing query string). */
const SENSITIVE_PATH_RE = /^\/@fs\/|\.map(?:$|\?)/i

function splitUrl(raw: string): { path: string; search: string } {
  const qIdx = raw.indexOf("?")
  return qIdx === -1
    ? { path: raw, search: "" }
    : { path: raw.slice(0, qIdx), search: raw.slice(qIdx + 1) }
}

/**
 * Decode percent-encoding (repeatedly, so a doubly-encoded `%2540fs` is
 * also caught) and collapse repeated slashes, so the sensitive-path block
 * below can't be bypassed via `/%40fs/etc/passwd`, `//@fs/…`, or
 * `/app.js%2Emap`. Malformed encoding is left as-is rather than thrown —
 * {@link SENSITIVE_PATH_RE} is still checked against the ORIGINAL raw path
 * too, so a decode failure never widens what gets through, only what gets
 * normalized.
 */
function normalizeForSensitiveCheck(path: string): string {
  let out = path
  for (let i = 0; i < 3; i++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(out)
    } catch {
      break
    }
    if (decoded === out) break
    out = decoded
  }
  return out.replace(/\/{2,}/g, "/")
}

function isSensitivePath(path: string): boolean {
  return (
    SENSITIVE_PATH_RE.test(path) ||
    SENSITIVE_PATH_RE.test(normalizeForSensitiveCheck(path))
  )
}

function readCookieToken(req: IncomingMessage): string | undefined {
  const header = req.headers.cookie
  if (!header) return undefined
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim()
  }
  return undefined
}

interface LinkRecord {
  id: string
  label?: string
  /** sha256 of the secret half of the token; the token itself is never kept. */
  hash: Buffer
  createdAtMs: number
  expiresAtMs: number
  revokedAtMs?: number
}

const TOKEN_SEPARATOR = "."

function hashSecret(secret: string): Buffer {
  return createHash("sha256").update(secret).digest()
}

function clampTtlMs(ms: number): number {
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms))
}

export function createLinkGuard(opts: LinkGuardOptions): LinkGuard {
  const log = opts.onLog ?? ((): void => {})
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS

  const links = new Map<string, LinkRecord>()
  const decoyHash = hashSecret(randomBytes(32).toString("base64url"))
  let server: Server | null = null

  /** Insert a record and return it with its one-time token. Token = `<id>.<secret>`,
   *  the secret being 256 random bits. */
  function issue(label: string | undefined, lifetimeMs: number): { record: LinkRecord; token: string } {
    const now = Date.now()
    let id = randomBytes(6).toString("base64url")
    while (links.has(id)) id = randomBytes(6).toString("base64url")
    const secret = randomBytes(32).toString("base64url")
    const record: LinkRecord = {
      id,
      ...(label !== undefined ? { label } : {}),
      hash: hashSecret(secret),
      createdAtMs: now,
      expiresAtMs: now + lifetimeMs,
    }
    links.set(id, record)
    return { record, token: `${id}${TOKEN_SEPARATOR}${secret}` }
  }

  function statusOf(r: LinkRecord, now: number): GuardLinkInfo["status"] {
    if (r.revokedAtMs !== undefined) return "revoked"
    return now >= r.expiresAtMs ? "expired" : "active"
  }

  function infoOf(r: LinkRecord): GuardLinkInfo {
    return {
      id: r.id,
      ...(r.label !== undefined ? { label: r.label } : {}),
      createdAt: new Date(r.createdAtMs).toISOString(),
      expiresAt: new Date(r.expiresAtMs).toISOString(),
      ...(r.revokedAtMs !== undefined ? { revokedAt: new Date(r.revokedAtMs).toISOString() } : {}),
      status: statusOf(r, Date.now()),
    }
  }

  let defaultLink = issue(undefined, ttlMs)

  function currentPort(): number {
    const addr = server?.address()
    return typeof addr === "object" && addr !== null ? addr.port : 0
  }

  function handle(): LinkGuardHandle {
    return {
      port: currentPort(),
      token: defaultLink.token,
      expiresAt: new Date(defaultLink.record.expiresAtMs).toISOString(),
    }
  }

  /** Always hashes and compares, even for an unknown id, so a miss costs
   *  the same as a wrong secret. */
  function verify(candidate: string | undefined): boolean {
    if (!candidate) return false
    const sep = candidate.indexOf(TOKEN_SEPARATOR)
    const id = sep === -1 ? "" : candidate.slice(0, sep)
    const secret = sep === -1 ? candidate : candidate.slice(sep + 1)
    const record = links.get(id)
    const matches = timingSafeEqual(hashSecret(secret), record?.hash ?? decoyHash)
    if (!record || !matches) return false
    return statusOf(record, Date.now()) === "active"
  }

  function proxy(req: IncomingMessage, res: ServerResponse, pathAndSearch: string): void {
    const headers: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[key] = value
    }
    delete headers.cookie // never forward the guard's own cookie upstream
    if (req.headers.host && headers["x-forwarded-host"] === undefined) {
      headers["x-forwarded-host"] = req.headers.host
    }
    // The gateway behind the guard sees Host = the target, so tell it where the
    // client really went: x-forwarded-proto (kept if an upstream edge set it) and
    // a daemon-signed public base. A client-sent copy of the signed header is
    // dropped first; it must only ever come from here. A loopback Host (a local
    // visit, not a tunnel) gets neither.
    delete headers[PUBLIC_BASE_HEADER]
    const reached = resolvePublicBase(headers, "")
    if (reached.source !== "loopback") {
      if (headers["x-forwarded-proto"] === undefined) {
        headers["x-forwarded-proto"] = reached.origin.startsWith("https:") ? "https" : "http"
      }
      headers[PUBLIC_BASE_HEADER] = signPublicBase(reached.baseUrl)
    }
    headers.host = `${opts.target.host}:${opts.target.port}`

    const proxyReq = request(
      {
        hostname: opts.target.host,
        port: opts.target.port,
        path: pathAndSearch,
        method: req.method,
        headers,
      },
      proxyRes => {
        res.writeHead(proxyRes.statusCode ?? 502, {
          ...proxyRes.headers,
          "x-robots-tag": "noindex",
        })
        proxyRes.pipe(res)
      },
    )
    proxyReq.on("error", err => {
      log(`[link-guard] upstream error: ${err instanceof Error ? err.message : String(err)}`)
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain", "x-robots-tag": "noindex" })
        res.end("bad gateway")
      }
    })
    // A client that disconnects mid-request (closed tab, dead tunnel hop)
    // must not leave the upstream request running indefinitely.
    res.on("close", () => proxyReq.destroy())
    req.pipe(proxyReq)
  }

  function onRequest(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url ?? "/"
    const { path, search } = splitUrl(rawUrl)

    if (isSensitivePath(path)) {
      res.writeHead(403, { "content-type": "text/plain", "x-robots-tag": "noindex" })
      res.end("blocked: sensitive dev-server path")
      return
    }

    const query = new URLSearchParams(search)
    const queryToken = query.get(TOKEN_QUERY_PARAM) ?? undefined

    if (queryToken !== undefined && verify(queryToken)) {
      // Valid link on first hit: set the cookie, then redirect WITHOUT the
      // token in the URL so it never lingers in history or a Referer header.
      query.delete(TOKEN_QUERY_PARAM)
      const rest = query.toString()
      const location = path + (rest ? `?${rest}` : "")
      res.writeHead(303, {
        "set-cookie": `${COOKIE_NAME}=${queryToken}; Path=/; HttpOnly; Secure; SameSite=Lax`,
        location,
        "x-robots-tag": "noindex",
      })
      res.end()
      return
    }

    if (verify(readCookieToken(req))) {
      proxy(req, res, path + (search ? `?${search}` : ""))
      return
    }

    res.writeHead(403, { "content-type": "text/plain", "x-robots-tag": "noindex" })
    res.end("private preview — open the link you were given")
  }

  return {
    async start(): Promise<LinkGuardHandle> {
      server = createServer(onRequest)
      return new Promise((resolve, reject) => {
        server!.once("error", reject)
        server!.listen(0, "127.0.0.1", () => {
          log(
            `[link-guard] listening on 127.0.0.1:${currentPort()} -> ${opts.target.host}:${opts.target.port}`,
          )
          resolve(handle())
        })
      })
    },

    async stop(): Promise<void> {
      if (!server) return
      const toClose = server
      server = null
      await new Promise<void>((resolve, reject) => {
        toClose.close(err => (err ? reject(err) : resolve()))
      })
    },

    revoke(): LinkGuardHandle {
      const now = Date.now()
      for (const r of links.values()) r.revokedAtMs ??= now
      defaultLink = issue(undefined, ttlMs)
      log("[link-guard] revoked — every previously issued link/cookie is now invalid")
      return handle()
    },

    createLink(options: CreateGuardLinkOptions = {}): GuardLinkInfo & { token: string } {
      const label = options.label?.trim()
      if (options.label !== undefined) {
        // eslint-disable-next-line no-control-regex
        if (!label || label.length > MAX_LABEL_LENGTH || /[\u0000-\u001f\u007f]/.test(label)) {
          throw new Error(`link label must be 1-${MAX_LABEL_LENGTH} printable characters`)
        }
        if (links.has(label)) throw new Error(`link label "${label}" collides with a link id`)
        const now = Date.now()
        for (const r of links.values()) {
          if (r.label === label && statusOf(r, now) === "active") {
            throw new Error(`a link named "${label}" is already active, revoke it first or pick another name`)
          }
        }
      }
      if (links.size >= MAX_GUARD_LINKS) {
        const now = Date.now()
        for (const r of [...links.values()]) {
          if (statusOf(r, now) !== "active") links.delete(r.id)
        }
        if (links.size >= MAX_GUARD_LINKS) {
          throw new Error(`too many active links (max ${MAX_GUARD_LINKS}), revoke some first`)
        }
      }
      const { record, token } = issue(label, clampTtlMs(options.ttlMs ?? ttlMs))
      log(`[link-guard] link ${record.id}${label ? ` ("${label}")` : ""} issued`)
      return { ...infoOf(record), token }
    },

    listLinks(): GuardLinkInfo[] {
      return [...links.values()].sort((a, b) => a.createdAtMs - b.createdAtMs).map(infoOf)
    },

    revokeLink(idOrLabel: string): GuardLinkInfo {
      const now = Date.now()
      const record =
        links.get(idOrLabel) ??
        [...links.values()].find(r => r.label === idOrLabel && statusOf(r, now) === "active")
      if (!record) throw new Error(`no link "${idOrLabel}", list the tunnel's links to see current ids`)
      record.revokedAtMs ??= now
      log(`[link-guard] link ${record.id}${record.label ? ` ("${record.label}")` : ""} revoked`)
      return infoOf(record)
    },
  }
}
