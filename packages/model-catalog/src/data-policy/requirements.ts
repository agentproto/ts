/**
 * Evaluating a data requirement against hosts — "may THIS host serve THIS model
 * under the rule I set", answered per host, with the reason for every refusal.
 *
 * The rule the whole module obeys: an unknown never satisfies. A missing
 * duration, a stale sheet, a `per-setting` toggle nobody attested, a router host
 * whose own training rule is unpublished — each of those is `unknown`, and an
 * `unknown` is a refusal when the requirement touches that field, not a pass.
 * Without a requirement on a field, the unknown stays admissible and is reported
 * as `unknown` so a surface can print it as such beside its source and date.
 *
 * This is the pure half that the routing engine calls. It reads no network, no
 * clock (a `today` is always passed in) and no configuration: it turns facts and
 * a requirement into a verdict.
 */

import {
  REGION_CODES,
  daysBetween,
  type DataPolicyEntry,
  type DataPolicyFact,
  type DataPolicyHop,
  type RegionCode,
  type RetentionKind,
  type TrainingKind,
} from "./schema.js"
import { DATA_POLICY_SOURCES } from "./sources.js"
import { zdrHostsForModel, type ZdrHostFact, type ZdrLayer, type ZdrLookup } from "./zdr.js"

/** Why a host was refused. One per requirement field the facts could not meet. */
export type UnmetReason =
  | "retention_unknown"
  | "retention_above_cap"
  | "training_unknown"
  | "training_not_denied"
  | "region_unknown"
  | "region_not_permitted"
  | "zdr_not_listed"
  | "zdr_safety_retention"

/** What a caller demands of a host. Absent field = demands nothing. */
export interface DataRequirement {
  /** Longest retention of the request content this caller accepts. `0` = none. */
  maxRetentionDays?: number
  /** `deny` is the only value: content may not be used for training. */
  training?: "deny"
  /**
   * Permitted geography. EVERY published region of a hop, inference AND
   * storage, must be inside this list: a host published as `eu` + `us` is
   * refused by `["eu"]`, because it may still process in the United States.
   */
  regions?: readonly RegionCode[]
  /** Require a zero-retention endpoint (the router's own `zdr` flag). */
  zdr?: boolean
}

/** Every field a requirement may carry, for the check that refuses the others. */
const DATA_REQUIREMENT_FIELDS = ["maxRetentionDays", "training", "regions", "zdr"] as const

/**
 * One region code as it denotes a region: trimmed, lowercased. A name spelled
 * `EU` describes the same place as `eu`, so comparing the spellings would refuse
 * a host for a difference that does not exist.
 */
export function normalizeRegionCode(code: string): string {
  return code.trim().toLowerCase()
}

/**
 * A permitted list in the registry's own spelling, one entry per region, in the
 * order the caller wrote them. Whatever the case it was written in: the list is
 * compared, quoted and sent, so it leaves canonical.
 */
export function canonicalRegionCodes(codes: readonly string[] | undefined): RegionCode[] | undefined {
  if (codes === undefined) return undefined
  const canonical: RegionCode[] = []
  for (const code of codes) {
    const normalized = normalizeRegionCode(code) as RegionCode
    if (!canonical.includes(normalized)) canonical.push(normalized)
  }
  return canonical
}

/** Where a fact came from, so a surface can cite it. */
export interface FactSource {
  url: string
  /** The day the source was read. */
  readAt: string
  /** The page section, when the source names one. */
  section?: string
}

/**
 * One requirement's problem, for a loader to refuse it.
 *
 * An empty `regions` is a mistake when a human wrote it: the way to demand
 * nothing is to omit the field. It is NOT a mistake when two levels were merged
 * and shared no region — that contradiction is legitimate, and it must reach the
 * judge as an empty list so that it refuses every host instead of being read as
 * "no list permits everyone". Callers judging an already merged requirement pass
 * `allowEmptyRegions`.
 *
 * Types do not survive the boundary: a requirement may come from JSON, from
 * another package or from a caller in plain JavaScript. So every field is
 * checked for the value it can carry, and a field this module does not know is a
 * problem rather than something to ignore — a requirement nobody can read is a
 * rule nobody enforces. A region code is read whatever its case (`EU` and `eu`
 * are one region); {@link canonicalRegionCodes} is what normalizes it.
 */
