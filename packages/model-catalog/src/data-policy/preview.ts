/**
 * The launch preview: what a caller may show BEFORE the request leaves.
 *
 * A projection, not a sentence. It carries the facts (who receives the
 * request, what happens to it, on which public source and from which day), the
 * registry version they came from, and why there is no answer when there is
 * none — leaving the wording, the language and the layout to the surface that
 * renders them.
 *
 * The projection never upgrades an unknown: an access with no cited source
 * comes back `unknown` with the reason, so a preview can say "not established"
 * instead of inventing a destination.
 */

import type { DataPolicyRegistry, DataPolicyEntry, RegionCode } from "./schema.js"
import { resolveDataPolicy, type DataPolicyQuery, type DataPolicyStatus } from "./resolve.js"
import { DATA_POLICY_REGISTRY } from "./registry.js"

/** One citation, as a surface shows it: link, section, day, honesty flag. */
export interface DataPolicyEvidenceView {
  url: string
  section: string
  readAt: string
  /** `partial` means only fragments of the page were reachable. */
  status: "read" | "partial"
}

/**
 * The normalized geography of one hop, so a surface can answer "which countries"
 * beside "who" and "how long" — the three facts a person asks for together.
 * Absent codes mean the source published no geography, which prints as unknown.
 */
export interface LaunchDataPolicyRegionFacts {
  operator: string
  inference?: readonly RegionCode[]
  storage?: readonly RegionCode[]
}

/** Why a preview is incomplete or dated. */
export type DataPolicyNote =
  | "host-chosen-at-call"
  | "needs-verification"
  | "no-entry"
  | "local-inference-not-attested"
  | "partial-source"

/** The launch-preview payload for one effective access. */
export interface LaunchDataPolicyPreview {
  status: DataPolicyStatus
  /** The registry version this answer belongs to. */
  version: string
  entryId?: string
  /** The operators the request traverses, in order. This is the "who". */
  destinations: readonly string[]
  /** The normalized geography of each hop, parallel to {@link destinations}. */
  regions: readonly LaunchDataPolicyRegionFacts[]
  /** True when the last hop is picked per call, so the host is not known yet. */
  relayChoosesHost: boolean
  retention?: DataPolicyEntry["retention"]
  training?: DataPolicyEntry["training"]
  /** Scope and conditions the structured fields do not carry. */
  conditions?: string
  verifiedAt?: string
  expiresAt?: string
  daysUntilExpiry?: number
  /** True when the entry is past `expiresAt` and must be re-read. */
  reviewDue: boolean
  evidence: readonly DataPolicyEvidenceView[]
  notes: readonly DataPolicyNote[]
}

/**
 * Build the preview for one effective access.
 *
 * Same query as {@link resolveDataPolicy}, so a caller cannot show one thing
 * and launch another: the preview resolves, it does not re-match.
 */
export function launchDataPolicyPreview(
  query: DataPolicyQuery,
  opts: { registry?: DataPolicyRegistry; now?: Date } = {},
): LaunchDataPolicyPreview {
  const registry = opts.registry ?? DATA_POLICY_REGISTRY
  const resolution = resolveDataPolicy(query, { registry, ...(opts.now ? { now: opts.now } : {}) })

  if (resolution.entry === undefined) {
    const notes: DataPolicyNote[] = [
      resolution.reason === "local-inference-not-attested" ? "local-inference-not-attested" : "no-entry",
    ]
    return {
      status: resolution.status,
      version: resolution.version,
      destinations: [],
      regions: [],
      relayChoosesHost: false,
      reviewDue: false,
      evidence: [],
      notes,
    }
  }

  const entry = resolution.entry
  const notes = new Set<DataPolicyNote>()
  if (resolution.status === "needs-verification") notes.add("needs-verification")
  if (entry.hops.some((hop) => hop.hostChosenAtCall === true)) notes.add("host-chosen-at-call")

  const evidence: DataPolicyEvidenceView[] = []
  for (const citation of entry.evidence) {
    const source = registry.sources[citation.source]
    if (source === undefined) continue
    if (source.status === "partial") notes.add("partial-source")
    evidence.push({
      url: source.url,
      section: source.section,
      readAt: source.readAt,
      status: source.status,
    })
  }

  return {
    status: resolution.status,
    version: resolution.version,
    entryId: entry.id,
    destinations: entry.hops.map((hop) => hop.operator),
    regions: entry.hops.map((hop) => ({
      operator: hop.operator,
      ...(hop.inferenceRegions !== undefined ? { inference: hop.inferenceRegions } : {}),
      ...(hop.storageRegions !== undefined ? { storage: hop.storageRegions } : {}),
    })),
    relayChoosesHost: entry.hops.some((hop) => hop.hostChosenAtCall === true),
    retention: entry.retention,
    training: entry.training,
    conditions: entry.conditions,
    verifiedAt: entry.verifiedAt,
    expiresAt: entry.expiresAt,
    ...(resolution.daysUntilExpiry === undefined
      ? {}
      : { daysUntilExpiry: resolution.daysUntilExpiry }),
    reviewDue: resolution.status === "needs-verification",
    evidence,
    notes: [...notes],
  }
}
