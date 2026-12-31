/** Per-profile auth resolution for a spawn (extracted from session-spawn.ts, behaviour unchanged). */

import { automaticAccessIdentity } from "../../lifecycle/automatic-access.js"
import type { AcpMcpServer } from "@agentproto/acp"
import type { AgentAdapterLister, CatalogModelsLister } from "../../http/http-adapter-types.js"
import type { OrchestratorScope } from "../../orchestration/orchestrator-gateway.js"
import { resolveAuthSpec, AuthResolutionError, resolveSubscriptionCredential, SubscriptionSourceError, modelIdPrefixProvider, subscriptionSurfaceFor, type ResolvedAuthSpec, type AuthEcho, type AdapterAuthDescriptor, type CredentialSource } from "../../config/spawn-defaults.js"
import { eligibleProfilesForRoute, spawnEligibilityManifest } from "../../eligibility-manifest.js"
import { profileAllowsModelId, profileModelAllowlistMessage } from "../../accounts/profile-model-allowlist.js"
import { resolveClaudeCodeOauthToken, verifyLocalLoginPresent } from "../../accounts/claude-code-oauth-source.js"
import { resolveCodexProfileLogin } from "../../accounts/codex-profile-login.js"
import { resolveProfileSubaccount, type ResolvedProfileSubaccount } from "../../accounts/subaccount-resolution.js"
import { serviceableModelRoutes, suggestModelSlugs, type CatalogRoute } from "../../catalog-models.js"
import { formatModelRef, tryParseModelRef } from "@agentproto/model-catalog/route-identity"
import { normalizeRouterPrefixedId } from "../../router-routes.js"
import { authProfileAsHarnessHint, gatewayAsHarnessHint, removedHarnessMessage } from "../../harness-slug-hint.js"
import type { CatalogProvider } from "@agentproto/model-catalog"
import { getAuthProfile, listAuthProfiles, KeychainStore, type AuthMethod, type AdapterAuthManifest, type AuthProfile, type SubaccountPin, profileSlot } from "@agentproto/auth"
import type { RouteSpec } from "../../config/session-config.js"
import { AccountSlotError, isSlotRef, AccountSlotExhaustedError, resolveProfileRef } from "../../accounts/slots.js"
import { join } from "node:path"
import { delegationReachFor } from "./mcp-mounts.js"

export function profileMethodToAuthMode(method: AuthMethod): "subscription" | "api-key" {
  return method === "oauth-bearer" ? "subscription" : "api-key"
}

/** The provision-recipe methodId to verify a FILE-BASED subscription login
 *  under — convention `<provider>-oauth` (mastracode/opencode's
 *  `anthropic-oauth`/`openai-oauth`). Only meaningful for a MULTI-SURFACE
 *  adapter (`authSubscription` is an array): a single-surface adapter
 *  (codex) keeps today's behavior — undefined, so
 *  `verifyLocalLoginPresent` falls back to the recipe's default (first)
 *  method — since its recipe's method id doesn't follow this convention
 *  (codex: `"oauth-subscription"`). */
export function subscriptionOauthMethodId(
  descriptor: AdapterAuthDescriptor | undefined,
  provider: string | undefined,
): string | undefined {
  if (!Array.isArray(descriptor?.authSubscription) || !provider) return undefined
  return `${provider}-oauth`
}

/** When the naive prefix-guessed route (`spawnEligibilityManifest`'s tier-3
 *  `modelIdPrefixProvider` shortcut for a `modelDerivedApiKey` adapter)
 *  doesn't make `profile` eligible, search this model's ACTUAL candidate
 *  routes (`serviceableModelRoutes` — the same reverse lookup the non-profile
 *  spawn path already trusts) for one that does. A candidate route is
 *  checked with the same authority an explicit `route.gateway` would carry
 *  (that's exactly what the prefix guess stands in for absent one), so a
 *  profile that genuinely bills a different route than the guess still
 *  spawns without the caller ever having to name `route.gateway` themselves.
 *  Returns the resolved projection only when EXACTLY one candidate route
 *  clears eligibility — zero (genuinely ineligible) or more than one
 *  (ambiguous) both fall through to `undefined` so the caller still fails
 *  loud. */
export function resolveProfileAwareRoute(
  adapter: string,
  authDescriptor: AdapterAuthDescriptor,
  profile: AuthProfile,
  model: string | undefined,
): { manifest: AdapterAuthManifest; routeId: string; direct: boolean } | undefined {
  if (!model) return undefined
  const eligibleCandidates = serviceableModelRoutes(model)
    .map(gateway => spawnEligibilityManifest(adapter, authDescriptor, { gateway }, model))
    .filter(
      (candidate): candidate is { manifest: AdapterAuthManifest; routeId: string; direct: boolean } =>
        candidate !== undefined,
    )
    .filter(candidate => eligibleProfilesForRoute([profile], candidate.manifest, candidate.routeId, model).length > 0)
  return eligibleCandidates.length === 1 ? eligibleCandidates[0] : undefined
}

