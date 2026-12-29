/**
 * Provisioned Cloudflare Tunnel provider -- `cloudflare-provisioned`.
 *
 * For daemons that must NOT hold a Cloudflare API token (an end user's
 * machine): a remote provisioning service owns the Cloudflare account and
 * the zone, and the daemon only ever receives the connector token of its
 * own tunnel.
 *
 * ## Auth modes
 *
 * - **apiKey**: an `sk-` prefixed key from the provisioner's admin API,
 *   sent as `Authorization: Bearer <apiKey>` on every call.  No OIDC
 *   fields required; `auth.state()` reports `logged_in` unconditionally.
 * - **OIDC**: device-code login (`tunnel_login`).  The daemon prompts the
 *   user to visit a URL and enter a code; the resulting access token is
 *   refreshed automatically.  Fields: `oidcIssuer`, `oidcClientId`,
 *   optional `oidcScopes`.
 *
 * One or the other must be configured.  When apiKey is present it takes
 * precedence and OIDC fields are ignored.
 *
 * ## Provisioner contract (v1)
 *
 * All calls carry `Authorization: Bearer <token>` (apiKey or OIDC access
 * token).
 *
 *   PUT    {provisionerUrl}/v1/tunnels/{key}
 *          body  { service: "http://127.0.0.1:<port>" | null, hostnames: string[], root?: string, leaseSeconds?: number }
 *          200   { tunnelId, hostnames: string[], token }
 *   DELETE {provisionerUrl}/v1/tunnels/{key}            -> 2xx | 404
 *
 * - `key` is the daemon's stable tunnel identity; the service namespaces it
 *   per user, so two users' keys never collide.
 * - `hostnames` is a request (primary first). Empty = "assign me one". The
 *   service decides what is allowed and returns what it actually routed.
 * - `root` (optional) picks the domain an assigned hostname lives under
 *   (e.g. `agentproto.cloud`) on a service that serves several. Omitted =
 *   the service's choice for this caller. Sent on every PUT of the tunnel.
 * - `leaseSeconds` (optional) bounds the reservation: the service deletes it
 *   by itself once the lease passes without a new PUT. Sent on every PUT.
 * - `service: null` = the tunnel isn't running here; keep the current origin.
 * - PUT is idempotent and replayed on every start, like the managed engine.
 * - Errors: JSON `{ error, message, checkoutUrl? }`. 401 -> in OIDC mode the
 *   daemon refreshes its token once, then asks for `tunnel_login`; in apiKey
 *   mode the key is likely invalid.  402 -> payment required, `checkoutUrl`
 *   is surfaced to the user; 409 -> hostname taken.
 *
 * Everything after the PUT -- supervised `cloudflared`, token in env only,
 * health probes -- is the shared {@link CloudflaredRunner}.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import type { FetchLike } from "./cloudflare-api.js"
import { normalizeHost } from "./cloudflare-managed-config.js"
import { managedTunnelName } from "./cloudflare-managed-engine.js"
import {
  CloudflaredRunner,
  cloudflaredOnPath,
  type CloudflaredRunnerDeps,
} from "./cloudflared-runner.js"
import {
  OidcDeviceClient,
  OidcError,
  type OidcSession,
  type OidcSessionStore,
} from "./oidc-device.js"
import type {
  ProviderStartOptions,
  ProviderStartResult,
  RemoteProvider,
  TunnelHealth,
  TunnelIdentity,
  TunnelProviderHandle,
} from "./types.js"
import { TunnelStartAbortedError } from "./types.js"
import { parseRetryAfterMs } from "../tunnels/boot-retry.js"

export const CLOUDFLARE_PROVISIONED_SLUG = "cloudflare-provisioned"

export const PROVISIONED_CAPABILITIES = {
  stableUrl: true,
  autostart: true,
  customDomain: true,
  requiresAuth: true,
  hasApi: true,
} as const

export const PROVISIONED_SETUP_FIELDS = [
  {
    name: "provisionerUrl",
    description:
      "cloudflare-provisioned: base URL of the tunnel provisioning service (e.g. https://api.example.com/tunnels).",
    required: true,
    sensitive: false,
  },
  {
    name: "apiKey",
    description:
      "cloudflare-provisioned: API key for the provisioning service. When set, OIDC fields are not required.",
    required: false,
    sensitive: true,
  },
  {
    name: "oidcIssuer",
    description:
      "cloudflare-provisioned: OIDC issuer the provisioning service trusts (e.g. https://auth.example.com). Must support the Device Code grant. Not required when apiKey is set.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcClientId",
    description:
      "cloudflare-provisioned: public (native) OIDC client id used for device login — not a secret. Not required when apiKey is set.",
    required: false,
    sensitive: false,
  },
  {
    name: "oidcScopes",
    description:
      'cloudflare-provisioned: optional space-separated scopes (default "openid profile email offline_access").',
    required: false,
    sensitive: false,
  },
] as const

interface ProvisionedConfig {
  provisionerUrl: string
  apiKey?: string
  oidcIssuer?: string
  oidcClientId?: string
  oidcScopes?: string
}

function parseConfig(creds: Record<string, string> | null | undefined): ProvisionedConfig {
  const provisionerUrl = creds?.provisionerUrl
  if (!provisionerUrl) {
    throw new Error(
      "cloudflare-provisioned is not configured: run setup_tunnel_provider with provisionerUrl",
    )
  }
  const apiKey = creds?.apiKey
  const oidcIssuer = creds?.oidcIssuer
  const oidcClientId = creds?.oidcClientId

  if (!apiKey && (!oidcIssuer || !oidcClientId)) {
    throw new Error(
      "cloudflare-provisioned: either apiKey or both oidcIssuer + oidcClientId must be set",
    )
  }

  const cfg: ProvisionedConfig = {
    provisionerUrl: provisionerUrl.replace(/\/$/, ""),
    ...(apiKey ? { apiKey } : {}),
    ...(oidcIssuer ? { oidcIssuer: oidcIssuer.replace(/\/$/, "") } : {}),
    ...(oidcClientId ? { oidcClientId } : {}),
    ...(creds?.oidcScopes ? { oidcScopes: creds.oidcScopes } : {}),
  }
  const urlsToCheck: Array<keyof ProvisionedConfig> = ["provisionerUrl"]
  if (cfg.oidcIssuer) urlsToCheck.push("oidcIssuer")
  for (const k of urlsToCheck) {
    const val = cfg[k]
    if (typeof val !== "string") continue
    let u: URL
    try {
      u = new URL(val)
    } catch {
      throw new Error(`cloudflare-provisioned: ${k} must be a URL`)
    }
    const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]"
    if (u.protocol !== "https:" && !loopback) {
      throw new Error(`cloudflare-provisioned: ${k} must use https (bearer tokens travel on it)`)
    }
  }
  return cfg
}

/** Owner-only JSON file holding the OIDC session for one provider slug. */
export function fileSessionStore(path: string): OidcSessionStore {
  return {
    async read() {
      try {
        return JSON.parse(await readFile(path, "utf8")) as OidcSession
      } catch {
        return null
      }
    },
    async write(session) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, JSON.stringify(session), { mode: 0o600 })
      await chmod(path, 0o600).catch(() => {})
    },
    async clear() {
      await rm(path, { force: true })
    },
  }
}

