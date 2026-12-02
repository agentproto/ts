/**
 * Slug-keyed sentinel provider registry — mirrors `remote-providers/registry.ts`
 * (the tunnel family) exactly, so `sentinel-runtime.ts` and
 * `sentinel-adapters.ts`'s kit wiring resolve providers the same way every
 * other adapter family does.
 *
 * Built-ins: `local-gh` (step 3 — zero infra, poll), `webhook` (step 5 —
 * GitHub repo hooks, push) and `agentpush` (step 10 — hosted subscriptions).
 */

import { sentinelPlatform } from "../platform.js"
import { agentpushSentinelProvider, AGENTPUSH_SLUG } from "./agentpush.js"
import { localGhSentinelProvider, LOCAL_GH_SLUG } from "./local-gh.js"
import { genericWebhookSentinelProvider, GENERIC_WEBHOOK_SLUG } from "./generic-webhook.js"
import { webhookSentinelProvider, WEBHOOK_SLUG } from "./webhook.js"
import { sessionSentinelProvider, SESSION_SLUG, type SessionSentinelDeps } from "./session.js"
import type { SentinelProviderHandle } from "./types.js"

type ProviderModule = Record<string, unknown>

export type AdapterDiscoverer = (opts?: {
  start?: string
}) => Promise<ReadonlyArray<{ slug: string; packageName: string }>>

export interface ProviderProbe {
  probe: (specifier: string) => Promise<ProviderModule | null>
}

/** Per-slug credentials, as stored by the creds store / setup tool. */
export type SentinelCreds = Record<string, string>

/**
 * Factory for a sentinel provider. Built-ins and third-party packages both
 * expose this shape: given the slug's stored creds (or null for a
 * descriptor-only handle used in listing), return a ready provider.
 */
export type SentinelProviderFactory = (
  creds?: SentinelCreds | null,
) => SentinelProviderHandle

/**
 * Built-in providers keyed by canonical slug. `local-gh` ignores creds — it
 * needs none, it uses the host's ambient `gh` auth. `webhook` likewise, and
 * resolves the daemon's public URL through `sentinel-public-url.ts`.
 * `agentpush` takes its workspace API key from the stored creds (or an
 * imported `agentpush` MCP alias).
 */
export const BUILTIN_SENTINEL_PROVIDERS: Record<string, SentinelProviderFactory> = {
  [LOCAL_GH_SLUG]: () => localGhSentinelProvider(),
  [WEBHOOK_SLUG]: () => webhookSentinelProvider(),
  [AGENTPUSH_SLUG]: creds => agentpushSentinelProvider({ creds }),
  [GENERIC_WEBHOOK_SLUG]: () => {
    // Declared rhythm of the emitters, optional: AGENTPROTO_GENERIC_WEBHOOK_CADENCE_MS.
    const cadence = Number(process.env.AGENTPROTO_GENERIC_WEBHOOK_CADENCE_MS)
    return genericWebhookSentinelProvider(Number.isFinite(cadence) && cadence > 0 ? { expectedCadenceMs: cadence } : {})
  },
}

/** The canonical built-in slugs, in catalog order. `session` is included
 *  even before {@link configureSessionSentinelProvider} ever runs — a
 *  daemon that never wires it up simply never installs a factory for the
 *  slug, which resolves/lists exactly like an unknown/not-installed
 *  third-party provider (see that function's doc). */
export const BUILTIN_SENTINEL_SLUGS: readonly string[] = [LOCAL_GH_SLUG, WEBHOOK_SLUG, AGENTPUSH_SLUG, GENERIC_WEBHOOK_SLUG, SESSION_SLUG]

/**
 * Install the real `session` provider factory. Every other builtin factory
 * here is `(creds) => handle` because credentials are all a built-in
 * provider ever needs beyond what's in this module already — `session`
 * instead needs the live `SessionEventBus` and a session lookup, neither of
 * which exists at this module's load time (they're built inside
 * `createGateway`, well after this registry is first imported). So instead
 * of threading a new "runtime deps" parameter through every
 * `SentinelProviderFactory` call site for the sake of one provider,
 * `index.ts` calls this ONCE — right after its `sessions` registry exists —
 * to install `BUILTIN_SENTINEL_PROVIDERS[session]` for real. Before that
 * call (or in a test gateway that never makes it), `resolveSentinelProvider
 * ("session")` returns null, same as any other not-yet-installed slug.
 *
 * Last-write-wins on `BUILTIN_SENTINEL_PROVIDERS` itself (a module-level
 * mutable singleton): multiple `createGateway()` calls in ONE process (e.g.
 * several gateways stood up across a test run) each overwrite the slug with
 * their own `deps`, so only the most-recently-configured gateway's `session`
 * provider is actually reachable process-wide. Same tradeoff this file's
 * sibling `sentinel-public-url.ts`'s `setSentinelPublicUrlSource` already
 * makes for its own single daemon-wide resolver — acceptable because this
 * repo doesn't run two production gateways in one process, and because
 * `sessionSentinelProvider(deps)` can always be constructed directly with
 * explicit `deps` for a test that needs several gateways side by side (see
 * `sentinel-session.test.ts`), bypassing this global entirely. */