/** A resolved access-profile pin — the mechanical `spec` a driver applies
 *  plus the observable `echo` recorded on a session descriptor. */
export interface AccessProfileAuthResult {
  accessIdentity?: string
  ok: true
  authSpec?: ResolvedAuthSpec
  authEcho?: AuthEcho
  /** GATEWAY route resolved by the profile-aware fallback (the caller named
   *  no `route.gateway`; `resolveProfileAwareRoute` found the single gateway
   *  route that makes the profile eligible). Already threaded into
   *  `authSpec` above (`resolveAuthSpec`'s `routeGateway` — gatewayAuth
   *  setEnv + preset base_url); surfaced so the caller can ALSO thread it
   *  into the launch config and the descriptor's `route` echo, exactly as an
   *  explicit `route: {gateway}` would be. Absent when the caller pinned a
   *  route themselves or the profile resolved on a direct endpoint. */
  resolvedRouteGateway?: string
  /** Set when the adapter's CLI bills its own login instead of the login the
   *  profile names. The spawn stays allowed: that login was verified. */
  warning?: string
  accessProfileEcho: {
    profileRef: string
    label?: string
    endpoint: string
    method: AuthMethod
    subaccount?: SubaccountPin
    ownLogin?: boolean
  }
}

export interface AccessProfileAuthError {
  ok: false
  code:
    | "access_profile_not_found"
    | "access_profile_ineligible"
    | "account_slot_unresolved"
    | "account_slot_exhausted"
    | "unsupported_auth_mode"
    | "unsupported_auth_source"
    | "auth_source_unresolved"
    | "auth_profile_denied"
  message: string
  details?: Record<string, unknown>
}

/** The typed refusal for an unresolvable account slot. A multi-account slot whose every
 *  account is exhausted gets its own code (`account_slot_exhausted`) and the
 *  nearest return time, so a caller can say "back at ..." instead of "failed". */
export function slotRefusalOf(
  err: AccountSlotError,
  prefix: string,
): {
  ok: false
  code: "account_slot_exhausted" | "account_slot_unresolved"
  message: string
  details: Record<string, unknown>
} {
  if (err instanceof AccountSlotExhaustedError) {
    return {
      ok: false,
      code: "account_slot_exhausted",
      message: `${prefix}${err.message}`,
      details: { slotCode: err.code, slot: err.slot, retryAfter: err.retryAfter, accounts: err.accounts },
    }
  }
  return {
    ok: false,
    code: "account_slot_unresolved",
    message: `${prefix}${err.message}`,
    details: { slotCode: err.code, slot: err.slot },
  }
}

/** The (adapter × access × route × model) eligibility question, shared by the
 *  credential-bearing resolution ({@link resolveAccessProfileAuth}) and its
 *  credential-free twin ({@link validateAccessProfileEligibility} — the
 *  dry-run gate `POST /sessions/:id/handoff` runs so `--dry-run` fails with
 *  the SAME refusal the real handoff would give). */
export interface AccessProfileEligibilityInput {
  adapter: string
  /** Single named profile (back-compat). Superseded by {@link profileRefs}. */
  profileRef?: string
  /** Ordered candidate profiles. The runtime picks the FIRST one eligible for
   *  the model's route — the money-safe way for a caller (e.g. CI) to say
   *  "bill the Go key for an `opencode-go/*` model, the Zen key otherwise"
   *  without re-deriving the route itself. A missing profile anywhere in the
   *  list is a hard error (fail closed), never a silent skip. */
  profileRefs?: string[]
  authDescriptor: AdapterAuthDescriptor | undefined
  route?: RouteSpec
  /** Model used for eligibility (route/provider derivation) — falls back to
   *  `defaultModel` when omitted. */
  model?: string
  /** Adapter's own default model (`resolved.defaultModel`) — used ONLY for
   *  the eligibility check, deliberately NOT as a fallback for the
   *  `resolveAuthSpec({model})` call below (that call passes raw `model` as
   *  a caller-explicit signal; a resolver-supplied default there would
   *  misrepresent the request as having named a model it didn't). */
  defaultModel?: string
}

/** An eligible candidate as the ladder picked it: the profile, the (adapter ×
 *  route) projection it was judged against, and — when the ladder re-derived
 *  the route from the profile (`resolveProfileAwareRoute`) — the gateway
 *  route it resolved to. */
