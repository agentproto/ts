/**
 * Resolving an entry from the launch facts.
 *
 * The input is the EFFECTIVE access a launcher resolved, not the model the
 * person picked: the same model reached through a personal plan, an
 * organisation plan, a direct key or a router is four different answers, and
 * the resolver's job is to pick by those facts instead of by the model name.
 *
 * `now` is a parameter because expiry is not a detail: an entry past its
 * `expiresAt` is not silently reused, it resolves as `needs-verification` so a
 * new session says the fact has to be re-read while older traces keep the
 * version they recorded.
 */

import { tryParseModelRef } from "../route-identity/index.js"
import {
  daysBetween,
  type DataAccessKind,
  type DataPolicyEntry,
  type DataPolicyRegistry,
  type DataTier,
} from "./schema.js"
import { DATA_POLICY_REGISTRY } from "./registry.js"

/**
 * Route ids that name a relay rather than the model's own provider: the
 * operator on the wire selects (or hosts) the model for this call.
 */
export const RELAY_ROUTES: readonly string[] = [
  "openrouter",
  "requesty",
  "huggingface",
  "opencode",
  "opencode-go",
  "llm-endpoint",
  "command-code",
  "github-copilot",
  "nous-portal",
]

/** What a launcher knows at resolution time. */
export interface DataPolicyQuery {
  /** The model id as picked (`vendor/product`, `vendor/product@route`, or bare). */
  model?: string
  /** The effective route, as `route-identity` resolved it. */
  route: string
  accessKind: DataAccessKind
  tier?: DataTier
  endpointId?: string
  inferenceProvider?: string
  region?: string
  /**
   * Whether the model really runs on this device. Only an attested on-device
   * engine earns the `local` entry: a loopback endpoint can still forward the
   * call elsewhere, and the preview must not claim otherwise.
   */
  localInferenceAttested?: boolean
  /** Resolution day, ISO `YYYY-MM-DD`. Defaults to the current UTC day. */
  today?: string
}

/** How a resolution ended, and why when it did not end in an entry. */
export type DataPolicyStatus = "resolved" | "needs-verification" | "unknown"

export type DataPolicyUnknownReason =
  | "no-entry"
  | "local-inference-not-attested"
  | "entry-past-expiry"

export interface DataPolicyResolution {
  status: DataPolicyStatus
  /** The registry version the answer belongs to; record it with any trace. */
  version: string
  entry?: DataPolicyEntry
  /** The selector names that made this entry win. */
  matchedBy?: readonly string[]
  reason?: DataPolicyUnknownReason
  /** The day the answer stops being current. */
  expiresAt?: string
  /** Whole days left before {@link expiresAt}; negative once overdue. */
  daysUntilExpiry?: number
}

interface ParsedId {
  vendor?: string
  product: string
}

/** Split a model id into vendor/product without inventing either. */
function parseId(raw: string): ParsedId {
  const ref = tryParseModelRef(raw)
  if (ref) return { vendor: ref.vendor, product: ref.product }
  const slash = raw.lastIndexOf("/")
  if (slash === -1) return { product: raw.trim() }
  return { vendor: raw.slice(0, slash).trim(), product: raw.slice(slash + 1).trim() }
}

/**
 * Model selector match, on the parsed product: `opencode/big-pickle` and
 * `big-pickle` name the same model, while `opencode-go/deepseek-v4.1-flash`
 * and `opencode/deepseek-v4.1-flash-free` do not.
 */
function modelMatches(selector: string, model: string | undefined): boolean {
  if (model === undefined) return false
  const wanted = parseId(selector)
  const given = parseId(model)
  if (wanted.product.toLowerCase() !== given.product.toLowerCase()) return false
  if (wanted.vendor === undefined || given.vendor === undefined) return true
  return wanted.vendor.toLowerCase() === given.vendor.toLowerCase()
}

function sameText(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()
}

interface Candidate {
  entry: DataPolicyEntry
  matchedBy: string[]
  score: number
}

/**
 * Whether an entry applies to a query: route and access kind always, then any
 * selector the entry states. A stated selector the query cannot satisfy
 * excludes the entry rather than lowering its score — an entry about the free
 * variant must not answer for the paid one.
 */
