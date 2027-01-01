/**
 * Read-only catalog/vendor endpoint (`agentproto-session-config-axes`
 * SPEC §5) — `GET /catalog/models` + `catalog_models` MCP tool wire into
 * {@link buildCatalogModels}, the pure join this module owns.
 *
 * Reuses three already-shipped pieces instead of rebuilding them:
 *   - the vendor/product/route model + router widening (OpenRouter/
 *     Requesty/HuggingFace) from `@agentproto/model-catalog/route-identity`
 *     (`resolveLlmModelRoute`, `route-identity/index.ts:396-511`) — this is
 *     what keeps the catalog from being capped at any one adapter's
 *     `models.allowed` list (SPEC §5.1);
 *   - the profile eligibility predicate shipped in #470
 *     (`@agentproto/auth`'s `eligibleProfiles`, `packages/auth/src/
 *     eligibility.ts:81-89`) for the profile-aware `runnable` flag (SPEC
 *     §5.3) — the old bare `hasKey` check (`packages/cli/src/commands/
 *     models.ts:113-117`) is the degenerate one-profile-per-provider case
 *     this predicate subsumes;
 *   - `AdapterAuthDescriptor` (`spawn-defaults.ts:226`), the SAME
 *     provider/authSubscription projection `resolveAuthSpec` reads, as the
 *     source for which auth methods an adapter can present on its direct
 *     route (SPEC §3.4's derivable replacement for a hand-maintained
 *     `authSubscription` boolean).
 *
 * A gateway/router route (anything where the resolved route differs from
 * the model's vendor — `openrouter`, `requesty`, `huggingface`, or an
 * adapter's own gateway mode id like `moonshot`) always bills against the
 * route's own id and is always reached with an api-key credential — never
 * oauth-bearer, since no third-party gateway has an Anthropic-style
 * subscription bearer path (SPEC §1c: "a moonshot profile, not the Claude
 * sub"). That structural rule is what lets this module compute
 * `runnable`/`eligibleProfiles` for the widened, non-curated rows without
 * per-adapter gateway-vendor tables.
 */

import type { AuthMethod, AuthProfile } from "@agentproto/auth"
import type { AdapterAuthManifest } from "@agentproto/auth"
import {
  resolveLlmModelRoute,
  tryParseModelRef,
  formatModelRef,
} from "@agentproto/model-catalog/route-identity"
import {
  getModelProvider,
  resolvePricingExact,
  resolveContextWindow,
  formatTokens,
  LLM_PRICING_CATALOG,
  MODEL_ALIASES,
  type LLMPricing,
} from "@agentproto/model-catalog/llm"
import { getAnthropicGatewayPreset } from "@agentproto/provider-presets"
import { subscriptionSurfaceFor, type AdapterAuthDescriptor } from "./config/spawn-defaults.js"
import { eligibleProfilesForRoute, servedWithoutCredential, spawnEligibilityManifest } from "./eligibility-manifest.js"
import type { RouteSpec } from "./config/session-config.js"
import { WIDENING_ROUTES, normalizeRouterPrefixedId } from "./router-routes.js"
import { profileAllowsModelId } from "./accounts/profile-model-allowlist.js"

export type { RouteSpec } from "./config/session-config.js"
export { WIDENING_ROUTES } from "./router-routes.js"

/**
 * Vendor-specific compatibility routes: canonical protocol surfaces that can
 * bill the same model family without duplicating catalog entries. A model whose
 * pricing-catalog vendor is `xai` is legitimately reachable both on the native
 * `xai` API route and on the Anthropic-compatible `xai-anthropic` route; the
 * two routes are distinct billing endpoints so the right auth profile matches
 * the right protocol.
 */
const VENDOR_COMPATIBILITY_ROUTES: Readonly<Record<string, readonly string[]>> = {
  xai: ["xai", "xai-anthropic"],
}

/** One model entry as declared in an adapter's `models.allowed`
 *  (`AdapterModelInfo`, `packages/cli/src/registry/resolve.ts:134-142`) —
 *  the subset this module needs. */
export interface CatalogAdapterModelInput {
  /** Model id exactly as declared — bare (`"claude-opus-4-8"`) or
   *  `vendor/product` form. */
  id: string
  /** The billing provider/route this model entry reaches on (`
   *  AdapterModelInfo.provider`) — e.g. `"moonshot"` or `"openrouter"`.
   *  Takes precedence over the id's own implied vendor route. */
  provider?: string
  /** The adapter mode id that must be applied to reach this model on a
   *  non-direct route (`AdapterModelInfo.mode`) — e.g. `"moonshot"`.
   *  Undefined ⇒ direct route (the model's own vendor, or `provider`). */
  mode?: string
}

/** One installed adapter's contribution to the catalog. */
export interface CatalogAdapterInput {
  slug: string
  models: readonly CatalogAdapterModelInput[]
  /** This adapter's billing-auth capability on its DIRECT route — the same
   *  projection `resolveAuthSpec` reads (`spawn-defaults.ts:226`). Omitted
   *  ⇒ the adapter presents no auth method, so rows it curates are
   *  discoverable but never runnable through it alone. */
  authDescriptor?: AdapterAuthDescriptor
  /** How this adapter's spawn ROUTE relates to the chosen model (AIP-45
   *  launch-menu drill-down). `"free"` = the adapter can route arbitrary
   *  models through gateways (`base_url`). `"derived-from-model"` = the
   *  endpoint falls out of the model id's vendor prefix. Absent/undefined
   *  ⇒ fixed single-provider adapter; widened gateway routes are not
   *  attached to it. */
  routeSelection?: "free" | "derived-from-model"
}

export interface CatalogModelsQuery {
  /** Keep only routes reachable via this adapter slug. */
  adapter?: string
  /** Keep only this vendor's entry. */
  vendor?: string
  /** Keep only routes with this route id. */
  route?: string
  /** Drop every route with `runnable: false`. */
  runnableOnly?: boolean
  /**
   * Attach each route's per-hosting-provider rows (`endpoints`) and the date
   * they were last observed to change (`endpointsAsOf`). Off by default: the
   * rows answer "who else serves this model, and at what price", and a router
   * route can carry a dozen of them, so the catalog stays lean unless the
   * caller asks. Provider-agnostic — every source that publishes per-host
   * rates fills the same rows.
   */
  providers?: boolean
}

export interface CatalogPricing {
  inPer1M: number
  outPer1M: number
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
  variablePricing?: boolean
  reasoning?: boolean
}

/** One hosting provider's rate on a route, mirrored from the catalog's
 *  `LLMPricingEndpoint` (`@agentproto/model-catalog/llm`) into this response's
 *  naming (`inPer1M` / `outPer1M`, as in {@link CatalogPricing}). */
