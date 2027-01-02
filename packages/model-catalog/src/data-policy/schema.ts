/**
 * Where a model's request and context go — the versioned data-route registry.
 *
 * The catalog's `route-identity` answers WHO BUILT a model and HOW WE REACH it
 * (`vendor/product@route`). It cannot answer who RECEIVES the request, because
 * the same model can be reached through two billed accesses with two different
 * data policies (a Claude subscription and an Anthropic API key are the obvious
 * pair), and a router may pick its hosting provider per call.
 *
 * This module is the shape of the answer: one entry per ACCESS, keyed by the
 * facts a launcher already resolves (route, access kind, tier, endpoint,
 * inference provider, region), each carrying the hops the request traverses,
 * what is retained, whether the data is used for training, and the public
 * evidence each of those facts rests on.
 *
 * Two rules the shapes here exist to enforce, both checked by
 * {@link validateDataPolicyRegistry}:
 *
 *   - every published fact cites a public source and its read date;
 *   - a fact no source establishes stays `unknown` — never a guess.
 */

import { z } from "zod"

// ── Vocabularies ───────────────────────────────────────────────────────────

/**
 * How the account or key reaches the model. The distinction is the whole
 * point of the registry: `subscription` (a personal or organisation plan) and
 * `api-key` (a directly billed key) usually carry DIFFERENT data terms for the
 * same model.
 */
export const DATA_ACCESS_KINDS = ["subscription", "api-key", "relay", "local", "unknown"] as const
export type DataAccessKind = (typeof DATA_ACCESS_KINDS)[number]

/**
 * The plan or account shape, only when it changes the terms. `free` is always
 * explicit: a free quota is a different regime, not a discount.
 */
export const DATA_TIERS = ["free", "individual", "organization", "paid"] as const
export type DataTier = (typeof DATA_TIERS)[number]

/** Whether the request content feeds model training. */
export const TRAINING_KINDS = ["yes", "no", "configurable", "unknown"] as const
export type TrainingKind = (typeof TRAINING_KINDS)[number]

/**
 * Retention shape of the request content. `per-setting` means the operator's
 * own setting decides (zero-data-retention toggles, log opt-ins);
 * `until-deletion` means "while the record exists, then a bounded tail".
 */
export const RETENTION_KINDS = ["zero", "days", "until-deletion", "per-setting", "unknown"] as const
export type RetentionKind = (typeof RETENTION_KINDS)[number]

/**
 * How fast an entry must be re-read. Free tiers and volatile agreements move
 * weekly; standard terms get a month. Enforced as a maximum, never a target:
 * an entry may expire sooner.
 */
export const DATA_POLICY_VOLATILITY = ["stable", "volatile"] as const
export type DataPolicyVolatility = (typeof DATA_POLICY_VOLATILITY)[number]

/** Days an entry of each volatility may stay published after its read date. */
export const DATA_POLICY_MAX_VALIDITY_DAYS: Readonly<Record<DataPolicyVolatility, number>> = {
  stable: 30,
  volatile: 7,
}

/** What a hop does with the request. */
export const HOP_ROLES = ["relay", "host", "device"] as const
export type HopRole = (typeof HOP_ROLES)[number]

/**
 * Normalized geography, so a region requirement can be EVALUATED instead of
 * string-matched. `global` is a code, not a wildcard: a hop published as
 * `global` is refused by a requirement of `eu`, because "global" says the
 * operator does not commit to a place.
 */
export const REGION_CODES = ["eu", "uk", "ch", "us", "global", "cn", "other"] as const
export type RegionCode = (typeof REGION_CODES)[number]

/**
 * The facts an evidence item may vouch for. Validation requires a non-unknown
 * value to be covered by at least one cited source.
 */
export const DATA_POLICY_FACTS = ["region", "retention", "training", "conditions"] as const
export type DataPolicyFact = (typeof DATA_POLICY_FACTS)[number]

/**
 * `read`: the passage was read. `partial`: only fragments were reachable, so
 * the entry may not claim what the missing part would have said.
 */
export const SOURCE_STATUSES = ["read", "partial"] as const
export type SourceStatus = (typeof SOURCE_STATUSES)[number]