function evaluateCandidate(entry: DataPolicyEntry, query: DataPolicyQuery): Candidate | undefined {
  const match = entry.match
  if (!sameText(match.route, query.route)) return undefined
  if (match.accessKind !== query.accessKind) return undefined

  const matchedBy: string[] = ["route", "accessKind"]
  let score = 2

  if (match.tier !== undefined) {
    if (match.tier !== query.tier) return undefined
    matchedBy.push("tier")
    score += 1
  }
  if (match.modelRef !== undefined) {
    if (!modelMatches(match.modelRef, query.model)) return undefined
    matchedBy.push("modelRef")
    score += 1
  }
  if (match.endpointId !== undefined) {
    if (!sameText(match.endpointId, query.endpointId)) return undefined
    matchedBy.push("endpointId")
    score += 1
  }
  if (match.inferenceProvider !== undefined) {
    if (!sameText(match.inferenceProvider, query.inferenceProvider)) return undefined
    matchedBy.push("inferenceProvider")
    score += 1
  }
  if (match.region !== undefined) {
    if (!sameText(match.region, query.region)) return undefined
    matchedBy.push("region")
    score += 1
  }

  // A `local` entry describes on-device inference; without the attestation it
  // would be a claim the launch cannot support.
  if (match.accessKind === "local" && query.localInferenceAttested !== true) return undefined

  return { entry, matchedBy, score }
}

/** Today, UTC, as the registry's own date form. */
function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10)
}

/**
 * Resolve the entry for a launch's effective access.
 *
 * The most specific entry wins (the one satisfying the most selectors), then
 * the one with more constraints, then the lexicographically first id — so the
 * same facts always resolve to the same entry.
 */
export function resolveDataPolicy(
  query: DataPolicyQuery,
  opts: { registry?: DataPolicyRegistry; now?: Date } = {},
): DataPolicyResolution {
  const registry = opts.registry ?? DATA_POLICY_REGISTRY
  const today = query.today ?? utcDay(opts.now ?? new Date())

  if (query.accessKind === "local" && query.localInferenceAttested !== true) {
    return {
      status: "unknown",
      version: registry.version,
      reason: "local-inference-not-attested",
    }
  }

  const candidates: Candidate[] = []
  for (const entry of registry.entries) {
    const candidate = evaluateCandidate(entry, query)
    if (candidate !== undefined) candidates.push(candidate)
  }
  if (candidates.length === 0) {
    return { status: "unknown", version: registry.version, reason: "no-entry" }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.matchedBy.length !== a.matchedBy.length) return b.matchedBy.length - a.matchedBy.length
    return a.entry.id.localeCompare(b.entry.id)
  })

  const best = candidates[0]!
  const distance = daysBetween(today, best.entry.expiresAt)
  const overdue = Number.isNaN(distance) ? false : distance < 0

  return {
    status: overdue ? "needs-verification" : "resolved",
    version: registry.version,
    entry: best.entry,
    matchedBy: best.matchedBy,
    ...(overdue ? { reason: "entry-past-expiry" as const } : {}),
    expiresAt: best.entry.expiresAt,
    ...(Number.isNaN(distance) ? {} : { daysUntilExpiry: distance }),
  }
}

/**
 * The access kind a resolved session auth implies. A launcher that only knows
 * `auth.mode` and the route uses this instead of guessing: `unknown` is a
 * legitimate answer and resolves to no entry, which is the honest preview.
 */
export function inferAccessKind(input: {
  /** The daemon's resolved `auth.mode`, when it resolved a credential. */
  authMode?: "subscription" | "api-key" | "free" | "unknown"
  /** The effective route (a gateway route means the operator is a relay). */
  route?: string
  localInferenceAttested?: boolean
}): DataAccessKind {
  if (input.localInferenceAttested === true && (input.route === undefined || input.route === "local")) {
    return "local"
  }
  const relay = input.route !== undefined && RELAY_ROUTES.includes(input.route)
  switch (input.authMode) {
    case "subscription":
      return "subscription"
    case "api-key":
    case "free":
      return relay ? "relay" : "api-key"
    case "unknown":
    case undefined:
      return relay ? "relay" : "unknown"
  }
}

/** An entry whose facts must be re-read before a new session relies on them. */
export interface DueForReview {
  id: string
  expiresAt: string
  /** Negative once the entry is overdue. */
  daysUntilExpiry: number
}

/**
 * The entries a daily pass has to re-read: everything already past its
 * `expiresAt`, plus anything expiring within `withinDays` so the re-read can
 * happen before the facts go stale.
 */