export interface CatalogEndpoint {
  /** Hosting provider name as the source spells it (e.g. `"DeepInfra"`). */
  provider: string
  /**
   * The source's routing tag for this host (`"deepinfra/fp4"`) — the HOST KEY
   * to join on, and what the router accepts as a pin. Two rows can share a
   * `provider` and differ only by tag, so `provider` alone is display text:
   * a consumer keying on hosts reads `tag`, and falls back to `provider` only
   * for a row whose source publishes no tag.
   */
  tag?: string
  inPer1M: number
  outPer1M: number
  /** Cache prices as ratios of THIS host's `inPer1M`. */
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
  /** Quantization the host serves (`"fp8"`, `"bf16"`, …) when published. */
  quantization?: string
  /** False when the source reports the host as degraded or down. */
  available: boolean
}

export interface CatalogRoute {
  route: string
  ref: string
  baseUrl: string | null
  pricing: CatalogPricing | null
  /** Human-readable max input tokens (e.g. `"1M"`, `"200k"`), from the
   *  live-synced CONTEXT_WINDOWS table (`resolveContextWindow`); null when
   *  no synced provider carries this id. Consumers wanting the raw integer
   *  can re-resolve via `resolveContextWindow(ref product)` or parse. */
  contextWindow: string | null
  /** Human-readable max output tokens (same source/format), null when the
   *  source doesn't publish a completion cap for this id. */
  maxOutput: string | null
  runnable: boolean
  eligibleProfiles: string[]
  adapterModes: string[]
  adapters: string[]
  curated: boolean
  /**
   * True when MORE THAN ONE distinct model is servable on this route across
   * the whole catalog join (AIP-45 launch-menu drill-down, SPEC §3/§5.3).
   * Derived from the model×route join, never a hand-maintained table:
   * `anthropic`/`openrouter`/`llm-endpoint` serve many models (`true`),
   * a single-model gateway like `moonshot` serves one (`false`). A
   * single-model route pins every model tier to its one model downstream,
   * and gates the custom-gateway A-vs-B promotion (SPEC D5). Independent of
   * the caller's query filters — this is the route's intrinsic capacity, so
   * the same route reports the same `multiModel` in a filtered response.
   */
  multiModel: boolean
  /**
   * Per-hosting-provider rates for this route — present only when the caller
   * asked for them (`CatalogModelsQuery.providers`) and the route's source
   * publishes them. One row per host, with that host's own prices: a router
   * route served by a dozen hosts can be several times more expensive on one
   * than another, which the single route-level `pricing` cannot express.
   */
  endpoints?: CatalogEndpoint[]
  /**
   * ISO date (`YYYY-MM-DD`) at which those rows were last observed to change;
   * present exactly when `endpoints` is, `null` when the source publishes no
   * date. `null` means "age unknown", never "fresh".
   */
  endpointsAsOf?: string | null
}

/**
 * One route's servable-model index (SPEC §3.9) — the flat, per-route view
 * that lets a capability-derived UI derive tier pinning without re-walking
 * the vendor/product tree. `servableModels` is the set of `vendor/product`
 * model identities reachable on this route across the whole join;
 * `multiModel` is `servableModels.length > 1` (the same value carried on
 * every {@link CatalogRoute} with this id). Always the full, unfiltered
 * catalog capacity, independent of the query — a route's model-count is
 * intrinsic, not a view of the filtered result.
 */
export interface CatalogRouteSummary {
  route: string
  servableModels: string[]
  multiModel: boolean
}

export interface CatalogProduct {
  product: string
  routes: CatalogRoute[]
}

export interface CatalogVendor {
  vendor: string
  products: CatalogProduct[]
}

export interface CatalogModelsResponse {
  vendors: CatalogVendor[]
  /**
   * Flat servable-models-per-route index (SPEC §3.9), one entry per distinct
   * route id in the catalog, sorted by route. Exposes the same join the
   * nested `multiModel` flags derive from, so a capability layer can compute
   * tier pinning per route without re-walking the vendor tree. Always the
   * full, unfiltered catalog capacity (see {@link CatalogRouteSummary}).
   */
  routes: CatalogRouteSummary[]
}

export interface BuildCatalogModelsInput {
  adapters: readonly CatalogAdapterInput[]
  profiles: readonly AuthProfile[]
  query?: CatalogModelsQuery
}

/** A resolved model identity + pricing, independent of which adapter (if
 *  any) declared it. */
interface ResolvedModel {
  vendor: string
  product: string
  /** The route this id resolves to on its OWN — vendor for a direct id,
   *  a router name when the id already carries `@route`. */
  directRoute: string
  ref: string
  baseUrl: string | null
  pricing: CatalogPricing | null
  /** Per-hosting-provider rates the route's source publishes, already
   *  projected — attached to the response only when the caller asks
   *  (`CatalogModelsQuery.providers`). */
  endpoints?: CatalogEndpoint[]
  /** ISO date those rows last changed, from the source's generated table. */
  endpointsAsOf?: string | null
}


/** {@link resolveLlmModelRoute} that never throws. `resolveLlmModelRoute`
 *  parses through the strict `parseModelRef`, which throws on a still-
 *  unparseable ref (e.g. an unrecognised 3-segment id that normalization
 *  didn't rewrite) — defense-in-depth so a single bad id can never 500 the
 *  catalog. */
function tryResolveLlmModelRoute(id: string): ReturnType<typeof resolveLlmModelRoute> {
  try {
    return resolveLlmModelRoute(id)
  } catch {
    return undefined
  }
}

/** Infer a vendor from a bare id family prefix — ports `providerFromIdPrefix`
 *  (`packages/cli/src/commands/models.ts:47-54`) so a model id that predates
 *  its pricing-catalog entry still gets a vendor instead of `"unknown"`. */
function vendorFromIdPrefix(bareId: string): string | undefined {
  if (/^claude[-/]/.test(bareId)) return "anthropic"
  if (/^(gpt[-/]|o[1-9](-|$)|chatgpt)/.test(bareId)) return "openai"
  if (/^gemini[-/]/.test(bareId)) return "google"
  if (/^grok[-/]/.test(bareId)) return "x-ai"
  if (/^deepseek[-/]/.test(bareId)) return "deepseek"
  return undefined
}

/** Project an LLMPricing row into the catalog response shape, keeping optional
 *  cache/meta fields only when the source supplies them. */
function catalogPricingOf(pricing: LLMPricing): CatalogPricing {
  return {
    inPer1M: pricing.inputPer1M,
    outPer1M: pricing.outputPer1M,
    ...(pricing.cacheReadMultiplier === undefined
      ? {}
      : { cacheReadMultiplier: pricing.cacheReadMultiplier }),
    ...(pricing.cacheWriteMultiplier === undefined
      ? {}
      : { cacheWriteMultiplier: pricing.cacheWriteMultiplier }),
    ...(pricing.cacheWrite1hMultiplier === undefined
      ? {}
      : { cacheWrite1hMultiplier: pricing.cacheWrite1hMultiplier }),
    ...(pricing.variablePricing ? { variablePricing: true } : {}),
    ...(pricing.reasoning ? { reasoning: true } : {}),
  }
}

/** Project a route's per-host rows into the response shape — `undefined` when
 *  the source publishes none, so a caller can attach the fields only on demand
 *  without re-checking emptiness here. */