export function validateDataRequirement(
  requirement: DataRequirement,
  opts: { allowEmptyRegions?: boolean } = {},
): string[] {
  const problems: string[] = []
  // A null, a bare string or an ARRAY where a requirement belongs is already the
  // answer: reading `Object.keys(null)` would throw out of a validator, and
  // `typeof [] === "object"` with no keys of its own would read as a requirement
  // that demands nothing.
  const level: unknown = requirement
  if (level === null || typeof level !== "object" || Array.isArray(level)) {
    return ["a data requirement is an object whose fields are all optional"]
  }
  for (const field of Object.keys(requirement)) {
    if (!(DATA_REQUIREMENT_FIELDS as readonly string[]).includes(field)) {
      problems.push(
        `\`${field}\` is not a field of a data requirement (${DATA_REQUIREMENT_FIELDS.join(", ")})`,
      )
    }
  }
  // `regions` arrives from JSON: a null, an object, a bare string or a list of
  // numbers is a caller's mistake, and a mistake reported as a problem is worth
  // more than a TypeError thrown from a property read.
  const regions: unknown = requirement.regions
  if (regions !== undefined) {
    if (!Array.isArray(regions)) {
      problems.push("`regions` must be a list of region codes")
    } else {
      if (opts.allowEmptyRegions !== true && regions.length === 0) {
        problems.push("`regions` is present but empty: omit it to demand nothing")
      }
      for (const code of regions as readonly unknown[]) {
        if (typeof code !== "string") {
          problems.push("`regions` must contain region codes, not `" + String(code) + "`")
        } else if (!(REGION_CODES as readonly string[]).includes(normalizeRegionCode(code))) {
          problems.push(
            `\`regions\` names \`${code}\`, which is not one of ${REGION_CODES.join(", ")}`,
          )
        }
      }
    }
  }
  if (
    requirement.maxRetentionDays !== undefined &&
    (!Number.isInteger(requirement.maxRetentionDays) || requirement.maxRetentionDays < 0)
  ) {
    problems.push("`maxRetentionDays` must be a non-negative integer")
  }
  if (requirement.training !== undefined && requirement.training !== "deny") {
    problems.push('`training` has one value: "deny"')
  }
  if (requirement.zdr !== undefined && typeof requirement.zdr !== "boolean") {
    problems.push("`zdr` must be a boolean")
  }
  return problems
}

/** {@link validateDataRequirement}, but throws — for a loader or a test. */
export function assertDataRequirement(
  requirement: DataRequirement,
  opts: { allowEmptyRegions?: boolean } = {},
): DataRequirement {
  const problems = validateDataRequirement(requirement, opts)
  if (problems.length > 0) throw new Error(`invalid data requirement: ${problems.join("; ")}`)
  return requirement
}

/** A host a caller is considering. */
export interface HostCandidate {
  /** Operator slug the policy names (`modelrun`, `fireworks`, `cerebras`). */
  operator: string
  /** The hosting endpoint's own id, for a router that publishes one. */
  tag?: string
}

/** What is known about one hosting endpoint, field by field. */
export interface HostFacts {
  operator: string
  tag?: string
  retention: {
    kind: RetentionKind
    days?: number
    source: FactSource | null
  }
  training: {
    kind: TrainingKind
    source: FactSource | null
  }
  regions: {
    inference?: readonly RegionCode[]
    storage?: readonly RegionCode[]
    source: FactSource | null
  }
  zdr?: {
    listed: boolean
    safetyRetention: boolean
    source: FactSource | null
  }
}