export interface AccessProfileEligibilityOk {
  ok: true
  profile: AuthProfile
  projected: NonNullable<ReturnType<typeof spawnEligibilityManifest>>
  resolvedRouteGateway?: string
}

/**
 * Resolve the eligibility ladder ONLY — profile lookup, (adapter ×
 * route × model) projection, the profile-aware route fallback and the
 * per-profile model allowlist — WITHOUT any credential fetch or auth-spec
 * resolution. A refusal from here carries the exact code and message a real
 * spawn fails with (`access_profile_not_found`, `access_profile_ineligible`,
 * `account_slot_*`), so a DRY-RUN caller (handoff `--dry-run`) can fail
 * early with the same error the real run would give, before anything is
 * written. A success names the wallet the real run would bill (never a
 * credential).
 */
export async function validateAccessProfileEligibility(
  input: AccessProfileEligibilityInput,
): Promise<
  | { ok: true; profileId: string; routeId: string; resolvedRouteGateway?: string }
  | AccessProfileAuthError
> {
  const picked = await pickEligibleAccessProfile(input)
  if (!picked.ok) return picked
  return {
    ok: true,
    profileId: picked.profile.id,
    routeId: picked.projected.routeId,
    ...(picked.resolvedRouteGateway !== undefined
      ? { resolvedRouteGateway: picked.resolvedRouteGateway }
      : {}),
  }
}

/** The refusal for a harness agentproto removed, or undefined. Checked by the
 *  spawn path before presets, billing and any side effect, so a box or
 *  a leftover adapter package cannot run it either. */
export function removedHarnessRefusal(
  adapter: string,
): { ok: false; code: "adapter_not_found"; message: string } | undefined {
  const removed = removedHarnessMessage(adapter)
  return removed ? { ok: false, code: "adapter_not_found", message: `agent_start: ${removed}` } : undefined
}

/** The `adapter_not_found` refusal for a slug `resolveAgentAdapter` could not
 *  resolve. Shared by the spawn path and the dry-run handoff gate (via
 *  {@link validateHandoffSpawnEligibility}) so both fail with the IDENTICAL
 *  code and message.
 *
 *  `resolveAgentAdapter` collapses every failure reason to `null` by
 *  contract (it's injected across a dozen call sites that all assume it
 *  never throws — see its doc comment), so this message can't name the
 *  exact cause the way `resolveAdapter`'s own thrown error can. It CAN
 *  stop asserting "not found" as settled fact: an adapter that resolved
 *  moments ago and now doesn't is most likely mid-rebuild, not
 *  uninstalled — a resolver with a warm last-known-good cache (the CLI's
 *  `resolveAdapter`) already returns successfully through that window,
 *  so reaching this branch at all means either the adapter has never
 *  resolved in this process, or it went unresolvable long enough to
 *  exhaust that grace period. Unless the slug is an auth-profile id — then
 *  neither "mid-rebuild" nor "install it" applies, and the shared hint
 *  (same text as cron's create-time check) says what was meant. */
export async function adapterNotResolvedRefusal(
  adapter: string,
  listAgentAdapters?: AgentAdapterLister,
): Promise<{ ok: false; code: "adapter_not_found"; message: string }> {
  const removed = removedHarnessRefusal(adapter)
  if (removed) return removed
  const profileHint = await authProfileAsHarnessHint(adapter, getAuthProfile)
  if (!profileHint && adapter === "opencode") {
    return {
      ok: false,
      code: "adapter_not_found",
      message: `agent_start: harness "${adapter}" could not be resolved. If it is not installed, run \`agentproto install opencode\`.`,
    }
  }
  const gatewayHint = profileHint ? undefined : gatewayAsHarnessHint(adapter)
  // Generic case (not an auth-profile id, not a route/gateway-like slug):
  // name the INSTALLED harnesses so an unknown slug is actionable — "install
  // it" alone doesn't say what `it` could have been a typo of. Same shape
  // as the cron create-time check (`assertCronAdapterResolvable`).
  let installedHint: string | undefined
  if (!profileHint && !gatewayHint) {
    const installed = await listAgentAdapters?.().catch(() => undefined)
    installedHint =
      installed && installed.length > 0
        ? `Installed harnesses: ${installed.map(a => a.slug).sort().join(", ")}.`
        : undefined
  }
  const genericHint =
    `If it was working a moment ago, something may be mid-rebuild — wait and retry. ` +
    (installedHint ?? `If it has never been installed, run \`agentproto install ${adapter}\` first.`)
  return {
    ok: false,
    code: "adapter_not_found",
    message: profileHint
      ? `agent_start: harness "${adapter}" could not be resolved. ${profileHint}`
      : gatewayHint
        ? `agent_start: harness "${adapter}" could not be resolved. ${gatewayHint}`
        : `agent_start: harness "${adapter}" could not be resolved. ${genericHint}`,
  }
}