// ── Primitives ─────────────────────────────────────────────────────────────

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A calendar date (`YYYY-MM-DD`) — publication and read dates are days, not instants. */
export const IsoDateSchema = z
  .string()
  .regex(ISO_DATE_RE, "expected a YYYY-MM-DD date")

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Public URL: absolute, `https` only — a citation must be checkable by anyone. */
export const PublicUrlSchema = z.string().refine((value) => {
  try {
    return new URL(value).protocol === "https:"
  } catch {
    return false
  }
}, "expected an absolute https URL")

// ── Sources ────────────────────────────────────────────────────────────────

/** The text a fact was read from, and when. */
export const DataPolicySourceSchema = z.object({
  url: PublicUrlSchema,
  /** The page or section the fact was read in, so a later check can land on it. */
  section: z.string().min(1),
  /** The day the passage was read. Always present, even for a blocked page. */
  readAt: IsoDateSchema,
  /** The day the page was last attempted, when that differs from {@link readAt}. */
  checkedAt: IsoDateSchema.optional(),
  status: z.enum(SOURCE_STATUSES),
})
export type DataPolicySource = z.infer<typeof DataPolicySourceSchema>

// ── Entry ──────────────────────────────────────────────────────────────────

/**
 * Who this entry is about. `route` and `accessKind` are required; every other
 * selector narrows the match and must agree with the launch facts when present.
 */
export const DataPolicyMatchSchema = z.object({
  /**
   * Catalog route id as `route-identity` resolves it: a vendor (`anthropic`),
   * a router (`openrouter`), a hosting endpoint (`opencode-go`), an operator
   * route (`llm-endpoint`, `custom`), or `local`.
   */
  route: z.string().min(1),
  accessKind: z.enum(DATA_ACCESS_KINDS),
  tier: z.enum(DATA_TIERS).optional(),
  /**
   * A model id this entry is specific to (a free variant, a preview label).
   * Matched on the parsed product, so `opencode/big-pickle` and `big-pickle`
   * name the same model.
   */
  modelRef: z.string().min(1).optional(),
  /** A named endpoint, for operator-configured routes. */
  endpointId: z.string().min(1).optional(),
  /** The hosting provider pinned on a router route (`:cerebras@huggingface`). */
  inferenceProvider: z.string().min(1).optional(),
  /** The region or regional exception the entry is about (`eu`, `eee`). */
  region: z.string().min(1).optional(),
})
export type DataPolicyMatch = z.infer<typeof DataPolicyMatchSchema>

/** One operator on the path of a request. */
export const DataPolicyHopSchema = z.object({
  operator: z.string().min(1),
  role: z.enum(HOP_ROLES),
  /** Published inference geography, in the source's own words. */
  inferenceRegion: z.string().min(1).optional(),
  /** Published storage geography, when the source states one. */
  storageRegion: z.string().min(1).optional(),
  /**
   * {@link inferenceRegion} normalized. Separate from storage ON PURPOSE: a
   * host that processes in the EU and stores in the US is two facts, and a
   * region requirement has to refuse it.
   */
  inferenceRegions: z.array(z.enum(REGION_CODES)).min(1).optional(),
  /** {@link storageRegion} normalized, on the same rule. */
  storageRegions: z.array(z.enum(REGION_CODES)).min(1).optional(),
  /** What the geography covers (payload only, account data excluded, …). */
  scope: z.string().min(1).optional(),
  /**
   * True when THIS hop picks the next one per call (a router choosing the
   * serving provider), so the final host is not known at launch.
   */
  hostChosenAtCall: z.boolean().optional(),
})
export type DataPolicyHop = z.infer<typeof DataPolicyHopSchema>

/** How long the request content is kept. */
export const DataPolicyRetentionSchema = z.object({
  kind: z.enum(RETENTION_KINDS),
  /** Present for `days`, and for a bounded tail inside `until-deletion`. */
  days: z.number().int().nonnegative().optional(),
  /** The trigger and any per-feature or per-model exception, in English. */
  detail: z.string().min(1),
})
export type DataPolicyRetention = z.infer<typeof DataPolicyRetentionSchema>