function catalogEndpointsOf(
  pricing: LLMPricing,
): { endpoints: CatalogEndpoint[]; endpointsAsOf: string | null } | undefined {
  if (!pricing.endpoints || pricing.endpoints.length === 0) return undefined
  return {
    endpoints: pricing.endpoints.map(endpoint => ({
      provider: endpoint.providerName,
      ...(endpoint.tag === undefined ? {} : { tag: endpoint.tag }),
      inPer1M: endpoint.inputPer1M,
      outPer1M: endpoint.outputPer1M,
      ...(endpoint.cacheReadMultiplier === undefined
        ? {}
        : { cacheReadMultiplier: endpoint.cacheReadMultiplier }),
      ...(endpoint.cacheWriteMultiplier === undefined
        ? {}
        : { cacheWriteMultiplier: endpoint.cacheWriteMultiplier }),
      ...(endpoint.cacheWrite1hMultiplier === undefined
        ? {}
        : { cacheWrite1hMultiplier: endpoint.cacheWrite1hMultiplier }),
      ...(endpoint.quantization === undefined ? {} : { quantization: endpoint.quantization }),
      available: endpoint.available,
    })),
    endpointsAsOf: pricing.endpointsAsOf ?? null,
  }
}

/** Resolve a model id to its vendor/product/route/pricing, in three tiers:
 *  the route-identity resolver (handles both `vendor/product[@route]` and
 *  legacy bare ids with pricing), then a bare vendor/product parse with no
 *  pricing, then the id-prefix heuristic as a last resort. Never throws —
 *  every id gets SOME vendor rather than being dropped from the catalog. */
function resolveModelId(id: string): ResolvedModel {
  // A router-prefixed Mastra id (`openrouter/z-ai/glm-5.2`) becomes its
  // canonical route-identity (`z-ai/glm-5.2@openrouter`) BEFORE any parse, so
  // it resolves to a real vendor/product/route row instead of throwing.
  const normalized = normalizeRouterPrefixedId(id)
  const resolved = tryResolveLlmModelRoute(normalized)
  if (resolved) {
    return {
      vendor: resolved.vendor,
      product: resolved.product,
      directRoute: resolved.route,
      ref: formatModelRef(resolved.ref),
      baseUrl: resolved.transport.baseUrl ?? null,
      pricing: catalogPricingOf(resolved.pricing),
      ...catalogEndpointsOf(resolved.pricing),
    }
  }
  const parsed = tryParseModelRef(normalized)
  if (parsed) {
    return {
      vendor: parsed.vendor,
      product: parsed.product,
      directRoute: parsed.route,
      ref: formatModelRef(parsed),
      baseUrl: null,
      pricing: null,
    }
  }
  const vendor = vendorFromIdPrefix(id) ?? "unknown"
  return {
    vendor,
    product: id,
    directRoute: vendor,
    ref: `${vendor}/${id}`,
    baseUrl: null,
    pricing: null,
  }
}

/** Which auth methods are presentable on a model's DIRECT route — whatever
 *  the adapter's descriptor declares, derivable from `authSubscription`/
 *  `provider` exactly as SPEC §3.4 calls for. Only called for a genuinely
 *  direct route (see `isDirectRoute`); a gateway/router route is always
 *  api-key only (SPEC §1c — no third-party gateway has an oauth-bearer
 *  path), regardless of what the underlying model's own vendor is. */
function methodsForDirect(
  descriptor: AdapterAuthDescriptor | undefined,
  endpoint?: string,
): AuthMethod[] {
  const methods: AuthMethod[] = []
  // oauth-bearer requires an explicit, provider-matching subscription
  // surface — see `subscriptionSurfaceFor`'s doc in spawn-defaults.ts.
  if (subscriptionSurfaceFor(descriptor?.authSubscription, endpoint) !== undefined) {
    methods.push("oauth-bearer")
  }
  if (descriptor?.provider || descriptor?.modelDerivedApiKey) methods.push("api-key")
  return methods
}

/** True iff this model entry resolves to its OWN vendor with no adapter
 *  mode override — i.e. reached without any gateway/router redirection.
 *  An explicit `model.mode` (adapter gateway mode, e.g. `"moonshot"`) is
 *  ALWAYS a redirection even when the mode id happens to equal the
 *  model's resolved vendor (e.g. a `moonshot/kimi-…` model routed via
 *  claude-code's `moonshot` mode) — SPEC §1c's "moonshot profile, not the
 *  Claude sub" holds regardless of whose model is being served. An id
 *  that already carries its own `@route` suffix (`resolved.directRoute !==
 *  resolved.vendor`) is equally a router path even with no adapter mode.
 *  A `model.provider` that matches the model's own vendor is still a
 *  direct route; only a provider/route that differs is a redirection. */
function isDirectRoute(route: string, mode: string | undefined, resolved: ResolvedModel): boolean {
  return mode === undefined && route === resolved.vendor && resolved.directRoute === resolved.vendor
}

interface RouteContribution {
  vendor: string
  product: string
  route: string
  ref: string
  baseUrl: string | null
  pricing: CatalogPricing | null
  /** Per-host rows the route's source publishes, projected. */
  endpoints?: CatalogEndpoint[]
  endpointsAsOf?: string | null
  curated: boolean
  adapterSlug?: string
  adapterMode?: string
  methods: readonly AuthMethod[]
}

/** Curated contributions — one per adapter-declared model entry. */
function curatedContributions(
  adapters: readonly CatalogAdapterInput[],
): RouteContribution[] {
  const out: RouteContribution[] = []
  for (const adapter of adapters) {
    for (const model of adapter.models) {
      const resolved = resolveModelId(model.id)
      const route = model.mode ?? model.provider ?? resolved.directRoute
      const methods: AuthMethod[] = isDirectRoute(route, model.mode, resolved)
        ? methodsForDirect(adapter.authDescriptor, route)
        : ["api-key"]
      out.push({
        vendor: resolved.vendor,
        product: resolved.product,
        route,
        ref: resolved.ref,
        baseUrl: resolved.baseUrl,
        pricing: resolved.pricing,
        ...(resolved.endpoints ? { endpoints: resolved.endpoints } : {}),
        ...(resolved.endpointsAsOf === undefined ? {} : { endpointsAsOf: resolved.endpointsAsOf }),
        curated: true,
        adapterSlug: adapter.slug,
        ...(model.mode ? { adapterMode: model.mode } : {}),
        methods,
      })
    }
  }
  return out
}

/** Widen beyond every adapter's declared list (SPEC §5.1): for each
 *  distinct (vendor, product) already known from a curated contribution,
 *  probe the router routes route-identity knows about and add a
 *  non-curated contribution for any that resolve and aren't already
 *  covered by a curated row.
 *
 *  Widened routes are only attached to adapters that explicitly declare
 *  `routeSelection: "free"` — those are the adapters that can route an
 *  arbitrary model through a gateway via `base_url`. Fixed-provider and
 *  `derived-from-model` adapters must not be advertised on routes they
 *  cannot truthfully choose. */