/** One host's verdict. */
export interface EvaluatedHost extends HostFacts {
  allowed: boolean
  unmet: readonly UnmetReason[]
}

/** The whole answer, shaped so a caller can render or log it. */
export interface HostEvaluation {
  model: string
  /** The entry that described the access, when one matched. */
  entryId?: string
  /**
   * The ACCESS-level retention rule (the relay's or the direct provider's own
   * terms). Kept apart from a host's rule on purpose: a router's terms say
   * nothing about the endpoint it picks, but they are still a fact a surface
   * shows beside the host list — the same way {@link accessTraining} is.
   */
  accessRetention?: DataPolicyEntry["retention"]
  /**
   * The ACCESS-level training rule (the relay's or the direct provider's own
   * setting). Kept apart from a host's rule on purpose: a router's setting says
   * nothing about the host it picks.
   */
  accessTraining?: TrainingKind
  hosts: readonly EvaluatedHost[]
  admitted: readonly string[]
  /** Refusals per reason, so a 422 can count them (§4 of the spec). */
  refusedByReason: Readonly<Partial<Record<UnmetReason, number>>>
}

function slug(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "-")
}

/** The hop of an entry that describes this operator, if any. */
function hopFor(entry: DataPolicyEntry, operator: string): DataPolicyHop | undefined {
  const wanted = slug(operator)
  return entry.hops.find((hop) => slug(hop.operator) === wanted)
}

/**
 * Build a candidate's facts.
 *
 * Retention comes from the zero-retention list (a fact about the ENDPOINT), and
 * training/region come from the entry only when the entry is ABOUT this host —
 * pinned to it, or a single-operator access whose hop names it. A router entry
 * therefore contributes its access-level rule to {@link HostEvaluation.accessTraining}
 * and leaves the host's own training unknown, which is what the sources support.
 */
export function hostFactsFor(
  model: string,
  candidate: HostCandidate,
  opts: {
    entry?: DataPolicyEntry
    registrySources?: RegistrySources
    zdr?: ZdrLookup
    today?: string
  } = {},
): HostFacts {
  const lookup = opts.zdr ?? zdrHostsForModel(model, { today: opts.today })
  const entry = opts.entry

  const listed: ZdrHostFact | undefined = lookup.hosts.find((host) =>
    candidate.tag !== undefined
      ? host.tag === candidate.tag
      : host.operatorSlug === slug(candidate.operator),
  )

  const zdrSource: FactSource | null =
    lookup.fresh && listed !== undefined
      ? { url: lookup.sourceUrl, readAt: lookup.fetchedAt }
      : null

  const zdr =
    listed === undefined
      ? { listed: false, safetyRetention: false, source: zdrSource }
      : { listed: zdrSource !== null, safetyRetention: listed.safetyRetention, source: zdrSource }

  const hop = entry !== undefined ? hopFor(entry, candidate.operator) : undefined
  const entryIsAboutThisHost =
    hop !== undefined &&
    (entry?.match.inferenceProvider !== undefined || entry?.hops.length === 1)

  const sources = opts.registrySources ?? DATA_POLICY_SOURCES
  const trainingSource: FactSource | null =
    entryIsAboutThisHost && entry !== undefined ? entrySourceOf(entry, "training", sources) : null
  const regionSource: FactSource | null =
    entryIsAboutThisHost && entry !== undefined ? entrySourceOf(entry, "region", sources) : null

  /**
   * Retention, in the order the facts deserve:
   *
   *   1. a FRESH zero-retention row for this endpoint — a fact about the
   *      ENDPOINT, the most specific thing anyone publishes;
   *   2. otherwise the entry's own retention, but ONLY when the entry is about
   *      this host (pinned to it, or a single-operator access) — a direct
   *      provider that publishes 30 days is not an unknown, and refusing every
   *      cap for it would be a false negative;
   *   3. otherwise unknown.
   *
   * A row that exists but carries safety retention is NOT overridden by the
   * entry: the endpoint has a documented extra copy, so the entry's standard
   * terms would understate what happens to the request.
   */
  const zdrRetention: HostFacts["retention"] | undefined =
    zdrSource !== null && listed !== undefined && !listed.safetyRetention
      ? { kind: "zero", source: zdrSource }
      : undefined

  const entryRetention: HostFacts["retention"] | undefined =
    listed === undefined && entryIsAboutThisHost && entry !== undefined && entry.retention.kind !== "unknown"
      ? {
          kind: entry.retention.kind,
          ...(entry.retention.days !== undefined ? { days: entry.retention.days } : {}),
          source: entrySourceOf(entry, "retention", sources),
        }
      : undefined

  const retention: HostFacts["retention"] = zdrRetention ?? entryRetention ?? { kind: "unknown", source: null }

  return {
    operator: candidate.operator,
    ...(candidate.tag !== undefined ? { tag: candidate.tag } : {}),
    retention,
    training: entryIsAboutThisHost && entry !== undefined
      ? { kind: entry.training.kind, source: trainingSource }
      : { kind: "unknown", source: null },
    regions: entryIsAboutThisHost && hop !== undefined
      ? {
          ...(hop.inferenceRegions !== undefined ? { inference: hop.inferenceRegions } : {}),
          ...(hop.storageRegions !== undefined ? { storage: hop.storageRegions } : {}),
          source: regionSource,
        }
      : { source: null },
    zdr,
  }
}