/** Catalog routes whose canonical ref matches `model` (router-prefixed ids
 *  are normalized the same way `buildCatalogModels` resolves them). */
function catalogRoutesForModel(
  catalog: { vendors: Array<{ products: Array<{ routes: CatalogRoute[] }> }> },
  model: string,
): CatalogRoute[] {
  let canonical = model
  try {
    const parsed = tryParseModelRef(normalizeRouterPrefixedId(model))
    if (parsed) canonical = formatModelRef(parsed)
  } catch {
    // Unparseable ids match only literally (usually nothing).
  }
  const out: CatalogRoute[] = []
  for (const vendor of catalog.vendors) {
    for (const product of vendor.products) {
      for (const route of product.routes) {
        if (route.ref === model || route.ref === canonical) out.push(route)
      }
    }
  }
  return out
}

export interface ModelNotFoundClarificationInput {
  adapter: string
  model: string
  listCatalogModels?: CatalogModelsLister
  listAgentAdapters?: AgentAdapterLister
}

/**
 * Rewrite a driver's bare `model not found: <model>` refusal into a message
 * that names the missing piece — an access profile for the model's route, an
 * unknown model id, or no usable stored profile — and lists the profile/harness
 * names that CAN serve it (names only; never a credential or fingerprint).
 * Returns undefined when no catalog is wired; callers then keep the raw text.
 */
export async function modelNotFoundClarification(
  input: ModelNotFoundClarificationInput,
): Promise<string | undefined> {
  const { adapter, model, listCatalogModels, listAgentAdapters } = input
  if (!listCatalogModels) return undefined
  const [adapterCatalog, globalCatalog] = await Promise.all([
    listCatalogModels({ adapter }).catch(() => undefined),
    listCatalogModels({}).catch(() => undefined),
  ])
  if (!adapterCatalog) return undefined
  const adapterRows = catalogRoutesForModel(adapterCatalog, model)
  const globalRows = globalCatalog ? catalogRoutesForModel(globalCatalog, model) : adapterRows
  const installed = async (): Promise<string[]> => {
    const entries = await listAgentAdapters?.().catch(() => undefined)
    return entries ? [...new Set(entries.map(e => e.slug))].sort() : []
  }
  if (adapterRows.length === 0) {
    if (globalRows.length > 0) {
      const harnesses = [...new Set(globalRows.flatMap(r => r.adapters))].sort()
      const harnessHint = harnesses.length > 0 ? harnesses.join(", ") : (await installed()).join(", ")
      return (
        `agent_start: model "${model}" is not served by harness "${adapter}".` +
        (harnessHint ? ` Harnesses that can serve it: ${harnessHint}.` : "")
      )
    }
    const suggestions = suggestModelSlugs(model)
    return (
      `agent_start: unknown model "${model}" — no installed harness or access profile in the model catalog serves it.` +
      (suggestions.length > 0 ? ` Did you mean: ${suggestions.map(s => `"${s}"`).join(", ")}?` : "")
    )
  }
  const eligibleProfiles = [...new Set(adapterRows.flatMap(r => r.eligibleProfiles))].sort()
  const harnesses = [...new Set(globalRows.flatMap(r => r.adapters))].sort()
  const harnessHint =
    harnesses.length > 0
      ? ` Harnesses that can serve it: ${harnesses.join(", ")}.`
      : ""
  if (eligibleProfiles.length > 0) {
    return (
      `agent_start: model "${model}" with harness "${adapter}" requires an access profile — ` +
      `the model's route has no credential without one. ` +
      `Access profile(s) that can serve it: ${eligibleProfiles.join(", ")}.${harnessHint}`
    )
  }
  const routes = [...new Set(adapterRows.map(r => r.route))].sort()
  const route = routes[0] ?? "<route>"
  return (
    `agent_start: no usable access profile can serve model "${model}" with harness "${adapter}"` +
    (routes.length > 0 ? ` (route "${routes.join('", "')}")` : "") +
    `.${harnessHint} Create or name an access profile for route "${route}" ` +
    `(e.g. \`agentproto auth profile create <id> ${route} --method api-key\`).`
  )
}

/** `spawnAgentSession`'s catch-line formatter: keeps the generic failure
 *  wording, except a driver's bare `model not found` refusal is rewritten by
 *  {@link modelNotFoundClarification} so the caller learns what is missing. */