function widenedContributions(
  adapters: readonly CatalogAdapterInput[],
  curated: readonly RouteContribution[],
): RouteContribution[] {
  const freeAdapters = adapters
    .filter(a => a.routeSelection === "free")
    .map(a => a.slug)
  if (freeAdapters.length === 0) return []

  const seenProducts = new Map<string, Set<string>>() // "vendor/product" -> routes already present
  for (const c of curated) {
    const key = `${c.vendor}/${c.product}`
    const routes = seenProducts.get(key) ?? new Set<string>()
    routes.add(c.route)
    seenProducts.set(key, routes)
  }

  const out: RouteContribution[] = []
  for (const [key, existingRoutes] of seenProducts) {
    const [vendor, product] = key.split("/", 2) as [string, string]
    for (const router of WIDENING_ROUTES) {
      if (existingRoutes.has(router)) continue
      const resolved = tryResolveLlmModelRoute(`${vendor}/${product}@${router}`)
      if (!resolved) continue
      for (const adapterSlug of freeAdapters) {
        out.push({
          vendor,
          product,
          route: router,
          ref: formatModelRef(resolved.ref),
          baseUrl: resolved.transport.baseUrl ?? null,
          pricing: catalogPricingOf(resolved.pricing),
          ...catalogEndpointsOf(resolved.pricing),
          curated: false,
          adapterSlug,
          methods: ["api-key"],
        })
      }
    }
  }
  return out
}

/**
 * Compatibility routes: canonical protocol surfaces that bill a model family
 * without duplicating pricing entries. For xAI, the same Grok models are
 * reachable on the native OpenAI-flavor `xai` route and on the Anthropic-
 * compatible `xai-anthropic` route; the catalog joins both so the matching
 * auth profile (`xai` vs `xai-anthropic`) can be endpoint-eligible for the
 * right protocol.
 *
 * Rows are generated straight from the static pricing catalog (vendor `xai`),
 * not from adapter curation, because the existing adapters only declare the
 * OpenRouter xAI ids (`x-ai/grok-*@openrouter`). The `xai-anthropic` rows are
 * attached to adapters that can route arbitrary models through an Anthropic-
 * compatible gateway (`routeSelection: "free"`). The direct `xai` rows carry
 * no adapter attachment because there is no agent adapter in the registry that
 * speaks the native xAI OpenAI surface today; they are still listed so the
 * `xai` profile can see the models it bills and whether they are runnable.
 */
function compatibilityContributions(
  adapters: readonly CatalogAdapterInput[],
): RouteContribution[] {
  const freeAdapters = adapters
    .filter(a => a.routeSelection === "free")
    .map(a => a.slug)
  const out: RouteContribution[] = []

  for (const [product, pricing] of Object.entries(LLM_PRICING_CATALOG)) {
    if (pricing.provider !== "xai") continue
    const vendor = pricing.vendor ?? "xai"
    const compatRoutes = VENDOR_COMPATIBILITY_ROUTES[vendor]
    if (!compatRoutes) continue

    const direct = resolveLlmModelRoute(`${vendor}/${product}`)
    if (!direct) continue

    for (const route of compatRoutes) {
      const ref = route === vendor ? `${vendor}/${product}` : `${vendor}/${product}@${route}`
      const baseUrl =
        route === "xai-anthropic"
          ? getAnthropicGatewayPreset("xai-anthropic").baseUrl
          : null
      const rowBase: RouteContribution = {
        vendor,
        product,
        route,
        ref,
        baseUrl,
        pricing: catalogPricingOf(direct.pricing),
        ...catalogEndpointsOf(direct.pricing),
        curated: false,
        methods: ["api-key"],
      }
      if (route === "xai-anthropic" && freeAdapters.length > 0) {
        for (const adapterSlug of freeAdapters) {
          out.push({ ...rowBase, adapterSlug })
        }
      } else {
        out.push(rowBase)
      }
    }
  }
  return out
}

interface MergedRow {
  vendor: string
  product: string
  route: string
  ref: string
  baseUrl: string | null
  pricing: CatalogPricing | null
  endpoints?: CatalogEndpoint[]
  endpointsAsOf?: string | null
  curated: boolean
  adapters: string[]
  adapterModes: string[]
  methods: AuthMethod[]
}

/** Merge contributions sharing a (vendor, product, route) key — multiple
 *  adapters can curate the same route, and a widened route always merges
 *  into whichever curated row already claimed it. */
function mergeContributions(
  contributions: readonly RouteContribution[],
): MergedRow[] {
  const rows = new Map<string, MergedRow>()
  for (const c of contributions) {
    const key = `${c.vendor} ${c.product} ${c.route}`
    const existing = rows.get(key)
    if (!existing) {
      rows.set(key, {
        vendor: c.vendor,
        product: c.product,
        route: c.route,
        ref: c.ref,
        baseUrl: c.baseUrl,
        pricing: c.pricing,
        ...(c.endpoints ? { endpoints: c.endpoints } : {}),
        ...(c.endpointsAsOf === undefined ? {} : { endpointsAsOf: c.endpointsAsOf }),
        curated: c.curated,
        adapters: c.adapterSlug ? [c.adapterSlug] : [],
        adapterModes: c.adapterMode ? [c.adapterMode] : [],
        methods: [...c.methods],
      })
      continue
    }
    existing.curated = existing.curated || c.curated
    existing.baseUrl = existing.baseUrl ?? c.baseUrl
    existing.pricing = existing.pricing ?? c.pricing
    // First non-empty panel wins: every contribution for one (vendor, product,
    // route) key reads the SAME pricing row, so the rows are identical.
    if (existing.endpoints === undefined && c.endpoints !== undefined) {
      existing.endpoints = c.endpoints
      existing.endpointsAsOf = c.endpointsAsOf ?? null
    }
    if (c.adapterSlug && !existing.adapters.includes(c.adapterSlug)) {
      existing.adapters.push(c.adapterSlug)
    }
    if (c.adapterMode && !existing.adapterModes.includes(c.adapterMode)) {
      existing.adapterModes.push(c.adapterMode)
    }
    for (const m of c.methods) {
      if (!existing.methods.includes(m)) existing.methods.push(m)
    }
  }
  return [...rows.values()]
}

/** The billed vendor for a (vendor, route) pair — the model's own vendor on
 *  its direct route, else the route's own id (SPEC §1c). */
function billedVendor(vendor: string, route: string): string {
  return route === vendor ? vendor : route
}

/**
 * Per-model curation gate (WS3): does `profile`'s allowlist admit this model?
 * An ABSENT `models` field, or `mode: "all"`, admits everything — the exact
 * pre-curation behavior, so a profile that predates the field is unchanged
 * (the byte-identical invariant). A `mode: "allow"` profile admits the model
 * only when its catalog identity is in the list — matched against BOTH the
 * route-qualified `ref` (`z-ai/glm-5.2@openrouter`) and the route-independent
 * `vendor/product` (`z-ai/glm-5.2`), so a curated id in either form is honored.
 * It ALSO honors the BARE product (`claude-opus-4-8` — everything after the
 * first `/` of `vendorProduct`), but ONLY on a DIRECT route (a `ref` with no
 * `@route` suffix). The vscode "+ Models" picker writes bare pricing-catalog
 * ids verbatim into an allowlist for single-vendor DIRECT endpoints (anthropic,
 * moonshot, …), and every existing user allowlist for those is in that form, so
 * the bare tolerance keeps them working with zero migration. It is deliberately
 * NOT extended to multi-vendor GATEWAY endpoints (openrouter/requesty host the
 * same bare product under many vendor prefixes — `sference/glm-5.2` and
 * `z-ai/glm-5.2` are distinct rows on the same endpoint), where a bare id would
 * over-widen across sibling vendors. For those the `ref` (`z-ai/glm-5.2@openrouter`)
 * or the `vendor/product` form (`z-ai/glm-5.2`) is required — which is exactly
 * what the picker writes for gateway endpoints anyway.
 * This is deliberately downstream of `eligibleProfiles` (the endpoint/method
 * gate): a curated profile stays endpoint-eligible but services only its
 * chosen model refs.
 */
