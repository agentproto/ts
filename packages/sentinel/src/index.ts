/**
 * @agentproto/sentinel: the AIP-60 sentinel primitive.
 *
 * A sentinel watches a subject through a pluggable provider (local `gh`,
 * GitHub webhooks, agentpush, session lifecycle) and delivers matching
 * CloudEvents to a session inbox. Extracted from `@agentproto/runtime`;
 * the runtime depends on this package and re-exports the same public names.
 *
 * @see https://agentproto.sh/docs/aip-60
 */

export const SPEC_NAME = "sentinel/v1" as const

export { registerSentinelCoalesceRule } from "./sentinel-coalesce.js"
export {
  registerSentinelClassifier,
  registerSentinelRepeatKey,
} from "./sentinel-triage.js"

export {
  createSentinelStore,
  mintSentinelId,
  SENTINELS_FILE_PATH,
  sentinelsSecretsFileFor,
  WEBHOOK_SECRET_ROTATION_WINDOW_MS,
  DEFAULT_SENTINEL_TTL_MS,
  SentinelTargetNotImplementedError,
} from "./sentinel-store.js"
export type {
  Sentinel,
  SentinelStatus,
  SentinelCreateInput,
  SentinelUpdatePatch,
  SentinelWebhookSecret,
  SentinelSecretWriteResult,
  SentinelWebhookTargetAtRest,
  SentinelStore,
  SentinelStoreOptions,
} from "./sentinel-store.js"

export { createSentinelRuntime } from "./sentinel-runtime.js"
export type {
  SentinelRuntime,
  SentinelRuntimeOptions,
  SentinelRuntimeRegistry,
  SentinelSessionInfo,
} from "./sentinel-runtime.js"

export {
  BUILTIN_SENTINEL_PROVIDERS,
  BUILTIN_SENTINEL_SLUGS,
  configureSessionSentinelProvider,
  resolveSentinelProvider,
  discoverSentinelHandles,
} from "./sentinel-providers/registry.js"
export type {
  AdapterDiscoverer,
  ProviderProbe,
  SentinelCreds,
  SentinelProviderFactory,
  ResolveSentinelProviderOpts,
  DiscoverSentinelHandlesOpts,
} from "./sentinel-providers/registry.js"

export {
  SENTINEL_FAMILY,
  SENTINEL_CATALOG,
  makeSentinelCredsStore,
  makeSentinelResolver,
  makeSentinelLister,
  registerSentinelAdapterTools,
  toSentinelInfo,
} from "./sentinel-adapters.js"
export type { SentinelAdapterInfo, RegisterSentinelAdapterToolsOptions } from "./sentinel-adapters.js"

export {
  deliveryPreferenceFor,
  singleMatch,
  SentinelBackingExpiredError,
} from "./sentinel-providers/types.js"
export type {
  DeliveryPreference,
  SentinelCreateContext,
  SentinelEvent,
  SentinelHandle,
  SentinelMalformedItem,
  SentinelMatchClause,
  SentinelPollResult,
  SentinelProviderCapabilities,
  SentinelProviderHandle,
  SentinelProviderReadiness,
  SentinelSpec,
  SentinelTarget,
  SentinelUntil,
  SourceCatchUp,
  SourceDeliveryHealth,
  SourceDeliveryRecord,
  SourceRedeliverResult,
  SourceFeedCapabilities,
  SnapshotPollHint,
} from "./sentinel-providers/types.js"

export { createFeedContinuity, type ContinuityAction, type ContinuityResult, type FeedContinuity, type FeedContinuityOptions, type FeedGap } from "./feed-continuity.js"
export {
  createFeedPoller,
  feedFallbackActive,
  FALLBACK_FEED_STATES,
  FALLBACK_POLL_MIN_INTERVAL_MS,
  FALLBACK_POLLS_PER_HOUR,
  FALLBACK_RATE_LIMIT_BACKOFF_MS,
} from "./sentinel-feed-poller.js"
export type { FeedPoller, FeedPollerOptions, FeedPollerStats, FeedPollResult, FeedPollerTickInput, FeedSnapshotAdapter } from "./sentinel-feed-poller.js"
export { createDeliverySupervisor, createIngressAlertRouter, formatIngressAlert } from "./delivery-supervisor.js"
export type {
  CheckResult,
  DeliverySupervisor,
  DeliverySupervisorOptions,
  FailureRate,
  FeedHealthView,
  FeedSupervisionStatus,
  IngressAlert,
  IngressAlertKind,
  IngressAlertRoute,
  IngressAlertRouterDeps,
  IngressJournalView,
} from "./delivery-supervisor.js"

