/**
 * Auth-profile model curation at the ENFORCEMENT points the catalog join
 * already feeds: the catalog marks a model `runnable` per profile through
 * `profileAllowsModel`, but spawn / live `set_model` never consulted that
 * decision, so a resumed or tool-driven spawn could bill a model the profile
 * explicitly excludes (observed live: `claude-sonnet-5` accepted by a profile
 * whose allow-list names only `claude-sonnet-5-5`).
 *
 * One shared predicate, so the read-only catalog and every write path apply
 * the exact same identity rule:
 *   - route-qualified `ref` (`z-ai/glm-5.2@openrouter`)
 *   - route-independent `vendor/product` (`z-ai/glm-5.2`)
 *   - bare product (`glm-5.2`) ONLY on a direct route (a gateway would
 *     over-widen across sibling vendors); a bare id the catalog does not know
 *     yet counts as direct when the route is the profile's own endpoint
 * Context-lane hints are not part of identity: `claude-sonnet-5-5[1m]`
 * matches `claude-sonnet-5-5`.
 */

import type { AuthProfile } from "@agentproto/auth"
import { tryParseModelRef } from "@agentproto/model-catalog/route-identity"
import { getModelProvider } from "@agentproto/model-catalog/llm"
import { normalizeRouterPrefixedId } from "../router-routes.js"

const MODEL_CONTEXT_HINT_RE = /\[\d+(?:\.\d+)?[kKmM]\]$/

/** Strip a trailing Claude Code context-lane hint (`[1m]`, `[200k]`). */
export function stripModelContextHint(id: string): string {
  return id.trim().replace(MODEL_CONTEXT_HINT_RE, "")
}

interface ModelIdentity {
  /** The id with any context-lane hint removed. */
  id: string
  vendorProduct?: string
  product: string
  /** Route-qualified ref when the route is a gateway, else vendor/product. */
  ref?: string
  /** Bare-product tolerance is DIRECT-only. */
  direct: boolean
}

function modelIdentity(
  model: string,
  route: string | undefined,
  directOverride: boolean | undefined,
): ModelIdentity {
  const normalized = normalizeRouterPrefixedId(model.trim())
  // The catalog's read side shelves an id it cannot vendor under the literal
  // `unknown/` prefix (`resolveModelId`'s fallback in catalog-models.ts). That
  // shelf is not identity — no real vendor ships the slug `unknown` — so it is
  // treated as an ABSENCE of vendor: the id is judged by its product form and
  // the bare-product branches below (direct route / own endpoint) apply,
  // exactly as they would for the bare id the profile list actually stores.
  const unshelved = normalized.startsWith("unknown/") ? normalized.slice("unknown/".length) : normalized
  const parsed = tryParseModelRef(unshelved)
  const id = stripModelContextHint(unshelved)
  const vendor = parsed?.vendor ?? getModelProvider(stripModelContextHint(unshelved))
  const product = parsed ? stripModelContextHint(parsed.product) : id
  const vendorProduct = vendor ? `${vendor}/${product}` : undefined
  const effectiveRoute = route ?? parsed?.route
  // Catalog rows carry their own route classification. For a bare id at
  // spawn, the adapter's route classification takes precedence over the
  // global default provider. Qualified ids still use their explicit vendor.
  const knownDirect = route === undefined || parsed === undefined ? directOverride : undefined
  const direct =
    knownDirect ??
    (vendor !== undefined
      ? effectiveRoute !== undefined
        ? effectiveRoute === vendor
        : true
      : effectiveRoute !== undefined
        ? false
        : !normalized.includes("@"))
  const ref =
    vendorProduct === undefined
      ? undefined
      : direct
        ? vendorProduct
        : effectiveRoute
          ? `${vendorProduct}@${effectiveRoute}`
          : normalized.includes("@")
            ? normalized
            : vendorProduct
  return { id, product, ...(vendorProduct ? { vendorProduct } : {}), ...(ref ? { ref } : {}), direct }
}

/**
 * True when `profile`'s curation admits `model` on `route`. An absent
 * curation or `mode: "all"` admits everything (today's behavior).
 */
export function profileAllowsModelId(
  profile: Pick<AuthProfile, "models"> & Partial<Pick<AuthProfile, "endpoint">>,
  model: string,
  opts?: { route?: string; direct?: boolean },
): boolean {
  const curation = profile.models
  if (!curation || curation.mode === "all") return true
  const identity = modelIdentity(model, opts?.route, opts?.direct)
  // Candidates are the CANONICAL identities only. The caller's raw id is
  // deliberately not a candidate: a bare `glm-5.2` must not match a bare
  // allow-list entry on a gateway route, where the catalog requires the
  // vendor/product or route-qualified form.
  const candidates = new Set(
    [identity.vendorProduct, identity.ref]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(stripModelContextHint),
  )
  const ids = curation.ids.map(stripModelContextHint)
  if (ids.some(id => candidates.has(id))) return true
  // With no explicit route classification or catalog vendor, fall back to
  // the profile's own endpoint for a bare id newer than the catalog.
  const ownEndpoint =
    opts?.direct === undefined &&
    identity.vendorProduct === undefined &&
    opts?.route !== undefined &&
    opts.route === profile.endpoint &&
    !/[/@]/.test(identity.id)
  return (identity.direct || ownEndpoint) && ids.includes(identity.product)
}

/** The refusal text every enforcement point shares — names the profile,
 *  the rejected model and the allowed ids. */
export function profileModelAllowlistMessage(profileId: string, model: string, ids: readonly string[]): string {
  return (
    `auth profile "${profileId}" does not allow model "${model}" ` +
    `(models.mode: "allow", allowed ids: ${ids.length > 0 ? ids.join(", ") : "none"}).`
  )
}