function profileAllowsModel(profile: AuthProfile, ref: string, _vendorProduct: string): boolean {
  // Delegates to the shared enforcement predicate (also used by spawn and
  // live `set_model`) so the catalog's read-side decision and every write path
  // cannot drift. `ref` alone carries vendor/product and the `@route` split.
  return profileAllowsModelId(profile, ref, { direct: !ref.includes("@") })
}

/** True for a harness whose CLI owns its login and bills no provider API key:
 *  an `external` subscription surface, no fixed provider, no model-derived
 *  key, no gateway bearer. Such a harness is runnable without any auth
 *  profile. A provider-scoped external surface (codex, gemini) is NOT this
 *  case: it still bills a provider and keeps going through profiles. */
function usesOwnCliLogin(descriptor: AdapterAuthDescriptor | undefined): boolean {
  if (!descriptor) return false
  if (descriptor.provider || descriptor.modelDerivedApiKey || descriptor.gatewayAuth) {
    return false
  }
  const surfaces = descriptor.authSubscription
    ? Array.isArray(descriptor.authSubscription)
      ? descriptor.authSubscription
      : [descriptor.authSubscription]
    : []
  return surfaces.length > 0 && surfaces.every(surface => surface.external === true)
}

/** The pure join (SPEC §5): adapter-declared models + router widening +
 *  the #470 eligibility predicate → the vendor/product/route tree. No I/O —
 *  callers (the HTTP route / MCP tool) own loading adapters + profiles. */
export function buildCatalogModels(
  input: BuildCatalogModelsInput,
): CatalogModelsResponse {
  const curated = curatedContributions(input.adapters)
  const contributions = [
    ...curated,
    ...widenedContributions(input.adapters, curated),
    ...compatibilityContributions(input.adapters),
  ]
  const merged = mergeContributions(contributions)
  const query = input.query ?? {}

  // The adapter named by the query (if any). When set, each row's
  // `eligibleProfiles` is projected through THAT adapter's REAL auth
  // descriptor — the SAME `spawnEligibilityManifest` tiers
  // `resolveAccessProfileAuth` resolves — instead of the route-level
  // synthetic manifest below. The synthetic manifest unions auth methods
  // across EVERY adapter that curates the route, so it can offer a profile
  // the named adapter's spawn then refuses (route-authority drift). One
  // lookup, reused for every row — no per-route N+1 adapter resolution.
  const queryAdapter = query.adapter
    ? input.adapters.find(a => a.slug === query.adapter)
    : undefined

  // Servable-models-per-route (SPEC §3.9), over the FULL join — a route's
  // model-count is an intrinsic capability, not a view of the caller's
  // query, so `multiModel` stays stable under filtering. A model identity is
  // its `vendor/product` (the same key `widenedContributions` dedupes on), so
  // the same product served by several adapters counts once.
  const servableByRoute = new Map<string, Set<string>>()
  for (const row of merged) {
    const set = servableByRoute.get(row.route) ?? new Set<string>()
    set.add(`${row.vendor}/${row.product}`)
    servableByRoute.set(row.route, set)
  }
  const isMultiModel = (route: string): boolean =>
    (servableByRoute.get(route)?.size ?? 0) > 1

  const vendors = new Map<string, Map<string, CatalogRoute[]>>()
  for (const row of merged) {
    if (query.vendor && row.vendor !== query.vendor) continue
    if (query.route && row.route !== query.route) continue
    if (query.adapter && !row.adapters.includes(query.adapter)) continue

    // Per-model wallet-serviceability gate (SPEC §1c parity with the spawn
    // guard, `checkModelWalletEligibility` / session-spawn.ts:1143): a DIRECT
    // vendor route — `row.route === row.vendor` with no adapter-mode override
    // in play (`row.adapterModes.length === 0`; an override can coincidentally
    // route === vendor, e.g. a `moonshot` mode reached serving a moonshot-
    // vendor model — see `isDirectRoute`'s own doc comment) — is the catalog's
    // equivalent of spawning with no `route.gateway` named: the adapter's
    // fixed wallet is billed, and that wallet might not actually service this
    // specific model (`claude-fable-5` bills `openrouter`/`requesty`, never
    // `anthropic`, even though the `claude-code` adapter curates it). Reuses
    // the SAME predicate the spawn guard uses — no parallel per-model table.
    // A gateway/mode/router route is the catalog's equivalent of an EXPLICIT
    // `route.gateway` — the spawn guard deliberately never second-guesses
    // that (routing any model through any named gateway's api-key is
    // legitimate), so it is left ungated here too.
    const isDirectVendorRoute = row.route === row.vendor && row.adapterModes.length === 0
    const walletEligible =
      !isDirectVendorRoute ||
      checkModelWalletEligibility(`${row.vendor}/${row.product}`, row.route).ok

    // Adapter-grounded projection when the caller named one: the row's
    // eligible set is exactly what `resolveAccessProfileAuth` accepts for
    // THIS adapter on THIS route — the row's route is treated as pinned
    // (`{gateway: row.route}`), so `direct`/methods fall out of the adapter's
    // own descriptor tiers (fixed provider > `modelProviders` > catalog
    // prefix), never a union across unrelated adapters.
    //   `undefined` ⇒ no adapter named: keep the route-level synthetic
    //   manifest (it feeds nothing adapter-sensitive).
    //   `null` ⇒ an adapter was named but presents no billing-auth: the spawn
    //   layer refuses EVERY profile for it (`resolveAccessProfileAuth`'s
    //   `!authDescriptor` branch), so the row is honestly unrunnable through
    //   that adapter rather than offered on the sibling-union methods.
    const projected =
      queryAdapter === undefined
        ? undefined
        : queryAdapter.authDescriptor
          ? spawnEligibilityManifest(
              queryAdapter.slug,
              queryAdapter.authDescriptor,
              { gateway: row.route },
              row.ref,
            )
          : null
    const manifest: AdapterAuthManifest = projected?.manifest ?? {
      id: `${row.vendor}/${row.product}@${row.route}`,
      endpointByRoute: { [row.route]: billedVendor(row.vendor, row.route) },
      methodsByRoute: { [row.route]: row.methods },
    }
    // The endpoint/method-eligible profiles for this route (whole-profile
    // enable/disable already applied inside `eligibleProfiles`), then narrowed
    // by each profile's per-model curation allowlist (WS3). A profile with no
    // `models` field passes through untouched, so the non-curated join is
    // byte-identical to before.
    const eligible =
      walletEligible && projected !== null
        ? eligibleProfilesForRoute(input.profiles, manifest, projected?.routeId ?? row.route, `${row.vendor}/${row.product}`).filter(p =>
            profileAllowsModel(p, row.ref, `${row.vendor}/${row.product}`),
          )
        : []
    // A harness that authenticates itself (its CLI owns the login: copilot-cli,
    // antigravity) needs no billing profile, so it has no profile to be
    // "eligible" for. When the caller named that harness, its own curated rows
    // are runnable through the harness login (`eligibleProfiles` stays empty,
    // which pickers render as "Harness login"). Never applied to a global
    // listing: there, a sibling harness curating the same id must not make
    // another route look runnable.
    // `walletEligible` is deliberately NOT part of this: the harness login
    // pays for the turn, not the provider wallet the route would imply.
    const runnable =
      eligible.length > 0 ||
      (queryAdapter !== undefined &&
        (usesOwnCliLogin(queryAdapter.authDescriptor) ||
          servedWithoutCredential(queryAdapter.slug, row.route, row.pricing)))
    if (query.runnableOnly && !runnable) continue

    const ctx = resolveContextWindow(row.product)
    const route: CatalogRoute = {
      route: row.route,
      ref: row.ref,
      baseUrl: row.baseUrl,
      pricing: row.pricing,
      // Live-synced context window (max input) + max output, when a synced
      // provider (Anthropic/Groq/xAI/Moonshot/Mistral/Google) carries this
      // id — null otherwise. All CONTEXT_WINDOWS providers get this, not
      // only Anthropic. Formatted for display (`1M`/`200k`); consumers
      // needing the raw integer resolve it themselves.
      contextWindow: formatTokens(ctx?.contextWindow),
      maxOutput: formatTokens(ctx?.maxOutput),
      runnable,
      eligibleProfiles: eligible.map(p => p.id),
      adapterModes: row.adapterModes,
      adapters: row.adapters,
      curated: row.curated,
      multiModel: isMultiModel(row.route),
      // Per-host rows are opt-in (`query.providers`): with them on, a route
      // reports every hosting provider the source lists and the date that
      // panel last changed; off, the row is exactly the pre-existing shape,
      // so every current consumer keeps its payload.
      ...(query.providers && row.endpoints
        ? { endpoints: row.endpoints, endpointsAsOf: row.endpointsAsOf ?? null }
        : {}),
    }

    const products = vendors.get(row.vendor) ?? new Map<string, CatalogRoute[]>()
    vendors.set(row.vendor, products)
    const routes = products.get(row.product) ?? []
    products.set(row.product, routes)
    routes.push(route)
  }

  const result: CatalogVendor[] = [...vendors.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([vendor, products]) => ({
      vendor,
      products: [...products.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([product, routes]) => ({
          product,
          routes: [...routes].sort((a, b) => a.route.localeCompare(b.route)),
        })),
    }))

  const routes: CatalogRouteSummary[] = [...servableByRoute.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, models]) => ({
      route,
      servableModels: [...models].sort((a, b) => a.localeCompare(b)),
      multiModel: models.size > 1,
    }))

  return { vendors: result, routes }
}