/** Whether the request content feeds training. */
export const DataPolicyTrainingSchema = z.object({
  kind: z.enum(TRAINING_KINDS),
  /** The attested default, only when a source states one. */
  byDefault: z.enum(["yes", "no"]).optional(),
  /** The setting that governs it, and the exceptions, in English. */
  detail: z.string().min(1),
})
export type DataPolicyTraining = z.infer<typeof DataPolicyTrainingSchema>

/** A citation, with the fields it actually vouches for. */
export const DataPolicyEvidenceSchema = z.object({
  /** Key into the registry's `sources`. */
  source: z.string().min(1),
  covers: z.array(z.enum(DATA_POLICY_FACTS)).min(1),
})
export type DataPolicyEvidence = z.infer<typeof DataPolicyEvidenceSchema>

/** One access: who receives the request, what happens to it, on whose word. */
export const DataPolicyEntrySchema = z.object({
  id: z.string().regex(SLUG_RE, "expected a lowercase-dashed id"),
  match: DataPolicyMatchSchema,
  hops: z.array(DataPolicyHopSchema).min(1),
  retention: DataPolicyRetentionSchema,
  training: DataPolicyTrainingSchema,
  /** Scope and conditions the other fields do not carry (settings, exceptions). */
  conditions: z.string().min(1),
  volatility: z.enum(DATA_POLICY_VOLATILITY),
  /** The day the entry's facts were read (the newest of its sources). */
  verifiedAt: IsoDateSchema,
  /** After this day the entry is no longer shown as current. */
  expiresAt: IsoDateSchema,
  evidence: z.array(DataPolicyEvidenceSchema).min(1),
})
export type DataPolicyEntry = z.infer<typeof DataPolicyEntrySchema>

/** The whole registry: a version, its sources, its entries. */
export const DataPolicyRegistrySchema = z.object({
  /** Bumped whenever any published fact changes; recorded with every trace. */
  version: z.string().min(1),
  publishedAt: IsoDateSchema,
  sources: z.record(z.string(), DataPolicySourceSchema),
  entries: z.array(DataPolicyEntrySchema).min(1),
})
export type DataPolicyRegistry = z.infer<typeof DataPolicyRegistrySchema>

// ── Validation ─────────────────────────────────────────────────────────────