function defaultSessionPath(home?: string): string {
  const base = home ?? agentprotoHome()
  return join(base, "tunnel-sessions", `${CLOUDFLARE_PROVISIONED_SLUG}.json`)
}

/**
 * Device clients outlive provider handles (handles are rebuilt per call),
 * so an in-flight login keeps polling and its prompt stays retrievable.
 */
const deviceClients = new Map<string, OidcDeviceClient>()

export class ProvisionerError extends Error {
  readonly status: number
  readonly code: string
  readonly checkoutUrl?: string
  readonly retryAfterMs?: number
  constructor(
    status: number,
    code: string,
    message: string,
    checkoutUrl?: string,
    retryAfterMs?: number,
  ) {
    super(message)
    this.name = "ProvisionerError"
    this.status = status
    this.code = code
    if (checkoutUrl) this.checkoutUrl = checkoutUrl
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}

interface PutResult {
  tunnelId: string
  hostnames: string[]
  token: string
}

export interface CloudflareProvisionedDeps extends CloudflaredRunnerDeps {
  /** Provisioner + OIDC fetch (also the probe fetch unless `probeFetch` is set). */
  fetch?: FetchLike
  /** OIDC session store. Defaults to ~/.agentproto/tunnel-sessions/<slug>.json (0600). */
  sessionStore?: OidcSessionStore
  /** Home dir for the default session store (tests). */
  home?: string
  /** OIDC sleep seam (tests). */
  sleep?: (ms: number) => Promise<void>
}

type ProvisionedProvider = RemoteProvider &
  TunnelProviderHandle & {
    health(): TunnelHealth | null
    probeNow(): Promise<TunnelHealth | null>
  }

export function cloudflareProvisionedTunnelProvider(
  creds: Record<string, string> | null | undefined,
  deps: CloudflareProvisionedDeps = {},
): ProvisionedProvider {
  const fetchImpl: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike)
  let runner: CloudflaredRunner | null = null
  // Set by `stop()` while `start()` is still awaiting preflight/provisioning.
  // `runner` is only assigned after those awaits, so `stop()` finds nothing to
  // stop; the pending `start()` checks this before spawning cloudflared.
  let stopped = false
  let service: string | null = null