/**
 * Resolve the effective billing route for a session: a parseable model ref's
 * own route is authoritative, `routeGateway` is only consulted when the model
 * carries no explicit `@route` or is unparseable (including router-prefixed ids
 * like `openrouter/vendor/product`, which are normalized to the canonical
 * suffix form first).
 */
export function resolveEffectiveRoute(
  model: string | undefined,
  routeGateway: string | undefined,
): string | undefined {
  if (!model) return routeGateway
  const normalized = normalizeRouterPrefixedId(model)
  const parsed = tryParseModelRef(normalized)
  if (!parsed) return routeGateway
  if (parsed.route !== parsed.vendor) return parsed.route
  return routeGateway ?? parsed.route
}

/** Rewrite `model`'s `@route` suffix to `route`. Bare/unparseable ids are
 *  returned unchanged because they have no suffix to rewrite. */
export function modelWithRoute(model: string, route: string): string {
  const parsed = tryParseModelRef(model)
  if (!parsed) return model
  return formatModelRef({ ...parsed, route })
}

/**
 * Reconcile independent `model` and `route` overrides so they never describe
 * two different billing endpoints. Returns the effective values; mutating
 * callers replace their effective model/route with these results.
 *
 * Rules:
 *  - explicit `@route` on the model wins over a stale/conflicting route.gateway;
 *  - a route-only override rewrites a parseable model string to match;
 *  - a model-only override synthesizes a route field whenever the model's
 *    resolved route differs from the previous route.gateway;
 *  - passing BOTH overrides that contradict each other is a caller bug → throw.
 */
export function reconcileModelRoute(input: {
  prevModel?: string
  prevRoute?: RouteSpec
  model?: string
  route?: RouteSpec
}): { model?: string; route?: RouteSpec } {
  const { prevModel, prevRoute, model: overrideModel, route: overrideRoute } = input

  if (overrideModel !== undefined && overrideRoute !== undefined) {
    const parsed = tryParseModelRef(overrideModel)
    if (parsed && parsed.route !== parsed.vendor && parsed.route !== overrideRoute.gateway) {
      throw new Error(
        `reconcileModelRoute: model "${overrideModel}" pins route "${parsed.route}" ` +
          `but route override is "${overrideRoute.gateway}"`,
      )
    }
    return { model: overrideModel, route: overrideRoute }
  }

  if (overrideModel !== undefined) {
    const parsed = tryParseModelRef(overrideModel)
    if (parsed) {
      const hasExplicitRoute = parsed.route !== parsed.vendor
      // An explicit @route always deserves a matching route field; a vendor-
      // implied route only rewrites a stale/conflicting prevRoute.
      if (hasExplicitRoute && prevRoute?.gateway !== parsed.route) {
        return { model: overrideModel, route: { gateway: parsed.route } }
      }
      if (!hasExplicitRoute && prevRoute && prevRoute.gateway !== parsed.route) {
        return { model: overrideModel, route: { gateway: parsed.route } }
      }
    }
    return { model: overrideModel, route: prevRoute }
  }

  if (overrideRoute !== undefined) {
    if (prevModel !== undefined) {
      return { model: modelWithRoute(prevModel, overrideRoute.gateway), route: overrideRoute }
    }
    return { route: overrideRoute }
  }

  return { model: prevModel, route: prevRoute }
}