export function configureSessionSentinelProvider(deps: SessionSentinelDeps): void {
  BUILTIN_SENTINEL_PROVIDERS[SESSION_SLUG] = () => sessionSentinelProvider(deps)
}

const slugToCamel = (slug: string): string =>
  slug.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())

/** Default discovered-package source: the shared 60s-bounded discovery cache. */
const defaultDiscover: AdapterDiscoverer = () => sentinelPlatform().discovery.discover()

/** Duck-type a value as a sentinel provider handle (no secrets touched). */
function isSentinelProvider(x: unknown): x is SentinelProviderHandle {
  if (!x || typeof x !== "object") return false
  const h = x as Record<string, unknown>
  const caps = h.capabilities
  return (
    typeof h.create === "function" &&
    typeof h.attach === "function" &&
    typeof h.cancel === "function" &&
    typeof h.status === "function" &&
    typeof h.defaultTypes === "function" &&
    typeof caps === "object" &&
    caps !== null &&
    "subjects" in (caps as Record<string, unknown>)
  )
}

/**
 * Import a third-party sentinel provider package and build its handle. The
 * package may export either a factory `(creds) => handle` or a ready static
 * handle, under `<camelSlug>SentinelProvider`, `<camelSlug>`, `default`, or
 * `handle`. Returns null on any failure (not importable / wrong shape) —
 * partial discovery beats failing the whole listing on one bad package.
 *
 * The import itself runs through the shared bounded probe cache
 * (`provider-probes.ts`): a package the sync preflight proves missing never
 * enters Node's async loader, and a probe result is reused across requests
 * and across the sentinel/tunnel families instead of re-importing per MCP
 * POST. Only the module namespace is cached — the handle below is rebuilt
 * from it on every call with that call's own creds.
 *
 * Naming convention note: discovery is `discoverAdapterPackages` (the shared
 * kit walker), which matches `@agentproto/adapter-<slug>` /
 * `@<scope>/agentproto-adapter-<slug>` — NOT the `agentproto-sentinel-<name>`
 * convention the design doc names, since the kit has no sentinel-specific
 * walker. See the PR description for this deviation.
 */
async function importThirdPartyProvider(
  packageName: string,
  slug: string,
  creds: SentinelCreds | null,
  probe: ProviderProbe,
): Promise<SentinelProviderHandle | null> {
  const mod = await probe.probe(packageName)
  if (!mod) return null
  const camel = slugToCamel(slug)
  const candidate =
    mod[`${camel}SentinelProvider`] ??
    mod[camel] ??
    mod.default ??
    mod.handle
  const built =
    typeof candidate === "function"
      ? (candidate as SentinelProviderFactory)(creds)
      : candidate
  return isSentinelProvider(built) ? built : null
}

export interface ResolveSentinelProviderOpts {
  /** Stored creds for the slug (descriptor-only listing passes null). */
  creds?: SentinelCreds | null
  /** Injectable for tests — defaults to the shared import-probe cache. */
  probe?: ProviderProbe
  /** Injectable for tests — defaults to the shared discovery cache. */
  discover?: AdapterDiscoverer
}

/**
 * Resolve a slug to a concrete provider. Built-ins first (no import), then a
 * third-party package discovered on disk. Returns null when the slug is
 * unknown / not installed — the kit's "supported but unavailable" signal.
 */
export async function resolveSentinelProvider(
  slug: string,
  opts?: ResolveSentinelProviderOpts,
): Promise<SentinelProviderHandle | null> {
  const builtin = BUILTIN_SENTINEL_PROVIDERS[slug]
  if (builtin) return builtin(opts?.creds ?? null)

  const pkgs = await (opts?.discover ?? defaultDiscover)()
  const match = pkgs.find(p => p.slug === slug)
  if (!match) return null
  return importThirdPartyProvider(
    match.packageName,
    slug,
    opts?.creds ?? null,
    opts?.probe ?? sentinelPlatform().discovery,
  )
}

export interface DiscoverSentinelHandlesOpts {
  /** Injectable for tests — defaults to the shared import-probe cache. */
  probe?: ProviderProbe
  /** Injectable for tests — defaults to the shared discovery cache. */
  discover?: AdapterDiscoverer
}

/**
 * Discover installed third-party sentinel providers NOT already in the
 * catalog — the `discoverExtras` source for the kit's lister so
 * locally-installed custom providers appear in `list_sentinel_adapters`.
 */
export async function discoverSentinelHandles(
  catalogSlugs: Set<string>,
  opts?: DiscoverSentinelHandlesOpts,
): Promise<SentinelProviderHandle[]> {
  const pkgs = await (opts?.discover ?? defaultDiscover)()
  const probe = opts?.probe ?? sentinelPlatform().discovery
  const out: SentinelProviderHandle[] = []
  for (const pkg of pkgs) {
    if (catalogSlugs.has(pkg.slug)) continue
    if (BUILTIN_SENTINEL_PROVIDERS[pkg.slug]) continue
    const handle = await importThirdPartyProvider(pkg.packageName, pkg.slug, null, probe)
    if (handle) out.push(handle)
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug))
}