  const oidc = (): OidcDeviceClient | null => {
    const cfg = parseConfig(creds)
    if (cfg.apiKey || !cfg.oidcIssuer || !cfg.oidcClientId) return null
    const sessionPath = defaultSessionPath(deps.home)
    const cacheKey = `${cfg.oidcIssuer}|${cfg.oidcClientId}|${deps.sessionStore ? "injected" : sessionPath}`
    const cached = deps.sessionStore ? undefined : deviceClients.get(cacheKey)
    if (cached) return cached
    const client = new OidcDeviceClient({
      config: {
        issuer: cfg.oidcIssuer,
        clientId: cfg.oidcClientId,
        ...(cfg.oidcScopes ? { scopes: cfg.oidcScopes } : {}),
      },
      store: deps.sessionStore ?? fileSessionStore(sessionPath),
      fetch: fetchImpl,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    })
    if (!deps.sessionStore) deviceClients.set(cacheKey, client)
    return client
  }

  /** One provisioner call with a single refresh-and-retry on 401. */
  const call = async (method: "PUT" | "DELETE", key: string, body?: unknown) => {
    const cfg = parseConfig(creds)
    const url = `${cfg.provisionerUrl}/v1/tunnels/${encodeURIComponent(key)}`
    const send = async (token: string) =>
      fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    if (cfg.apiKey) {
      return send(cfg.apiKey)
    }
    const client = oidc()!
    let res = await send(await client.accessToken())
    if (res.status === 401) res = await send(await client.accessToken({ forceRefresh: true }))
    return res
  }