/**
 * The billing routes that can service `model`, reusing the SAME route-identity
 * resolution this module's catalog join uses (SPEC §1c serviceability) — never
 * a parallel per-model provider table. A route R services the model iff:
 *   - R is the model's catalog billing provider (`getModelProvider` — the native
 *     vendor SDK for a bare/direct id, or the router for a gateway-only slash id
 *     like `deepseek/deepseek-v4-pro` ⇒ `openrouter`),
 *   - R is an explicit `@route` carried in the id (`…@openrouter`), or
 *   - the model resolves on R as one of the {@link WIDENING_ROUTES} router routes
 *     (catches requesty-only ids like `sference/…` that carry no pricing-catalog
 *     `provider` for `getModelProvider` to return).
 *
 * Returns the DISTINCT serviceable routes; EMPTY when the model is unknown to
 * the catalog — a mismatch cannot then be positively proven, so a money-safety
 * caller MUST NOT reject on an empty result (only on a non-empty set that
 * excludes the resolved wallet). See {@link checkModelWalletEligibility}.
 */
export function serviceableModelRoutes(model: string): string[] {
  const routes = new Set<string>()
  const parsed = tryParseModelRef(normalizeRouterPrefixedId(model))
  // The `getModelProvider` seed is SKIPPED for a SELF-ROUTED id — one whose
  // leading segment is itself a widening route that bills the resolved route
  // (`opencode/claude-sonnet-4-6` ⇒ `opencode`, `opencode-go/glm-5.3` ⇒
  // `opencode-go`). `getModelProvider` answers those WRONGLY, via
  // `resolvePricing`'s substring fallback: `"opencode/claude-sonnet-4-6"`
  // CONTAINS the first-party `claude-sonnet-4-6` catalog key, so it reports
  // `anthropic` — a wallet that cannot serve that literal id at all (only the
  // BARE product is direct-billable; the prefixed ref is a different endpoint
  // and a different price). Left in, it both loosened the money-safety guard
  // and made `serviceableModelRoutes(model)[0]` — how the Configuration Lab
  // picks a route — choose Anthropic for a Zen model. The widening probe below
  // adds the real route.
  //
  // Deliberately narrow: it requires the resolved route's own billing provider
  // to EQUAL the leading segment. A `<router>/<vendor>/<product>` id is
  // normalized to `<vendor>/<product>@<router>` above (so `route !== vendor`
  // and this never fires), and an odd 2-segment form like `openrouter/gpt-4o`
  // resolves with `pricing.provider === "openai"` ≠ `openrouter`, so it keeps
  // its seed.
  const selfRouted =
    parsed !== undefined &&
    parsed.route === parsed.vendor &&
    (WIDENING_ROUTES as readonly string[]).includes(parsed.vendor) &&
    tryResolveLlmModelRoute(`${parsed.vendor}/${parsed.product}`)?.pricing.provider ===
      parsed.vendor
  if (!selfRouted) {
    const provider = getModelProvider(model)
    if (provider) routes.add(provider)
  }
  if (parsed) {
    // An explicit `@route` in the id is itself a serviceable route (and keeps
    // the `getModelProvider` quirk on `<vendor>/<product>@<router>` forms from
    // hiding the route the operator literally named).
    if (parsed.route !== parsed.vendor) routes.add(parsed.route)
    // A first-party vendor model whose `<vendor>/<product>` form COLLIDES with a
    // router-namespaced pricing key hides its own direct vendor route: OpenRouter
    // keys e.g. `anthropic/claude-sonnet-5` / `anthropic/claude-fable-5` with the
    // SAME dash spelling Anthropic uses, tagged `provider:"openrouter"`, so
    // `getModelProvider("anthropic/claude-sonnet-5")` resolves to the ROUTER and
    // `anthropic` never enters `routes` above. Restore it: when the BARE product
    // is itself a first-party model of this vendor — a VERBATIM first-party
    // pricing key (`resolvePricingExact(product).provider === vendor`) — the
    // vendor's own SDK/wallet can bill it, so the direct vendor route genuinely
    // IS serviceable. This MUST be the exact lookup, never `resolvePricing`'s
    // substring fallback: an openrouter-only sibling variant like
    // `google/gemini-2.5-flash-image` substring-hits the unrelated
    // `gemini-2.5-flash` row (provider `google`) and would spuriously earn a
    // `google` direct route it cannot actually be billed on. A gateway-only
    // slash id (`deepseek/deepseek-v4-pro` — no bare first-party pricing row)
    // likewise yields no exact match and is left untouched, preserving the
    // money-safety guard's reject on a true router-only model. Scoped to this
    // function: `resolvePricingExact`/`getModelProvider` semantics are unchanged
    // for every other caller.
    if (resolvePricingExact(parsed.product)?.provider === parsed.vendor) {
      routes.add(parsed.vendor)
    }
    for (const router of WIDENING_ROUTES) {
      if (tryResolveLlmModelRoute(`${parsed.vendor}/${parsed.product}@${router}`)) {
        routes.add(router)
      }
    }
  }
  return [...routes]
}

/** The bare product of a model id — the segment after the last `/`, stripped
 *  of any `@route` / `:pin` suffix, lower-cased. `deepseek/deepseek-chat` →
 *  `deepseek-chat`; `z-ai/glm-5.2@openrouter` → `glm-5.2`; `claude-opus-4-8`
 *  (no slash) → `claude-opus-4-8`. This is the identity the "did you mean"
 *  matcher keys on, so a wrong-or-missing vendor/route prefix collapses onto
 *  the same product. */
function bareProduct(id: string): string {
  const noSuffix = id.split("@")[0]!.split(":")[0]!
  const slash = noSuffix.lastIndexOf("/")
  return (slash === -1 ? noSuffix : noSuffix.slice(slash + 1)).toLowerCase()
}

/**
 * Closest known catalog model ids for a slug UNKNOWN to the local catalog —
 * the "did you mean" set behind the spawn-time model advisory (session-spawn.ts).
 *
 * Deliberately narrow to keep false positives near zero: a known id qualifies
 * ONLY when its {@link bareProduct} equals the input's while the full id
 * differs — i.e. the caller used the wrong-or-missing vendor/route prefix
 * (`deepseek-chat` → `deepseek/deepseek-chat`, `glm-5.2` → `z-ai/glm-5.2`,
 * `moonshot/kimi-k2` → `moonshotai/kimi-k2`). A genuinely-new model on a known
 * vendor (`qwen/qwen4-max` when only `qwen3-max` is catalogued) shares no bare
 * product and yields nothing — so a new / free-form slug never earns a spurious
 * suggestion, matching the money-safety guard's own never-reject-an-unknown-
 * model rule. Sourced from the catalog itself (`LLM_PRICING_CATALOG` +
 * `MODEL_ALIASES` keys), never a hand-maintained second list.
 */
export function suggestModelSlugs(model: string): string[] {
  const target = bareProduct(model)
  if (!target) return []
  const out = new Set<string>()
  for (const id of [...Object.keys(LLM_PRICING_CATALOG), ...Object.keys(MODEL_ALIASES)]) {
    if (id !== model && bareProduct(id) === target) out.add(id)
  }
  return [...out].sort().slice(0, 5)
}

/** Verdict of the spawn-time money-safety guard ({@link checkModelWalletEligibility}). */
export interface ModelWalletEligibility {
  ok: boolean
  /** Serviceable routes for the model that DIFFER from the resolved wallet —
   *  the actionable set to re-spawn onto. Empty when `ok`. */
  suggestedRoutes: string[]
}