/** Where the entry's cited sources live, keyed by the ids its evidence names. */
export type RegistrySources = Readonly<Record<string, { url: string; section: string; readAt: string }>>

/**
 * The source an entry cites FOR A FACT, so a surface prints the page that
 * actually carries the training rule beside the training value (and the region
 * page beside the region) instead of whichever citation happens to come first.
 */
function entrySourceOf(
  entry: DataPolicyEntry,
  fact: DataPolicyFact,
  sources: RegistrySources,
): FactSource | null {
  for (const evidence of entry.evidence) {
    if (!evidence.covers.includes(fact)) continue
    const source = sources[evidence.source]
    if (source !== undefined) {
      return { url: source.url, readAt: source.readAt, section: source.section }
    }
  }
  return null
}

/** Whether a set of published codes is entirely inside the permitted list. */
function withinRegions(
  published: readonly RegionCode[] | undefined,
  permitted: readonly RegionCode[],
): boolean {
  if (published === undefined || published.length === 0) return false
  return published.every((code) => permitted.includes(code))
}

/**
 * Judge one host's facts against a requirement.
 *
 * Field by field, and only for the fields the requirement names: a caller that
 * asks nothing about training does not get a refusal for an unpublished training
 * rule — it gets `training: unknown`, which is what it prints.
 */