  const failure = async (res: Awaited<ReturnType<FetchLike>>, what: string): Promise<ProvisionerError> => {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string
      message?: string
      checkoutUrl?: string
    }
    const code = body.error ?? `http_${res.status}`
    let msg = `cloudflare-provisioned: ${what} failed (${res.status})${body.message ? `: ${body.message}` : ""}`
    const cfg = parseConfig(creds)
    if (res.status === 401) msg += cfg.apiKey ? " — check your apiKey" : " — run tunnel_login again"
    if (res.status === 402) {
      msg += body.checkoutUrl ? ` — subscribe at ${body.checkoutUrl}` : " — a subscription is required"
    }
    const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"))
    return new ProvisionerError(res.status, code, msg, body.checkoutUrl, retryAfterMs)
  }

  const put = async (tunnel: TunnelIdentity, hostnames: string[], svc: string | null): Promise<PutResult> => {
    const res = await call("PUT", tunnel.key, {
      service: svc,
      hostnames,
      ...(tunnel.root ? { root: tunnel.root } : {}),
      ...(tunnel.leaseSeconds ? { leaseSeconds: tunnel.leaseSeconds } : {}),
    })
    if (!res.ok) throw await failure(res, "provision")
    const body = (await res.json()) as Partial<PutResult>
    if (!body.tunnelId || !body.token || !Array.isArray(body.hostnames) || body.hostnames.length === 0) {
      throw new ProvisionerError(502, "bad_response", "cloudflare-provisioned: provisioner returned an incomplete tunnel")
    }
    return { tunnelId: body.tunnelId, token: body.token, hostnames: body.hostnames.map(normalizeHost) }
  }

  return {
    id: "provisioned",
    slug: CLOUDFLARE_PROVISIONED_SLUG,
    name: "Cloudflare Provisioned Tunnel",
    version: "builtin",
    description:
      "Cloudflare tunnel provisioned by a remote service (apiKey or OIDC device login) -- no Cloudflare token on this machine.",
    requiresSetup: true,
    capabilities: { ...PROVISIONED_CAPABILITIES },
    setupFields: PROVISIONED_SETUP_FIELDS,

    validateSetup(fields: Record<string, string>): void {
      parseConfig(fields)
    },

    async check(): Promise<boolean> {
      try {
        parseConfig(creds)
      } catch {
        return false
      }
      return deps.checkBinary ? deps.checkBinary() : cloudflaredOnPath()
    },

    auth: {
      begin: async () => {
        const client = oidc()
        if (!client) throw new Error("cloudflare-provisioned: login not needed when using apiKey auth")
        return client.beginLogin()
      },
      state: async () => {
        const client = oidc()
        if (!client) return { status: "logged_in" as const, expiresAt: "9999-12-31T23:59:59Z" }
        return client.state()
      },
      logout: async () => {
        const client = oidc()
        if (client) await client.logout()
      },
    },

    async start(opts: ProviderStartOptions): Promise<ProviderStartResult> {
      const tunnel = opts.tunnel
      if (!tunnel) throw new Error("cloudflare-provisioned: missing tunnel identity")
      if (runner) throw new Error("cloudflare-provisioned: provider already started")
      parseConfig(creds)
      stopped = false
      const r = new CloudflaredRunner({
        ...deps,
        ...(deps.probeFetch || deps.fetch ? { probeFetch: deps.probeFetch ?? fetchImpl } : {}),
      })
      await r.preflight()

      service = `http://${opts.target.host}:${opts.target.port}`
      let rec: PutResult
      try {
        rec = await put(tunnel, tunnel.hostnames.map(normalizeHost), service)
      } catch (err) {
        service = null
        if (err instanceof OidcError) throw new Error(`cloudflare-provisioned: ${err.message}`)
        throw err
      }
      // A fresh hostname is served by the edge before the zone's record is
      // visible everywhere. Waiting here keeps the first probe (and the user's
      // first browser request) from caching an NXDOMAIN for the SOA negative
      // TTL. A timeout is not an error: the tunnel still starts, degraded.
      const dnsVisible = await r.awaitPublicDns(rec.hostnames)
      if (stopped) {
        // `stop()` ran during the awaits above and found no runner. Spawning
        // now would leak a cloudflared nobody can stop.
        service = null
        throw new TunnelStartAbortedError()
      }
      runner = r
      try {
        r.start({
          token: rec.token,
          hostnames: rec.hostnames,
          workspace: opts.workspace,
          label: managedTunnelName(tunnel.key),
          ...(dnsVisible ? {} : { dnsPending: true }),
          ...(opts.onLog ? { onLog: opts.onLog } : {}),
          ...(opts.onHealth ? { onHealth: opts.onHealth } : {}),
        })
      } catch (err) {
        runner = null
        throw new Error(`cloudflare-provisioned: ${err instanceof Error ? err.message : String(err)}`)
      }
      return {
        publicUrl: `https://${rec.hostnames[0]}`,
        pid: r.pid,
        tunnelId: rec.tunnelId,
        hostnames: rec.hostnames,
      }
    },

    async stop(): Promise<void> {
      stopped = true
      const r = runner
      runner = null
      service = null
      if (r) await r.stop()
    },

    async destroy(tunnel: TunnelIdentity): Promise<void> {
      try {
        parseConfig(creds)
      } catch {
        if (tunnel.tunnelId) {
          throw new Error(
            `cloudflare-provisioned: remote tunnel ${tunnel.tunnelId} still exists and cannot be ` +
              "deleted because the provider is not configured: run setup_tunnel_provider to " +
              "configure it first",
          )
        }
        // No remote tunnel id was ever stored, so nothing was provisioned
        // remotely. Forgetting the local record is the complete cleanup.
        return
      }
      const res = await call("DELETE", tunnel.key)
      if (!res.ok && res.status !== 404) throw await failure(res, "delete")
    },

    async addHostname(tunnel: TunnelIdentity, hostname: string): Promise<void> {
      const h = normalizeHost(hostname)
      const next = [h, ...tunnel.hostnames.map(normalizeHost).filter(x => x !== h)]
      const rec = await put(tunnel, next, service)
      runner?.setHostnames(rec.hostnames)
    },

    async removeHostname(tunnel: TunnelIdentity, hostname: string): Promise<void> {
      const h = normalizeHost(hostname)
      const rest = tunnel.hostnames.map(normalizeHost).filter(x => x !== h)
      const rec = await put(tunnel, rest, service)
      runner?.setHostnames(rec.hostnames)
    },

    health: () => runner?.health() ?? null,
    probeNow: async () => (runner ? runner.probeNow() : null),
  }
}