/** One thing wrong with a registry, addressed at the entry or source it names. */
export interface DataPolicyRegistryProblem {
  path: string
  message: string
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Days between two `YYYY-MM-DD` dates, positive when `to` is later. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`)
  const b = Date.parse(`${to}T00:00:00Z`)
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN
  return Math.round((b - a) / DAY_MS)
}

/** The fields an entry currently states as a fact it claims to know. */
function statedFacts(entry: DataPolicyEntry): DataPolicyFact[] {
  const facts: DataPolicyFact[] = ["conditions"]
  if (entry.retention.kind !== "unknown") facts.push("retention")
  if (entry.training.kind !== "unknown") facts.push("training")
  if (
    entry.hops.some(
      (hop) =>
        hop.inferenceRegion !== undefined ||
        hop.storageRegion !== undefined ||
        hop.inferenceRegions !== undefined ||
        hop.storageRegions !== undefined,
    )
  ) {
    facts.push("region")
  }
  return facts
}

/** The fields some evidence item vouches for. */
function coveredFacts(entry: DataPolicyEntry): Set<DataPolicyFact> {
  const covered = new Set<DataPolicyFact>()
  for (const evidence of entry.evidence) {
    for (const fact of evidence.covers) covered.add(fact)
  }
  return covered
}

function matchKey(match: DataPolicyMatch): string {
  const selectors: string[] = [`route=${match.route}`, `access=${match.accessKind}`]
  if (match.tier !== undefined) selectors.push(`tier=${match.tier}`)
  if (match.modelRef !== undefined) selectors.push(`model=${match.modelRef}`)
  if (match.endpointId !== undefined) selectors.push(`endpoint=${match.endpointId}`)
  if (match.inferenceProvider !== undefined) selectors.push(`provider=${match.inferenceProvider}`)
  if (match.region !== undefined) selectors.push(`region=${match.region}`)
  return selectors.join("|")
}

/**
 * Check a parsed registry's cross-field rules — the ones a per-field schema
 * cannot state: unique ids and matches, citations that resolve, every stated
 * fact covered by a source, expiry bounded by the volatility window, and a
 * `partial` source carrying the day it was attempted.
 *
 * Returns one problem per violation so a test or a release check can print
 * them all instead of stopping at the first.
 */
export function validateDataPolicyRegistry(
  registry: DataPolicyRegistry,
): DataPolicyRegistryProblem[] {
  const problems: DataPolicyRegistryProblem[] = []

  const sourceProblems = new Set<string>()
  for (const [id, source] of Object.entries(registry.sources)) {
    if (source.status === "partial" && source.checkedAt === undefined) {
      sourceProblems.add(id)
      problems.push({
        path: `sources.${id}`,
        message: 'a "partial" source must carry the day it was attempted (checkedAt)',
      })
    }
    const diff = daysBetween(source.readAt, source.checkedAt ?? source.readAt)
    if (Number.isNaN(diff) || diff < 0) {
      sourceProblems.add(id)
      problems.push({
        path: `sources.${id}`,
        message: "checkedAt must not precede readAt",
      })
    }
  }

  const seenIds = new Set<string>()
  const seenMatches = new Map<string, string>()

  for (const entry of registry.entries) {
    const path = `entries.${entry.id}`
    if (seenIds.has(entry.id)) {
      problems.push({ path, message: "duplicate entry id" })
    }
    seenIds.add(entry.id)

    const key = matchKey(entry.match)
    const owner = seenMatches.get(key)
    if (owner !== undefined) {
      problems.push({ path, message: `match already used by "${owner}" (${key})` })
    }
    seenMatches.set(key, entry.id)

    // Evidence must resolve, and a source the read was incomplete on cannot
    // be the only support for a fact.
    const covered = coveredFacts(entry)
    for (const evidence of entry.evidence) {
      if (registry.sources[evidence.source] === undefined) {
        problems.push({
          path,
          message: `evidence names the unknown source "${evidence.source}"`,
        })
      }
    }
    for (const fact of statedFacts(entry)) {
      if (!covered.has(fact)) {
        problems.push({
          path,
          message: `states a "${fact}" fact but no cited source covers it`,
        })
      }
    }

    const span = daysBetween(entry.verifiedAt, entry.expiresAt)
    if (Number.isNaN(span)) {
      problems.push({ path, message: "verifiedAt and expiresAt must be YYYY-MM-DD dates" })
    } else if (span < 0) {
      problems.push({ path, message: "expiresAt must not precede verifiedAt" })
    } else {
      const max = DATA_POLICY_MAX_VALIDITY_DAYS[entry.volatility]
      if (span > max) {
        problems.push({
          path,
          message: `a "${entry.volatility}" entry may stay valid ${max} days, not ${span}`,
        })
      }
    }

    // A reading that happened after the entry claims to have been verified
    // would date the facts before the page they came from.
    for (const evidence of entry.evidence) {
      const source = registry.sources[evidence.source]
      if (source === undefined || sourceProblems.has(evidence.source)) continue
      if (daysBetween(entry.verifiedAt, source.readAt) > 0) {
        problems.push({
          path,
          message: `source "${evidence.source}" was read after verifiedAt`,
        })
      }
    }
  }

  if (!registry.entries.some((entry) => entry.match.accessKind === "local")) {
    problems.push({
      path: "entries",
      message: 'no entry covers the "local" access kind, so on-device inference could never resolve',
    })
  }

  return problems
}

/** {@link validateDataPolicyRegistry}, but throws — for a release check or a test. */
export function assertDataPolicyRegistry(registry: DataPolicyRegistry): DataPolicyRegistry {
  const problems = validateDataPolicyRegistry(registry)
  if (problems.length > 0) {
    throw new Error(
      `invalid data-policy registry:\n${problems
        .map((problem) => `  ${problem.path}: ${problem.message}`)
        .join("\n")}`,
    )
  }
  return registry
}
