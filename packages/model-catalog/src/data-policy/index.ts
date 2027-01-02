/**
 * `@agentproto/model-catalog/data-policy` — where a model's request and its
 * context actually go.
 *
 * The catalog already answers who built a model and how we reach it
 * (`route-identity`). This subpath answers the question a model picker has to
 * show beside that one: for the access this person selected, who receives the
 * request, how long it is kept, whether it feeds training, and on which public
 * source — with the registry version and the day it was read.
 *
 *   import {
 *     launchDataPolicyPreview,
 *     inferAccessKind,
 *   } from "@agentproto/model-catalog/data-policy"
 *
 *   const preview = launchDataPolicyPreview({
 *     model: "anthropic/claude-sonnet-5",
 *     route: "anthropic",
 *     accessKind: "api-key",
 *   })
 *   // preview.destinations → ["Anthropic"], preview.retention.days → 30
 *
 * A fact no public source establishes stays `unknown`: the preview returns
 * `status: "unknown"` with a reason rather than a destination nobody
 * published.
 */

export {
  DATA_ACCESS_KINDS,
  DATA_POLICY_FACTS,
  DATA_POLICY_MAX_VALIDITY_DAYS,
  DATA_POLICY_VOLATILITY,
  DATA_TIERS,
  DataPolicyEntrySchema,
  DataPolicyRegistrySchema,
  DataPolicySourceSchema,
  HOP_ROLES,
  REGION_CODES,
  RETENTION_KINDS,
  SOURCE_STATUSES,
  TRAINING_KINDS,
  assertDataPolicyRegistry,
  daysBetween,
  validateDataPolicyRegistry,
} from "./schema.js"
export type {
  DataAccessKind,
  DataPolicyEntry,
  DataPolicyEvidence,
  DataPolicyFact,
  DataPolicyHop,
  DataPolicyMatch,
  DataPolicyRegistry,
  DataPolicyRegistryProblem,
  DataPolicyRetention,
  DataPolicySource,
  DataPolicyTraining,
  DataPolicyVolatility,
  DataTier,
  HopRole,
  RegionCode,
  RetentionKind,
  SourceStatus,
  TrainingKind,
} from "./schema.js"

export {
  DATA_POLICY_ENTRIES,
  DATA_POLICY_PUBLISHED_AT,
  DATA_POLICY_REGISTRY,
  DATA_POLICY_VERSION,
} from "./registry.js"
export { DATA_POLICY_SOURCES } from "./sources.js"

export {
  RELAY_ROUTES,
  dataPolicyQuery,
  dueForReview,
  inferAccessKind,
  isLoopbackBaseUrl,
  resolveDataPolicy,
} from "./resolve.js"
export type {
  DataPolicyQuery,
  EffectiveAccess,
  DataPolicyResolution,
  DataPolicyStatus,
  DataPolicyUnknownReason,
  DueForReview,
} from "./resolve.js"

export {
  ZDR_LAYER,
  ZDR_MAX_AGE_DAYS,
  isZdrLayerFresh,
  operatorSlugOf,
  zdrExpiresAt,
  zdrHostsForModel,
  zdrTagsForOperator,
} from "./zdr.js"
export type { ZdrHostFact, ZdrLayer, ZdrLookup } from "./zdr.js"

export {
  assertDataRequirement,
  canonicalRegionCodes,
  daysUntilExpiry,
  evaluateHosts,
  hostFactsFor,
  normalizeRegionCode,
  satisfiesRequirement,
  validateDataRequirement,
} from "./requirements.js"
export { mergeDataRequirement } from "./merge.js"
export type {
  DataRequirement,
  EvaluatedHost,
  FactSource,
  HostCandidate,
  HostEvaluation,
  HostFacts,
  UnmetReason,
} from "./requirements.js"

export { launchDataPolicyPreview } from "./preview.js"
export type {
  DataPolicyEvidenceView,
  DataPolicyNote,
  LaunchDataPolicyPreview,
  LaunchDataPolicyRegionFacts,
} from "./preview.js"