export function satisfiesRequirement(
  facts: HostFacts,
  requirement: DataRequirement,
): { ok: boolean; unmet: UnmetReason[] } {
  const unmet: UnmetReason[] = []

  if (requirement.maxRetentionDays !== undefined) {
    const cap = requirement.maxRetentionDays
    if (facts.retention.kind === "unknown" || facts.retention.kind === "per-setting") {
      unmet.push("retention_unknown")
    } else if (facts.retention.kind === "until-deletion") {
      // A record that lives until deletion is kept today, cap or no cap — even
      // when a bounded tail is published, that tail is not what "kept" means.
      // Labelled `above_cap` so the count means "too long", not "we don't know".
      unmet.push("retention_above_cap")
    } else {
      const days = facts.retention.kind === "zero" ? 0 : facts.retention.days
      if (days === undefined) unmet.push("retention_unknown")
      else if (days > cap) unmet.push("retention_above_cap")
    }
  }

  if (requirement.training !== undefined) {
    if (facts.training.kind === "unknown" || facts.training.kind === "configurable") {
      unmet.push("training_unknown")
    } else if (facts.training.kind !== "no") {
      unmet.push("training_not_denied")
    }
  }

  if (requirement.regions !== undefined) {
    // Host facts are canonical, so the permitted list is read the same way
    // before it is compared: `EU` and `eu` are one region, and comparing the
    // spelling would refuse a host for a difference that does not exist.
    const permitted = canonicalRegionCodes(requirement.regions) ?? []
    // The requirement permits no region at all: two merged levels shared none,
    // so there is nothing to check the facts against and nobody can be inside
    // it. Reported as a refusal, not as an unknown: the geography is not what
    // is missing here, the permission is.
    if (permitted.length === 0) {
      unmet.push("region_not_permitted")
    } else {
      // A cited page that was not normalized into codes is still UNKNOWN for
      // evaluation: it must not be reported as "not permitted", which would claim
      // the geography was read and refused.
      const evaluable =
        facts.regions.inference !== undefined &&
        facts.regions.inference.length > 0 &&
        facts.regions.storage !== undefined &&
        facts.regions.storage.length > 0
      if (!evaluable) {
        unmet.push("region_unknown")
      } else if (
        !withinRegions(facts.regions.inference, permitted) ||
        !withinRegions(facts.regions.storage, permitted)
      ) {
        unmet.push("region_not_permitted")
      }
    }
  }

  if (requirement.zdr === true) {
    if (facts.zdr === undefined || !facts.zdr.listed) unmet.push("zdr_not_listed")
    else if (facts.zdr.safetyRetention) unmet.push("zdr_safety_retention")
  }

  return { ok: unmet.length === 0, unmet }
}

/**
 * Evaluate a requirement over the hosts a caller is considering.
 *
 * Every host comes back, admitted or refused, with the facts and sources behind
 * the verdict — the §4 answer is built from {@link HostEvaluation.refusedByReason}.
 */
export function evaluateHosts(input: {
  model: string
  hosts: readonly HostCandidate[]
  requirement?: DataRequirement
  entry?: DataPolicyEntry
  registrySources?: RegistrySources
  zdr?: ZdrLayer
  today?: string
}): HostEvaluation {
  // A merged requirement is judged as it stands: two levels that shared no
  // region produced an empty list, and that contradiction has to reach the
  // hosts as a refusal rather than be rejected as a malformed requirement.
  const requirement =
    input.requirement === undefined
      ? {}
      : assertDataRequirement(input.requirement, { allowEmptyRegions: true })
  const lookup = zdrHostsForModel(input.model, {
    ...(input.zdr !== undefined ? { layer: input.zdr } : {}),
    ...(input.today !== undefined ? { today: input.today } : {}),
  })

  const hosts: EvaluatedHost[] = input.hosts.map((candidate) => {
    const facts = hostFactsFor(input.model, candidate, {
      ...(input.entry !== undefined ? { entry: input.entry } : {}),
      ...(input.registrySources !== undefined ? { registrySources: input.registrySources } : {}),
      zdr: lookup,
      ...(input.today !== undefined ? { today: input.today } : {}),
    })
    const verdict = satisfiesRequirement(facts, requirement)
    return { ...facts, allowed: verdict.ok, unmet: verdict.unmet }
  })

  const refusedByReason: Partial<Record<UnmetReason, number>> = {}
  for (const host of hosts) {
    for (const reason of host.unmet) {
      refusedByReason[reason] = (refusedByReason[reason] ?? 0) + 1
    }
  }

  return {
    model: input.model,
    ...(input.entry !== undefined ? { entryId: input.entry.id } : {}),
    ...(input.entry !== undefined ? { accessRetention: input.entry.retention } : {}),
    ...(input.entry !== undefined ? { accessTraining: input.entry.training.kind } : {}),
    hosts,
    admitted: hosts.filter((host) => host.allowed).map((host) => host.tag ?? host.operator),
    refusedByReason,
  }
}

/** Days left before a sheet must be re-read, for a surface that shows its age. */
export function daysUntilExpiry(expiresAt: string, today: string): number {
  return daysBetween(today, expiresAt)
}