export async function spawnFailureMessage(
  err: unknown,
  opts: {
    adapter: string
    model?: string | undefined
    listCatalogModels?: CatalogModelsLister
    listAgentAdapters?: AgentAdapterLister
  },
): Promise<string> {
  const raw = err instanceof Error ? err.message : String(err)
  const base = `agent_start: spawn failed — ${raw}`
  if (!opts.model || !/\b(model not found|unknown model)\b/i.test(raw)) return base
  const clarified = await modelNotFoundClarification({
    adapter: opts.adapter,
    model: opts.model,
    ...(opts.listCatalogModels ? { listCatalogModels: opts.listCatalogModels } : {}),
    ...(opts.listAgentAdapters ? { listAgentAdapters: opts.listAgentAdapters } : {}),
  }).catch(() => undefined)
  return clarified ?? base
}

/**
 * The eligibility ladder itself — shared by {@link
 * resolveAccessProfileAuth} (credential resolution continues downstream) and
 * {@link validateAccessProfileEligibility} (dry-run — stops here). Same
 * contract as the spawn's access-profile branch: a named-but-missing profile
 * is a hard error, candidates are walked in order, and the FIRST profile
 * eligible for the model's route wins. A refusal SUGGESTS the fix — which
 * stored profiles WOULD be eligible for the target adapter+route (and would
 * allow the requested model), so the operator never has to guess the
 * `--profile` value.
 */