export function dueForReview(
  opts: {
    registry?: DataPolicyRegistry
    today?: string
    withinDays?: number
  } = {},
): DueForReview[] {
  const registry = opts.registry ?? DATA_POLICY_REGISTRY
  const today = opts.today ?? utcDay(new Date())
  const withinDays = opts.withinDays ?? 0

  const due: DueForReview[] = []
  for (const entry of registry.entries) {
    const distance = daysBetween(today, entry.expiresAt)
    if (Number.isNaN(distance)) continue
    if (distance > withinDays) continue
    due.push({ id: entry.id, expiresAt: entry.expiresAt, daysUntilExpiry: distance })
  }
  return due.sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry)
}

/** Hostnames that only ever address the machine the request starts on. */
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]

/**
 * Whether a base URL points at this machine. It says where the socket goes,
 * NOT where the inference happens: a loopback proxy can forward the call to
 * any provider, which is why the local entry still needs an attestation.
 */
export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return LOOPBACK_HOSTS.includes(host) || host.endsWith(".localhost")
  } catch {
    return false
  }
}

/** What a spawn resolved about the access, before any policy is looked up. */
export interface EffectiveAccess {
  model?: string
  /** The effective route (`route-identity`'s answer, a gateway, `local`). */
  route?: string
  /** The daemon's resolved `auth.mode` echo, when it resolved a credential. */
  authMode?: "subscription" | "api-key" | "free" | "unknown"
  tier?: DataTier
  /** The configured endpoint URL, for an operator or local endpoint route. */
  endpointBaseUrl?: string
  endpointId?: string
  inferenceProvider?: string
  region?: string
  /**
   * True only when the launched engine runs the model on this device. A
   * loopback URL is not that attestation.
   */
  localInferenceAttested?: boolean
}

/**
 * Turn a resolved access into a lookup.
 *
 * Three decisions worth naming:
 *
 *   - a loopback endpoint with no on-device attestation is looked up as a
 *     relay of unknown provenance (`llm-endpoint`), never as `local` — the
 *     preview may then say the destination is not established, which is true,
 *     instead of claiming the call stays here;
 *   - a `local` route whose on-device inference is NOT attested keeps the
 *     `local` access kind, so the lookup answers `local-inference-not-attested`
 *     rather than the vaguer `no-entry`: the caller asked for this device and
 *     the launch cannot prove the engine runs here;
 *   - `auth.mode: "free"` is a resolved access, not a discount, so it supplies
 *     `tier: "free"` when the caller passed none. Without it every free entry
 *     this registry publishes (a key on an unpaid quota, a `:free` router
 *     variant) would be unreachable through this helper. An explicit `tier`
 *     always wins;
 *   - the model id itself carries two of the facts an entry can be keyed on: a
 *     `:pin` is the hosting provider (`meta-llama/Llama-3.1-8B:cerebras@huggingface`
 *     → `inferenceProvider: "cerebras"`) or, on a router, the `free` variant
 *     (`z-ai/glm-5.3:free@openrouter` → `tier: "free"`). Both are read here so
 *     a host × model entry resolves from the id a caller actually picked, and
 *     an explicit argument still wins over the id.
 */
export function dataPolicyQuery(access: EffectiveAccess): DataPolicyQuery {
  const attested = access.localInferenceAttested === true
  const loopback = access.endpointBaseUrl !== undefined && isLoopbackBaseUrl(access.endpointBaseUrl)
  const parsed = access.model !== undefined ? tryParseModelRef(access.model) : undefined

  const route =
    access.route ?? (attested ? "local" : loopback || access.endpointBaseUrl !== undefined ? "llm-endpoint" : "")

  const askedForDevice = access.route === "local" || (attested && access.route === undefined)
  const accessKind: DataAccessKind = askedForDevice
    ? "local"
    : inferAccessKind({ route, ...(access.authMode ? { authMode: access.authMode } : {}) })

  const freeFromId = parsed?.variant === "free"
  const tier: DataTier | undefined = access.tier ?? (access.authMode === "free" || freeFromId ? "free" : undefined)
  const inferenceProvider = access.inferenceProvider ?? parsed?.inferenceProvider

  return {
    ...(access.model !== undefined ? { model: access.model } : {}),
    route,
    accessKind,
    ...(tier !== undefined ? { tier } : {}),
    ...(access.endpointId !== undefined ? { endpointId: access.endpointId } : {}),
    ...(inferenceProvider !== undefined ? { inferenceProvider } : {}),
    ...(access.region !== undefined ? { region: access.region } : {}),
    ...(attested ? { localInferenceAttested: true } : {}),
  }
}
