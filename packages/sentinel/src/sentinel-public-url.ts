/**
 * Where a push sentinel provider (the `webhook` provider) tells GitHub to
 * call back: the daemon's PUBLIC origin.
 *
 * The address is DESIGNATED, never guessed (AIP-73): resolution order is
 *   1. `AGENTPROTO_PUBLIC_URL` (then `AGENTPROTO_PUBLIC_HTTP_ORIGIN`) — the
 *      operator pinned it, so it counts as stable.
 *   2. `ingress.publicUrl` from the daemon config (also stable).
 *   3. The active tunnel(s) with role `ingress` forwarding to this daemon's
 *      port; when no tunnel carries the role, the active tunnels to the port
 *      are the candidates. `stable` comes from the tunnel provider's declared
 *      `stableUrl` capability (a cloudflare quick tunnel gets a fresh hostname
 *      per start, so it is usable but not stable).
 * Several distinct candidates are an ambiguity, not a choice: the resolver
 * returns nothing and {@link SentinelPublicUrlResolver.problem} says why, so
 * readiness is "not ready" with the reason instead of picking the first one.
 *
 * No tunnel registry access here — the daemon injects a lookup via
 * {@link setSentinelPublicUrlSource}, keeping this module free of the
 * registry/runtime wiring (and trivially testable).
 */

export interface SentinelPublicUrl {
  /** Origin only, no trailing slash, e.g. `https://hooks.example.com`. */
  url: string
  /** Survives daemon/tunnel restarts. Only stable URLs are auto-selected. */
  stable: boolean
  source: "env" | "config" | "tunnel"
}

export interface SentinelPublicUrlResolver {
  (): SentinelPublicUrl | undefined
  /** Why the last resolution found no address worth using when that is not
   *  simply "nothing configured" (several candidate addresses). */
  problem?(): string | undefined
}

/** A tunnel as far as URL resolution cares. */
export interface PublicUrlTunnel {
  provider: string
  targetPort: number
  publicUrl: string
  status: string
  /** `ingress` marks the tunnel as the designated address of the push entry. */
  role?: string
}

function normalizeOrigin(value: string | undefined): string | undefined {
  const candidate = value?.trim()
  if (!candidate) return undefined
  try {
    const url = new URL(candidate)
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
    if (url.username || url.password || url.search || url.hash) return undefined
    if (url.pathname !== "/" && url.pathname !== "") return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/** Env-only resolution (step 1). */
export function publicUrlFromEnv(env: NodeJS.ProcessEnv = process.env): SentinelPublicUrl | undefined {
  const url = normalizeOrigin(env.AGENTPROTO_PUBLIC_URL) ?? normalizeOrigin(env.AGENTPROTO_PUBLIC_HTTP_ORIGIN)
  return url ? { url, stable: true, source: "env" } : undefined
}

/** Build a resolver over the designated address sources (env, config, tunnels). */
export function makePublicUrlResolver(opts: {
  port: number
  listTunnels: () => readonly PublicUrlTunnel[]
  isStableProvider: (provider: string) => boolean
  /** `ingress.publicUrl` from the daemon config. */
  configuredUrl?: () => string | undefined
  env?: NodeJS.ProcessEnv
}): SentinelPublicUrlResolver {
  let problem: string | undefined
  const resolve: SentinelPublicUrlResolver = () => {
    problem = undefined
    const fromEnv = publicUrlFromEnv(opts.env)
    if (fromEnv) return fromEnv
    const fromConfig = normalizeOrigin(opts.configuredUrl?.())
    if (fromConfig) return { url: fromConfig, stable: true, source: "config" }
    const active = opts
      .listTunnels()
      .filter(t => t.status === "active" && t.targetPort === opts.port)
      .map(t => ({ url: normalizeOrigin(t.publicUrl), provider: t.provider, role: t.role }))
      .filter((t): t is { url: string; provider: string; role: string | undefined } => t.url !== undefined)
    const designated = active.filter(t => t.role === "ingress")
    const candidates = designated.length > 0 ? designated : active
    const urls = [...new Set(candidates.map(t => t.url))]
    if (urls.length === 0) return undefined
    if (urls.length > 1) {
      problem =
        `several public addresses reach this daemon (${urls.join(", ")}): designate one with ` +
        "`ingress.publicUrl` in the config, or give exactly one tunnel the role `ingress`"
      return undefined
    }
    const pick = candidates.find(t => t.url === urls[0] && opts.isStableProvider(t.provider)) ?? candidates.find(t => t.url === urls[0])!
    return { url: pick.url, stable: opts.isStableProvider(pick.provider), source: "tunnel" }
  }
  resolve.problem = () => problem
  return resolve
}

let configured: SentinelPublicUrlResolver | undefined

/** Daemon boot wires the tunnel-aware resolver here. Until then (and in
 *  tests that don't) resolution is env-only. */
export function setSentinelPublicUrlSource(resolver: SentinelPublicUrlResolver | undefined): void {
  configured = resolver
}

export function resolveSentinelPublicUrl(): SentinelPublicUrl | undefined {
  return (configured ?? (() => publicUrlFromEnv()))()
}

/** Why no address resolved, when the reason is an ambiguity. Read right after a
 *  failed {@link resolveSentinelPublicUrl}. */
export function sentinelPublicUrlProblem(): string | undefined {
  return configured?.problem?.()
}