export async function pickEligibleAccessProfile(
  input: AccessProfileEligibilityInput,
): Promise<AccessProfileEligibilityOk | AccessProfileAuthError> {
  const { adapter, authDescriptor, route, model, defaultModel } = input
  // Ordered candidate list: `profileRefs` (preferred) else the single
  // `profileRef`.
  const candidates =
    input.profileRefs !== undefined && input.profileRefs.length > 0
      ? input.profileRefs
      : input.profileRef !== undefined
        ? [input.profileRef]
        : []
  if (candidates.length === 0) {
    return {
      ok: false,
      code: "access_profile_not_found",
      message: "no auth profile was named.",
    }
  }
  const firstRef = candidates[0]!
  type Profile = NonNullable<Awaited<ReturnType<typeof getAuthProfile>>>
  // Resolve EVERY candidate up front: a named-but-missing profile is a hard
  // error (never a skip). This runs BEFORE the descriptor check so a missing
  // profile with no descriptor still reports `access_profile_not_found` — the
  // single-`profileRef` contract, preserved.
  const resolvedCandidates: Array<{ ref: string; profile: Profile }> = []
  for (const candidate of candidates) {
    // `spawnAgentSession` resolves account slots before it gets here; other
    // callers (a workflow agent step's `access`) may still hand a
    // `slot:<name>` ref, resolved through the same single resolver.
    let ref = candidate
    if (isSlotRef(candidate)) {
      try {
        ref = (
          await resolveProfileRef(candidate, {
            ...(model ?? defaultModel ? { model: (model ?? defaultModel)! } : {}),
          })
        ).profileRef
      } catch (err) {
        if (!(err instanceof AccountSlotError)) throw err
        return slotRefusalOf(err, "")
      }
    }
    const profile = await getAuthProfile(ref)
    if (!profile) {
      return {
        ok: false,
        code: "access_profile_not_found",
        message: `no auth profile "${ref}" found.`,
      }
    }
    resolvedCandidates.push({ ref, profile })
  }
  if (!authDescriptor) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message: `adapter "${adapter}" presents no billing-auth; a profile cannot be attached.`,
    }
  }
  type Candidate = {
    profile: Profile
    projected: NonNullable<ReturnType<typeof spawnEligibilityManifest>>
    resolvedRouteGateway?: string
  }
  let selected: Candidate | undefined
  const firstProfile = resolvedCandidates[0]!.profile
  let firstProjected: ReturnType<typeof spawnEligibilityManifest>
  // Per-profile model curation is part of ELIGIBILITY, not a gate applied
  // after the ladder has locked a candidate: `access.profileRefs` means "bill
  // the FIRST profile eligible for the model's route", so a route-eligible
  // profile whose allow-list excludes the model must fall through to the next
  // candidate rather than fail the spawn.
  const requestedModel = model ?? defaultModel
  let modelRefusal: { profileId: string; ids: readonly string[] } | undefined
  for (const [index, { profile }] of resolvedCandidates.entries()) {
    let projected = spawnEligibilityManifest(adapter, authDescriptor, route, requestedModel)
    // The naive/prefix-guessed route above is only ever a GUESS when the
    // caller didn't pin one explicitly (`route?.gateway` still wins outright,
    // untouched, above); when the guess leaves the named profile ineligible,
    // fall back to searching the model's real candidate routes before failing.
    let resolvedRouteGateway: string | undefined
    if (
      route?.gateway === undefined &&
      (!projected || eligibleProfilesForRoute([profile], projected.manifest, projected.routeId, requestedModel).length === 0)
    ) {
      const resolved = resolveProfileAwareRoute(adapter, authDescriptor, profile, requestedModel)
      if (resolved) {
        projected = resolved
        // A GATEWAY resolution (routeId ≠ the adapter's direct endpoint) must
        // thread through the REST of the spawn exactly as an explicit
        // `route: {gateway}` would — auth spec, launch-config base_url,
        // descriptor `route` echo. Skipped when the caller pinned a custom
        // `route.baseUrl` (their transport choice must not be overridden by a
        // preset's base_url).
        if (!resolved.direct && route?.baseUrl === undefined) {
          resolvedRouteGateway = resolved.routeId
        }
      }
    }
    if (index === 0) firstProjected = projected
    const routeEligible =
      projected !== undefined &&
      eligibleProfilesForRoute([profile], projected.manifest, projected.routeId, requestedModel).length > 0
    if (projected && routeEligible) {
      if (
        requestedModel &&
        !profileAllowsModelId(profile, requestedModel, {
          route: projected.routeId,
          direct: projected.direct,
        })
      ) {
        modelRefusal ??= { profileId: profile.id, ids: profile.models?.ids ?? [] }
        continue
      }
      selected = { profile, projected, ...(resolvedRouteGateway !== undefined ? { resolvedRouteGateway } : {}) }
      break
    }
  }
  if (!selected) {
    // SUGGEST THE FIX — never a bare "not eligible": which OTHER stored
    // profiles would bill this adapter on the projected route AND allow the
    // requested model — i.e. the `--profile` value(s) the caller could pass.
    const hintRouteId = firstProjected?.routeId
    const eligibleAlternatives: string[] = []
    if (firstProjected && hintRouteId !== undefined) {
      for (const stored of await listAuthProfiles()) {
        if (stored.disabled) continue
        if (resolvedCandidates.some(c => c.profile.id === stored.id)) continue
        if (
          eligibleProfilesForRoute([stored], firstProjected.manifest, hintRouteId, requestedModel)
            .length === 0
        ) {
          continue
        }
        if (
          requestedModel &&
          !profileAllowsModelId(stored, requestedModel, {
            route: hintRouteId,
            direct: firstProjected.direct,
          })
        ) {
          continue
        }
        eligibleAlternatives.push(stored.id)
      }
    }
    if (modelRefusal && requestedModel) {
      return {
        ok: false,
        code: "access_profile_ineligible",
        message:
          profileModelAllowlistMessage(modelRefusal.profileId, requestedModel, modelRefusal.ids) +
          (candidates.length > 1
            ? ` None of the ${candidates.length} candidate profiles [${candidates.join(", ")}] allow it.`
            : "") +
          (eligibleAlternatives.length > 0
            ? ` Profile(s) that WOULD bill "${requestedModel}" on this route: ${eligibleAlternatives.join(", ")}.`
            : ""),
        details: { adapter, profile: modelRefusal.profileId, model: requestedModel },
      }
    }
    const endpoint = firstProjected?.manifest.endpointByRoute[firstProjected.routeId] ?? "an unknown endpoint"
    const suffix =
      candidates.length > 1
        ? ` None of the ${candidates.length} candidate profiles [${candidates.join(", ")}] are eligible — add the route to a profile's \`routes\` (\`agentproto auth profile create <id> <endpoint> --route <route>\`) or name a profile that bills it.`
        : ""
    return {
      ok: false,
      code: "access_profile_ineligible",
      message:
        `profile "${firstRef}" (${firstProfile?.endpoint ?? "?"}/${firstProfile?.method ?? "?"}) is not eligible ` +
        `for adapter "${adapter}" on route "${firstProjected?.routeId ?? "unknown"}" (billed endpoint: ${endpoint}).` +
        (eligibleAlternatives.length > 0
          ? ` Eligible stored profile(s) for this route: ${eligibleAlternatives.join(", ")}.`
          : ` No stored profile is eligible for adapter "${adapter}" on route "${firstProjected?.routeId ?? "unknown"}" — create one: agentproto auth profile create <id> ${endpoint} --method api-key.`) +
        suffix,
    }
  }
  return {
    ok: true,
    profile: selected.profile,
    projected: selected.projected,
    ...(selected.resolvedRouteGateway !== undefined
      ? { resolvedRouteGateway: selected.resolvedRouteGateway }
      : {}),
  }
}