export { LOCAL_GH_SLUG, localGhSentinelProvider } from "./sentinel-providers/local-gh.js"
export type { LocalGhProviderOptions } from "./sentinel-providers/local-gh.js"
export {
  AGENTPUSH_SLUG,
  AGENTPUSH_DEFAULT_BASE_URL,
  AGENTPUSH_MCP_ALIAS,
  AgentpushSetupError,
  AgentpushHttpError,
  agentpushSentinelProvider,
  computeSignatureV2,
  verifySignatureV2,
} from "./sentinel-providers/agentpush.js"
export type {
  AgentpushProviderOptions,
  SignatureV2Failure,
  VerifySignatureV2Result,
} from "./sentinel-providers/agentpush.js"
export {
  WEBHOOK_SLUG,
  WEBHOOK_ROUTE_PREFIX,
  WebhookSetupError,
  execGhWebhook,
  webhookSentinelProvider,
} from "./sentinel-providers/webhook.js"
export type { RepointResult, WebhookGhRunner, WebhookProviderOptions, WebhookSentinelProvider } from "./sentinel-providers/webhook.js"
export {
  GENERIC_WEBHOOK_SLUG,
  GENERIC_WEBHOOK_SCHEME,
  genericFeedKey,
  genericFeedKeyOfSpec,
  genericWebhookSentinelProvider,
} from "./sentinel-providers/generic-webhook.js"
export type { GenericWebhookProviderOptions, GenericWebhookSentinelProvider } from "./sentinel-providers/generic-webhook.js"
export {
  SESSION_SLUG,
  SESSION_DEFAULT_TYPES,
  parseSessionSubject,
  sessionSentinelProvider,
} from "./sentinel-providers/session.js"
export type { SessionSentinelDeps, SessionSentinelLookup } from "./sentinel-providers/session.js"

export {
  createSentinelWatch,
  providerRefusal,
  cancelSentinelWatch,
  registerSentinelTools,
  sentinelView,
  sentinelViewWithDelivery,
  sentinelListBody,
  verdictFields,
  cleanTypes,
} from "./sentinel-tools.js"
export { parseListQuery, selectSentinels, SENTINEL_STATUSES } from "./sentinel-list.js"
export type { SentinelListQuery, SentinelListSelection } from "./sentinel-list.js"
export { checkWatchTypes } from "./sentinel-watch-types.js"
export type { WatchTypesVerdict } from "./sentinel-watch-types.js"
export type {
  RegisterSentinelToolsOptions,
  SentinelRuntimeLike,
  SentinelTargetView,
  SentinelView,
  SentinelWatchDeps,
  SentinelWatchInput,
  SentinelWatchResult,
} from "./sentinel-tools.js"

export {
  makePublicUrlResolver,
  publicUrlFromEnv,
  resolveSentinelPublicUrl,
  sentinelPublicUrlProblem,
  setSentinelPublicUrlSource,
} from "./sentinel-public-url.js"
export { getSentinelIngress, setSentinelIngress } from "./sentinel-ingress.js"
export type { IngressState, IngressStatus, IngressView, OriginLiveness } from "./sentinel-ingress.js"
export type {
  PublicUrlTunnel,
  SentinelPublicUrl,
  SentinelPublicUrlResolver,
} from "./sentinel-public-url.js"

export { createSentinelAutoLinker } from "./sentinel-autolink.js"
export type {
  AutoLinkSession,
  SentinelAutoLinker,
  SentinelAutoLinkOptions,
} from "./sentinel-autolink.js"

export { GITHUB_DEFAULT_PR_TYPES, normalizeGithubEvent } from "./sentinel-github-normalize.js"
export type { GithubNormalizeInput, GithubNormalizeResult } from "./sentinel-github-normalize.js"

export {
  PR_HEADS_CAP,
  SUPERSEDED_SHAS_CAP,
  SUPERSEDED_SUMMARY_PREFIX,
  isStaleCiEvent,
  markSuperseded,
  trackHead,
} from "./sentinel-head-tracker.js"
export type { HeadTrackResult, PrHeadState, PrHeads } from "./sentinel-head-tracker.js"

export { autoSelectProviderSlug } from "./sentinel-provider-select.js"
export type { AutoSelectDeps } from "./sentinel-provider-select.js"

