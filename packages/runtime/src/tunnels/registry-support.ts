/**
 * Module-level helpers shared by TunnelRegistry. Kept out of `registry.ts`
 * so the registry file stays under the runtime line cap.
 */

import { CLOUDFLARE_MANAGED_SLUG } from "../remote-providers/cloudflare-managed.js"
import { CLOUDFLARE_PROVISIONED_SLUG } from "../remote-providers/cloudflare-provisioned.js"
import { CLOUDFLARE_TOKEN_SLUG } from "../remote-providers/cloudflare-token.js"
import {
  builtinProviderCapabilities,
  normalizeProviderSlug,
  type TunnelCreds,
} from "../remote-providers/registry.js"
import type { RemoteProvider, TunnelIdentity } from "../remote-providers/types.js"
import type { TunnelDescriptor, TunnelProvider } from "./registry.js"
import { readIdentityWithRetry, type IdentityRetryHandle } from "./process-identity.js"

export function assertGatewayNotExposed(
  gatewayGuard: { port: number; isProtected: () => boolean } | undefined,
  t: { access?: "private" | "public"; targetHost: string; targetPort: number },
): void {
  const g = gatewayGuard
  if (!g || t.access !== "public" || t.targetPort !== g.port) return
  if (!LOOPBACK_TARGETS.has(t.targetHost.toLowerCase())) return
  if (g.isProtected()) return
  throw new Error(
    `refusing a public tunnel to this daemon's own port ${g.port}: it does not ` +
      "authenticate remote requests unless remote mode is on (remote_enable). " +
      "Drop `public: true` so the access guard sits in front, or enable remote mode first.",
  )
}

/**
 * A cloudflare-token tunnel is created outside the daemon and its remote
 * ingress is not controlled by the targetPort alone. It is meant to carry
 * traffic to this daemon, so it must never start unless the daemon's own
 * fixed bearer token is active — an anonymous public tunnel is never left
 * behind by a misconfigured start or a boot restore.
 */
export function assertTokenTunnelNeedsFixedBearer(
  gatewayGuard: { port: number; isProtected: () => boolean; fixedBearerActive?: () => boolean } | undefined,
  t: { provider: string },
): void {
  if (normalizeProviderSlug(t.provider) !== CLOUDFLARE_TOKEN_SLUG) return
  if (gatewayGuard?.fixedBearerActive?.() === true) return
  throw new Error(
    "refusing a cloudflare-token tunnel: this daemon has no fixed bearer token active " +
      "(start it with --auth-token or daemon.authToken); a cloudflare-token tunnel never " +
      "starts without the daemon's own token gate.",
  )
}

export async function mergeCredsForDescriptor(
  desc: TunnelDescriptor,
  readCreds: ((slug: string) => Promise<TunnelCreds | null>) | undefined,
): Promise<TunnelCreds> {
  const slug = normalizeProviderSlug(desc.provider)
  const stored = readCreds ? (await readCreds(slug)) ?? {} : {}
  const creds: TunnelCreds = { ...stored }
  if (desc.hostname) creds.hostname = desc.hostname
  if (desc.credentialsFile) creds.credentialsFile = desc.credentialsFile
  if (desc.tunnelId) {
    creds.tunnelId = desc.tunnelId
    // A stored `credentialsFile` is the provider-level default captured at
    // `setup_tunnel_provider` time — it belongs to the stored `tunnelId`.
    // When this descriptor targets a *different* tunnelId and carries no
    // credentialsFile of its own, the stored one is another tunnel's secret
    // (→ cloudflared "Unauthorized: Invalid tunnel secret"). Drop it so the
    // named provider falls back to the per-tunnel ~/.cloudflared/<id>.json.
    if (
      !desc.credentialsFile &&
      stored.credentialsFile &&
      stored.tunnelId &&
      stored.tunnelId !== desc.tunnelId
    ) {
      delete creds.credentialsFile
    }
  }
  return creds
}

/** Warning for a live pid with no recorded identity: tunnel id and pid only. */
export function unidentifiedPidWarning(id: string, pid: number): string {
  return `[tunnel] ${id}: no recorded process identity for pid ${pid}; it will not be adopted or signalled`
}

/** Reads a just-started connector's identity without making the start wait for retries. */
export function watchStartedProcessIdentity(args: {
  pid: number
  read: (pid: number) => string | null
  isCurrent: () => boolean
  isAlive: (pid: number) => boolean
  onIdentity: (identity: string) => void
  onUnreadable: () => void
  after?: (ms: number, fn: () => void) => () => void
  now?: () => number
}): IdentityRetryHandle {
  let reads = 0
  return readIdentityWithRetry<string>({
    after: args.after,
    now: args.now,
    // After a failed read the process may have ended and its pid been reused: never read a stranger's identity.
    isWanted: () => args.isCurrent() && (reads === 0 || args.isAlive(args.pid)),
    read: () => {
      reads++
      return args.read(args.pid)
    },
    onRead: identity => {
      if (args.isCurrent()) args.onIdentity(identity)
    },
    onGiveUp: () => {
      if (args.isCurrent()) args.onUnreadable()
    },
  })
}