/**
 * Resolve a named `access.profileRef` into a `ResolvedAuthSpec` — profile
 * lookup, route/model eligibility check, credential fetch (source-backed
 * subscription resolved FRESH via Mode 3, or a static keychain read), then
 * `resolveAuthSpec`. Extracted from `spawnAgentSession`'s inline branch so a
 * SECOND spawn path — the completion-policy supervisor's judge gate
 * (`supervisor.ts`'s `runJudge`, WP-D) — can pin an explicit billing profile
 * for a judge agent without duplicating this ~130-line resolution chain.
 * Deliberately narrow: a single named profile, no eligibility-ranked list, no
 * automatic fail-over across profiles — that's a wallet LADDER, a bigger
 * feature this function does not attempt (see `runJudge`'s doc).
 *
 * Messages are UNPREFIXED (no `"agent_start: "` etc.) so each caller can
 * frame the error in its own vocabulary; `spawnAgentSession` re-adds its
 * historical prefix at the call site, preserving its exact error strings.
 *
 * Eligibility runs through the same ladder the credential-free dry-run twin
 * ({@link validateAccessProfileEligibility}) exposes, so a refusal here is
 * byte-identical to the one a dry run reports up front.
 */
export async function resolveAccessProfileAuth(
  input: AccessProfileEligibilityInput,
): Promise<AccessProfileAuthResult | AccessProfileAuthError> {
  const { adapter, route, model } = input
  const picked = await pickEligibleAccessProfile(input)
  if (!picked.ok) return picked
  // The ladder refuses an absent descriptor up front (`access_profile_ineligible`
  // "presents no billing-auth"), so an OK pick implies a live one.
  const authDescriptor = input.authDescriptor!
  const { profile, projected } = picked
  const resolvedRouteGateway = picked.resolvedRouteGateway
  const authMode = profileMethodToAuthMode(profile.method)
  // Subscription-credential resolution: a source-backed profile
  // (`profile.source`) resolves the credential FRESH via Mode 3 on every
  // spawn instead of a one-shot static keychain read — reusing
  // `resolveSubscriptionCredential` rather than duplicating it. A
  // credential-backed profile keeps a static read.
  let subscriptionCredential: string | undefined
  let subscriptionCredentialSource: CredentialSource | undefined
  let apiKeyCredential: string | undefined
  let externalSubscriptionVerified = false
  let codexLoginHome: string | undefined
  let warning: string | undefined
  let billsOtherLogin = false
  // File-based (external) subscription — codex/mastracode/opencode:
  // the CLI reads its OWN login file, so a source-backed profile injects
  // NOTHING. Verify the login is present (fail-loud) and let
  // `resolveAuthSpec` produce a scrub-only external spec; never
  // resolve/inject a bearer. `profile.endpoint` is the profile's resolved
  // provider — the surface lookup for a MULTI-surface adapter (mastracode/
  // opencode) needs it to pick the anthropic vs. openai surface.
  const authSubSurface = subscriptionSurfaceFor(authDescriptor.authSubscription, profile.endpoint)
  const externalSub = authSubSurface?.external === true
  // Sub-account pin (org / workspace / project): an api-key-method profile
  // pinned to one via `profile.subaccount`. The registered provider for the
  // profile's account decides how the pin is applied (scoped token, env,
  // config); nothing is stored on the profile beyond the pin itself.
  let subaccount: ResolvedProfileSubaccount | undefined
  if (authMode === "api-key" && profile.subaccount !== undefined) {
    try {
      const stored =
        profile.credentialRef !== undefined
          ? (await new KeychainStore().read(profileSlot(profile.credentialRef)))?.value
          : undefined
      subaccount = await resolveProfileSubaccount(profile, stored !== undefined ? { credential: stored } : {})
      apiKeyCredential = subaccount?.credential
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (authMode === "subscription" && externalSub) {
    try {
      // The ADAPTER's recipe, never `profile.source`: an external surface
      // verifies the adapter CLI's OWN login file — the profile's source
      // names where the PROFILE's credential lives, which external mode
      // never injects. `profile.source ?? adapter` was correct only by
      // coincidence (codex-local on the codex adapter: source === slug);
      // observed live: mastracode + the codex-local profile resolved the
      // "codex" recipe and failed with "provider 'codex' has no method
      // 'openai-oauth'" instead of checking mastracode's own auth.json.
      // A codex profile with its own login home (and/or a workspace pin) is
      // verified against THAT login; any other profile keeps the adapter-wide
      // check. The home only reaches the spawn through `loginHome`.
      const own = adapter === "codex" ? await resolveCodexProfileLogin(profile) : { handled: false as const }
      if (own.handled) {
        codexLoginHome = own.loginHome
      } else {
        await verifyLocalLoginPresent(
          adapter,
          adapter,
          subscriptionOauthMethodId(authDescriptor, profile.endpoint),
        )
        // The in-process Mastra Code arm reads the CLI's own login file.
        const loginOwner = adapter === "mastracode-inprocess" ? "mastracode" : adapter
        if (profile.source !== adapter && profile.source !== loginOwner) {
          billsOtherLogin = true
          warning =
            `profile "${profile.id}" is not the login this session uses. ${adapter} reads only its own ` +
            `${profile.endpoint} login, so the turns are billed to the account signed in there.`
        }
      }
      externalSubscriptionVerified = true
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (authMode === "subscription" && profile.source !== undefined) {
    try {
      const subResolution = await resolveSubscriptionCredential(
        { source: profile.source },
        resolveClaudeCodeOauthToken,
      )
      subscriptionCredential = subResolution.credential
      subscriptionCredentialSource = subResolution.source
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (profile.credentialRef === undefined) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message: `profile "${profile.id}" has neither a credential nor a source configured.`,
      details: { adapter },
    }
  } else {
    const stored = await new KeychainStore().read(profileSlot(profile.credentialRef))
    if (authMode === "subscription") subscriptionCredential = stored?.value
    else apiKeyCredential = stored?.value
  }
  let authSpec: ResolvedAuthSpec | undefined
  let authEcho: AuthEcho | undefined
  try {
    // The gateway handed to the resolver: the caller's explicit pin, else the
    // profile-aware fallback's resolution above. `requestedProvider` is still
    // passed alongside the FALLBACK gateway (never an explicit one) so a
    // resolved route that matches no gateway preset / custom route keeps
    // resolving against the profile's endpoint exactly as before.
    const effectiveRouteGateway = route?.gateway ?? resolvedRouteGateway
    const result = resolveAuthSpec({
      descriptor: authDescriptor,
      ...(model ? { model } : {}),
      ...(effectiveRouteGateway ? { routeGateway: effectiveRouteGateway } : {}),
      ...(!route?.gateway
        ? { requestedProvider: (projected.manifest.endpointByRoute[projected.routeId] ?? profile.endpoint) as CatalogProvider }
        : {}),
      requestedMode: authMode,
      // A profile reference is an explicit billing choice. Never consult the
      // ambient environment or a different provider-store key as fallback.
      explicit: true,
      ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
      ...(subscriptionCredentialSource !== undefined ? { subscriptionCredentialSource } : {}),
      ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
      ...(codexLoginHome !== undefined ? { loginHome: codexLoginHome } : {}),
      ...(apiKeyCredential !== undefined ? { apiKeyConfigCredential: apiKeyCredential } : {}),
      ...(subaccount ? subaccount.authInputs : {}),
    })
    if (result) {
      authSpec = result.spec
      authEcho = result.echo
    }
  } catch (err) {
    if (err instanceof AuthResolutionError) {
      return {
        ok: false,
        code: "unsupported_auth_mode",
        message: err.message,
        details: { adapter, provider: profile.endpoint },
      }
    }
    throw err
  }
  return {
    ok: true,
    authSpec,
    authEcho,
    ...(resolvedRouteGateway !== undefined ? { resolvedRouteGateway } : {}),
    ...(warning !== undefined ? { warning } : {}),
    accessIdentity: automaticAccessIdentity(profile),
    accessProfileEcho: {
      profileRef: profile.id,
      ...(profile.label !== undefined ? { label: profile.label } : {}),
      endpoint: profile.endpoint,
      method: profile.method,
      ...(subaccount ? { subaccount: subaccount.pin } : profile.source === "codex" && profile.subaccount ? { subaccount: profile.subaccount } : {}),
      ...(usesOwnLogin(authSpec) ? { ownLogin: !billsOtherLogin } : {}),
    },
  }
}

/** The CLI reads the stored login itself instead of being given a credential. */
function usesOwnLogin(spec: ResolvedAuthSpec | undefined): boolean {
  return spec?.nativeLogin !== undefined || spec?.externalCredential === true
}

/** Matches `RegisterAgentToolsOptions.buildOrchestratorMcp` in
 *  agent-tools.ts — kept as its own alias here since that's the shape
 *  actually passed in (opts required), not the more permissive
 *  `OrchestratorInjector` (opts optional) from orchestrator-gateway.ts. */
export type BuildOrchestratorMcp = (opts: {
  tools?: readonly string[]
  caller?: OrchestratorScope
  maxDepth?: number
  maxChildren?: number
  role?: string
}) => {
  entry: AcpMcpServer
  bindLifecycle: (sessionId: string) => () => void
  /** The minted scope — only `tools` (the effective, narrowed allowlist)
   *  is read here, to tell whether the child can actually reach
   *  `agent_start` through it (see `delegationReachFor`). Optional so
   *  minimal injectors (tests) needn't return it. */
  scope?: { tools: ReadonlySet<string> }
}