export {
  appendSentinelRouteLog,
  BUILTIN_SENTINEL_ROUTES,
  explainSentinelRoute,
  legacySentinelProvider,
  listSentinelRoutes,
  matchSentinelRoute,
  parseSentinelRoutes,
  resolveSentinelRoute,
  SENTINEL_ROUTE_SITES,
  SENTINEL_ROUTING_LOG_PATH,
  sentinelRouteSchema,
  sentinelRoutesConfigFrom,
  sentinelRoutesSchema,
  sentinelRoutingModeSchema,
  shadowSentinelRoute,
  validateSentinelRoutes,
} from "./sentinel-routes.js"
export type {
  SentinelRoute,
  SentinelRouteDecision,
  SentinelRouteExplanation,
  SentinelRouteFrom,
  SentinelRouteLogLine,
  SentinelRouteRequest,
  SentinelRouteRow,
  SentinelRouteSite,
  SentinelRouteStamp,
  SentinelRouteWalkStep,
  SentinelRoutesConfig,
  SentinelRoutesListing,
  SentinelRoutingDeps,
  SentinelRoutingMode,
  SentinelProviderRouteInfo,
} from "./sentinel-routes.js"

export { handleSentinelInbound } from "./sentinel-inbound.js"
export type { SentinelInboundDeps, SentinelInboundResult } from "./sentinel-inbound.js"

export {
  createCancelTombstoneStore,
  defaultCancelTombstonePath,
} from "./sentinel-cancel-tombstones.js"
export type {
  CancelResult,
  CancelTombstone,
  CancelTombstoneOptions,
  CancelTombstoneStore,
} from "./sentinel-cancel-tombstones.js"

export {
  createSentinelWebhookOutbox,
  toWebhookEnvelope,
  webhookRequestId,
} from "./sentinel-webhook-outbox.js"
export type {
  PersistedOutboxRow,
  SentinelDeliveryStatus,
  SentinelWebhookOutbox,
  SentinelWebhookOutboxOptions,
  SentinelWebhookOutboxRow,
  SentinelWebhookOutboxStatus,
} from "./sentinel-webhook-outbox.js"

export {
  createSentinelQuarantine,
  defaultSentinelQuarantinePath,
} from "./sentinel-quarantine.js"
export type {
  SentinelQuarantine,
  SentinelQuarantineOptions,
  SentinelQuarantineRecord,
} from "./sentinel-quarantine.js"

export {
  configureSentinelPlatform,
  resetSentinelPlatform,
  sentinelPlatform,
  PrLookupError,
} from "./platform.js"
export type {
  DeliveryOutcome,
  DeliveryReplay,
  DeliveryState,
  DurableRowFile,
  DurableRowFileOptions,
  InboundSignatureProvider,
  McpEventEnvelope,
  SentinelDurablePort,
  SentinelGitHubPort,
  SentinelIdsPort,
  SentinelLifecyclePort,
  SentinelMcpImportsPort,
  SentinelMessagePort,
  SentinelPlatform,
  SentinelProviderDiscoveryPort,
  SentinelWebhookDeliveryPort,
  WriteFileDurableOptions,
} from "./platform.js"
export type {
  GhRunner,
  MessageKind,
  MessageRelation,
  MessageUrgency,
  PrStatusSnapshot,
  ReviewPrRef,
  SendMessageResult,
  SessionEvent,
  SessionEventBus,
  SessionMessage,
  SessionMessageFrom,
} from "./local-types.js"

export { createFakeSentinelProvider, makeFakeEvent } from "./sentinel-providers/fake.js"
export type {
  CreateFakeSentinelProviderOptions,
  FakeSentinelProvider,
} from "./sentinel-providers/fake.js"

export {
  FEEDS_FILE_PATH,
  LEGACY_HOOKS_FILE_PATH,
  createFeedRegistry,
  getSharedFeedRegistry,
  githubFeedKey,
  migrateLegacyHooks,
} from "./sentinel-feeds.js"
export type {
  FeedRecord,
  FeedRegistry,
  FeedRegistryOptions,
  FeedState,
  FeedSubscription,
  SeenNaturalEntry,
} from "./sentinel-feeds.js"

export {
  WEBHOOK_HOOKS_FILE_PATH,
  createWebhookHookStore,
  getSharedWebhookHookStore,
} from "./sentinel-providers/webhook-hooks.js"
export type {
  WebhookHookRecord,
  WebhookHookStore,
  WebhookHookStoreOptions,
} from "./sentinel-providers/webhook-hooks.js"