/**
 * Money-safety spawn guard (SPEC §1c): can the resolved billing wallet
 * `walletRoute` (the gateway id when a `route.gateway` is set, else the resolved
 * billing provider) service `model`? Reuses {@link serviceableModelRoutes} — no
 * parallel table. Returns `ok:true` when the model is serviceable on the wallet,
 * OR when the model is unknown to the catalog (empty serviceable set — a mismatch
 * cannot be positively proven, so the guard must not reject a possibly-legitimate
 * new model). Returns `ok:false` with the serviceable alternative routes ONLY
 * when the model IS serviceable on some route but NOT the resolved wallet — the
 * exact 404-upstream case (`deepseek/deepseek-v4-pro` on the Anthropic sub). The
 * guard only REJECTS; it never substitutes a wallet the operator didn't name.
 */
export function checkModelWalletEligibility(
  model: string,
  walletRoute: string,
): ModelWalletEligibility {
  const serviceable = serviceableModelRoutes(model)
  if (serviceable.length === 0 || serviceable.includes(walletRoute)) {
    return { ok: true, suggestedRoutes: [] }
  }
  return { ok: false, suggestedRoutes: serviceable.filter(r => r !== walletRoute) }
}

/** Verdict of the spawn-time adapter-capability guard
 *  ({@link checkModelAdapterEligibility}). */
export interface ModelAdapterEligibility {
  ok: boolean
  /** Other installed adapters whose catalog row already curates this exact
   *  model on this exact route — the actionable set to re-spawn onto. Empty
   *  when `ok`, or when NO installed adapter (this one included) curates the
   *  combination — nobody has proven it reachable at all, so this guard has
   *  nothing to reject on. */
  compatibleAdapters: string[]
}

/**
 * Adapter-capability spawn guard: the money-safety guard above
 * ({@link checkModelWalletEligibility}) proves the resolved ROUTE can bill
 * `model`; it says nothing about whether THIS adapter's own manifest can
 * actually reach it there. A fixed hand-curated client (claude-code's ACP
 * wrapper validates every model id against its own live selector and 404s on
 * anything it doesn't recognize) can be routeSelection:"free" — genuinely able
 * to reach several gateways — while still only supporting a small, explicitly
 * vetted model list on each one. A pass-through client (opencode/mastracode/
 * hermes/jcode, routeSelection:"derived-from-model") instead auto-derives a
 * broad curated list straight from the pricing catalog, so it ends up
 * supporting far more of a gateway's models without needing a per-model
 * allowlist maintained by hand.
 *
 * Takes the SAME `CatalogModelsResponse` shape `buildCatalogModels` (and
 * therefore `catalog_models`) produces — reusing that exact join, never a
 * parallel per-adapter table — and looks up whether `adapterSlug` is among
 * the resolved (vendor, product, route) row's `adapters`.
 *
 * `ok:true` when EITHER no installed adapter's catalog row covers this exact
 * model+route (nobody has proven it servable at all — the same never-reject-
 * an-unknown-combination stance {@link checkModelWalletEligibility} takes), OR
 * `adapterSlug` is already among the row's adapters, OR `adapterSlug` appears
 * in NO catalog row at all. `ok:false` only when the row exists and excludes
 * an adapter the catalog KNOWS (it curates models elsewhere) — a proven
 * "wrong client for this model" mismatch, with the row's other adapters (if
 * any) as the actionable alternative.
 *
 * The last clause is the free-form-adapter case: an adapter that declares no
 * `models` block (antigravity: its model surface is version-dependent and
 * live) contributes no row to the join, so it is absent everywhere. Rejecting
 * it because ANOTHER adapter curated the route would block the adapter's own
 * valid spawn on a model it accepts — the catalog never proved it the wrong
 * client. An adapter the catalog knows somewhere is still rejected on a route
 * it does not cover.
 */
export function checkModelAdapterEligibility(
  catalog: CatalogModelsResponse,
  adapterSlug: string,
  model: string,
  route: string,
): ModelAdapterEligibility {
  const target = resolveModelId(model)
  const routeEntry = catalog.vendors
    .find(v => v.vendor === target.vendor)
    ?.products.find(p => p.product === target.product)
    ?.routes.find(r => r.route === route)
  if (!routeEntry) return { ok: true, compatibleAdapters: [] }
  if (routeEntry.adapters.includes(adapterSlug)) return { ok: true, compatibleAdapters: [] }
  const knownAnywhere = catalog.vendors.some(v =>
    v.products.some(p => p.routes.some(r => r.adapters.includes(adapterSlug))),
  )
  if (!knownAnywhere) return { ok: true, compatibleAdapters: [] }
  return { ok: false, compatibleAdapters: routeEntry.adapters }
}

/**
 * The actionable fail-fast message for {@link checkModelAdapterEligibility} —
 * names the adapters that DO already curate the model on this route (when any
 * do) so the operator can re-spawn without opening the catalog by hand. Never
 * auto-switches adapters for the operator; only rejects.
 */
export function modelAdapterIncompatibleMessage(opts: {
  prefix: string
  adapter: string
  model: string
  route: string
  compatibleAdapters: string[]
}): string {
  const alternative =
    opts.compatibleAdapters.length > 0
      ? `Adapters that already support it on "${opts.route}": ${opts.compatibleAdapters
          .map(a => `"${a}"`)
          .join(", ")} — re-spawn with one of those instead.`
      : `No installed adapter currently supports it on "${opts.route}" either — check ` +
        `\`catalog_models\` for a route this model IS servable on.`
  return (
    `${opts.prefix}: adapter "${opts.adapter}" does not declare support for model "${opts.model}" ` +
    `on route "${opts.route}" and would 404/reject upstream even though that route can bill it. ` +
    `${alternative} This guard only rejects; it never switches adapters for you.`
  )
}

/**
 * The actionable fail-fast message shared by both spawn paths (session-spawn +
 * session-restart-core) so they never drift. Names the wallet that couldn't
 * service the model AND the required route + api-key profile to re-spawn onto —
 * never a wallet the guard picked for the operator.
 */
export function modelWalletIneligibleMessage(opts: {
  prefix: string
  adapter: string
  model: string
  walletRoute: string
  walletMode?: "subscription" | "api-key"
  suggestedRoutes: string[]
}): string {
  const wallet = opts.walletMode
    ? `"${opts.walletRoute}" ${opts.walletMode} wallet`
    : `"${opts.walletRoute}" wallet`
  const primary = opts.suggestedRoutes[0] ?? "a gateway route"
  const also =
    opts.suggestedRoutes.length > 1
      ? ` (also serviceable via ${opts.suggestedRoutes
          .slice(1)
          .map(r => `"${r}"`)
          .join(", ")})`
      : ""
  return (
    `${opts.prefix}: model "${opts.model}" is not serviceable on the resolved ${wallet} ` +
    `(adapter "${opts.adapter}") and would 404 upstream. This model bills route "${primary}"${also} — ` +
    `re-spawn on it: set route.gateway="${primary}" with an eligible "${primary}" api-key profile ` +
    `(access.profileRef). This guard only rejects; it never switches wallets for you.`
  )
}