/** Providers whose descriptor tracks a `hostnames` list (swap-capable) and owns remote state to purge. */
export const HOSTNAME_LIST_SLUGS = new Set([CLOUDFLARE_MANAGED_SLUG, CLOUDFLARE_PROVISIONED_SLUG])
export const LOOPBACK_TARGETS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"])
export const PUBLIC_ACCESS_WARNING =
  "public: true — the access guard is OFF. This URL works for anyone who finds it, " +
  "with no token, no TTL, and no revoke. Only use this for content that is already " +
  "meant to be public."

export function appendToken(url: string, token: string): string {
  try {
    const u = new URL(url)
    u.searchParams.set("t", token)
    return u.toString()
  } catch {
    return `${url}${url.includes("?") ? "&" : "?"}t=${encodeURIComponent(token)}`
  }
}

export function normalizeHostname(h: string): string {
  return h.trim().toLowerCase().replace(/\.$/, "")
}

export function hostnamesOf(desc: TunnelDescriptor): string[] {
  if (desc.hostnames && desc.hostnames.length > 0) return [...desc.hostnames]
  return desc.hostname ? [desc.hostname] : []
}

/**
 * Identity handed to stateful providers. The key must be stable across
 * restarts AND unique per descriptor (two descriptors may share a name
 * over time), hence `name-<id prefix>` rather than the bare name. A keyed
 * descriptor (`ensureKeyed`) uses its caller-chosen key verbatim.
 */
export function identityOf(desc: TunnelDescriptor): TunnelIdentity {
  return {
    key: desc.key ?? (desc.name ? `${desc.name}-${desc.id.slice(0, 8)}` : desc.id),
    hostnames: hostnamesOf(desc),
    ...(desc.tunnelId ? { tunnelId: desc.tunnelId } : {}),
    ...(desc.root ? { root: desc.root } : {}),
  }
}

/**
 * Normalized hostname root request. Only a provisioning service assigns
 * hostnames under a root it serves, so any other provider refuses one rather
 * than ignoring it silently.
 */
export function rootRequestOf(provider: TunnelProvider, root: string | undefined): string | undefined {
  if (root === undefined) return undefined
  const normalized = root.trim().toLowerCase().replace(/\.$/, "")
  if (!normalized) throw new Error('tunnel "root" must be a non-empty domain (e.g. agentproto.cloud)')
  if (normalizeProviderSlug(provider) !== CLOUDFLARE_PROVISIONED_SLUG) {
    throw new Error(
      `tunnel "root" is only supported by ${CLOUDFLARE_PROVISIONED_SLUG} (got provider "${provider}")`,
    )
  }
  return normalized
}

export function withHost(url: string, hostname: string): string {
  try {
    const u = new URL(url)
    u.hostname = hostname
    return u.toString()
  } catch {
    return url
  }
}

export function defaultAutostartForProvider(provider: TunnelProvider): boolean {
  const caps = builtinProviderCapabilities(provider)
  return caps?.autostart === true && caps.stableUrl !== false
}

export function makeStubProvider(): RemoteProvider {
  return {
    id: "stub",
    async start() {
      throw new Error("stub provider: cannot start a ghost tunnel entry")
    },
    async stop() {
      // no-op — nothing to kill
    },
  }
}

export function redactSecrets(line: string, secrets: readonly string[]): string {
  let out = line
  for (const secret of secrets) {
    if (secret && out.includes(secret)) out = out.split(secret).join("[redacted]")
  }
  return out
}

/** Provider shell for an adopted connector process: never spawns, stops by verified pid. */
export function makeAdoptedProvider(
  pid: number,
  owns: () => boolean,
  kill: (pid: number, signal?: NodeJS.Signals) => void,
): RemoteProvider {
  return {
    id: "adopted",
    async start() {
      throw new Error("adopted connector process is already running")
    },
    async stop() {
      // Re-verify right before signalling: the pid may have died and been
      // reused since adoption.
      if (!owns()) return
      try {
        kill(pid, "SIGTERM")
      } catch {
        // already gone — nothing to stop
      }
    },
  }
}

/** Stored credential values whose key looks secret, for log/error redaction. */
export async function credentialSecretsFor(
  readCreds: ((slug: string) => Promise<TunnelCreds | null>) | undefined,
  desc: TunnelDescriptor,
): Promise<string[]> {
  if (!readCreds) return []
  let stored: TunnelCreds | null = null
  try {
    stored = await readCreds(normalizeProviderSlug(desc.provider))
  } catch {
    return []
  }
  if (!stored) return []
  const secrets: string[] = []
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "string" || value.length < 4) continue
    if (/(key|token|secret|password|credential)/i.test(key)) secrets.push(value)
  }
  return secrets
}

/** Apply a provider's health report to a tunnel whose URL had not answered. */
export function settleUnanswered(entry: { desc: TunnelDescriptor; guard?: { stop(): Promise<void> } }): void {
  const { desc } = entry
  if (desc.health?.state === "active") desc.status = "active"
  if (desc.health?.state === "error") {
    desc.status = "error"
    desc.lastError = desc.health.reason ?? "the public URL never answered"
    desc.pid = null
    delete desc.pidIdentity
    delete desc.url
    // Nothing reaches the link guard any more, and a restart makes a new one.
    void entry.guard?.stop().catch(() => {})
    delete entry.guard
  }
}
