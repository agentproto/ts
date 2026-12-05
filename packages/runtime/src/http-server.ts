/**
 * Tiny node:http server that fronts the runtime gateway.
 *
 * Routes:
 *   GET  /health              — { status, workspace, registered, uptime }
 *   GET  /events              — SSE stream of RuntimeEvent
 *   POST /mcp                 — MCP Streamable HTTP transport (POST)
 *   GET  /mcp                 — MCP SSE response stream (GET)
 *   DELETE /mcp               — close MCP session
 *   GET  /conversations       — JSON list of conversation summaries
 *   GET  /conversations/<id>  — markdown body of one conversation
 *   POST /heartbeat/tick      — force-fire one heartbeat tick
 *
 * No auth in `mode: "none"` (loopback default). `mode: "bearer"`
 * checks `Authorization: Bearer <token>` against the configured
 * token. Health is always public so external monitors can probe.
 *
 * MCP transport: stateless mode for v1 — each request is independent.
 * Stateful session pinning can come later when long-running streaming
 * tool calls become a real use case.
 */

import { execFile } from "node:child_process"
import "./sentinel-platform.js"

import { buildLabeledStatsReport, createProcessTableSource } from "./process-stats.js"
import {
  defaultStopProcessLogPath,
  jsonlLogger,
  MAX_STOP_GRACE_MS,
  stopSessionProcess,
} from "./host-stop-process.js"
import { loadConfig } from "./config.js"
import { exposedToolGrantsFor, resolveExposedToolsMode } from "./exposed-tools-policy.js"
import { getHostLoadService } from "./host-load.js"
import { parseBrowserMode } from "./browser-mount.js"
import { defaultBrowserAdapterIds } from "./browser-adapters.js"
import { randomUUID, randomBytes, timingSafeEqual, createHash } from "node:crypto"
import {
  GATEWAY_ADVERTISED_VERSIONS,
  META_PROTOCOL_VERSION,
  MODERN_ONLY_METHODS,
  MODERN_PROTOCOL_VERSION,
  handleModernRequest,
  isJsonContentType as isModernJsonContentType,
  type CacheHints,
  type EventsStreamHandler,
  type HumanGate,
  type ModernResponse,
  type TaskProjector,
} from "./mcp-modern/index.js"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createMcpAppSandbox, parseRegistration, type McpAppSandboxOptions } from "./mcp-app-sandbox.js"
import { homedir } from "node:os"
import { Readable, type Duplex } from "node:stream"
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, resolve as resolvePath, sep } from "node:path"
import type { AcpMcpServer, AgentPromptAnswers } from "@agentproto/acp"
import type { SandboxMode } from "@agentproto/command-sandbox"
import type { AgentCliHandle } from "@agentproto/harness"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/app-bridge"
import { buildUiToolIndex } from "./mcp-client-pool.js"
import { WebSocketServer, type WebSocket } from "ws"
import { ZodError, type ZodType } from "zod"
import type { UIMessageChunk } from "ai"
import type { AgentprotoRawTranscriptRecord } from "@agentproto/transcript-fixtures"
import type { ConversationStore } from "./conversations.js"
import { isValidAppEmbedToken } from "./embed-tokens.js"
import { checkSuccessorDeclaration, handoverLineage } from "./lineage-handover.js"
import { promptCallerLabel } from "./session-owner.js"
import type { HeartbeatRunner } from "./heartbeat.js"
import type { RuntimeEvents, RuntimeEvent } from "./events.js"
import type { SessionsRegistry, AgentSessionLike, RestartPolicy, SessionDescriptor, SandboxSessionStats } from "./sessions.js"
import {
  SessionListFilterError,
  collapseLineageChains,
  compileSessionListFilters,
  hasSessionListFilters,
  parseSessionListFilterParams,
  sortNewestActivityFirst,
} from "./session-list-filters.js"
import { resolveCodexThreadClaim } from "./codex-caller-claim.js"
import { SessionNotAliveError, SessionRetiredError, applyBracketedPasteWrap, retiredErrorWire, CALLER_SESSION_ID_HEADER } from "./sessions.js"
import {
  createSessionScreencastReader,
  serveSessionScreencast,
  type SessionScreencastReader,
} from "./session-screencast.js"
import { createSessionLiveRelay, type SessionLiveRelay } from "./session-live-relay.js"
import { classifyAttestation, createAttestationLogGate } from "./claude-session-attest-log.js"
import { retireSession } from "./session-retirement.js"
import { continueInterruptedSessions } from "./continue-interrupted.js"
import { injectProviderKeysIntoEnv } from "./providers-store.js"
import {
  CLAUDE_SESSION_HEADER,
  SHARED_CLAUDE_DESKTOP_ID,
  createSessionMessage,
  messageFrom,
  MESSAGE_KINDS,
  MESSAGE_URGENCIES,
  replyToUnverifiedSenderPrefix,
  unverifiedSenderPrefix,
  type MessageKind,
  type MessageUrgency,
} from "./session-message.js"
import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import { type LedgerLine, type LedgerOutcome, type Level, shadowDeliveryGrant } from "@agentproto/delivery"
import { sendMessageWithDeadRecipientRoute } from "./message-dead-route.js"
import { resolveMessagingDefaults, type ResolvedMessagingDefaults } from "./messaging-defaults.js"
import { buildMessagingPermissionContext } from "./messaging-context.js"
import { deriveEffectiveGrants, resolveOperatorDelegates } from "./effective-grants.js"
import { delegationReport, type DelegationGateMode, DEFAULT_DELEGATION_GATE_MODE } from "./delegation-gate.js"
import { profileReport, type ProfileGateMode, DEFAULT_PROFILE_GATE_MODE } from "./profile-gate.js"
import {
  stdioMountReport,
  type StdioMountGateMode,
  DEFAULT_STDIO_MOUNT_GATE_MODE,
} from "./stdio-mount-gate.js"
import type { AllowlistEntry } from "./command-allowlist.js"
import { spawnAdmissionReport } from "./action-hooks/spawn-admission-counters.js"
import {
  ANONYMOUS_SEND_RULE,
  isDesktopConversationRow,
  REPLY_RULE,
  decide,
  type PermissionContext,
  type Principal,
} from "./permissions.js"
import { createWorkspaceOfCwd, warnPeerUnverified } from "./workspace-binding.js"
import type { WorkspaceBrains } from "./workspace-brains.js"
import type { TunnelRegistry } from "./tunnel-registry.js"
import { setupTunnelProvider, tunnelLogin, tunnelLoginState } from "./tunnel-adapters.js"
import { mintSentinelId, type SentinelStore } from "@agentproto/sentinel"
import {
  deliveryPreferenceFor,
  singleMatch,
  type SentinelHandle,
  type SentinelSpec,
  type SentinelTarget,
  type SentinelProviderHandle,
  type SentinelUntil,
} from "@agentproto/sentinel"
import { GITHUB_DEFAULT_PR_TYPES } from "@agentproto/sentinel"
import { autoSelectProviderSlug } from "@agentproto/sentinel"
import {
  explainSentinelRoute,
  listSentinelRoutes,
  SENTINEL_ROUTE_SITES,
  shadowSentinelRoute,
  type SentinelPublicUrl,
  type SentinelRouteSite,
  type SentinelRoutingDeps,
} from "@agentproto/sentinel"
import { parsePrUrl } from "./review-pr.js"
import { decodeWhsecSecret, encodeWhsecSecret } from "./webhook-egress/signing.js"
import { handleSentinelInbound, type SentinelInboundDeps } from "@agentproto/sentinel"
import {
  createSentinelWatch,
  cancelSentinelWatch,
  sentinelView,
  sentinelViewWithDelivery,
  type SentinelWatchInput,
} from "@agentproto/sentinel"
import {
  followView,
  removeSessionFollow,
  upsertSessionFollow,
  type SessionFollowDeps,
} from "./session-follow-tools.js"

/** Deps for the `/sentinels/*` HTTP routes — the same shape
 *  `registerSentinelTools` closes over, minus `defaultSessionId` (an HTTP
 *  caller has no implicit calling-session identity; `sessionId` is always
 *  required in the request body). */
export interface SentinelHttpDeps {
  store: SentinelStore
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  isSessionAlive: (sessionId: string) => boolean
  activeIntervalMs?: number
  /** Persisted remote-cancel store (the runtime's `cancelTombstones`). */
  tombstones?: CancelTombstoneStore
  /** Per-sentinel webhook delivery health for `GET /sentinels`. */
  deliveryStatus?: (sentinelId: string) => SentinelDeliveryStatus | undefined
  /** Enables `POST /inbound/sentinel-<hookKey>` (push providers). Without it
   *  that path falls through to the ordinary inbound-endpoint lookup. */
  runtime?: SentinelInboundDeps["runtime"]
  /** Shadow signal routing: stamps `POST /sentinels` decisions and backs
   *  `GET /sentinels/routes[/explain]`. Never changes the provider used. */
  routing?: SentinelRoutingDeps
  /** Public-URL source, for replaying the legacy choice in `explain`. */
  publicUrl?: () => SentinelPublicUrl | undefined
}
import type { CancelTombstoneStore } from "@agentproto/sentinel"
import type { SentinelDeliveryStatus } from "@agentproto/sentinel"
import type { LlmEndpointRegistry } from "./llm-endpoint-registry.js"
import type { RemoteController, EnableInput } from "./remote-controller.js"
import type { PairingRegistry } from "./pairing-registry.js"
import type { HostRegistry, ForwardHttpResponse } from "./host-registry.js"
import type { JoinTokenRegistry } from "./join-token-registry.js"
import { createDeviceRegistry, promptDeviceSession, type DevicePromptSessionsLike } from "./device-registry.js"
import { getDeviceAccessStore, extractDeviceToken } from "./device-access.js"
import {
  deviceMaySessionRead,
  deviceRoute,
  deviceToolCallAuth,
  handleDeviceRoute,
} from "./device-access-http.js"
import { createReconnectLogGate } from "./reconnect-log-gate.js"
import type { WorkflowRunner, WorkflowStage } from "./workflow-runner.js"
import type { AppRegistry } from "./app-registry.js"
import { performAppToolCall, performBuiltinPanelToolCall, type AppToolCallDeps } from "./app-tools.js"
import {
  appLinkApprovalRequest,
  appLinkSessionReadAuth,
  appLinkToolCallAuth,
  appLinkTunnelBypass,
  SESSION_READ_RE,
  isSameOriginRequest,
  logAppLinkAccess,
  presentsAppLinkSession,
} from "./app-link-gate.js"
import { authorizeAppLink } from "./app-link-auth.js"
import type { TelegramBotCredsStore } from "./telegram-bot-creds.js"
import { handleA2aTaskRequest, type A2aTaskHttpConfig } from "./a2a-task-http.js"
import { injectStandaloneAppBridge } from "./app-ui-apps.js"
import { resolveAppUiBuildState } from "./app-ui-build.js"
import {
  appBasePath,
  appleIconIndex,
  buildAppManifest,
  injectIntoHead,
  installHeadTags,
  readInstallIcon,
  servedInstallIcons,
} from "./app-ui-install.js"
import { appUiBridgeTarget, parseAppUiPagePath } from "./app-ui-page-path.js"
import { renderAppUiBuildingHtml, renderAppUiErrorHtml } from "./app-ui-placeholder.js"
import {
  IMMUTABLE_CACHE_CONTROL,
  appUiContentType,
  createEncodedRepresentation,
  createRepresentationCache,
  ifNoneMatchHits,
  isCompressibleContentType,
  isValidAppUiAssetName,
  negotiateContentEncoding,
  sendRepresentation,
  strongEtag,
  type EncodedRepresentation,
} from "./app-ui-delivery.js"
import { resolveBuiltinPanelUi, STORE_PANEL_APP_ID } from "./builtin-apps.js"
import { resolveRequestHttpBaseUrl } from "./public-origins.js"
import { handleA2aCardRoute, matchA2aCardRoute } from "./a2a-card-http.js"
import {
  assertExternalPathRealInside,
  isExternalRootGranted,
  realpathExternalRoot,
  resolveExternalPath,
} from "./app-external.js"
import { mimeTypeFor } from "./outbound-adapters.js"
import {
  loadWorkspacesConfig,
  saveWorkspacesConfig,
  addWorkspace,
  removeWorkspace,
  setActiveWorkspace,
  findWorkspace,
  findWorkspaceByPath,
  getActiveWorkspace,
} from "./workspaces-config.js"
import { configGet, configSet, type ConfigToolsDeps } from "./config-tools.js"
import type { ConfigKeySection } from "./config-schema.js"
import { discoverMcps } from "./mcp-discovery.js"
import type { McpProxyRegistry } from "./mcp-proxy.js"
import { computeCapabilitiesInventory } from "./capabilities-inventory.js"
import type { InboundMessage, InboundRouteMode } from "./inbound-router.js"
import { normalizeInbound, verifyInboundSignature, type InboundProvider } from "./inbound-adapters.js"
import type { InboundEndpoint, InboundEndpointStore } from "./inbound-endpoints.js"
import { INGRESS_PROBE_PATH, type ProbeResponder } from "./ingress-guard.js"
import { deliveryIdFromHeaders, originForStatus, type InboundJournal } from "./inbound-journal.js"
import {
  setLiveBrowserInstance,
  getLiveBrowserInstance,
  forgetLiveBrowserInstance,
  type BrowserAdapterResolver,
  type BrowserAdapterLister,
} from "./browser-tools.js"
import type {
  OrchestratorScope,
  OrchestratorMcpServerFactory,
} from "./orchestrator-gateway.js"
import type { HarnessCapabilities, HookCapabilityView } from "@agentproto/provider-kit"
import {
  loadImportedMcps,
  saveImportedMcps,
  withImportsLock,
  addImportWithSecrets,
  parseCallTimeoutInput,
  MIN_CALL_TIMEOUT_MS,
  MAX_CALL_TIMEOUT_MS,
  removeImport,
  sessionsUsingMcpImport,
} from "./mcp-imports.js"
import { getMcpCredentialDeps } from "./mcp-credential-deps.js"
import { exportAgentSession } from "./transcript-export.js"
import { parseWindow, rollupUsage } from "./usage-rollup.js"
import { buildSessionReportFromRegistry } from "./session-report-service.js"
import { projectSessionUsage } from "./usage.js"
import { rollupSessionSubtree } from "./usage-subtree.js"
import { buildSessionCapabilities } from "./session-capabilities.js"
import type { McpObservationStore } from "./mcp-session-observer.js"
import {
  collectSessionSnapshots,
  enrichRollupWithAccountCredits,
  enrichRollupWithProviderQuota,
} from "./usage-rollup-service.js"
import { readConversation } from "./conversation-read.js"
import { mimeTypeForExtension, sessionAttachmentsDir, sessionEventsPath } from "./transcript-writer.js"
import { listSessionArtifacts, resolveArtifactPath, resolveSiteFile } from "./session-artifacts.js"
import { createReadStream, existsSync } from "node:fs"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib"
import { openEventRecords } from "./events-jsonl-reader.js"

const gzipAsync = promisify(gzip)
const brotliCompressAsync = promisify(brotliCompress)
import { createTranscriptToUiMapper } from "./chat-stream.js"
import {
  monitorSessionWait,
  monitorPolicyWait,
  type SessionWaitEvent,
} from "./orchestration-tools.js"
import type {
  SessionEventBus,
  SessionEventType,
} from "./session-event-bus.js"
import type { EventRing } from "./event-ring.js"
import type { ActivityProjector } from "./activities.js"
import {
  activityCounts,
  parseActivityKind,
  parseActivitySource,
  parseActivityState,
  type ActivityListFilter,
} from "./activity-projection.js"
import { policyWatchesSession } from "./supervisor.js"
import type { CompletionPolicySupervisor, AttachPolicyInput, GateSpec } from "./supervisor.js"
import { parseTaskStatus } from "./task-ledger.js"
import type {
  TaskArtifactLink,
  TaskCaller,
  TaskCreateInput,
  TaskLedger,
  TaskUpdateInput,
  TaskWriteResult,
} from "./task-ledger.js"
import { handleApprovals } from "./approvals/http.js"
import type {
  DeclaredAdapterOption,
  DefaultsAdapterAuthConfig,
  AdapterAuthDescriptor,
  ResolvedAuthSpec,
  SpawnDefaultsConfig,
} from "./spawn-defaults.js"
import type { ContextProfile, Posture } from "./session-config.js"
import type { ResolvedSessionSkill } from "./skill-imports.js"
import {
  HANDOFF_DRY_RUN_NOTE,
  buildContextCheckpoint,
  persistCheckpoint,
  renderCheckpointPrompt,
} from "./context-checkpoint.js"
import { buildOccurrenceKey } from "./action-hooks/occurrence-key.js"
import { computeContextPct, layerContextSettings, withContextPolicy } from "./context-continuity.js"
import { ContinueFreshSpawnError, continueAgentSessionFresh, validateHandoffSpawnEligibility } from "./session-continue-fresh.js"
import { SessionMigrateError, migrateSandboxSession, summarizeMigration } from "./session-migrate.js"
import { resolveTerminalAccess } from "./terminal-access.js"
import { spawnAgentSession, resolveAccessProfileAuth, cleanAgentLines, type BuildOrchestratorMcp, type SpawnAgentSessionInput, type SandboxSpecInput, type SpawnAgentSessionDeps } from "./session-spawn.js"
import { deliverParentRelayMessage, resolveParentRelayGrant, PARENT_RELAY_PATH, PARENT_RELAY_TOKEN_HEADER } from "./parent-relay.js"
import { CREDENTIAL_RELAY_PATH, grantRelayedCredential, parseCredentialRelayRequest } from "./credential-relay.js"
import { CLOUD_ADAPTER_PLACEHOLDER } from "@agentproto/cloud-agent"
import { stripAnsi } from "./agent-tools.js"
import {
  restartAgentSession,
  RestartOverrideError,
  sessionRestartErrorBody,
  sessionRestartErrorStatus,
  type RestartOverrides,
} from "./session-restart-core.js"
import { parsePostureInput } from "./canonical-posture.js"
import { clerkHooksInputSchema } from "@agentproto/clerk"
import { mcpServerMountsOverrideSchema } from "./agent-start-schema.js"
import { ROLE_ALIAS_DEPRECATION } from "./agent-ref.js"
import { ADAPTER_FIELD_DEPRECATION, adapterDeprecation } from "./harness-alias.js"
import {
  deleteUserPreset,
  deriveRecentSpawnConfigs,
  getUserPreset,
  listUserPresets,
  saveUserPreset,
  type UserPreset,
} from "./user-presets.js"
import {
  loadBundles,
  createBundle,
  updateBundle,
  deleteBundle,
  danglingImports,
  effectiveBundles,
  BundleValidationError,
  type Bundle,
} from "./bundles.js"
import { matchesAnyToolPattern } from "./tool-name-pattern.js"
import type { WorktreeField, WorktreeProvisioner } from "./worktree-isolation.js"
import { tryParseJson } from "./json-tolerant.js"
import { parseTurnRetryPolicy } from "./turn-retry-policy.js"
import { MAX_PLACEMENT_RUNGS, placementInputSchema } from "./placement-ladder.js"
import { modelPolicyInputSchema, normalizeModelPolicy } from "./model-policy.js"
import type { ModelCooldownEntry } from "./model-cooldowns.js"
import { sandboxSpecWithReuseSchema } from "./sandbox-spec-schema.js"
import {
  attachFieldSchema,
  commandSandboxSchema,
  contextContinuityInputSchema,
} from "./spawn-field-schemas.js"
import { makeSandboxCredsStore, makeSandboxResolver } from "./sandbox-adapters.js"
import { readSandboxLedger, recordSandboxLiveness } from "./sandbox-ledger.js"
import { probeEgressSlots, readEgressHealth, sandboxEgressProbeInputSchema } from "./egress-health-report.js"
import {
  execSandboxCommand,
  sandboxExecChoicesFromInput,
  sandboxExecInputSchema,
} from "./sandbox-exec.js"
import { parseJsonRecordText, DEFAULT_APP_SERVE_PORT, type SandboxAppServeSpec } from "./sandbox-app-serve.js"
import { listPresets } from "./preset-tools.js"
import {
  resolveWorktreeQueryRoot,
  sessionWorktreeScope,
  type WorktreeStatusLister,
} from "./worktree-status.js"
import { livingSessionCwds, parseExpectedPlan, type WorktreeGcRunner } from "./worktree-gc.js"
import {
  withBranchGcApplySummary,
  type BranchGcKind,
  type BranchGcOperatorApprover,
  type BranchGcRunner,
  type BranchGcVerdictRecorder,
} from "./branch-gc.js"
import type {
  CatalogModelsQuery,
  CatalogModelsResponse,
} from "./catalog-models.js"
import { defaultProfileProvisionDeps } from "./auth-profile-tools.js"
import { readRegisteredSlugs, DEFAULT_BUCKET } from "./workspace-buckets.js"
import { writeSseHead } from "./sse-headers.js"
import { parseStopOutcome } from "./session-outcome.js"
import { SESSION_TOKEN_HEADER, verifySessionToken } from "./session-credentials.js"
import {
  SESSION_TOKEN_ADAPTERS,
  type SessionTokenMode,
} from "./identity-defaults.js"
import {
  addIdentityTotals,
  emptyIdentityCounters,
  emptyIdentityTotals,
  loadIdentityObservations,
  saveIdentityObservations,
  IDENTITY_BOOTS_MAX,
  type ClaimOnlyClass,
  type IdentityBoot,
  type IdentityCounters,
  type IdentityKind,
  type IdentityTotals,
} from "./identity-observations.js"
import {
  claimClassOf,
  spawnProofReport,
  type RequireProofAction,
} from "./proof-gate.js"
import {
  createAuthProfile,
  deleteAuthProfile,
  listAuthProfiles,
  updateAuthProfile,
  AuthProfileValidationError,
  type CostBudget,
} from "@agentproto/auth"
import { publicSessionDescriptor } from "./session-descriptor-public.js"

/** HTTP-safe descriptor projection: the shared public projection (no resume
 * env, no AGENT.md system prompt, mount secrets redacted). */
const sessionDescriptorForHttp = publicSessionDescriptor

/** `?fields=a,b,c` allowlist for the sessions routes — the HTTP twin of the
 *  `session_list` MCP tool's `fields`. Unknown names are ignored; `id` is
 *  always kept so a caller can never lose the row's identity. No `fields`
 *  ⇒ the untouched public descriptor. */
function parseSessionFields(params: URLSearchParams): ReadonlySet<string> | undefined {
  const raw = params.get("fields")
  if (raw === null) return undefined
  const names = raw
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0)
  return new Set(["id", ...names])
}

/** Heavy LIVE-only fields omitted from the default `GET /sessions` list
 *  body. They are not routing/identity data — a list consumer that really
 *  needs one asks for it with `?fields=`, or reads the per-session
 *  descriptor. Keeping them out of the list is what stops the registry
 *  listing from re-serializing every session's whole slash-command table. */
const SESSION_LIST_OMIT_FIELDS = new Set<string>(["availableCommands"])

function projectSessionForHttp(
  session: SessionDescriptor,
  fields: ReadonlySet<string> | undefined,
  omit: ReadonlySet<string> = SESSION_LIST_OMIT_FIELDS,
): Record<string, unknown> {
  const pub = sessionDescriptorForHttp(session) as unknown as Record<string, unknown>
  if (!fields) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(pub)) {
      if (!omit.has(key)) out[key] = value
    }
    return out
  }
  const out: Record<string, unknown> = {}
  for (const key of fields) {
    if (key in pub && pub[key] !== undefined) out[key] = pub[key]
  }
  return out
}

/**
 * Default Origin allowlist used when `RuntimeHttpServerOptions.allowedOrigins`
 * is undefined. Localhost on any port covers the user's own dev environments
 * (Acme web dev server, playground demos, embedded panels). Production
 * origins (https://example.com, …) are NOT included by default — those are
 * opt-in via `agentproto serve --allow-origin <url>`.
 */
const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  "http://localhost:*",
  "http://127.0.0.1:*",
  "https://localhost:*",
]

/**
 * Default `frame-ancestors` CSP sources allowed to EMBED (not call —
 * that's `allowedOrigins`, a different axis) `GET /apps/:appId/ui`'s
 * response when `RuntimeHttpServerOptions.frameAncestors` doesn't list
 * them explicitly. `vscode-webview:` and `vscode-file:` are URI *schemes*,
 * not origins: `vscode-webview:` matches any `vscode-webview://<random-uuid>`
 * a VS Code webview mints, one per webview instance and never reused, and
 * `vscode-file:` is the scheme VS Code desktop's workbench document itself
 * loads from. A hostile web page cannot mint or spoof either scheme — only
 * the VS Code (Electron) host process can register them — so allowing them
 * wholesale is exactly as narrow as allowlisting either scheme by itself,
 * unlike `*` (any embedder at all, including a hostile top-level page that
 * would then be able to drive the page's injected `POST /apps/:appId/tool-call`
 * bridge — see `handleAppUiPage`) or a wildcard domain (still forgeable by
 * registering a matching subdomain).
 *
 * `vscode-file:` earns its own slot for a reason `vscode-webview:` alone
 * doesn't cover: CSP's `frame-ancestors` is checked against EVERY ancestor
 * up to the top of the frame tree, not just the immediate parent. In VS
 * Code desktop, an app-panel iframe's ancestor chain is workbench
 * (`vscode-file://vscode-app/...`) > webview host (`vscode-webview://<uuid>`)
 * > inner webview frame (`vscode-webview://<uuid>`) > this iframe — so the
 * top-level workbench document has to clear the allowlist too, and it's
 * `vscode-file:`, not `vscode-webview:`. Without it, every embed in VS Code
 * desktop's HTTP-iframe app panel (`appIframePanel.ts`) is blocked outright.
 * VS Code for the Web / remote (github.dev, vscode.dev, a remote-SSH/Codespaces
 * window) instead loads the workbench from `https://*.vscode-cdn.net` or the
 * remote's own https origin — an ordinary web origin, not an unforgeable
 * scheme — so it isn't and shouldn't be covered by this default; a web/remote
 * embed would need an explicit, narrower origin via `RuntimeHttpServerOptions
 * .frameAncestors` instead of widening this list.
 * Extra sources are additive via `RuntimeHttpServerOptions.frameAncestors`.
 */
const DEFAULT_FRAME_ANCESTORS: readonly string[] = ["vscode-webview:", "vscode-file:"]

/**
 * Request headers whose mere presence proves a proxy/tunnel forwarded the
 * request — so a loopback socket carrying any of them did NOT originate on
 * this machine and must not get the loopback auth bypass (`isLoopback`).
 * Cloudflared sets X-Forwarded-For; other proxies set X-Real-IP / Forwarded /
 * CF-* even when they strip XFF, so the bypass keys on the whole family.
 */
/** Keep-alive comment interval on the `/events` bus SSE (as the other SSE
 *  routes: well under every relay's idle cut, e.g. the tunnel's 120s). */
const EVENTS_KEEPALIVE_MS = 25_000

const PROXY_FORWARDING_HEADERS: readonly string[] = [
  "x-forwarded-for",
  "forwarded",
  "x-real-ip",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "cf-connecting-ip",
  "cf-ray",
  "via",
]

/**
 * Set by the tunnel server (never a caller) on every `http_request` it
 * forwards from a HOST-scoped pairing (DEVICES-PLAN item 1) —
 * `buildDaemonTunnelServerOptions`'s `pairingScope` in
 * `packages/cli/src/util/tunnel-serve.ts`. `httpInjectHeaders` overrides any
 * same-named header the ORIGINAL caller's frame carried, so this can never be
 * spoofed by whoever dials in over a pairing — only the daemon's own
 * server-side scope decision at serve time ever sets it.
 *
 * Deliberately NOT paired with an `isLoopback` bypass the way most other
 * routes are: every `http_request` a tunnel forwards to THIS server lands as
 * a loopback socket (the daemon dialing its own gateway via `fetch`), so
 * `isLoopback` is true for ALL forwarded traffic — host-scoped or not — and
 * cannot distinguish them. `handleDeviceInference` checks this header alone.
 */
export const HOST_SCOPE_HEADER = "x-agentproto-host-scope"

/**
 * Pluggable adapter resolver — keeps the runtime package free of any
 * @agentproto/cli dep. The host (cli `serve`, playground, embedding
 * apps) builds the resolver and hands it in. Returning null means
 * "adapter not found" → 404.
 */
export type AgentAdapterResolver = (slug: string) => Promise<{
  /** Build a fresh AgentSessionLike for the given cwd. The driver
   *  spawns the adapter binary, opens the protocol, and the
   *  registry holds the result.
   *
   *  When `resumeSessionId` is set, the driver reattaches to that
   *  pre-existing adapter session (claude-code's conversation id,
   *  hermes' chat handle, …) rather than starting blank. Same
   *  mechanism as `agentproto run --resume <id>` — exposed over
   *  HTTP so `agentproto sessions restart` works on agent-cli
   *  sessions, not just PTY ones. */
  startSession(opts: {
    cwd: string
    resumeSessionId?: string
    /** Persistent isolated-config location for the adapter (claude-code's
     *  `CLAUDE_CONFIG_DIR`) — forwarded to the driver's
     *  `start({ configDir })`. The daemon keys it per session lineage
     *  (`SessionDescriptor.adapterConfigDir`) so the provider's own
     *  conversation store survives adapter respawns and `resumeSessionId`
     *  can restore full context instead of falling back to a digest.
     *  Adapters that don't isolate a config dir ignore it. */
    configDir?: string
    /**
     * Manifest-declared mode id forwarded from `agent_start` (AIP-45
     * `AgentCliHandle.modes` — e.g. claude-code's `plan` /
     * `accept-edits` / `bypass-permissions`, codex's `read-only`,
     * mastracode/opencode's `plan`). Applied at spawn time via
     * `composeSpawn`'s mode patch (`bin_args_append` / `env`) — BEFORE
     * the child process is exec'd, unlike `model`/`effort` below.
     * Adapters with no declared `modes` (e.g. hermes) ignore it; an
     * unknown id for an adapter that DOES declare modes throws
     * `RuntimeConfigError` (composeSpawn validates against the
     * manifest, so a typo fails the spawn rather than silently no-op).
     */
    mode?: string
    /**
     * Manifest-declared option id → value map forwarded from
     * `agent_start` (AIP-45 `AgentCliHandle.options` — e.g. hermes'
     * `skills`). Applied at spawn time via `composeSpawn`'s option
     * patches (`bin_args_prepend` / `bin_args_template` /
     * `bin_args_append_when_true` / `env`), validated against each
     * option's declared `type`/`enum`/`min`/`max`. An id the adapter
     * doesn't declare throws `RuntimeConfigError` (composeSpawn
     * validates against the manifest, same as an unknown `mode`).
     */
    options?: Record<string, boolean | number | string>
    /** Model identifier forwarded from `agent_start`. For ACP
     *  adapters this is applied via session/set_config_option after
     *  newSession (the ACP wrapper does not forward CLI args to claude).
     *  Adapters that don't support model selection ignore it. */
    model?: string
    /** Effort level forwarded from `agent_start`. Effort is
     *  model-dependent — same label ≠ same budget across models; defaults
     *  differ by model. Omit to keep the model's own default. Applied
     *  via session/set_config_option on ACP adapters; others ignore it. */
    effort?: string
    /** Decomposed permission posture. The host maps canonical string values
     * to the adapter's native spawn mechanism; raw harness ids may instead be
     * applied through the live ACP mode surface after connect. */
    posture?: Posture
    /** Decomposed context profile. A matching manifest `kind:"context"` mode
     * is projected independently of the legacy `mode` field. */
    contextProfile?: ContextProfile
    /** MCP servers to mount into the spawned agent's session at spawn
     *  time. Forwarded verbatim to the driver's `start({ mcpServers })`
     *  → the ACP arm's `session/new.mcpServers`, giving the child agent
     *  a host-chosen scoped toolset (e.g. the daemon's own orchestration
     *  gateway). Adapters that don't model MCP mounting ignore it. */
    mcpServers?: AcpMcpServer[]
    /** Called on any adapter-process activity (ACP JSON-RPC traffic in
     *  either direction) — forwarded to the driver's
     *  `runtime.start({ onActivity })`. The caller (agent_start's MCP
     *  handler, POST /sessions/agent) wires this to pulse
     *  `SessionDescriptor.lastActivityAt` via `registry.pulseActivity(id)`. */
    onActivity?: () => void
    /** Start the session in permission-hold mode — forwarded to the driver's
     *  `runtime.start({ permissionHold })` so each ACP permission request is
     *  surfaced + parked in the daemon's inbox instead of auto-answered.
     *  Adapters/arms with no permission surface ignore it. Default false. */
    permissionHold?: boolean
    /** FULLY-RESOLVED billing-auth spec forwarded from `agent_start` to the
     *  driver's `runtime.start({ auth })`, computed by the runtime's
     *  `resolveAuthSpec` (provider, ordered mode, setEnv/scrub, credential
     *  source all pre-decided). The driver applies it mechanically. Absent
     *  when the resolver produced no spec (ambient). */
    auth?: ResolvedAuthSpec
    /** OS-level confinement for the adapter's OWN spawned process
     *  (`@agentproto/command-sandbox` — macOS Seatbelt / Linux bubblewrap),
     *  forwarded from `agent_start`'s `commandSandbox` field to the driver's
     *  `runtime.start({ commandSandbox })`. NOT the AIP-36 `sandbox` field
     *  (a remote-box session provider) — this wraps THIS host's spawn argv.
     *  Undefined ⇒ falls back to the workspace's `.agentproto/
     *  command-sandbox.json` `adapterSpawn` key (see `@agentproto/
     *  command-sandbox`'s `loadAdapterSpawnSandboxConfig`), or stays
     *  unconfined if that's unset too. */
    commandSandbox?: SandboxMode
    /** Extra env for the spawned adapter process — forwarded verbatim to the
     *  driver's `runtime.start({ env })`, which the AIP-45 driver already
     *  applies LAST (after manifest/mode/option env and billing-auth), so
     *  these keys always win. `spawnAgentSession` (session-spawn.ts) uses
     *  this to inject the daemon's own session-identity vars
     *  (`SESSION_ID_ENV`/`WORKSPACE_SLUG_ENV`, see sessions.ts) — there is
     *  no caller-facing `env` passthrough on `agent_start` today, so this is
     *  daemon-authored only, not a general escape hatch. */
    env?: Record<string, string>
    /** Absolute paths OUTSIDE the session cwd the adapter's workspace
     *  toolset may READ (never write). Daemon-authored only — used for the
     *  exact AGENTS.md file an inherited (pointer-mode) prompt names, so a
     *  cwd below the repo root can actually read the contract file its
     *  prompt points at instead of erroring
     *  (`path … escapes the workspace`). NOT a general escape hatch: the
     *  driver forwards these to its confinement layer as extra READ paths
     *  and (for the mastra-agent adapter) to `makeWorkspaceTools` as a
     *  read-only grant; writes and sibling reads stay denied. Adapters
     *  that can't model the grant ignore it. */
    additionalReadPaths?: string[]
    /** App-boundary filesystem zones (app source read-only, run workspace +
     *  data dir writable, `hidden` denied) for the adapter's OWN process
     *  tree — forwarded to the driver's `runtime.start({ fsZones })`, which
     *  confines it through the OS sandbox (always engaged; refuses
     *  `commandSandbox: "off"`) and, on claude-code, registers the writable
     *  zones as `additionalDirectories`. Only passed to adapters whose
     *  resolver entry sets `supportsFsZones`. */
    fsZones?: { readOnly: string[]; writable: string[]; hidden?: string[]; unreadable?: string[] }
    /** Don't load the host repo's CLAUDE.md/AGENTS.md above the session cwd
     *  (claude-code: `claudeMdExcludes`). Only passed to adapters whose
     *  resolver entry sets `supportsHostContextIsolation`. */
    isolateHostContext?: boolean
    /** Command line of the projected Claude Code PreCompact hook
     *  (`defaults.nativeHooks`), forwarded to the driver's
     *  `start({ preCompactCommand })`. Set only for local claude-code spawns. */
    preCompactCommand?: string
    /** Claude Code `permissions.allow` rules from `defaults.permissionGrants`
     *  for this session's label, forwarded to the driver's
     *  `start({ permissionAllow })`. Set only for local claude-code spawns. */
    permissionAllow?: string[]
    /** Resolved imported skills to deliver into this session's isolated
     *  config dir — forwarded verbatim to the driver's
     *  `start({ sessionSkills })` (see `AgentCliStartOptions.sessionSkills`).
     *  Populated by `session-spawn.ts` from the skill-imports registry and
     *  replayed on restart/lazy-resume so a revived session keeps its skills.
     *  Adapters that declare no `metadata.sessionSkills` ignore it. */
    sessionSkills?: ResolvedSessionSkill[]
    /** Extra system-prompt text for this session — forwarded verbatim to the
     *  driver's `start({ appendSystemPrompt })` (see
     *  `AgentCliStartOptions.appendSystemPrompt`), which applies it per the
     *  adapter manifest's declared `systemPrompt.via` channel (`acp-meta`
     *  `_meta.systemPrompt.append` on new+load, `inline-config` the
     *  inline-config env, `argv` the CLI flag, `env-file` the env var naming
     *  the written text file). ONLY meaningful when this
     *  adapter's resolver entry sets `supportsSystemPrompt` — the runtime
     *  (`session-spawn.ts`) falls back to a first-prompt prefix + harness
     *  warning when that flag is absent/false, so the text is never
     *  silently dropped. */
    appendSystemPrompt?: string
    /** AIP-72 native-dir inject: the session's in-force items plus their
     *  system-prompt digest as the driver's fallback, forwarded verbatim to
     *  `start({ memoryProjection })` (see
     *  `AgentCliStartOptions.memoryProjection`). Set only for an adapter
     *  whose `memoryInject` is `native-dir`. */
    memoryProjection?: {
      items: readonly import("@agentproto/memory").MemoryDocument[]
      digest?: string
    }
  }): Promise<AgentSessionLike>
  /** True when `startSession` honours `fsZones` (native tools confined by the
   *  OS sandbox). Omitted/false ⇒ an app-boundary spawn on this adapter gets
   *  an explicit `session:harness-warning` (or is refused when the app
   *  declares `boundaries.enforce: "required"`). */
  supportsFsZones?: boolean
  /** True when `startSession` honours `isolateHostContext`. */
  supportsHostContextIsolation?: boolean
  /** True when this adapter declares a real system-prompt channel for
   *  `startSession({ appendSystemPrompt })` — i.e. its AIP-45 manifest has
   *  `systemPrompt` (`acp-meta` / `inline-config` / `argv` / `env-file`),
   *  and (for a conditional channel like hermes') the conditions for it
   *  hold on this host. Absent/false ⇒ `session-spawn.ts` falls back to
   *  prefixing the text onto the first prompt and raising an `agent_start`
   *  harness warning (never-silent, matching `allowTools`); when true the
   *  text rides the channel instead and NO warning is raised. */
  supportsSystemPrompt?: boolean
  /** Character budget of this adapter's declared system-prompt channel (the
   *  manifest `systemPrompt.maxChars`, e.g. hermes' plugin 7500). Set ⇒ a
   *  longer text does NOT ride the channel: `session-spawn.ts` falls back to
   *  the first-prompt prefix + a warning naming the limit, and
   *  `agent-projection.ts` projects the text as `instructions` instead of
   *  `systemPrompt`. */
  systemPromptMaxChars?: number
  /** Why `supportsSystemPrompt` is false even though the manifest declares a
   *  channel (hermes: the agentproto hermes plugin is not installed/enabled
   *  on this host). Appended to the spawn fallback warning so the fix is
   *  named, not guessed. Evaluated per resolve, never cached at boot. */
  systemPromptUnavailable?: string
  /** True when this adapter takes part in per-session imported-skill delivery
   *  — i.e. its manifest declares `metadata.sessionSkills` telling the driver
   *  where to materialize `start({ sessionSkills })`. Adapters without it
   *  (hermes, whose `skills` is an opaque comma-joined option) are skipped
   *  entirely by `session-spawn.ts`: their option ids are forwarded
   *  untouched and no "unknown skill id" warning is raised. */
  deliversSessionSkills?: boolean
  /** The id of the manifest option that takes an AIP-42 AGENT.md PATH and
   *  makes this adapter honour the whole manifest itself — declared by the
   *  adapter as `metadata.agentManifestOption` (mastra-agent: `"agent"`).
   *  Absent ⇒ `app_run` / workflow agent refs project the manifest onto
   *  ordinary spawn fields instead (`agent-projection.ts`). An option merely
   *  NAMED `agent` (antigravity's `agy` agent name) is not this. */
  agentManifestOption?: string
  /** Manifest-declared AIP-72 `capabilities.memory.inject` (AIP-45). Read
   *  by the spawn digest (`memory-digest.ts`): `native-dir` gets the native
   *  projection (`startSession({ memoryProjection })`, the driver falls back
   *  to the system prompt); `system-prompt` gets the digest through the
   *  system-prompt channel when there is one; absent and `none` get no
   *  digest (AIP-72 section 9, step 3). */
  memoryInject?: "native-dir" | "system-prompt" | "none"
  /** Manifest-declared AIP-72 `capabilities.memory.capture`. `native-dir-diff`
   *  makes the daemon diff the session's projected native memory dir at
   *  turn end and exit and write what changed as proposals
   *  (`memory-capture.ts`). */
  memoryCapture?: "native-dir-diff" | "none"
  /** Display label for the descriptor's `command` field. */
  commandPreview?: string
  /** Best-effort per-session usage reader (adapter-specific, e.g. hermes
   *  state.db, the claude-code transcript JSONL). `ctx` carries the spawn's
   *  cwd + isolated config dir for readers that locate their store by them. */
  readUsage?: (
    adapterSessionId: string,
    ctx?: import("./usage.js").UsageReadContext,
  ) => Promise<import("./usage.js").UsageReadResult | null>
  /** AIP-45 `options[]` this adapter's manifest declares (id + type only —
   *  no spawn internals). Lets `session-spawn.ts` fold a config-level
   *  `defaults.skills` list into `options.skills` using the shape the
   *  manifest actually declared (e.g. hermes' comma-joined string),
   *  instead of guessing. Omitted/empty ⇒ the skills normalization is a
   *  documented no-op for that adapter (e.g. claude-code, which
   *  auto-discovers skills and declares no such option). */
  declaredOptions?: readonly DeclaredAdapterOption[]
  /** Billing-auth descriptor projected from the adapter manifest
   *  (`provider` / `authEnforce` / `authSubscription`) — the sole input the
   *  runtime's `resolveAuthSpec` reads about the adapter's auth capability
   *  (keeping the catalog coupling in the runtime, the driver mechanical).
   *  Omitted ⇒ ambient (no credential injection). */
  authDescriptor?: AdapterAuthDescriptor
  /** Manifest-declared `AgentCliDefinition.routeSelection` (AIP-45 launch-menu
   *  drill-down, WP1) — `"derived-from-model"` when the adapter's billing
   *  ROUTE falls out of the requested model id's own vendor prefix (hermes,
   *  pi, opencode, …), `"free"`/omitted otherwise (the route is an
   *  independent choice, e.g. claude-code/claude-sdk gateway modes). Read by
   *  `session-spawn.ts` to decide whether an unusable resolved `base_url` can
   *  be silently skipped (the adapter derives its own gateway) or must fail
   *  loud (it can neither accept `base_url` nor derive its route) — and to
   *  gate the wire-model vendor-prefix strip the same way `stripAnthropicNativeVendor`
   *  always has, generalized to any fixed-provider adapter. */
  routeSelection?: "free" | "derived-from-model"
  /** Adapter's default model id (`models.default`) — lets the resolver derive
   *  a provider for a by-model spawn that omitted `model`. */
  defaultModel?: string
  /** Manifest-declared `capabilities.resumable` (AIP-45) — whether THIS
   *  adapter can actually rehydrate a prior conversation from a captured
   *  session id, as opposed to merely having one recorded. Threaded onto
   *  {@link SessionDescriptor.resumable} at spawn/restart time so the resume
   *  path (`resume-strategies.ts`'s `describeResumePath`/`decideRestartStrategy`)
   *  can gate its "resumed via ACP" label on real capability instead of
   *  hardcoding a slug list. `false` ⇒ a captured `adapterSessionId` is a
   *  dead end (e.g. hermes, mastra-agent) — never pass it as
   *  `resumeSessionId`. Omitted/`true` ⇒ unchanged (assumed resumable),
   *  preserving today's behaviour for every adapter that doesn't set this. */
  resumable?: boolean
  /**
   * Manifest-declared `capabilities.nativeTerminalResume` (AIP-45) — whether
   * THIS adapter has a verified native CLI resume into a real terminal/TUI
   * (e.g. `claude --resume <id>` or `hermes --resume <id> --tui`). Governs
   * the `pty-native` restart strategy: only adapters with this flag set may
   * be restarted via their native resume argv as a PTY session. ACP
   * resumability (`resumable`) does NOT imply terminal compatibility.
   * Omitted/`false` ⇒ the adapter falls back to ACP-level or fresh-spawn
   * restart even when a native resume id is available.
   */
  nativeTerminalResume?: boolean
  /**
   * Manifest-declared `capabilities.hooks` (AIP-71): native hook
   * callbacks. Threaded onto {@link SessionDescriptor.nativeHooks} at spawn
   * and restart time so `session_capabilities` can echo them. Metadata only.
   * Omitted when the harness declares none. Not the AIP-68 clerk `hooks`
   * option (`agent_start.hooks.clerk`).
   */
  nativeHooks?: readonly HookCapabilityView[]
  /**
   * Manifest-declared `capabilities.nativeToolSearch` (AIP-45) — the
   * harness defers mounted MCP tools behind its own search tool, so the
   * daemon's self-mount defaults to EAGER for it rather than double-deferring
   * (see `resolveSpawnDeferredTools`). Omitted/`false` ⇒ role/daemon default.
   */
  nativeToolSearch?: boolean
  /**
   * Manifest-declared `capabilities.deferredToolDiscovery` (AIP-45) — the
   * harness can call an MCP tool omitted from its last `tools/list` after
   * discovering it through the daemon's `tool_search`. Absent/false ⇒ the
   * daemon defaults the self-mount to eager (see
   * `resolveSpawnDeferredTools`), because such a harness rejects the call
   * client-side before it reaches the gateway.
   */
  deferredToolDiscovery?: boolean
  /** Manifest-declared `deprecated`: a spawn still works but warns. */
  deprecated?: AgentCliHandle["deprecated"]
  /**
   * Manifest-declared `capabilities.selfCommands` — the allow-list of slash
   * commands a session may run on itself via `session_command_self`.
   */
  selfCommands?: readonly string[]
} | null>

/**
 * UI-safe projection of an AIP-45 `modes[]` entry as surfaced by
 * `adapter_list`. Mirrors `@agentproto/cli`'s `AdapterMode` without
 * importing it (the runtime deliberately carries no cli dep — see the
 * `AgentAdapterLister` note above). Spawn internals (`bin_args_*`, `env`)
 * are intentionally omitted; `status` is normalised to `"active"` by the
 * lister when the manifest omits it, so a declared mode is never
 * silently statusless.
 */
export interface AdapterListMode {
  id: string
  description?: string
  status: "active" | "noop" | "planned"
  status_note?: string
}

/** One row of `adapter_models`' paged projection — the per-model metadata a
 *  manifest's `models.allowed` entry carries (`provider`/`mode` are present
 *  only when the manifest states them). Mirrors `@agentproto/cli`'s
 *  `AdapterInfo.modelDetails[]` without importing it. */
export interface AdapterModelRow {
  id: string
  provider?: string
  mode?: string
}

/**
 * Compact adapter metadata for the discovery endpoints. Independent
 * of the resolver function above — hosts that can list installed
 * adapters wire this; hosts that can only resolve by-slug skip it
 * (the routes 501).
 */
export interface AdapterListEntry {
  slug: string
  name: string
  version: string
  description: string
  protocol: string
  streaming: boolean
  packageName: string
  /** Manifest-declared deprecation and its replacement harness. */
  deprecated?: AgentCliHandle["deprecated"]
  /** Declared operation modes with their honest support status, so a
   *  client can see e.g. hermes' `lean` mode is a measured no-op instead
   *  of being silently accepted. Empty when the adapter declares none. */
  modes: AdapterListMode[]
  /** Short human hint shown in pickers (setup/auth remediation, rebuild
   *  notice — the lister computes it from the adapter's status). Absent
   *  when the adapter has nothing special to say. */
  hint?: string
  /**
   * How this adapter's spawn ROUTE relates to the chosen model (AIP-45
   * launch-menu drill-down): `"free"` = the route is an independent choice;
   * `"derived-from-model"` = the endpoint falls out of the model id's vendor
   * prefix (a read-only badge, not a choice). Absent ⇒ `"free"` (back-compat).
   * A capability-derived spawn/config drill-down reads this so no UI surface
   * has to re-infer it from the model list and drift. Mirrors `@agentproto/
   * cli`'s `AdapterInfo.routeSelection` without importing it.
   */
  routeSelection?: "free" | "derived-from-model"
  /** Known-valid model identifiers for this adapter (`@agentproto/cli`'s
   *  `AdapterInfo.models`, forwarded verbatim). Undefined when the lister
   *  behind `AgentAdapterLister` doesn't populate it. Can run to hundreds
   *  of ids per adapter — `adapter_list`'s COMPACT projection only surfaces
   *  its COUNT; the array itself is `full: true` material. */
  models?: string[]
  /**
   * Same models as `models`, each carrying the `provider`/`mode` a
   * structured `models.allowed` entry states (`@agentproto/cli`'s
   * `AdapterInfo.modelDetails`, forwarded verbatim). Undefined when the
   * lister doesn't populate it — `adapter_models` serves these rows paged,
   * and `adapter_list`'s COMPACT projection only surfaces their COUNT. */
  modelDetails?: AdapterModelRow[]
  /**
   * Live readiness status as the daemon's merged listing reports it
   * (`"supported"` = known but not installed). Optional: older listers
   * (and tests) omit it — an absent status means the entry IS installed
   * (`adapter_list`'s compact `installed` flag defaults to true).
   */
  status?: "supported" | "available" | "ready" | "unresolvable"
}

export type AgentAdapterLister = () => Promise<AdapterListEntry[]>

/**
 * Loads harness capability-discovery records (`@agentproto/provider-kit`'s
 * `HarnessCapabilities`) for `harness_capabilities` — what each installed
 * adapter can actually DO on this host (creds present, reachable billing
 * providers, model-discovery mechanism, endpoint compat, model/posture
 * application). `adapter` optionally narrows to one slug; omitted → every
 * installed adapter. Mirrors `AgentAdapterLister`'s injection shape. Hosts
 * ship the cli's lister (built over `resolveAdapter`'s optional
 * `capabilitiesStrategy` + `discoverCapabilities`). Omitted ⇒ the tool
 * reports "not enabled" (same convention as `listAgentAdapters`).
 */
export type AdapterCapabilitiesLister = (opts?: {
  adapter?: string
}) => Promise<HarnessCapabilities[]>

/**
 * Outcome of an `adapter_install` / `POST /adapters/:slug/install` request.
 * Independent of the lister/resolver above — a host that can drive an
 * install path wires an `AgentAdapterInstaller`; a host that can't skips it
 * (the tool/route report "not enabled", same convention as the lister).
 *
 * `method` names WHICH install path ran so a client can explain it:
 *   - `"npm-global"`      — `npm i -g <packageName>` for an acp-catalog CLI
 *   - `"agentproto-install"` — drove `agentproto install <slug>` (the
 *                            manifest `install[]` pipeline for a first-party
 *                            adapter)
 *   - `"already-installed"` — nothing to do; the slug was already `ready`
 *   - `"unsupported"`     — no known install path for this slug
 *
 * `ok` reflects only whether the install COMMAND succeeded. `status` carries
 * the adapter's readiness re-read after the attempt (via the same lister the
 * discovery endpoints use), so a client can refresh a row without a second
 * round-trip; it's absent when the re-read itself failed.
 */
export interface AdapterInstallResult {
  slug: string
  ok: boolean
  method:
    | "npm-global"
    | "shell-hint"
    | "agentproto-install"
    | "already-installed"
    | "unsupported"
  /** Human-readable one-liner: what ran, and how it ended. */
  message: string
  /** The shell command that was run, for surfacing in logs / errors.
   *  Absent for the `already-installed` / `unsupported` methods. */
  command?: string
  /** Exit code of `command` when one ran. */
  exitCode?: number
  /** The adapter's readiness re-read after the attempt. Absent if the
   *  post-install re-list failed (the install itself may still have
   *  succeeded — read `ok`). */
  status?: "supported" | "available" | "ready" | "unresolvable"
  /** True when the install failed ONLY because a manifest setup step
   *  declares `interactive: true` and this process has no TTY to run it
   *  in (e.g. openclaw's `onboard --install-daemon` TUI). The remedy is a
   *  real terminal — `agentproto setup <slug>` — which a UI can offer
   *  directly as a PTY terminal session. */
  needsInteractiveSetup?: boolean
}

/**
 * Installs an agent CLI adapter by slug and reports the outcome. Wired by
 * the daemon from `@agentproto/cli`'s `installAdapter` (which knows the
 * catalog + the two install classes); the runtime stays cli-free and only
 * exposes the verb. Must never throw for an ordinary install failure —
 * report it via `ok:false` + `message` — so the MCP tool / HTTP route can
 * return a clean result instead of a 500.
 */
export type AgentAdapterInstaller = (
  slug: string,
) => Promise<AdapterInstallResult>

/** Loads the read-only vendor/product/route catalog (SPEC §5) for
 *  `GET /catalog/models` + the `catalog_models` MCP tool. A host wires this
 *  from `buildCatalogModels` (`catalog-models.ts`) fed by its installed
 *  adapters + `@agentproto/auth`'s `listAuthProfiles()` — the query params
 *  are forwarded verbatim from the request. Omitted ⇒ the route/tool
 *  report "not enabled" (same convention as `listAgentAdapters`). */
export type CatalogModelsLister = (
  query: CatalogModelsQuery,
) => Promise<CatalogModelsResponse>

function agentprotoHome(): string {
  return process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")
}

function urgencyLevel(urgency: MessageUrgency): Level {
  if (urgency === "fyi") return 1
  if (urgency === "next-turn") return 2
  return 3
}

function messageOutcome(result: { queued: boolean; delivered?: { via: string } | null; refused?: "inbox-full" }): LedgerOutcome {
  if (result.refused !== undefined) return "dropped"
  if (result.queued) return "queued"
  return result.delivered?.via === "inbox" ? "inbox" : "delivered"
}

export interface AuthOptions {
  mode: "none" | "bearer"
  token?: string
  /**
   * sha256 (hex) of the bearer token, for a gate restored after a restart
   * from persisted state that only keeps the hash. Used when `token` is unset.
   */
  tokenHash?: string
}

/**
 * Whether `presented` (a raw token, no `Bearer ` prefix) satisfies a bearer
 * `auth`: compares against `token`, or its sha256 against `tokenHash`.
 */
export function bearerTokenMatches(
  auth: AuthOptions,
  presented: string | undefined,
): boolean {
  if (auth.mode !== "bearer" || !presented) return false
  if (auth.token !== undefined) return presented === auth.token
  if (auth.tokenHash === undefined) return false
  const got = Buffer.from(createHash("sha256").update(presented).digest("hex"))
  const want = Buffer.from(auth.tokenHash)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** `Authorization` header value → raw bearer token, or undefined. */
export function bearerFromHeader(header: string | undefined): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined
}

/**
 * Auth can be a fixed value (set at startup) or a getter (re-read on
 * every request). The getter form lets `remote_enable` flip bearer on
 * at runtime without restarting the gateway.
 */
export type AuthSource = AuthOptions | (() => AuthOptions)

export interface RuntimeHttpServerOptions {
  /** Dedicated sandbox origin for MCP App views — see `mcp-app-sandbox.ts`.
   *  Default: `{ mode: "subdomain" }`. `{ mode: "off" }` disables it (hosts
   *  fall back to the opaque-origin srcdoc). */
  mcpAppSandbox?: McpAppSandboxOptions
  /** JSONL log of `POST /host/processes/:pid/stop` attempts. Default
   *  `~/.agentproto/host-stop-process.log` (tests point it at a temp file). */
  hostStopProcessLogPath?: string
  port: number
  bind?: string
  auth?: AuthSource
  /**
   * Heap diagnostics (E99), behind the operator-only `GET /debug/heap` and
   * `POST /debug/heap-snapshot`. Absent ⇒ both routes 404.
   */
  heapDiagnostics?: {
    report(): import("./heap-diagnostics.js").HeapReport
    snapshot(): import("./heap-diagnostics.js").HeapSnapshotResult
  }
  /**
   * Per-request McpServer factory.
   *
   * The SDK's `StreamableHTTPServerTransport` is single-use — once a
   * transport has handled one request, the underlying `Protocol`
   * cannot be reattached, so subsequent requests on a shared transport
   * 500. The official stateless pattern (see SDK
   * `examples/server/simpleStatelessStreamableHttp.js`) builds a
   * fresh `McpServer` and `StreamableHTTPServerTransport` per request,
   * connects them, and tears both down on `res.close`. We follow that.
   *
   * The factory is invoked once per `/mcp` POST. It must register
   * tools / resources / prompts on the returned server before
   * resolving — by the time the transport's `handleRequest` fires,
   * the server is locked in.
   *
   * `denyTools`, when non-empty, is parsed from the request's
   * `?denyTools=a,b` query string (see `handleMcp` below) and is the
   * spawn-role-profiles tool gate for THIS surface: the hermes-default
   * `mcpServers` entry injected for an executor-role child (see
   * `session-spawn.ts`) carries this query param so the resulting
   * server excludes `agent_start`/`agent_prompt` while keeping every
   * other tool (fs, command_execute, …) — unlike the orchestrator's
   * curated allowlist, this surface can't just narrow to a small
   * subset without breaking the child's ability to do real work.
   *
   * `callerSessionId`, when present, is parsed from the request's
   * `?callerSessionId=<id>` query string (see `handleMcp` below) — the
   * same hermes-default `mcpServers` entry carries it (PR 7 / Gap 7)
   * so a `command_execute` call made through THIS one-shot server can
   * be attributed to the session that made it (see `command-tools.ts`'s
   * `RegisterCommandToolsOptions.callerSessionId`).
   */
  /**
   * `origin`, when present, is parsed from the request's `?origin=<label>`
   * query string (#session-visibility) — the connecting client's source label
   * (cowork/vscode/codex/cron). It becomes the DEFAULT origin for a spawn made
   * through this one-shot server when the tool input doesn't carry its own,
   * so a bridge client's spawn is attributed to its channel instead of landing
   * as a bare top-level root.
   */
  /**
   * `deferred`, when present, is parsed from the request's `?deferred=1|0`
   * query string (see `handleMcp` below) — the per-mount override for
   * deferred/lazy `tools/list` loading (harness-parity item 3, see
   * `deferred-tools.ts`). `true`/`false` wins over the gateway's own
   * boot-time `CreateGatewayOptions.deferredTools` default either way;
   * `undefined` (the query param absent) falls through to that default
   * unchanged. Composes with `denyTools`: deny is applied AFTER deferred
   * wrapping in `mcpServerFactory` (index.ts), so an excluded name never
   * reaches registration regardless of deferred status.
   */
  /**
   * `allowTools`, when non-empty, is parsed from the request's
   * `?allowTools=a,b` query string (see `handleMcp` below) — an ALLOWLIST
   * for this one request: only the named tools register. A workflow agent
   * step's session carries it, scoped to its AGENT.md `tools:` list (see
   * `agentStepMcpServers` in sessions-registry-agent-host.ts). Composes with
   * `denyTools` (a name on both is excluded).
   */
  /**
   * `profile`, when present, is parsed from the request's `?profile=core,apps`
   * query string (see `handleMcp` below): named MCP surface profiles
   * (tool-profiles.ts). The query wins over the gateway's boot-time
   * `defaults.mcp.profile`; an absent/unknown query falls through to that
   * default, and neither naming a profile means `full` (every tool, the
   * pre-profile behaviour). `denyTools` still wins over a profile.
   */
  /**
   * `surface`, when present, is parsed from the request's `?surface=<name>`
   * query string (see `handleMcp` below). Today's only value,
   * `"approval-cards"`, is the ONLY way `approval_card_decide`, `approval_pending` and any
   * `ui://agentproto/approval/<id>` card resource are ever registered, and it is
   * a cards-only server (none of the root tools, no deferral wrapper) — the
   * plain root `/mcp` and every `callerSessionId`-carrying request (a
   * daemon-spawned session, including agent-CLI sessions that don't honour
   * `_meta.ui.visibility`) never get them, full stop. `handleMcp` refuses
   * the request outright (403) when `callerSessionId` AND
   * `surface=approval-cards` are both present, rather than silently
   * degrading to a card-less server — see the security note there.
   */
  mcpServerFactory: (
    denyTools?: ReadonlySet<string>,
    callerSessionId?: string,
    origin?: string,
    deferred?: boolean,
    allowTools?: ReadonlySet<string>,
    surface?: string,
    /** The session a valid session token on the request was minted for. */
    credentialSessionId?: string,
    /** `?profile=` names for this request (tool-profiles.ts). Undefined
     *  falls through to the gateway's `defaults.mcp.profile`; the query
     *  wins when it names at least one known profile. */
    profile?: readonly string[],
    /** Public base (origin + optional prefix) this request reached the daemon
     *  at, from `resolvePublicBase`; panel html bakes it in. */
    requestBaseUrl?: string,
  ) => Promise<McpServer>
  /**
   * Optional — when wired, every `/mcp` request carrying a
   * `?callerSessionId=` has its `initialize` / `server/discover` /
   * `tools/list` outcome recorded per session (see `mcp-session-observer.ts`)
   * so `session_capabilities` can report what the harness actually loaded.
   * Absent → `/mcp` behaves exactly as before.
   */
  mcpObservations?: McpObservationStore
  /**
   * Resolver for `defaults.messaging.*` (allowSiblings, agentInterrupt)
   * used by the messaging ACL on `POST /sessions/:id/messages` and the
   * box parent relay. Defaults to `resolveMessagingDefaults` (config.json,
   * read per request). A seam for tests.
   */
  resolveMessagingDefaults?: () => Promise<ResolvedMessagingDefaults>
  /** Append-only delivery ledger for `POST /sessions/:id/messages` (tests).
   *  Default `<agentprotoHome()>/delivery-ledger.jsonl`. */
  ledgerPath?: string
  /** Resolver for `defaults.tasks.operatorDelegates` used by `GET /permissions/grants`. A seam for tests. */
  resolveOperatorDelegates?: () => Promise<string[]>
  /** Resolver for `defaults.spawn.delegationGate` used by `GET /permissions/grants`. A seam for tests. */
  resolveDelegationGateMode?: () => Promise<DelegationGateMode>
  /** Resolver for `defaults.spawn.profileGate` used by `GET /permissions/grants`. A seam for tests. */
  resolveProfileGateMode?: () => Promise<ProfileGateMode>
  /** Resolver for `defaults.spawn.stdioMountGate` used by `GET /permissions/grants`. A seam for tests. */
  resolveStdioMountGateMode?: () => Promise<StdioMountGateMode>
  /** Workspace command allowlist loader for the stdio mount gate, wired by
   *  the host with the SAME workspace `command_execute` gates against. */
  loadCommandAllowlist?: () => Promise<readonly AllowlistEntry[]>
  /**
   * Optional scoped orchestrator sub-gateway (WP2). When BOTH this and
   * `verifyOrchestratorScope` are wired, the server mounts a second MCP
   * endpoint at `/mcp/orchestrator` that — unlike `/mcp` — has NO
   * loopback auth bypass: every request must present a valid scope-token
   * (`?scope=<token>` query or `X-Orchestrator-Scope` header). The token
   * resolves to a scope, and the factory builds a server exposing only
   * that scope's curated tool subset. This is what makes it safe to
   * point a child agent at the daemon (WP3 auto-injects the URL).
   */
  orchestratorMcpServerFactory?: OrchestratorMcpServerFactory
  /**
   * Controls modern-era (2026-07-28) routing on the root `/mcp` endpoint.
   * Enabled by default; set `enabled: false` (or a getter returning `false`)
   * to route all `/mcp` traffic to the legacy 2025-11-25 transport.
   */
  mcpModern?: {
    enabled?: boolean | (() => boolean | Promise<boolean>)
    extensions?: Record<string, Record<string, unknown>>
    cachePolicy?: (method: string) => CacheHints
    humanGate?: HumanGate | (() => HumanGate | undefined | Promise<HumanGate | undefined>)
    /**
     * Called with the fresh per-request server of a MODERN-era request only,
     * before it is connected (the legacy 2025-11-25 path never sees it). Used
     * to mount beta extensions that must be switchable per request.
     */
    decorateServer?: (server: McpServer, ctx: { callerSessionId?: string }) => void | Promise<void>
    /** Tasks extension projector (absent or resolving to undefined = extension off). */
    tasks?: TaskProjector | (() => TaskProjector | undefined | Promise<TaskProjector | undefined>)
    /**
     * Events extension push delivery (`events/stream`, SSE), resolved per request with the caller already resolved.
     * Absent or resolving to undefined = `events/stream` answers 404 `-32601`.
     */
    eventsStream?: (ctx: { callerSessionId?: string }) => Promise<EventsStreamHandler | undefined>
  }
  /**
   * Public events origin (`POST /mcp/events/<secret>`), MCP 2026-07-28 only. Absent = route not mounted. Own auth: the
   * path secret. The daemon bearer and the loopback bypass of `authorizeMcp` do NOT apply here. The ingress in front of
   * a tunnel MUST forward only `^/mcp/events/` (a tunnel connects from loopback, so any other forwarded route would
   * inherit the loopback bypass).
   */
  eventsMcp?: {
    secret: string
    createServer: () => Promise<McpServer>
    /** Origins allowed to call (default none: any request carrying an Origin header is 403). */
    allowedOrigins?: readonly string[]
    /** `events/stream` on this origin (already allowlist-guarded). Absent or undefined = 404 `-32601`. */
    eventsStream?: () => Promise<EventsStreamHandler | undefined>
  }
  /** Resolve a presented scope-token to its scope, or null when
   *  unknown/missing. Paired with `orchestratorMcpServerFactory`. */
  verifyOrchestratorScope?: (
    token: string | null | undefined,
  ) => OrchestratorScope | null
  conversations: ConversationStore
  events: RuntimeEvents
  /** Optional — when wired, enables `GET /config` / `PATCH /config`, the
   *  REST twin of the MCP `config_get`/`config_set` tools
   *  (`config-tools.ts`). Without it both routes 404. */
  configTools?: ConfigToolsDeps
  heartbeat: HeartbeatRunner
  /** Optional — when wired, exposes /sessions routes for the CLI
   *  TUI and the acme-web Active tab to navigate live child
   *  processes. Daemons that don't spawn anything (pure MCP servers)
   *  can omit this and the routes 404. */
  sessions?: SessionsRegistry
  /** Optional — when wired, exposes `GET /brain/query` for fuzzy
   *  keyword search over a workspace's ingested session transcripts
   *  (same engine the `workspace_brain_query` MCP tool calls). Hosts
   *  that never build a `WorkspaceBrains` registry can omit this and
   *  the route 404s. */
  brains?: WorkspaceBrains
  /** Optional — when wired alongside `sessions`, enables
   *  `POST /sessions/agent` and `POST /sessions/:id/prompt` routes.
   *  Hosts that ship adapters (`agentproto serve`, playground)
   *  pass the cli's `resolveAdapter` via a thin shim. */
  resolveAgentAdapter?: AgentAdapterResolver
  /** Optional — mirrors `RegisterAgentToolsOptions.buildOrchestratorMcp`
   *  (agent-tools.ts). When wired, `POST /sessions/agent`'s
   *  `orchestrator` field mints a scoped sub-gateway token the same way
   *  the MCP `agent_start` tool does. Omitted → `orchestrator` on the
   *  HTTP route is rejected with a 501. */
  buildOrchestratorMcp?: BuildOrchestratorMcp
  /** Optional — mirrors `RegisterAgentToolsOptions.daemonMcpUrl`. When
   *  wired, a `POST /sessions/agent` spawn for a `hermes` adapter with
   *  no caller-supplied `mcpServers` defaults to mounting this gateway
   *  (same hermes safety net as the MCP tool). */
  daemonMcpUrl?: string
  /** Optional — mirrors `RegisterAgentToolsOptions.resolveSandboxProvider`
   *  (session-spawn.ts). When wired, `POST /sessions/agent`'s `sandbox`
   *  field can boot or reconnect a sandbox session, exactly as the MCP
   *  `agent_start` tool does (both share `spawnAgentSession`). Omitted →
   *  a sandbox spawn fails with `sandbox_provider_not_found`. */
  resolveSandboxProvider?: SpawnAgentSessionDeps["resolveSandboxProvider"]
  /** Optional — the daemon's per-session webhook notifier, so a
   *  `POST /sessions/agent` spawn's `notifyUrl` is registered exactly as the
   *  MCP `agent_start` tool's is. Omitted → `notifyUrl` is accepted but
   *  never fires (nothing to register it with). */
  webhookNotifier?: SpawnAgentSessionDeps["webhookNotifier"]
  /** Optional — mirrors `RegisterAgentToolsOptions.provisionWorktree`. When
   *  wired, a `POST /sessions/agent` spawn honours `agent_start.worktree` and
   *  the daemon's `worktrees.isolation` policy, exactly as the MCP tool does
   *  (both share `spawnAgentSession`). Omitted → a spawn the policy says to
   *  isolate is rejected with `worktree_provisioner_not_enabled`. */
  provisionWorktree?: WorktreeProvisioner
  /** Optional — mirrors `RegisterAgentToolsOptions.ensureLlmEndpointRunning`.
   *  When wired, a `POST /sessions/agent` (or `/sessions/chat`) spawn billing
   *  through the local `llm-endpoint` proxy self-heals the sidecar instead
   *  of assuming it's already running, exactly as the MCP `agent_start`
   *  tool does (both share `spawnAgentSession`). */
  ensureLlmEndpointRunning?: SpawnAgentSessionDeps["ensureLlmEndpointRunning"]
  /** Optional — when wired, enables `GET /adapters` route + the
   *  MCP `adapter_list` tool so UIs can discover what's installed
   *  without trial-and-error against the resolver. Hosts ship the
   *  cli's `listInstalledAdapters` via a thin shim. */
  listAgentAdapters?: AgentAdapterLister
  /** Optional — when wired, enables the MCP `harness_capabilities` tool so
   *  callers can introspect what each installed adapter can actually DO on
   *  this host (creds present, reachable providers, model-discovery
   *  mechanism, endpoint compat, application contract) instead of only its
   *  static manifest fields. Hosts ship the cli's lister built over
   *  `resolveAdapter` + `discoverCapabilities`. */
  listHarnessCapabilities?: AdapterCapabilitiesLister
  /** Optional — when wired, enables `POST /adapters/:slug/install` + the
   *  MCP `adapter_install` tool so UIs can install a not-yet-installed
   *  harness (both acp-catalog `npm i -g` CLIs and first-party workspace
   *  adapters). Hosts ship the cli's `installAdapter`. */
  installAgentAdapter?: AgentAdapterInstaller
  /** Optional — when wired, enables `GET /catalog/models` (read-only,
   *  no session) + the `catalog_models` MCP tool (SPEC §5). Hosts ship a
   *  shim over `buildCatalogModels` (`catalog-models.ts`). */
  listCatalogModels?: CatalogModelsLister
  /** Optional — when wired alongside `sessions`, enables
   *  `POST /sessions/browser` (same operation as MCP `start_browser`,
   *  exposed as an HTTP route for the CLI surface). */
  resolveBrowserAdapter?: BrowserAdapterResolver
  /** Optional — passed to error messages on `POST /sessions/browser`
   *  to list available adapter ids when the requested one isn't found. */
  listBrowserAdapters?: BrowserAdapterLister
  /** Optional — MCP proxy registry. When wired, exposes
   *  `/mcps/proxy/*` routes that let the browser drive imported MCPs
   *  without going through the MCP wire protocol (useful for the
   *  /providers/mcp page's "Local" tab). Mutating proxy routes
   *  (`POST /mcps/proxy/call`) are gated by the same per-boot token
   *  as the other mutating routes; read-only GETs stay open. */
  mcpProxy?: McpProxyRegistry
  /** Per-boot bearer token. When set, mutating /sessions/* routes
   *  + the /sessions/:id/pty WebSocket upgrade require either
   *  `Authorization: Bearer <token>` or an `Origin` header that
   *  matches `allowedOrigins`. Read-only routes (GET, SSE stream)
   *  stay open since the CORS surface already restricts origins
   *  enough for them. */
  token?: string
  /** Trusted browser origins. When a mutating request carries an
   *  `Origin: <url>` header (browser-set, JS can't forge), and that
   *  url is in this list, the request is allowed without a Bearer
   *  token. Browsers can't read the daemon's runtime.json (mode 0600)
   *  so they can't send the token — Origin-based auth lets a trusted
   *  page (Acme web UI, local dev) drive the daemon. Non-browser
   *  callers (curl, the CLI) still use the token.
   *
   *  Match policy: exact origin (`https://example.com`) OR prefix
   *  with `:*` for any-port match (`http://localhost:*` matches
   *  `http://localhost:3000`).
   *
   *  Default (when undefined): localhost on any port is allowed via
   *  `DEFAULT_ALLOWED_ORIGINS`. Production origins are opt-in via
   *  `agentproto serve --allow-origin <url>`. Pair with `strictOrigins`
   *  to remove the localhost defaults entirely. */
  allowedOrigins?: readonly string[]
  /** When true, skip the localhost-wildcard defaults — only the
   *  explicit `allowedOrigins` list is honoured. Useful for daemons
   *  on shared hosts or when the user wants to lock dev to a
   *  specific port. Default false (current behaviour — any browser
   *  on `localhost` is trusted). */
  strictOrigins?: boolean
  /** Extra `frame-ancestors` CSP sources for `GET /apps/:appId/ui`
   *  (`handleAppUiPage`), ADDED to `DEFAULT_FRAME_ANCESTORS`
   *  (`vscode-webview:`, `vscode-file:`) — WHO may EMBED the standalone app host in an
   *  iframe. Deliberately a separate list from `allowedOrigins`: that one
   *  gates who may CALL the daemon's mutating routes (including the app's
   *  own `tool-call` bridge), this one gates who may DISPLAY the page at
   *  all. A scheme like `vscode-webview:` or an exact origin
   *  (`https://example.com`) is safe to add — each is unforgeable by a
   *  hostile page. Never add `*` here; that would let ANY page frame the
   *  UI and drive its tool-call bridge via clickjacking, exactly what
   *  `frame-ancestors` exists to prevent. */
  frameAncestors?: readonly string[]
  /** Whether `POST /sessions/terminal` + WS upgrade are advertised.
   *  Reflects whether the host injected a PTY factory into the
   *  SessionsRegistry. When false, the terminal HTTP route returns
   *  501 and the WS upgrade rejects. */
  ptyEnabled?: boolean
  /** Optional — mirrors `RegisterSessionToolsOptions.listWorktreeStatuses`.
   *  When wired, enables `GET /worktrees` + the `worktree_status` MCP tool.
   *  Injected because the join lives in `@agentproto/worktree`, a dependency
   *  the runtime deliberately does NOT take. */
  listWorktreeStatuses?: WorktreeStatusLister
  /** Optional — mirrors `RegisterSessionToolsOptions.runWorktreeGc`. When
   *  wired, enables `POST /worktrees/gc` + the `worktree_gc` MCP tool.
   *  Injected because the plan/apply engine lives in `@agentproto/worktree`,
   *  a dependency the runtime deliberately does NOT take. */
  runWorktreeGc?: WorktreeGcRunner
  /** Optional — mirrors `RegisterSessionToolsOptions.runBranchGc`. When
   *  wired, enables `POST /branches/gc` + the `branch_gc` MCP tool. */
  runBranchGc?: BranchGcRunner
  /** Optional — mirrors `RegisterSessionToolsOptions.recordBranchGcVerdict`.
   *  When wired, enables `POST /branches/gc/verdict` + `branch_gc_verdict`. */
  recordBranchGcVerdict?: BranchGcVerdictRecorder
  /** Optional — when wired, enables `POST /branches/gc/approve`, the
   *  operator approval behind `agentproto branch gc approve`. Operator only:
   *  the route demands the per-boot bearer and refuses any session identity. */
  approveBranchGcVerdict?: BranchGcOperatorApprover
  /** Optional — when wired, exposes /tunnels/* routes for creating and
   *  managing public tunnels for local ports. Without it the routes 404. */
  tunnels?: TunnelRegistry
  /** Optional — when wired, exposes /sentinels/* routes for `agentproto
   *  sentinel watch|list|rm|status` (the CLI has no in-process registry to
   *  call, unlike the MCP `sentinel_*` tools). Without it the routes 404. */
  sentinels?: SentinelHttpDeps
  /** Optional — when wired, exposes `POST|GET /follows` and
   *  `DELETE /follows/:idOrKey` (session-follow: wake a session on other
   *  sessions' events). Without it the routes 404. */
  follows?: Pick<SessionFollowDeps, "store" | "hasSession">
  /** Optional — when wired (i.e. `features.llmEndpoint` is on), exposes
   *  `GET /llm-endpoint/status` + `POST /llm-endpoint/restart` for
   *  `agentproto llm gateway status|restart` and the "LLM gateway" doctor
   *  step — both run as a separate CLI invocation from the live daemon, so
   *  they need this REST surface rather than reaching into the in-process
   *  registry directly. Without it the routes 404. */
  llmEndpoint?: LlmEndpointRegistry
  /** Optional — mirrors `config.features.deviceInferenceShare` (default
   *  false). When true AND `llmEndpoint` is wired, exposes
   *  `GET /device-inference/v1/models` + `POST
   *  /device-inference/v1/chat/completions`: a read-only proxy onto this
   *  daemon's own `llmEndpoint` sidecar, reachable ONLY over a channel the
   *  tunnel server has marked host-scoped (see `HOST_SCOPE_HEADER`'s doc
   *  comment) — never a plain remote-control pairing or `serve --connect`.
   *  Without this flag (or without `llmEndpoint`), the routes 403/404. */
  deviceInferenceShare?: boolean
  /** Optional — mirrors `config.features.deviceSpawnAllow` (default false,
   *  DEVICES-PLAN PR-D). When true, exposes `/device-spawn/*`: a gated
   *  self-proxy onto THIS daemon's own `/mcp` + `/sessions/:id/events/stream`
   *  for a paired HOST-scoped controller (see `HOST_SCOPE_HEADER`'s doc
   *  comment) — lets the controller drive `agent_start({ sandbox:
   *  "device:<this-daemon>" })` against this daemon. Reachable ONLY over a
   *  host-scoped pairing, never a plain remote-control pairing or `serve
   *  --connect`. Toggle via `agentproto devices allow-spawn on|off`. Without
   *  this flag the routes 403. */
  deviceSpawnAllow?: boolean
  /** Optional — when wired, exposes POST /remote/enable, POST /remote/disable,
   *  GET /remote/status — the REST twin of the MCP `remote_enable` /
   *  `remote_disable` / `remote_status` tools (remote-tools.ts), for
   *  `agentproto remote enable/disable/status`. Without it the routes 404. */
  remote?: RemoteController
  /** Optional — when wired, exposes /pairings/* routes for minting offers,
   *  listing pairings, and revoking them (E2E daemon pairing). Same service the
   *  MCP `pair_offer` / `pair_list` / `pair_revoke` tools call. Without it the
   *  routes 404. */
  pairings?: PairingRegistry
  /** Optional — when wired alongside `pairings`, layers registered HOSTS
   *  (reverse pairing, DEVICES-PLAN PR-C) into `/devices` and enables
   *  `POST /devices/add` + `POST /devices/:id/exec`. Same service the MCP
   *  `device_add` tool calls. Without it those two routes 404 (or, for
   *  `/devices/add`, 400 with a clear "no host registry wired" message) and
   *  `/devices` shows only client devices, exactly like before PR-C. */
  hostRegistry?: HostRegistry
  /** Optional — when wired alongside `pairings`/`hostRegistry`
   *  (SANDBOX-VISIBILITY-JOIN), enables `POST /devices/join-tokens`
   *  (mint), `GET /devices/join-tokens` (list, secret stripped), `DELETE
   *  /devices/join-tokens/:id` (revoke), `GET /devices/:id/sessions`
   *  (forward a host's session list), and `GET
   *  /devices/:id/sessions/:sessionId/output` (forward an `agent_output`
   *  tail) — plus the `join_token_create/list/revoke` and `device_sessions`
   *  MCP tools. Without it those routes 404. */
  joinTokens?: JoinTokenRegistry
  /** Optional (BOOTSTRAP P7b) — the device-mirror sync hook
   *  (`device-mirror.ts`'s `syncDeviceMirror` pre-bound to this daemon's
   *  registry + host registry). When wired, the session READ routes
   *  (`GET /sessions/:id`, its `/output` tail, `/export`, `/events`,
   *  `/conversation`) sync host turns into the controller transcript
   *  BEFORE reading. The hook itself no-ops for local sessions, so this
   *  can be wired unconditionally without a device spawn costing anything. */
  deviceMirrorSync?: (idOrName: string) => Promise<unknown>
  /** Optional — the session lifecycle event bus. When wired alongside
   *  `sessions`, `eventRing`, enables `GET /sessions/:id/wait` (a blocking
   *  long-poll that resolves when the session fires a lifecycle event).
   *  Same machinery the MCP `session_monitor` tool uses. */
  sessionEvents?: SessionEventBus
  /** Optional — the cursor ring buffer over `sessionEvents`. Paired with
   *  `sessionEvents` to enable `GET /sessions/:id/wait` (cursor-based
   *  race-free replay via the `since` query param). */
  eventRing?: EventRing
  /** Optional — the completion-policy supervisor. When wired, enables
   *  `GET /policies/:id/wait` (a blocking long-poll that resolves when the
   *  policy leaves watching/gating → done/blocked/awaiting-ack/cancelled).
   *  Same state the MCP `policy_status` tool reports. */
  supervisor?: CompletionPolicySupervisor
  /** Optional — the Activity ledger projector (`activities.ts`). When
   *  wired, enables `GET /activities` — the unified active/pending
   *  read-model over policies, turns, routine/workflow steps, and opened
   *  PRs — plus `GET /activities/:id/wait` (a blocking long-poll that
   *  resolves when that record next announces a change, or immediately
   *  when it is already terminal). Same projector the MCP
   *  `activities_list` tool reads. Without it the routes 501. */
  activityProjector?: ActivityProjector
  /** Optional — the Task ledger (`task-ledger.ts`). When wired, enables
   *  the `/tasks` routes (GET/POST /tasks, GET/PATCH /tasks/:id) — the
   *  human-UI write path onto the same ledger the MCP `task_*` tools
   *  mutate. HTTP callers are OPERATOR context (like the /policies
   *  routes, which carry no per-caller scope either — the subtree-scoped
   *  surface is the `/mcp/orchestrator` gateway). Without it the routes
   *  404. */
  taskLedger?: TaskLedger
  /** Optional — the approvals engine (`approvals/engine.ts`). When wired,
   *  enables the `/approvals` routes — `POST /approvals`, `GET
   *  /approvals?status=`, `GET /approvals/:id`, `GET /approvals/:id/wait`,
   *  `POST /approvals/:id/consume`, the `web_click` decision route
   *  `POST /approvals/:id/decision` (gated by BOTH the per-boot token and
   *  `approvalsWebOrigins`), and every configured adapter channel's decision
   *  route `POST /approvals/:id/decision/:channel` (gated by that surface's
   *  shared secret in `approvalsAdapterSurfaces`). HTTP callers are OPERATOR
   *  context, same as `/tasks` and `/policies`. Without it the routes
   *  404. */
  approvals?: import("./approvals/engine.js").ApprovalsEngine
  /** Where `/.well-known/assetlinks.json` is read from (default `~/.agentproto/assetlinks.json`). */
  assetLinksPath?: string
  /** Origins allowed to decide through the `web_click` channel
   *  (`approvals.webOrigins` in config). Empty/absent ⇒ the channel is off
   *  — the decision route always 403s regardless of token. Only read when
   *  `approvals` is wired. */
  approvalsWebOrigins?: readonly string[]
  /** The adapter decision surfaces this daemon serves over HTTP (one per
   *  configured adapter channel; the telegram one's secret is
   *  `approvals.telegramBotSecret` in config). A channel with no entry has
   *  no route; one whose surface carries no secret always 403s. Only read
   *  when `approvals` is wired. */
  approvalsAdapterSurfaces?: readonly import("./approvals/http.js").AdapterDecisionSurface[]
  /** Verified user ids allowed to read and decide one approval through an
   *  approval link (`approvals.humanTelegramIds` in config, digits only).
   *  Empty/absent ⇒ approval links are off: `GET /approvals/:id` and the
   *  link channel's decision route refuse every link token. */
  approvalsHumanTelegramIds?: readonly string[]
  /** The channel an approval link decides as (`approvals/approval-link`
   *  wiring): the adapter channel id whose link tokens this daemon mints.
   *  Absent ⇒ a link still reads (and reads files) but its decides always
   *  refuse `channel_disabled`. Only read when `approvals` is wired. */
  approvalsLinkChannel?: string
  /** The folder an approval's files are relative to, for
   *  `GET /approvals/:id/attachments[/:name]` (same resolver as the Telegram bridge). */
  approvalsAttachmentDir?: (
    record: import("./approvals/types.js").ApprovalRecord,
  ) => string | undefined | Promise<string | undefined>
  /** Optional — when wired, exposes /cron routes for creating and
   *  managing durable cron jobs. Without it the routes 404. */
  cronScheduler?: import("./cron-scheduler.js").CronScheduler
  /** Optional — when wired, exposes `POST /routine-defs/:id/trigger` — fires
   *  an AIP-41 `.routines/<id>/ROUTINE.md` routine's target immediately,
   *  bypassing its schedule (mirrors `POST /cron/:id/run`) — and
   *  `POST /routine-defs/reconcile`, which re-scans `.routines/*` and
   *  registers/updates/removes live cron jobs to match (the same pass
   *  `index.ts` runs once at boot, callable on demand so a routine dropped
   *  after boot schedules without a daemon restart). Also backs
   *  `GET /routines` (routine DEFINITIONS). Without it `/routine-defs/*`
   *  404s and `GET /routines` 404s. */
  routineRegistrar?: import("./routine-registrar.js").RoutineRegistrar
  /** Optional — when wired, exposes `GET /reactions` with the reaction
   *  runner's health read model and the wiring's current live/refused set.
   *  Without it the route 404s. */
  reactions?: {
    health(): import("./action-hooks/reaction-runner.js").ReactionHealth
    wiring?(): { active: string[]; refused: Array<{ bindingId: string; error: string }> }
  }
  /** Optional - when wired, every `/mcp` request and every route that reads
   *  the caller identity is OBSERVED (verified / mismatch / invalid_token /
   *  claim_only / anonymous, see `observeCallerIdentity`), and `GET /identity`
   *  serves the counters. `mode` is `defaults.identity.sessionTokens`, read
   *  per request; `"off"` observes nothing. In `"shadow"` observation never
   *  changes how a request is handled; `"enforce"` refuses the classes
   *  `enforceCallerIdentity` lists. Without it the route 404s. `observations`
   *  persists the totals across restarts, so a restart adds to them and
   *  `since` stays the first boot recorded. */
  identity?: {
    mode(): SessionTokenMode | Promise<SessionTokenMode>
    /** The actions currently listed in `defaults.identity.requireProof`.
     *  Defaults to reading config; a test pins it through this seam. */
    resolveRequireProof?():
      | readonly RequireProofAction[]
      | Promise<readonly RequireProofAction[]>
    /** Persist the counters across restarts to `path` (see identity-observations.ts).
     *  Omitted ⇒ in-memory only, as before. `flushMs` is the debounce of the
     *  periodic write (default 30000); the totals are also written once at start
     *  and on `stop()`. */
    observations?: { path: string; flushMs?: number }
  }
  /** Optional — when wired, exposes /workflows/* routes for starting and
   *  managing background workflow runs (stage-barrier parallel steps).
   *  Same service the MCP `workflow_start/status/cancel/
   *  escalation_resolve/list` tools call. Without it the routes 404. */
  workflowRunner?: WorkflowRunner
  /** Optional — when wired, exposes /apps/:appId/apply, DELETE /apps/:appId/apply,
   *  and GET /scopes/:scopeId/apps routes for applying apps to scopes. Same
   *  service the MCP `app_apply/app_unapply/app_list_applied` tools use. */
  appRegistry?: AppRegistry
  /** Optional — mirrors the install logic from app-tools.ts, threaded through
   *  so both the MCP verb and the HTTP route can call it. Required when
   *  `appRegistry` is wired. */
  performAppInstall?: (
    dir: string,
    appRegistry: AppRegistry,
    listRegisteredToolIds: () => Promise<string[]>,
    resolveAgentAdapter?: AgentAdapterResolver,
    opts?: { dataDir?: string },
  ) => Promise<{ ok: true; record: any } | { ok: false; error: string }>
  /** Optional — required when `appRegistry` is wired, for tool validation during install. */
  listRegisteredToolIds?: () => Promise<string[]>
  /** Optional — when wired alongside `appRegistry`, backs the standalone app
   *  host routes: `GET /apps/:appId/ui` (an installed app's html, or a
   *  builtin panel's via `resolveBuiltinPanelUi`, with a REST `window.McpApp`
   *  bridge injected so the same UI runs in a plain browser tab) and `POST
   *  /apps/:appId/tool-call` (the REST twin of the MCP `app_tool_call`
   *  gateway — same `ui.tools` allowlist, same dispatch chain, via
   *  `performAppToolCall` for an installed app or `performBuiltinPanelToolCall`
   *  for a builtin). `dispatchTool`/`callImportedTool` are the same functions
   *  index.ts hands `registerAppTools`; omitted ⇒ tool-call dispatch reports
   *  "not enabled", the UI route still serves. */
  appToolCallDeps?: AppToolCallDeps
  /** The daemon's single screencast reader, shared with the
   *  `session_screencast_frame` tool so both draw on one frame cache and one
   *  capture cap. Omitted → the server builds its own from
   *  `appToolCallDeps.callImportedTool`. */
  sessionScreencast?: SessionScreencastReader
  /** The live relay behind `GET /sessions/:id/live.mjpeg` and
   *  `GET|HEAD /sessions/:id/live/:streamId/replay.mp4`
   *  (session-live-relay.ts). Omitted -> the server builds its own from
   *  `appToolCallDeps.callImportedTool`. */
  sessionLiveRelay?: SessionLiveRelay
  /** Optional — backs `POST /apps/:appId/link-auth` (AIP-53 link-token
   *  scoping, app-link-auth.ts): the Telegram bot credential store a
   *  link's `initData` is verified against. Omitted ⇒ the route reports
   *  "not enabled" rather than 404ing (mirrors `appToolCallDeps`'s
   *  posture); every other route is unaffected either way. */
  telegramCreds?: TelegramBotCredsStore
  /** Test seam only — overrides the AIP-53 link-token HMAC signing key path
   *  (default: the daemon's persisted `~/.agentproto/keys/app_link_hmac`).
   *  A production caller never sets this. */
  appLinkKeyPath?: string
  /** Optional — A2A task ingress (`POST /a2a/apps/:appId`) ledger dir and
   *  manifest loader; defaults suit a real daemon. Needs `appRegistry` and
   *  `appToolCallDeps.dispatchTool` to be wired. */
  a2aTasks?: A2aTaskHttpConfig
  /** Telegram permission-tap interceptor (see `permission-telegram-bridge.ts`).
   *  Consulted only on signed (`secret`) telegram inbound endpoints whose
   *  alias equals `alias`; a handled update never reaches inbound routing. */
  permissionCallbacks?: {
    alias: string
    handleUpdate: (update: unknown) => Promise<{ handled: boolean }>
  }
  /** Optional — when wired, enables `POST /inbound`, the push-ingress
   *  counterpart to `inbound-watcher.ts`'s poll loop. A human reply
   *  (e.g. from agentpush's Telegram webhook) routes into the session
   *  bound to its `contact_ref`, or spawns a fresh one — same helper
   *  `inbound-watcher.ts` uses for polled messages. Without it the
   *  route 501s. */
  routeInboundMessage?: (
    msg: InboundMessage,
    mode: InboundRouteMode,
  ) => Promise<{
    action: "routed" | "spawned" | "restarted-routed" | "skipped"
    sessionId?: string
  }>
  /** Optional — when wired alongside `routeInboundMessage`, enables provider-agnostic
   *  `POST /inbound/:slug` endpoints with per-slug signature verification. Without it,
   *  only the legacy `POST /inbound` bearer-gated native route is available. */
  endpointStore?: InboundEndpointStore
  /** Optional — called with the hook key after a verified `/inbound/sentinel-<hookKey>`
   *  request was answered 2xx (persists the feed's last-ingress time). */
  onSentinelIngress?: (hookKey: string) => void
  /** Optional — when wired, every `/inbound/*` request is journaled (status,
   *  cause, origin, latency) and `GET /inbound-journal` publishes the window it
   *  covers. */
  inboundJournal?: InboundJournal
  /** Answers `GET /.well-known/agentproto/ingress-probe?nonce=` (unauthenticated,
   *  rate limited): the in-band proof that the public address reaches THIS
   *  daemon. Absent = the route does not exist. */
  ingressProbe?: ProbeResponder
  /** Static fields surfaced via `/health`. */
  meta: {
    workspace: string
    registered: readonly string[]
    /** Daemon start timestamp. Defaults to `Date.now()` at server start. */
    startedAt?: number
    /** Daemon build version (the CLI's `__CLI_VERSION__` when served by
     *  `agentproto serve`). Surfaced via `/health` so lifecycle tooling can
     *  report what is actually RUNNING, not what is installed on disk. */
    version?: string
    /** Build identity of the binary actually serving — sha + builtAt are
     *  stamped into the CLI at build time, `source` is the serve command's
     *  runtime judgement ("workspace" | "published" | "unknown"). Version
     *  alone can't distinguish a workspace dist from the published tarball
     *  of the same release; this can. */
    build?: { sha?: string; builtAt?: string; source?: string }
    /** Effective `daemon.resumeSessionsOnBoot` knob (§5, PR-4). Kept in sync
     *  with the `daemon_health` MCP tool's field of the same name. */
    resumeSessionsOnBoot?: boolean
    bootResumePolicy?: "all" | "keepalive"
    /** Effective `daemon.resumeServicesOnBoot` knob — app-service boot
     *  re-ensure, default ON. Kept in sync with the `daemon_health` MCP
     *  tool's field of the same name. */
    resumeServicesOnBoot?: boolean
    /** Effective `daemon.continueInterruptedOnBoot` knob. Kept in sync with
     *  the `daemon_health` MCP tool's field of the same name. */
    continueInterruptedOnBoot?: boolean
    /** Effective `daemon.idleReapAfterMs` knob (PR-6) — idle threshold (ms)
     *  before the reaper retires an idle agent-cli session, or 0 when off. Kept
     *  in sync with the `daemon_health` MCP tool's field of the same name. */
    idleReapAfterMs?: number
    /** Effective `daemon.sandboxIdleReapAfterMs` knob — 0 when off. */
    sandboxIdleReapAfterMs?: number
    /** Effective `daemon.crashDetectIntervalMs` knob (crash-detect PR-1) — the
     *  sweep interval (ms) the crash-detect pass runs on; DEFAULT ON (a sane
     *  default applies even when unset), 0 only when explicitly disabled. Kept
     *  in sync with the `daemon_health` MCP tool's field of the same name. */
    crashDetectIntervalMs?: number
    /** Effective `daemon.restartSweepIntervalMs` knob (restart-scheduler
     *  PR-2) — the sweep cadence (ms) that executes an already-scheduled
     *  restart, or 0 when off. Kept in sync with the `daemon_health` MCP
     *  tool's field of the same name. */
    restartSweepIntervalMs?: number
    /** Effective `daemon.turnStallAfterMs` knob (turn-liveness-watchdog
     *  chantier) — the silence threshold (ms) past which a busy, unblocked
     *  agent-cli session's turn is flagged stalled; DEFAULT ON (a sane
     *  default applies even when unset), 0 only when explicitly disabled.
     *  Kept in sync with the `daemon_health` MCP tool's field of the same
     *  name. */
    turnStallAfterMs?: number
    /** Models currently rate-limited on this daemon (`turnRetry` cooldowns).
     *  Kept in sync with the `daemon_health` MCP tool's `modelCooldowns`. */
    modelCooldowns?: () => readonly ModelCooldownEntry[]
    /** Sandbox-session restart bookkeeping (how many a restart would detach,
     *  and how the last boot's reattach pass went). Kept in sync with the
     *  `daemon_health` MCP tool's `sandboxSessions`. */
    sandboxSessions?: () => SandboxSessionStats
    /** Installed-app registry records that loaded partial/unusable. Kept in
     *  sync with the `daemon_health` MCP tool's `appRegistryIssues`. */
    warnings?: () => readonly { kind: string; sessionId: string; message: string }[]
    appRegistryIssues?: () => readonly {
      kind: string
      appId: string | null
      dir: string | null
      problems: readonly string[]
    }[]
    /** Self-heals the app registry applied. Kept in sync with the
     *  `daemon_health` MCP tool's `appRegistryRepairs`. */
    appRegistryRepairs?: () => readonly { kind: string; appId: string; from: string; to: string; at: string }[]
    /** Push-feed delivery supervision; kept in sync with `daemon_health`'s `ingress`. */
    ingressHealth?: () => import("./delivery-supervision-wiring.js").DeliverySupervisionHealth
    /** AIP-53 app-data backup freshness; kept in sync with `daemon_health`'s `appBackup`. */
    appBackup?: () => import("./app-backup.js").AppBackupStatus
  }
}

export interface RuntimeHttpServerHandle {
  url: string
  stop(): Promise<void>
}

export async function startHttpServer(
  opts: RuntimeHttpServerOptions,
): Promise<RuntimeHttpServerHandle> {
  const startedAt = opts.meta.startedAt ?? Date.now()
  const mcpSandbox = createMcpAppSandbox(opts.mcpAppSandbox, {
    port: opts.port,
    ...(opts.bind ? { bind: opts.bind } : {}),
  })
  const authSource: AuthSource = opts.auth ?? { mode: "none" }
  const readAuth = (): AuthOptions =>
    typeof authSource === "function" ? authSource() : authSource

  /**
   * Loopback bypass — requests originating from 127.0.0.1 / ::1 with
   * no `X-Forwarded-For` header skip the bearer check even when one is
   * configured. Rationale:
   *
   *   1. The bearer is meant to gate the *public tunnel*, not the
   *      loopback socket. Without this, calling `remote_enable` from a
   *      local MCP client immediately 401s that same local client —
   *      the user locks themselves out and the only recovery is a
   *      gateway restart. Hit this in real use; not a theoretical edge.
   *
   *   2. Cloudflared (and any reasonable tunnel) sets X-Forwarded-For
   *      when forwarding a public request to the loopback origin. So
   *      "loopback AND no XFF" is a tight characterisation of "this
   *      request never left the machine."
   *
   *   3. Local FS access already trumps bearer (the user can read
   *      runtime.json, kill -9 the daemon, etc.). Adding another check
   *      here doesn't raise the bar for someone with shell on the box.
   *
   * If your threat model is "untrusted users on the same loopback
   * interface" (unusual — usually a multi-tenant container scenario),
   * pass `auth: { mode: "bearer", … }` at startup instead of relying
   * on the controller's runtime flip; the auth getter will return the
   * stricter of the two and the bypass still applies (intentional —
   * the operator opted in to bearer with full knowledge of the trade).
   */
  function isLoopback(req: IncomingMessage): boolean {
    const addr = req.socket.remoteAddress ?? ""
    const isLocalAddr =
      addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"
    if (!isLocalAddr) return false
    // Any forwarding/proxy header ⇒ a tunnel or reverse proxy is in front
    // of us; the request crossed a network boundary to reach this loopback
    // socket, so it must NOT inherit the loopback auth bypass. Checking the
    // whole header family (not just X-Forwarded-For) closes the gap where a
    // proxy strips XFF but still sets X-Real-IP / Forwarded / CF-* — a lone
    // XFF check would wave those straight through.
    for (const h of PROXY_FORWARDING_HEADERS) {
      if (req.headers[h] !== undefined) return false
    }
    return true
  }

  /**
   * Loopback `Host` values this daemon answers to. A DNS-rebinding page points
   * `evil.com` at `127.0.0.1` and fetches it — but the browser still sends the
   * page's own hostname in `Host` (`evil.com:<port>`), which is not in this
   * set. The port is always present (the daemon runs on a non-default port).
   */
  const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
    `127.0.0.1:${opts.port}`,
    `localhost:${opts.port}`,
    `[::1]:${opts.port}`,
  ])

  /**
   * DNS-rebinding defense. A request that reached us on the loopback socket
   * must carry a loopback `Host`; a rebinding page's request carries its own
   * hostname instead → refused. This complements the Origin guards
   * (`authorizeMcp`/`guardBrowserOrigin`): those stop the browser drive-by,
   * this stops the non-browser / rebinding vector. Skipped for forwarded/
   * tunnel traffic — that carries a dynamic public `Host` we can't enumerate
   * and is gated by the bearer token instead.
   */
  function validateHost(req: IncomingMessage): boolean {
    if (!isLoopback(req)) return true
    const host = (req.headers.host ?? "").toLowerCase()
    return LOOPBACK_HOSTS.has(host)
  }

  function authorize(req: IncomingMessage, res: ServerResponse): boolean {
    const auth = readAuth()
    if (auth.mode === "none") return true
    if (isLoopback(req)) return true
    if (!bearerTokenMatches(auth, bearerFromHeader(req.headers.authorization))) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "unauthorized" }))
      return false
    }
    return true
  }

  /**
   * The single gate for the P0 tunnel-auth fix (PHONE-PLAN.md "P0: security
   * fix"): once `remote_enable` (or a static `auth: {mode: "bearer"}`) puts
   * the daemon in bearer mode, EVERY non-loopback request must present that
   * exact bearer — full stop. This runs once, at the very top of the
   * request/upgrade handler, instead of being sprinkled per route, because
   * every other per-route mechanism in this file (`checkSessionsToken`'s
   * Origin-allowlist branch, `guardBrowserOrigin`, `authorizeMcp`,
   * `embedTokenTrusted`) was designed for a DIFFERENT threat — a hostile
   * *browser tab* on the user's own machine, where `Origin` is unforgeable.
   * None of that holds once a request has crossed a public tunnel: `curl`
   * sets whatever `Origin` it likes, and the widget embed token was minted
   * for a local MCP-Apps frame, never for a remote caller. So this
   * predicate runs BEFORE any of those and consults neither Origin nor
   * `?et=` — they keep doing their original (browser-CSRF / widget) job for
   * loopback traffic, but neither may stand in for the bearer here.
   *
   * Three routes are intentionally exempt (see the plan's P0 section):
   *   - `/health` — the public liveness probe.
   *   - `/inbound/:slug` — gated by its own per-endpoint HMAC secret when
   *     one is configured (`handleProviderInbound` / `verifyInboundSignature`);
   *     requiring the tunnel bearer ON TOP of that would break every
   *     provider webhook (Telegram, WhatsApp, …), which can't send it. This
   *     is `/inbound/:slug` only — the legacy slugless `POST /inbound` has
   *     no such secret and stays gated by this function.
   *   - `GET /apps/:appId/ui` (that exact static-shell route only — not
   *     `/tool-call` or `/external-blob` beneath it) — the phone must be
   *     able to load the page before it has anywhere to put the token: the
   *     phone link carries the bearer in a URL *fragment* (`#token=`,
   *     PHONE-PLAN.md P1), which browsers never send to a server, so
   *     gating the shell itself would make the link unusable. The APIs the
   *     loaded page then calls stay fully gated. The shell's own static
   *     assets (`GET /apps/:appId/ui/assets/:file`, a validated flat file
   *     name only — `isAppUiShellRequest`) share the exemption: the page's
   *     `<script src>`/`<link href>` loads can't carry the bearer either.
   *   - `POST /apps/:appId/link-auth` (AIP-53 link-token scoping,
   *     app-link-auth.ts) — same reasoning as the shell: the opener has
   *     nothing but a link token at this point, no bearer to present yet.
   *     This route's own credential is the link token + Telegram `initData`
   *     in its body, verified inside `handleAppLinkAuth`/`authorizeAppLink`
   *     — never the daemon bearer. What it RETURNS (a link-SESSION token)
   *     is itself narrowly scoped by `appLinkTunnelBypass` below, never a
   *     bearer-equivalent.
   *
   * `?et=` (the widget embed token) deliberately does NOT bypass this gate.
   * It's scoped to a local MCP-Apps host that already has `tools/call` on
   * THIS daemon (see `embedTokenTrusted`'s doc) — a guarantee that only
   * holds on loopback. Treating it as tunnel-equivalent would let anyone
   * who ever captured that value (a screenshot, a stray log line, a
   * Referer header) reach the daemon over the public internet with no
   * bearer at all. Loopback traffic is untouched either way — this whole
   * function is a no-op there — so the widget path keeps working exactly
   * as before for its real (local) use case.
   *
   * A fourth, narrower bypass (AIP-53 link-token scoping, `app-link-gate.ts`'s
   * `appLinkTunnelBypass`): a valid Telegram-identity-bound link-SESSION
   * token (minted by `app_link_mint`, exchanged via `POST
   * /apps/:appId/link-auth`) is accepted ONLY for that token's own `POST
   * /apps/:appId/tool-call` and its own session's read routes
   * (`GET /sessions/:id`, `/events`, `/events/stream`, `/capabilities`,
   * `/screencast`, `/screencast.jpg`, `/screencast.mjpg`, `/live.mjpeg`,
   * `/live/:streamId/replay.mp4`), and for
   * `GET /approvals/:id` + `POST /approvals/:id/decision/telegram`, where
   * the approvals handler enforces the `approvalId` claim and the
   * `approvals.humanTelegramIds` allow-list itself.
   * Unlike `?et=`, this one IS meant to cross the tunnel boundary (it's the
   * whole point of a link sent over Telegram) but it carries no more than
   * that single session's read access plus whatever the app's own
   * `ui.toolScope` grants, enforced again downstream
   * (`dispatchAllowlistedAppTool`'s scoped mode and per-tool ownership
   * checks for tool-call; the sessionId match itself for reads).
   */
  function tunnelBearerAllowed(
    req: IncomingMessage,
    path: string,
    method: string,
  ): boolean {
    if (isLoopback(req)) return true
    const auth = readAuth()
    if (auth.mode !== "bearer") return true
    if (path === "/health") return true
    if (opts.eventsMcp && path.startsWith("/mcp/events/")) return true
    if (/^\/inbound\/[^/]+$/.test(path)) return true
    if (isAppUiShellRequest(method, path)) return true
    if (method === "POST" && /^\/apps\/(.+)\/link-auth$/.test(path)) return true
    // Device pairing (device-access-http.ts): the pairing routes authenticate
    // themselves (an offer plus a human confirmation, or a device token).
    if (deviceRoute(method, path) !== undefined) return true
    // A device token reaches the tool-call route of an app (the route decides
    // grant, revocation and origin and answers 401/403 itself), and the session
    // reads when its grant says so.
    if (extractDeviceToken(req) !== undefined) {
      if (method === "POST" && /^\/apps\/(.+)\/tool-call$/.test(path)) return true
      if (method === "GET" && SESSION_READ_RE.test(path) && deviceMaySessionRead(req)) return true
    }
    // PARENT RELAY: the route authenticates itself with the per-session
    // relay token (short-lived, single-session-scoped, minted by this
    // daemon), exactly like `/inbound/:slug` authenticates with its own
    // HMAC: a box that cannot carry the daemon bearer must still be able to
    // report up to its host parent. POST-only, and the token gate inside
    // the route refuses anything without a valid token.
    if (method === "POST" && path === PARENT_RELAY_PATH) return true
    // CREDENTIAL RELAY: same token-authenticated exemption; the route only
    // answers for a profile the grant's allowlist names.
    if (method === "POST" && path === CREDENTIAL_RELAY_PATH) return true
    const header = req.headers.authorization
    if (bearerTokenMatches(auth, bearerFromHeader(header))) return true
    const urlStr = req.url ?? ""
    if (urlStr.includes("?")) {
      const qsToken = new URLSearchParams(
        urlStr.slice(urlStr.indexOf("?") + 1),
      ).get("token")
      if (bearerTokenMatches(auth, qsToken ?? undefined)) return true
    }
    if (appLinkTunnelBypass(req, path, method, opts.appLinkKeyPath)) return true
    return false
  }

  function rejectTunnelUnauthorized(res: ServerResponse): void {
    res.writeHead(401, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "tunnel_unauthorized",
        message:
          "This daemon is in bearer mode and the request did not arrive on " +
          "loopback. Present the tunnel bearer as `Authorization: Bearer " +
          "<token>` (or `?token=<token>` for SSE/WS) — an allowlisted " +
          "Origin or the widget embed token is not sufficient once a " +
          "request has crossed the network boundary.",
      }),
    )
  }

  /**
   * Auth gate for `/mcp`. Unlike `authorize()`, it does NOT let a browser
   * drive-by inherit the loopback bypass: `/mcp` registers `command_execute`,
   * `file_read`/`file_write`, `agent_start`, … (see index.ts's
   * `mcpServerFactory`), so a malicious web page that `fetch()`es
   * `http://127.0.0.1:<port>/mcp` must be refused even though it rides the
   * loopback socket. This is the CVE-2026-22812 class hole the `/sessions/*`
   * routes already close via `checkSessionsToken`.
   *
   * The distinguishing signal is the `Origin` header: a browser ALWAYS sets
   * it on a cross-origin `fetch`/POST and cannot forge it to a trusted value;
   * native MCP clients (the CLI, Claude Desktop's HTTP bridge, curl) send
   * none. So:
   *
   *   - `Origin` present AND not allowlisted → require a valid bearer token
   *     (which a browser can't read from runtime.json, mode 0600). No
   *     loopback bypass. Missing/invalid ⇒ 403. This branch is what blocks
   *     the drive-by that `authorize()` would otherwise wave through.
   *   - `Origin` absent, or an allowlisted Origin (localhost dev origins,
   *     any `--allow-origin`) → fall through to `authorize()`, so today's
   *     native-local-client path and trusted browser pages keep working
   *     unchanged.
   */
  function authorizeMcp(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = req.headers.origin
    if (
      typeof origin === "string" &&
      origin.length > 0 &&
      !originAllowed(origin) &&
      !embedTokenTrusted(req)
    ) {
      const auth = readAuth()
      const header = req.headers.authorization
      if (bearerTokenMatches(auth, bearerFromHeader(header))) {
        return true
      }
      res.writeHead(403, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "mcp_forbidden_origin",
          message:
            "Cross-origin browser requests to /mcp are refused. This " +
            "endpoint exposes shell + filesystem tools; a web page cannot " +
            "drive it. Add the origin to the daemon's allowlist " +
            "(`agentproto config set daemon.allowedOrigins <url>`) or present " +
            "the bearer token from <workspace>/.agentproto/runtime.json.",
        }),
      )
      return false
    }
    return authorize(req, res)
  }

  /** The request itself carries the per-boot daemon token (bearer header or
   *  `?token=`): a credential a foreign page cannot hold, whatever its Origin. */
  function presentsPerBootToken(req: IncomingMessage): boolean {
    if (!opts.token) return false
    if (req.headers.authorization === `Bearer ${opts.token}`) return true
    const urlStr = req.url ?? ""
    if (!urlStr.includes("?")) return false
    return new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1)).get("token") === opts.token
  }

  /**
   * Per-boot auth gate for mutating /sessions/* routes and the WS
   * upgrade for /sessions/:id/pty. Accepts EITHER:
   *
   *   1. `Authorization: Bearer <token>` matching the per-boot token
   *      (the CLI path — reads runtime.json mode 0600).
   *   2. A WS-upgrade query-string `?token=<token>` (browser
   *      WebSocket can't set headers; some non-browser clients use
   *      this too).
   *   3. An `Origin: <url>` header matching `allowedOrigins` — the
   *      browser path. Origin is browser-set, JS can't forge.
   *   4. A per-boot widget embed token (`?et=`).
   *   5. A same-origin GET/HEAD from a daemon-served app UI page
   *      (`sameOriginAppUiRead`), which carries no Origin at all.
   *
   * UNLIKE `authorize()`, this does NOT have a loopback bypass: the
   * threat we're defending against (browser drive-by spawning shells
   * via fetch to 127.0.0.1) IS loopback. Browsers can't read
   * runtime.json (mode 0600); a same-origin trusted page can rely on
   * its Origin instead.
   *
   * When `opts.token` is unset (older host integrations), this is a
   * no-op so existing call sites keep working.
   */
  function checkSessionsToken(req: IncomingMessage): "ok" | "missing" | "bad" {
    if (!opts.token) return "ok"

    // 1. Header bearer token.
    const header = req.headers.authorization
    const expected = `Bearer ${opts.token}`
    if (header === expected) return "ok"

    // 2. ?token=<token> in the URL (WS upgrade convenience).
    const urlStr = req.url ?? ""
    if (urlStr.includes("?")) {
      const qs = new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1))
      const qsToken = qs.get("token")
      if (qsToken && qsToken === opts.token) return "ok"
    }

    // 3. Origin allowlist (browser path).
    const origin = req.headers.origin
    if (typeof origin === "string" && originAllowed(origin)) return "ok"

    // 4. A valid per-boot widget embed token (`?et=`, see
    //    `embedTokenTrusted`) — the MCP-Apps widget path, whose blob:
    //    document has an opaque origin no allowlist can name.
    if (embedTokenTrusted(req)) return "ok"

    // 5. A same-origin read from one of the daemon's own app UI pages.
    if (sameOriginAppUiRead(req)) return "ok"

    return header ? "bad" : "missing"
  }

  /**
   * A browser GET/HEAD issued by a page the daemon itself serves under
   * `/apps/<id>/ui` (session-chat opened at `http://127.0.0.1:<port>/apps/…`).
   * Browsers send no `Origin` on a same-origin GET (fetch or `<img>`), so the
   * Origin-allowlist branch never sees one, and on loopback there is no
   * bearer either: a cold-loaded chat image
   * (`GET /sessions/:id/attachments/:file`) came back 401 and rendered broken.
   *
   * Both headers are browser-set and unforgeable from page JS:
   * `Sec-Fetch-Site: same-origin` proves the initiator is the daemon's own
   * origin, and the `Referer` path proves it is an app UI page, the same
   * pages whose POSTs already pass through their allowlisted `Origin`. So no
   * new privilege is granted. The Referer check matters: agent-made HTML
   * artifacts are served from the same origin
   * (`/sessions/:id/artifacts/:key/raw`, `img-src 'self'`) and must not read
   * other sessions' files this way. A non-browser client could forge both
   * headers, but it could forge an allowlisted `Origin` just as well; this
   * gate defends against browser drive-bys, not local processes.
   */
  function sameOriginAppUiRead(req: IncomingMessage): boolean {
    if (req.method !== "GET" && req.method !== "HEAD") return false
    if (req.headers["sec-fetch-site"] !== "same-origin") return false
    const referer = req.headers.referer
    const host = req.headers.host
    if (typeof referer !== "string" || typeof host !== "string") return false
    try {
      const ref = new URL(referer)
      return ref.host === host && ref.pathname.startsWith("/apps/")
    } catch {
      return false
    }
  }

  /**
   * A valid per-boot widget embed token (`?et=`, embed-tokens.ts) rides on
   * the request url. Treated as the equivalent of an allowlisted `Origin`
   * by every browser-facing gate (`guardBrowserOrigin`, `authorizeMcp`,
   * `checkSessionsToken`, `applyCors`): the token is minted only into the
   * daemon's own MCP-Apps panel resources, so its holder is by construction
   * an MCP-authenticated host that already has `tools/call` — no new
   * privilege is granted, only the ability to reach the same surface from a
   * context whose `Origin` is opaque (`null`). That is exactly the
   * session-chat widget's blob-frame path (packages/apps session-chat
   * panel.ts): Claude Desktop / Codex widget frames run `frame-src 'self'
   * blob: data:`, so the chat UI is fetched, re-based, and mounted as a
   * `blob:` document whose every daemon request carries `Origin: null`
   * plus this token. A hostile web page can never obtain the token (no MCP
   * access to read the resource; can't read the host's cross-origin widget
   * frame), and it dies with the daemon process.
   */
  function embedTokenTrusted(req: IncomingMessage): boolean {
    return isValidAppEmbedToken(requestEmbedToken(req))
  }

  function originAllowed(origin: string): boolean {
    // Defaults are normally in effect — `opts.allowedOrigins` extends
    // them rather than replacing. Otherwise setting one production
    // origin via config silently locks out `http://localhost:*`,
    // breaking local dev. Users who genuinely want a curated list
    // (shared host, paranoid local-only ports) set `strictOrigins:true`
    // which drops the defaults entirely.
    const list = opts.strictOrigins
      ? (opts.allowedOrigins ?? [])
      : [...DEFAULT_ALLOWED_ORIGINS, ...(opts.allowedOrigins ?? [])]
    for (const pattern of list) {
      if (pattern === origin) return true
      // `http://localhost:*` style: match the host prefix, any port.
      if (pattern.endsWith(":*")) {
        const prefix = pattern.slice(0, -2) // drop ":*"
        if (origin === prefix || origin.startsWith(prefix + ":")) return true
      }
    }
    return false
  }

  const SESSIONS_TOKEN_HINT =
    `The expected token is the "token" field of <workspace>/.agentproto/runtime.json ` +
    `(the workspace the daemon was started in; rewritten on every boot). ` +
    `The agentproto CLI reads it on its own; any other HTTP client must send it as ` +
    `\`Authorization: Bearer <token>\`.`

  function rejectUnauthorizedSession(
    req: IncomingMessage,
    res: ServerResponse,
    kind: "missing" | "bad",
  ): void {
    const origin = req.headers.origin ?? null
    const allowList = opts.strictOrigins
      ? (opts.allowedOrigins ?? [])
      : [...DEFAULT_ALLOWED_ORIGINS, ...(opts.allowedOrigins ?? [])]
    res.writeHead(401, { "content-type": "application/json" })
    const message =
      kind === "missing"
        ? origin
          ? `Origin "${origin}" not in the daemon's allowlist, and no Bearer token sent. ` +
            `Either add it (\`agentproto config set daemon.allowedOrigins ${origin}\` then restart the daemon), ` +
            `or send \`Authorization: Bearer <token>\`. ${SESSIONS_TOKEN_HINT}`
          : `Authorization: Bearer <token> required on mutating /sessions/* routes. ${SESSIONS_TOKEN_HINT} ` +
            `(Browser callers can use an Origin in the allowlist instead.)`
        : `Invalid bearer token. The daemon regenerated its token on its last boot, so re-read it. ${SESSIONS_TOKEN_HINT}`
    res.end(
      JSON.stringify({
        error: "sessions_unauthorized",
        message,
        // Debug data so a UI / network-tab inspection points the user
        // straight at the fix without needing the daemon's stderr.
        rejectedOrigin: origin,
        allowedOrigins: allowList,
        // We never echo the token; only the absence-or-presence flag.
        receivedAuthHeader: typeof req.headers.authorization === "string",
      }),
    )
  }

  // Bureau-backed `.jpg` for a session id that is not a chrome-live browser
  // descriptor (one cache per server, see session-screencast.ts).
  const sessionScreencast =
    opts.sessionScreencast ??
    createSessionScreencastReader({
      callImportedTool: opts.appToolCallDeps?.callImportedTool,
    })

  /**
   * Returns true when this `path` + `method` is a mutating /sessions/*
   * route that should require the per-boot token. Kept narrow: GETs
   * (list, get, SSE stream) stay open for read-only telemetry from
   * existing tools that haven't learned about the token yet.
   */
  // The daemon live relay of a session's Bureau tab (session-live-relay.ts):
  // one cap and one remembered-streams map per server.
  const sessionLiveRelay =
    opts.sessionLiveRelay ??
    createSessionLiveRelay({
      callImportedTool: opts.appToolCallDeps?.callImportedTool,
    })

  /** The screencast spellings and the live relay pair: the `/sessions/:id`
   *  reads that carry the pixels of a browser tab, so gated like a mutating
   *  route whatever the method. */
  function isScreencastSessionsRoute(path: string): boolean {
    return /^\/sessions\/[^/]+\/(?:screencast(?:\.(?:jpg|mjpg))?|live\.mjpeg|live\/[^/]+\/replay\.mp4)$/.test(path)
  }

  function isMutatingSessionsRoute(method: string, path: string): boolean {
    if (!path.startsWith("/sessions")) return false
    if (method === "POST" || method === "DELETE" || method === "PUT" || method === "PATCH") {
      return true
    }
    return false
  }

  /**
   * Gate for a non-GET request to a route family outside `/sessions/*`
   * (`/remote/*`, `/tunnels*`): the same checks the mutating `/sessions/*`
   * routes get. A foreign browser Origin is refused unless it carries the
   * bearer, then the per-boot token (or an allowlisted Origin) is required,
   * and a POST / PUT / PATCH must be JSON so a cross-origin `text/plain`
   * "simple" request, which needs no preflight, cannot reach the handler.
   * Returns true when it already wrote a refusal.
   */
  function refuseUnlessAuthorizedWrite(
    req: IncomingMessage,
    res: ServerResponse,
    label: string,
  ): boolean {
    if ((req.method ?? "GET") === "GET") return false
    if (guardBrowserOrigin(req, res)) return true
    const gate = checkSessionsToken(req)
    if (gate !== "ok") {
      rejectUnauthorizedSession(req, res, gate)
      return true
    }
    const method = req.method
    if ((method === "POST" || method === "PUT" || method === "PATCH") && !isJsonContentType(req)) {
      res.writeHead(415, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "unsupported_media_type",
          message: `Writes to ${label} must send \`content-type: application/json\`.`,
        }),
      )
      return true
    }
    return false
  }

  // stderr is a launchd-redirected regular file, so every console.error is
  // a SYNCHRONOUS disk write on the event loop. An ungated line per failed
  // probe (clients retry precisely when they're already failing) is both a
  // log flood and a genuine stall risk under ~dozens of concurrent
  // sessions — first failure logs immediately, then ≤1 line/min with a
  // suppressed count.
  const mcpErrorLogGate = createReconnectLogGate()
  const mcpProtocolVersionLogGate = createReconnectLogGate()

  /**
   * The SDK (1.30.x) rejects any `mcp-protocol-version` request header
   * outside its own `SUPPORTED_PROTOCOL_VERSIONS` with a 400 — including a
   * header that's simply NEWER than this SDK knows about, e.g. an updated
   * client sending `2026-07-28` against an SDK whose latest known version
   * is `2025-11-25` (`webStandardStreamableHttp.js`'s `validateProtocolVersion`,
   * reached from every verb since `StreamableHTTPServerTransport` delegates
   * to it for GET/POST/DELETE alike). Per spec the version is negotiated at
   * `initialize`, not enforced header-by-header — a value newer than
   * anything we support should be served at our latest rather than bounced.
   * Rewriting the header before the transport parses it is the smallest
   * fix that doesn't touch `initialize` negotiation itself. An unsupported
   * value that ISN'T newer (a typo, a version this SDK dropped) is left
   * alone so the transport's real 400 still fires.
   */
  function coerceUnsupportedProtocolVersionHeader(req: IncomingMessage): void {
    const headerValue = req.headers["mcp-protocol-version"]
    const version = Array.isArray(headerValue) ? headerValue[0] : headerValue
    if (typeof version !== "string") return
    if ((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)) return
    if (version <= LATEST_PROTOCOL_VERSION) return
    const line = mcpProtocolVersionLogGate.onFailure(
      `mcp:protocol-version:${version}`,
      `[mcp] client sent protocol version "${version}", newer than this SDK's ` +
        `${LATEST_PROTOCOL_VERSION} — treating request as ${LATEST_PROTOCOL_VERSION}`,
    )
    if (line) console.debug(line)
    req.headers["mcp-protocol-version"] = LATEST_PROTOCOL_VERSION
    // `@hono/node-server` (which `StreamableHTTPServerTransport` uses to
    // bridge Node's HTTP API to the Fetch API the SDK's version check
    // actually reads) builds its Headers from `req.rawHeaders`, NOT the
    // parsed `req.headers` object above — so that assignment alone is
    // invisible to the transport. Rewrite the raw pair too, matching
    // case-insensitively since `rawHeaders` preserves the wire casing.
    const rawHeaders = req.rawHeaders
    for (let i = 0; i < rawHeaders.length - 1; i += 2) {
      if (rawHeaders[i]?.toLowerCase() === "mcp-protocol-version") {
        rawHeaders[i + 1] = LATEST_PROTOCOL_VERSION
      }
    }
  }

  /**
   * The SDK's stateless `StreamableHTTPServerTransport` refuses a POST whose
   * `Accept` header does not advertise BOTH `application/json` and
   * `text/event-stream` with a 406, then answers in SSE mode by default. An
   * MCP Apps host that opens the transport the modern way (Accept:
   * application/json, no SSE) is bounced before its tool call ever runs, and
   * a host that reads the SSE envelope as strict JSON-RPC treats the closed
   * stream as a transport fault (the observed "Transport closed" on a
   * follow-up `tools/call`). For that JSON-only Accept, `serveMcp` switches
   * the transport to a plain JSON body (`enableJsonResponse`) and widens the
   * header here so the SDK's check passes. Legacy clients that already accept
   * `text/event-stream` keep the SSE path untouched. Rewriting both the
   * parsed header and the raw pair mirrors
   * {@link coerceUnsupportedProtocolVersionHeader}; `@hono/node-server`
   * builds its Headers from `req.rawHeaders`, not `req.headers`.
   *
   * Returns true when the Accept was JSON-only and had to be widened, which
   * is the signal `serveMcp` uses to enable the JSON response mode.
   */
  function coerceJsonOnlyAccept(req: IncomingMessage): boolean {
    const headerValue = req.headers["accept"]
    const accept = Array.isArray(headerValue) ? headerValue.join(",") : headerValue
    if (typeof accept !== "string") return false
    if (!/application\/json/i.test(accept) || /text\/event-stream/i.test(accept)) return false
    const widened = `${accept}, text/event-stream`
    req.headers["accept"] = widened
    const rawHeaders = req.rawHeaders
    for (let i = 0; i < rawHeaders.length - 1; i += 2) {
      if (rawHeaders[i]?.toLowerCase() === "accept") {
        rawHeaders[i + 1] = widened
      }
    }
    return true
  }

  /**
   * Drive one MCP request over a fresh server+transport pair, per the
   * SDK's stateless pattern. Sharing either across requests breaks after
   * the first one because `Protocol.connect` rejects re-attachment.
   * Shared by `/mcp` and the scoped `/mcp/orchestrator` endpoint.
   */
  async function serveMcp(
    req: IncomingMessage,
    res: ServerResponse,
    server: McpServer,
    observedSessionId?: string,
    parsedBody?: unknown,
  ): Promise<void> {
    // Read BEFORE the coercion below rewrites it: the observer reports the era
    // the client actually asked for.
    const rawVersionHeader = req.headers["mcp-protocol-version"]
    const clientProtocolVersion = Array.isArray(rawVersionHeader) ? rawVersionHeader[0] : rawVersionHeader
    coerceUnsupportedProtocolVersionHeader(req)
    // JSON-only Accept widening + JSON response mode are POST-only: a GET's
    // SSE stream is its own negotiation and must keep the SDK's 406 for a
    // client that doesn't accept `text/event-stream`.
    const jsonResponse = req.method === "POST" ? coerceJsonOnlyAccept(req) : false
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      ...(jsonResponse ? { enableJsonResponse: true } : {}),
    })
    // `onerror` is an unofficial SDK hook — guard before assigning so
    // a future SDK rename doesn't silently drop transport error logs.
    const transportInternal = transport as unknown as Record<string, unknown>
    if ("onerror" in (transport as object)) {
      transportInternal["onerror"] = (err: unknown) => {
        const line = mcpErrorLogGate.onFailure(
          "mcp:transport.onerror",
          `[mcp transport.onerror] ${err instanceof Error ? err.message : String(err)}`,
        )
        if (line) console.error(line)
      }
    }

    res.on("close", () => {
      void transport.close()
      void server.close()
    })

    const observations = observedSessionId ? opts.mcpObservations : undefined
    let sawMessage = false
    try {
      await server.connect(transport)
      if (observations && observedSessionId) {
        observations.observe(transport, {
          sessionId: observedSessionId,
          ...(clientProtocolVersion ? { clientProtocolVersion } : {}),
        })
        const innerOnMessage = transport.onmessage
        transport.onmessage = (message, extra) => {
          sawMessage = true
          innerOnMessage?.(message, extra)
        }
      }
      await (parsedBody !== undefined
        ? transport.handleRequest(req, res, parsedBody)
        : transport.handleRequest(req, res))
      if (observations && observedSessionId && !sawMessage && req.method === "POST" && res.statusCode >= 400) {
        observations.recordHttpError(observedSessionId, res.statusCode)
      }
    } catch (err) {
      const line = mcpErrorLogGate.onFailure(
        "mcp:handleRequest",
        `[mcp] handleRequest threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      )
      if (line) console.error(line)
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: "mcp_transport_failed",
            message: err instanceof Error ? err.message : String(err),
          }),
        )
      }
    }
  }

  /** Mirrors `parseToolListQuery` for the `deferred` query param
   *  (harness-parity item 3) — see `mcpServerFactory`'s doc for the wire
   *  contract. `"1"`/`"true"` ⇒ `true`, `"0"`/`"false"` ⇒ `false`, anything
   *  else (including absent) ⇒ `undefined` (no override). */
  function parseDeferredQuery(url: string): boolean | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("deferred")
    if (raw === "1" || raw === "true") return true
    if (raw === "0" || raw === "false") return false
    return undefined
  }

  function parseToolListQuery(url: string, param: "denyTools" | "allowTools"): Set<string> | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get(param)
    if (!raw) return undefined
    const names = raw.split(",").map(s => s.trim()).filter(Boolean)
    return names.length > 0 ? new Set(names) : undefined
  }

  /** `?profile=core,apps`: named MCP surface profiles (tool-profiles.ts).
   *  Comma-separated and order-independent; validation/fallback lives in
   *  `resolveToolProfileSelection` (index.ts), so an unknown name here is
   *  passed through rather than silently treated as a full surface. */
  function parseProfileQuery(url: string): string[] | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("profile")
    if (!raw) return undefined
    const names = raw.split(",").map(s => s.trim()).filter(Boolean)
    return names.length > 0 ? names : undefined
  }

  /** Mirrors `parseToolListQuery` for the `callerSessionId` query param
   *  (PR 7 / Gap 7) — see `mcpServerFactory`'s doc for the wire contract. */
  function parseCallerSessionIdQuery(url: string): string | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("callerSessionId")
    return raw && raw.length > 0 ? raw : undefined
  }

  /** The header twin of `parseCallerSessionIdQuery`; see
   *  `CALLER_SESSION_ID_HEADER` (sessions.ts).
   *
   *  The query is the historical carrier of the caller's identity, but a URL
   *  query is fragile: a client (or an intermediary) that rebuilds the mount
   *  URL drops it, and the session goes anonymous to the gateway: no
   *  `message_parent` (it cannot identify its caller), and no auto-parent
   *  for the spawns it makes (they land as depth-0 orphans). The header
   *  travels with the request whatever the client does to the URL, so the
   *  identity is read from whichever carrier survived. The QUERY WINS when
   *  both are present (it is the form the trust checks already read), and
   *  the header is honoured on the same trust footing as a query claim
   *  (loopback socket or a valid daemon bearer; see `externalClaimTrusted`).
   */
  function parseCallerSessionIdHeader(req: IncomingMessage): string | undefined {
    const raw = req.headers[CALLER_SESSION_ID_HEADER]
    const value = Array.isArray(raw) ? raw[0] : raw
    if (!value) return undefined
    const trimmed = value.trim()
    if (!trimmed || !/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return undefined
    return trimmed
  }

  /** `x-agentproto-claude-session`: the real Claude Code session id, set by the
   *  stdio bridge from `CLAUDE_CODE_SESSION_ID`. Same charset as `cc:` addresses. */
  function parseClaudeSessionHeader(req: IncomingMessage): string | undefined {
    const raw = req.headers[CLAUDE_SESSION_HEADER]
    const value = (Array.isArray(raw) ? raw[0] : raw)?.trim()
    return value && /^[A-Za-z0-9._-]{1,128}$/.test(value) ? value : undefined
  }

  /** The caller's session id for this request: the trusted query claim, else
   *  the identity header (same trust rules; see `externalClaimTrusted`). */
  function resolveCallerSessionId(req: IncomingMessage): string | undefined {
    const fromQuery = parseCallerSessionIdQuery(req.url ?? "")
    // The bridge's attested Claude Code session wins over the shared
    // `claude-desktop` identity (and over no identity): the call is then the
    // real `cc:<id>` row, the same one the hooks touch. Any other claimed
    // identity (a daemon session, a different external id) is left alone.
    if ((fromQuery === undefined || fromQuery === SHARED_CLAUDE_DESKTOP_ID) && externalClaimTrusted(req)) {
      const attested = parseClaudeSessionHeader(req)
      if (attested) return `cc:${attested}`
    }
    if (fromQuery) return resolveCodexThreadClaim(fromQuery, opts.sessions)
    if (!externalClaimTrusted(req)) return undefined
    return resolveCodexThreadClaim(parseCallerSessionIdHeader(req), opts.sessions)
  }

  // ── Caller identity observation (ts#2165 step 5) ──────────────────
  // Counts, per process, how callers identify themselves: a daemon-minted
  // session token (`SESSION_TOKEN_HEADER`) that backs the claim, one that
  // contradicts it, an unknown token, a bare claim, or nothing. In shadow
  // mode NOTHING here changes how a request is handled; in enforce mode
  // `enforceCallerIdentity` refuses from the same classification, so the
  // counters and the refusals can never disagree.
  const identityCounters = emptyIdentityCounters()
  const identityRefused = emptyIdentityCounters()
  const identityByRoute: Record<string, IdentityCounters> = {}
  const claimOnlyByClass: Record<ClaimOnlyClass, number> = { external: 0, delivered: 0, undelivered: 0, unknown: 0 }
  const identityObservations = opts.identity?.observations
  const identityBase = identityObservations ? loadIdentityObservations(identityObservations.path) : undefined
  const identityBootedAt = new Date().toISOString()
  /** The first boot ever recorded (from the file), else this boot. */
  const identitySince = identityBase?.since ?? identityBootedAt
  const identityBoots: IdentityBoot[] = [
    ...(identityBase?.boots ?? []),
    { at: identityBootedAt, ...(opts.meta.build?.sha ? { build: opts.meta.build.sha } : {}) },
  ].slice(-IDENTITY_BOOTS_MAX)
  let identityDirty = false
  /** Persisted base plus this process's live counters. */
  function identityTotals(): IdentityTotals {
    return addIdentityTotals(identityBase?.totals ?? emptyIdentityTotals(), {
      counters: identityCounters,
      refused: identityRefused,
      byRoute: identityByRoute,
      claimOnlyByClass,
    })
  }
  function flushIdentityObservations(): void {
    if (!identityObservations) return
    saveIdentityObservations(identityObservations.path, {
      version: 1,
      since: identitySince,
      totals: identityTotals(),
      boots: identityBoots,
    })
    identityDirty = false
  }
  flushIdentityObservations()
  const identityFlushTimer = identityObservations
    ? setInterval(() => {
        if (identityDirty) flushIdentityObservations()
      }, identityObservations.flushMs ?? 30_000)
    : undefined
  identityFlushTimer?.unref()
  const identityLogged = new Set<string>()
  const identityObserved = new WeakMap<IncomingMessage, Promise<IdentityObservation | undefined>>()
  let identityClassifyFailureLogged = false

  /** What a claim without token names (AIP-46 rules 7 and 8): an external
   *  label, a host-spawned session the token was delivered to, one it could
   *  not be delivered to (adapter or placement, or spawned while `off`), or
   *  an id the registry does not know. */
  function claimOnlyClassOf(claim: string): ClaimOnlyClass {
    return claimClassOf(claim, opts.sessions?.get(claim))
  }

  /** Observe one request's caller identity, at most once per request (a
   *  second call returns the first classification). Never throws and never
   *  touches the request or the response; no token is ever logged. */
  function observeCallerIdentity(req: IncomingMessage, route: string): Promise<IdentityObservation | undefined> {
    let observed = identityObserved.get(req)
    if (!observed) {
      observed = classifyCallerIdentity(req, route)
      identityObserved.set(req, observed)
    }
    return observed
  }

  async function classifyCallerIdentity(req: IncomingMessage, route: string): Promise<IdentityObservation | undefined> {
    try {
      if (!opts.identity) return undefined
      // The raw claim, whatever its trust: the point is to count claims.
      const claim = parseCallerSessionIdQuery(req.url ?? "") ?? parseCallerSessionIdHeader(req)
      const rawHeader = req.headers[SESSION_TOKEN_HEADER]
      const token = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader)?.trim() || undefined
      const mode = await opts.identity.mode()
      if (mode === "off") return undefined
      const tokenSession = token ? verifySessionToken(token) : undefined
      const kind: IdentityKind = token
        ? tokenSession === undefined
          ? "invalid_token"
          : claim === undefined || claim === tokenSession
            ? "verified"
            : "mismatch"
        : claim !== undefined
          ? "claim_only"
          : "anonymous"
      const claimClass = kind === "claim_only" && claim !== undefined ? claimOnlyClassOf(claim) : undefined
      const routeClass = identityRouteClass(route)
      identityCounters[kind]++
      identityDirty = true
      ;(identityByRoute[routeClass] ??= emptyIdentityCounters())[kind]++
      if (claimClass) claimOnlyByClass[claimClass]++
      if (kind === "claim_only" || kind === "mismatch" || kind === "invalid_token") {
        const key = `${kind}|${claim ?? ""}|${route}`
        if (!identityLogged.has(key) && identityLogged.size < IDENTITY_LOG_KEYS_MAX) {
          identityLogged.add(key)
          console.warn(
            `[identity] ${kind.replace("_", "-")} caller=${claim ?? "-"}` +
              (kind === "mismatch" ? ` token-session=${tokenSession}` : "") +
              ` route=${route}` +
              (claimClass ? ` class=${claimClass}` : ""),
          )
        }
      }
      return { mode, kind, ...(claimClass ? { claimClass } : {}) }
    } catch (err) {
      // Observation must never fail a request. In enforce mode a failure
      // here is fail-open, so say so once rather than silently not refusing.
      if (!identityClassifyFailureLogged) {
        identityClassifyFailureLogged = true
        console.warn(
          `[identity] caller classification failed; requests stay unidentified and enforce mode cannot refuse them: ` +
            (err instanceof Error ? err.message : String(err)),
        )
      }
      return undefined
    }
  }

  /**
   * The enforce-mode gate (AIP-46 §Session principals). Observes the request
   * (once) and, when the mode is `"enforce"`, refuses with 403 before the
   * handler acts: an invalid token (rule 4) and a claim without token naming
   * a session the token was delivered to (rules 3 and 8) are
   * `identity_unverified`, a token whose session differs from the claim is
   * `identity_mismatch` (rule 3). Never refuses an anonymous or verified
   * caller, an external label (rule 7), or a claim naming a session the
   * daemon could not deliver a token to (rule 8). Returns true when it
   * refused. The body names no token, hash or session id.
   */
  async function enforceCallerIdentity(req: IncomingMessage, res: ServerResponse, route: string): Promise<boolean> {
    if (!opts.identity) return false
    // Read the (cached) mode before classifying: outside enforce mode the
    // observation stays fire-and-forget, so shadow costs no awaited work.
    if ((await opts.identity.mode()) !== "enforce") {
      void observeCallerIdentity(req, route)
      return false
    }
    const obs = await observeCallerIdentity(req, route)
    if (!obs || obs.mode !== "enforce") return false
    const refusal =
      obs.kind === "mismatch"
        ? {
            error: "identity_mismatch",
            message: "the caller session claim names a session other than the one its session token was minted for",
          }
        : obs.kind === "invalid_token"
          ? { error: "identity_unverified", message: "the session token presented is malformed, unknown or revoked" }
          : obs.kind === "claim_only" && obs.claimClass === "delivered"
            ? {
                error: "identity_unverified",
                message: "the request claims a daemon-spawned session without that session's token",
              }
            : undefined
    if (!refusal) return false
    identityRefused[obs.kind]++
    identityDirty = true
    res.writeHead(403, { "content-type": "application/json" })
    res.end(JSON.stringify(refusal))
    return true
  }

  /** The session a valid session token on the request was minted for. */
  function credentialSessionOf(req: IncomingMessage): string | undefined {
    const raw = req.headers[SESSION_TOKEN_HEADER]
    const token = (Array.isArray(raw) ? raw[0] : raw)?.trim() || undefined
    return token ? verifySessionToken(token) : undefined
  }

  /** The routes that read the caller identity get it through this wrapper,
   *  which observes the request first (once). Each of them is also behind
   *  `enforceCallerIdentity`, see `IDENTITY_GATED_SESSION_ROUTES`. */
  function resolveCallerSessionIdObserved(req: IncomingMessage): string | undefined {
    void observeCallerIdentity(req, (req.url ?? "/").split("?")[0] ?? "/")
    return resolveCallerSessionId(req)
  }

  /** Mirrors `parseCallerSessionIdQuery` for the `origin` query param
   *  (#session-visibility) — the connecting client's source label
   *  (cowork/vscode/codex/cron). A non-session bridge client that omits a
   *  `?callerSessionId=` still names itself here, so a spawn it makes is
   *  stamped with an origin instead of landing as a bare root. See
   *  `mcpServerFactory`'s doc for the wire contract. */
  function parseOriginQuery(url: string): string | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("origin")
    return raw && raw.length > 0 ? raw : undefined
  }

  /** Mirrors `parseCallerSessionIdQuery` for the `surface` query param —
   *  see `RuntimeHttpServerOptions.mcpServerFactory`'s doc on `surface`. */
  function parseSurfaceQuery(url: string): string | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("surface")
    return raw && raw.length > 0 ? raw : undefined
  }

  /** `?host=<label>` on an `/mcp` URL: the connecting client's product
   *  (`claude-desktop`, `claude-cli`). Present only on connections the
   *  daemon did not spawn — it is what lets an unknown `callerSessionId`
   *  register as an `external` session instead of failing `no_caller_identity`. */
  function parseHostQuery(url: string): string | undefined {
    const qIdx = url.indexOf("?")
    if (qIdx === -1) return undefined
    const raw = new URLSearchParams(url.slice(qIdx + 1)).get("host")
    return raw && /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : undefined
  }

  /** The `?callerSessionId=` / `?host=` pair is an identity CLAIM, not proof:
   *  any local process can assert any id. It is honoured only where that
   *  claim is already as trustworthy as the rest of the MCP surface — a true
   *  loopback socket (no proxy headers) or a valid daemon bearer. A request
   *  that arrived through a tunnel without the bearer never registers or
   *  refreshes an external session. */
  function externalClaimTrusted(req: IncomingMessage): boolean {
    if (isLoopback(req)) return true
    const auth = readAuth()
    if (auth.mode !== "bearer") return false
    if (bearerTokenMatches(auth, bearerFromHeader(req.headers.authorization))) return true
    const qsToken = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("token")
    return bearerTokenMatches(auth, qsToken ?? undefined)
  }

  // console.error on purpose: stderr is the daemon.log file (see above).
  const attestationLog = createAttestationLogGate(line => console.error(line))

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authorizeMcp(req, res)) return
    {
      const rawHeader = req.headers[CLAUDE_SESSION_HEADER]
      attestationLog(
        classifyAttestation({
          header: Array.isArray(rawHeader) ? rawHeader[0] : rawHeader,
          query: parseCallerSessionIdQuery(req.url ?? ""),
          shared: SHARED_CLAUDE_DESKTOP_ID,
          trusted: externalClaimTrusted(req),
        }),
      )
    }
    if (await enforceCallerIdentity(req, res, "/mcp")) return
    {
      const claimed = resolveCallerSessionId(req)
      if (claimed && opts.sessions && /^[A-Za-z0-9._:-]{1,128}$/.test(claimed) && externalClaimTrusted(req)) {
        opts.sessions.touchExternal({
          id: claimed,
          // An attested `cc:` row is created like the hook does when it is new;
          // the host label falls back to `claude-desktop` (the hook's host label) if the URL names none.
          host: parseHostQuery(req.url ?? "") ?? (claimed.startsWith("cc:") ? "claude-desktop" : undefined),
        })
      }
    }
    const denyTools = parseToolListQuery(req.url ?? "", "denyTools")
    const allowTools = parseToolListQuery(req.url ?? "", "allowTools")
    const callerSessionId = resolveCallerSessionId(req)
    const origin = parseOriginQuery(req.url ?? "")
    const deferred = parseDeferredQuery(req.url ?? "")
    const profile = parseProfileQuery(req.url ?? "")
    const surface = parseSurfaceQuery(req.url ?? "")
    // Security boundary (approval-cards): a daemon-spawned session's
    // self-ref connection (`callerSessionId`) must NEVER reach the
    // approval-cards surface — that surface exists only for a human-facing
    // MCP Apps host (Claude Desktop via `install-mcp --approvals`), and an agent CLI
    // that can read `ui://` resources and call app-only tools would
    // otherwise mint its own approval ticket and self-approve. Refuse
    // outright rather than silently building a card-less server, so a
    // misconfigured spawn fails loudly instead of looking like it worked.
    if (surface === "approval-cards" && callerSessionId) {
      res.writeHead(403, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "forbidden_surface",
          message: "the approval-cards MCP surface is not available to daemon-spawned sessions",
        }),
      )
      return
    }
    const buildServer = () =>
      opts.mcpServerFactory(
        denyTools,
        callerSessionId,
        origin,
        deferred,
        allowTools,
        surface,
        credentialSessionOf(req),
        profile,
        requestHttpBaseUrl(req),
      )

    const modernEnabled =
      opts.mcpModern?.enabled === undefined
        ? true
        : typeof opts.mcpModern.enabled === "function"
          ? await opts.mcpModern.enabled()
          : opts.mcpModern.enabled

    if (!modernEnabled) {
      await serveMcp(req, res, await buildServer(), callerSessionId)
      return
    }

    const rawVersionHeader = req.headers["mcp-protocol-version"]
    const headerVersion =
      rawVersionHeader === undefined
        ? undefined
        : (Array.isArray(rawVersionHeader) ? rawVersionHeader.join(", ") : rawVersionHeader).trim()
    const isModernHeader = headerVersion === MODERN_PROTOCOL_VERSION

    const sendModernJson = (status: number, headers: Record<string, string>, body?: string): void => {
      if (callerSessionId && opts.mcpObservations && status >= 400) {
        opts.mcpObservations.recordHttpError(callerSessionId, status)
      }
      if (res.writableEnded || res.destroyed) return
      res.writeHead(status, { "cache-control": "no-store", ...headers })
      res.end(body)
    }

    const serveModern = async (rawBody: string, observedVersion?: string): Promise<void> => {
      const controller = new AbortController()
      res.on("close", () => {
        if (!res.writableEnded) controller.abort()
      })
      let observedRpc = false
      const versionForObserver = observedVersion ?? headerVersion
      const humanGate =
        typeof opts.mcpModern?.humanGate === "function"
          ? await opts.mcpModern.humanGate()
          : opts.mcpModern?.humanGate
      const tasks =
        typeof opts.mcpModern?.tasks === "function" ? await opts.mcpModern.tasks() : opts.mcpModern?.tasks
      const eventsStream = await opts.mcpModern?.eventsStream?.(callerSessionId !== undefined ? { callerSessionId } : {})
      const out = await handleModernRequest(
        {
          method: req.method ?? "GET",
          headers: req.headers as Record<string, string | string[] | undefined>,
          body: rawBody,
        },
        {
          createServer: async () => {
            const server = await buildServer()
            await opts.mcpModern?.decorateServer?.(server, callerSessionId !== undefined ? { callerSessionId } : {})
            return server
          },
          protocolVersions: [MODERN_PROTOCOL_VERSION],
          advertisedVersions: GATEWAY_ADVERTISED_VERSIONS,
          extensions: opts.mcpModern?.extensions ?? {},
          ...(tasks ? { tasks } : {}),
          ...(eventsStream ? { eventsStream } : {}),
          ...(opts.mcpModern?.cachePolicy ? { cachePolicy: opts.mcpModern.cachePolicy } : {}),
          ...(humanGate ? { humanGate } : {}),
          ...(callerSessionId !== undefined ? { callerSessionId } : {}),
          ...(callerSessionId && opts.mcpObservations
            ? {
                onObserved: (method, response) => {
                  observedRpc = true
                  opts.mcpObservations!.recordResult(
                    callerSessionId,
                    method,
                    response as { result?: unknown; error?: { code?: unknown; message?: unknown } },
                    versionForObserver,
                  )
                },
              }
            : {}),
          signal: controller.signal,
        },
      )
      if (callerSessionId && opts.mcpObservations && !observedRpc && out.status >= 400) {
        opts.mcpObservations.recordHttpError(callerSessionId, out.status)
      }
      await writeModernResponse(res, out, controller.signal)
    }

    // Non-POST verbs (GET, DELETE, ...) take the modern path only when the header names a modern version.
    if (req.method !== "POST") {
      if (isModernHeader) {
        await serveModern("")
        return
      }
      await serveMcp(req, res, await buildServer(), callerSessionId)
      return
    }

    const readCappedBody = async (
      cap: number,
    ): Promise<{ ok: true; text: string; size: number } | { ok: false }> => {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buf.length
        if (size > cap) return { ok: false }
        chunks.push(buf)
      }
      return { ok: true, text: Buffer.concat(chunks).toString("utf8"), size }
    }

    // Header-first dispatch without inspecting the body.
    if (isModernHeader) {
      const bodyResult = await readCappedBody(MODERN_MCP_BODY_CAP)
      if (!bodyResult.ok) {
        sendModernJson(413, { "content-type": "application/json" }, JSON.stringify({ error: "body_too_large" }))
        return
      }
      await serveModern(bodyResult.text)
      return
    }

    // Non-JSON content types cannot be a modern JSON-RPC request; delegate directly to legacy without draining.
    const rawContentType = req.headers["content-type"]
    const contentType = Array.isArray(rawContentType) ? rawContentType.join(", ") : rawContentType
    if (!isModernJsonContentType(contentType)) {
      await serveMcp(req, res, await buildServer(), callerSessionId)
      return
    }

    // Single-read body buffer: decide era once and hand parsedBody to legacy when falling back.
    const LEGACY_MCP_BODY_CAP = 4 * 1024 * 1024
    const bodyResult = await readCappedBody(LEGACY_MCP_BODY_CAP)
    if (!bodyResult.ok) {
      sendModernJson(
        413,
        { "content-type": "application/json" },
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: `Request body must not exceed ${LEGACY_MCP_BODY_CAP} bytes` },
          id: null,
        }),
      )
      return
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(bodyResult.text)
    } catch {
      const line = mcpErrorLogGate.onFailure(
        "mcp:transport.onerror",
        "[mcp transport.onerror] Parse error: Invalid JSON",
      )
      if (line) console.error(line)
      sendModernJson(
        400,
        { "content-type": "application/json" },
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Parse error: Invalid JSON" },
          id: null,
        }),
      )
      return
    }

    const isPlainObj = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v)
    let routeModern = false
    let metaVersion: string | undefined
    if (isPlainObj(parsedBody)) {
      const rpcMethod = typeof parsedBody.method === "string" ? parsedBody.method : undefined
      const params = isPlainObj(parsedBody.params) ? parsedBody.params : undefined
      const meta = params && isPlainObj(params._meta) ? params._meta : undefined
      metaVersion =
        meta && typeof meta[META_PROTOCOL_VERSION] === "string" ? (meta[META_PROTOCOL_VERSION] as string) : undefined
      if ((rpcMethod !== undefined && MODERN_ONLY_METHODS.has(rpcMethod) && meta !== undefined) || metaVersion !== undefined) {
        routeModern = true
      }
    }

    if (routeModern) {
      if (bodyResult.size > MODERN_MCP_BODY_CAP) {
        sendModernJson(413, { "content-type": "application/json" }, JSON.stringify({ error: "body_too_large" }))
        return
      }
      await serveModern(bodyResult.text, headerVersion ?? metaVersion)
      return
    }

    await serveMcp(req, res, await buildServer(), callerSessionId, parsedBody)
  }

  /**
   * Scoped orchestrator sub-gateway (WP2). Mounted at
   * `/mcp/orchestrator`. CRITICALLY this does NOT call `authorize()`:
   * the loopback bypass that makes `/mcp` open to any local process is
   * exactly what we must not inherit here — a child gets the
   * orchestration subset ONLY by presenting a valid scope-token. The
   * token arrives via `?scope=<token>` (the injected URL form) or the
   * `X-Orchestrator-Scope` header.
   */
  async function handleOrchestratorMcp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!opts.orchestratorMcpServerFactory || !opts.verifyOrchestratorScope) {
      res.writeHead(501, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "orchestrator_gateway_not_configured",
          message:
            "The daemon was started without the scoped orchestrator " +
            "sub-gateway. Wire `orchestratorMcpServerFactory` + " +
            "`verifyOrchestratorScope` in createGateway.",
        }),
      )
      return
    }
    const urlStr = req.url ?? ""
    let token: string | null = null
    if (urlStr.includes("?")) {
      token = new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1)).get(
        "scope",
      )
    }
    if (!token) {
      const headerTok = req.headers["x-orchestrator-scope"]
      if (typeof headerTok === "string") token = headerTok
    }
    const scope = opts.verifyOrchestratorScope(token)
    if (!scope) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "orchestrator_scope_required",
          message:
            "A valid scope-token is required on /mcp/orchestrator " +
            "(pass `?scope=<token>` or the `X-Orchestrator-Scope` header). " +
            "Unlike /mcp, this endpoint has no loopback bypass.",
        }),
      )
      return
    }
    const server = await opts.orchestratorMcpServerFactory(scope)
    await serveMcp(req, res, server)
  }

  /** Aborted by `stop()`: every open `events/stream` writes its final frame, then ends. */
  const streamsClosing = new AbortController()
  const openStreams = new Set<Promise<unknown>>()

  /**
   * The one writer of a modern-era answer, shared by `/mcp` and the public events origin. A JSON answer is written
   * as is. An `events/stream` answer gets the shared SSE head (`x-accel-buffering: no`), then one `data: <json>` frame
   * per message: no `id:` line and no SSE comment (a heartbeat is a `notifications/events/heartbeat` frame, because
   * a comment cannot carry the cursor). The stream is ALWAYS run, even when the client already left, so it releases
   * what it reserved.
   */
  async function writeModernResponse(res: ServerResponse, out: ModernResponse, clientGone: AbortSignal): Promise<void> {
    if (!out.stream) {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(out.status, { "cache-control": "no-store", ...out.headers })
      res.end(out.body)
      return
    }
    const alive = (): boolean => !res.writableEnded && !res.destroyed
    // A head that cannot be written must not skip the stream: `open` already reserved a slot and a lease hold, and
    // only running the stream releases them. It then runs with an aborted signal, writes nothing and releases.
    let signal = clientGone
    try {
      if (alive()) {
        writeSseHead(res, out.headers)
        res.flushHeaders()
      }
    } catch {
      signal = AbortSignal.abort()
      res.destroy()
    }
    const send = (message: Record<string, unknown>): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (!alive()) return reject(new Error("stream closed"))
        const flushed = res.write(`data: ${JSON.stringify(message)}\n\n`)
        if (flushed) return resolve()
        const onDrain = (): void => {
          res.off("close", onClose)
          resolve()
        }
        const onClose = (): void => {
          res.off("drain", onDrain)
          reject(new Error("stream closed"))
        }
        res.once("drain", onDrain)
        res.once("close", onClose)
      })
    const stream = out.stream
    const run = Promise.resolve().then(() => stream({ send, signal, closing: streamsClosing.signal }))
    openStreams.add(run)
    try {
      const outcome = await run
      if (outcome === "stalled") res.destroy()
      else if (alive()) res.end()
    } catch {
      res.destroy()
    } finally {
      openStreams.delete(run)
    }
  }

  /** Deliberate 1 MiB ceiling on modern-era `/mcp` requests (matches the modern events origin). */
  const MODERN_MCP_BODY_CAP = 1024 * 1024
  const EVENTS_BODY_CAP = 1024 * 1024

  async function handleEventsMcp(req: IncomingMessage, res: ServerResponse, presented: string): Promise<void> {
    const cfg = opts.eventsMcp
    const send = (status: number, headers: Record<string, string>, body?: string): void => {
      res.writeHead(status, { "cache-control": "no-store", ...headers })
      res.end(body)
    }
    if (!cfg) return send(404, { "content-type": "application/json" }, JSON.stringify({ error: "not_found" }))
    const want = Buffer.from(cfg.secret)
    const got = Buffer.from(presented)
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      return send(404, { "content-type": "application/json" }, JSON.stringify({ error: "not_found" }))
    }
    const origin = req.headers.origin
    if (typeof origin === "string" && !(cfg.allowedOrigins ?? []).includes(origin)) {
      return send(403, { "content-type": "application/json" }, JSON.stringify({ error: "origin_not_allowed" }))
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > EVENTS_BODY_CAP) {
        return send(413, { "content-type": "application/json" }, JSON.stringify({ error: "body_too_large" }))
      }
      chunks.push(buf)
    }
    const controller = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
    })
    const eventsStream = await cfg.eventsStream?.()
    const out = await handleModernRequest(
      {
        method: req.method ?? "GET",
        headers: req.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks).toString("utf8"),
      },
      { createServer: cfg.createServer, signal: controller.signal, ...(eventsStream ? { eventsStream } : {}) },
    )
    await writeModernResponse(res, out, controller.signal)
  }

  /**
   * Per-import passthrough (PLAN D phase 1). Mounted at
   * `/mcp/imported/<importId>` — a streamable-HTTP MCP server that proxies
   * `tools/list`/`tools/call` of ONE imported server via `McpProxyRegistry`,
   * under the upstream's OWN (unprefixed) tool names — the connecting
   * harness namespaces by server name, same as any other native MCP mount.
   * Distinct from `mcp_imported_tool_list`/`mcp_imported_call`
   * (session-tools.ts), which stay as the two-step indirection for a session
   * already on the daemon's own `/mcp`; this endpoint is what lets a
   * capability bundle mount the SAME imported server into any OTHER harness
   * (opencode, codex, …) as a first-class MCP server. Same auth as `/mcp`
   * (loopback + token / `callerSessionId` — see `authorizeMcp`). Also same
   * `?denyTools=` / `?allowTools=` contract as `/mcp` (#2050): the filter
   * hides tools from `tools/list` AND rejects `tools/call` of a filtered
   * name with a JSON-RPC error (deny applied after allow). An
   * upstream that's down surfaces as a tool-call error result, never a hang
   * (the registry's own connect path already bounds it — see mcp-proxy.ts).
   */
  async function handleImportedMcp(
    req: IncomingMessage,
    res: ServerResponse,
    importId: string,
  ): Promise<void> {
    if (!authorizeMcp(req, res)) return
    // Same caller carriers as `/mcp` (trusted query claim, else a trusted
    // identity header). This route does NOT `touchExternal`: an id the daemon
    // does not know is refused by the imported-call guard, which is the
    // existing rule for `mcp_imported_call`. No claim stays a host call.
    const callerSessionId = resolveCallerSessionId(req)
    if (!opts.mcpProxy) {
      res.writeHead(501, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "mcp_proxy_not_configured",
          message: "The daemon was started without an MCP proxy — wire `mcpProxy` in createGateway.",
        }),
      )
      return
    }
    const proxy = opts.mcpProxy
    // Same `?denyTools=` / `?allowTools=` wire contract as the plain `/mcp`
    // gateway (see `parseToolListQuery` + `handleMcp`): a capability bundle
    // mounting an imported server into another harness must not get a wider
    // surface than the same import mounted on `/mcp` would. Deny is applied
    // AFTER allow — a name on both lists is excluded. Unlike `/mcp` (which
    // wraps the registered server), this handler filters the proxy responses
    // and gates `tools/call` directly, so a filtered tool is both hidden from
    // `tools/list` AND rejected on call with a proper JSON-RPC error —
    // enforcement, not just hiding.
    const denyTools = parseToolListQuery(req.url ?? "", "denyTools")
    const allowTools = parseToolListQuery(req.url ?? "", "allowTools")
    const allowed = (name: string): boolean => {
      // Entries are exact names or `*` patterns (`list_*`); imported mount only.
      if (denyTools && matchesAnyToolPattern(denyTools, name)) return false
      if (allowTools && !matchesAnyToolPattern(allowTools, name)) return false
      return true
    }
    const aliases = await proxy.listAliases()
    const known = aliases.find(a => a.importId === importId || a.alias === importId)
    if (!known) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "import_not_found",
          message:
            `No imported MCP "${importId}" — it may have been removed (mcp_imported_remove). ` +
            "Check mcp_imported_list for current ids.",
        }),
      )
      return
    }
    const server = new McpServer(
      { name: `agentproto-imported-${known.alias}`, version: opts.meta.version ?? "0.1.0-alpha" },
      { capabilities: { tools: {}, resources: {} } },
    )
    server.server.setRequestHandler(ListToolsRequestSchema, async () => {
      const out = await proxy.listTools(importId)
      if (!out.ok) return { tools: [] }
      return {
        tools: out.tools
          .filter(t => allowed(t.name))
          .map(t => ({
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            inputSchema: (t.inputSchema as Record<string, unknown> | undefined) ?? { type: "object" },
            // MCP Apps: `_meta.ui.resourceUri` must reach the host.
            ...(t._meta ? { _meta: t._meta } : {}),
          })),
      }
    })
    // MCP Apps UI resources. Only the `ui://` URIs that a tool VISIBLE on this
    // mount (after allow/deny) declares in `_meta.ui.resourceUri` are served;
    // nothing else of the upstream's resources is listed or relayed.
    const declaredUiResources = async (): Promise<string[]> => {
      const out = await proxy.listTools(importId)
      if (!out.ok) return []
      const visible = out.tools.filter(t => allowed(t.name)) as unknown as Tool[]
      const uris = buildUiToolIndex(visible).tools.map(t => t.resourceUri)
      return [...new Set(uris.filter(u => u.startsWith("ui://")))]
    }
    server.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: (await declaredUiResources()).map(uri => ({
        uri,
        name: uri.replace(/^ui:\/\//, ""),
        mimeType: RESOURCE_MIME_TYPE,
      })),
    }))
    server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const uri = request.params.uri
      if (!(await declaredUiResources()).includes(uri)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `resource "${uri}" is not a UI resource declared by a tool of this import`,
        )
      }
      const out = await proxy.readResource(known.alias, uri)
      if (!out.ok) throw new McpError(ErrorCode.InternalError, out.error)
      return out.result
    })
    server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      // Hard gate: a filtered tool never reaches the upstream, mirroring
      // `withToolExclusion` / `withToolSubset` on `/mcp` (index.ts). Throwing
      // an `McpError` surfaces as a JSON-RPC error response, not a tool
      // result, so the caller cannot mistake the refusal for an upstream
      // execution failure.
      if (!allowed(request.params.name)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `tool "${request.params.name}" is not available on this import (denyTools/allowTools filter)`,
        )
      }
      const out = await proxy.callTool(
        importId,
        request.params.name,
        request.params.arguments ?? {},
        ...(callerSessionId ? [{ callerSessionId }] : []),
      )
      if (!out.ok) {
        return { content: [{ type: "text", text: out.error }], isError: true }
      }
      return out.result as { content: Array<{ type: "text"; text: string }>; isError?: boolean }
    })
    await serveMcp(req, res, server)
  }

  function handleHealth(_req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        status: "ok",
        workspace: opts.meta.workspace,
        registered: opts.meta.registered,
        uptimeMs: Date.now() - startedAt,
        startedAt: new Date(startedAt).toISOString(),
        // What is actually running — version, process, and the exact
        // node+entry pair launchd (or the shell) exec'd. Lifecycle tooling
        // (`agentproto daemon start/stop/status`) reports these.
        version: opts.meta.version ?? null,
        build: opts.meta.build ?? null,
        pid: process.pid,
        node: process.execPath,
        entry: process.argv[1] ?? null,
        // The PATH the daemon captured at start (recap B4): doctor compares
        // it against the login shell's to diagnose "installed in your shell
        // but not visible to the daemon". Additive — older CLI readers
        // ignore the field, and it is absent when a daemon predates it.
        path: process.env["PATH"] ?? null,
        resumeSessionsOnBoot: opts.meta.resumeSessionsOnBoot === true,
        memory: process.memoryUsage(),
        bootResumePolicy: opts.meta.bootResumePolicy ?? "all",
        resumeServicesOnBoot: opts.meta.resumeServicesOnBoot !== false,
        continueInterruptedOnBoot: opts.meta.continueInterruptedOnBoot === true,
        idleReapAfterMs: opts.meta.idleReapAfterMs ?? 0,
        sandboxIdleReapAfterMs: opts.meta.sandboxIdleReapAfterMs ?? 0,
        crashDetectIntervalMs: opts.meta.crashDetectIntervalMs ?? 0,
        restartSweepIntervalMs: opts.meta.restartSweepIntervalMs ?? 0,
        turnStallAfterMs: opts.meta.turnStallAfterMs ?? 0,
        warnings: opts.meta.warnings?.() ?? [],
        appRegistryIssues: opts.meta.appRegistryIssues?.() ?? [],
        appRegistryRepairs: opts.meta.appRegistryRepairs?.() ?? [],
        modelCooldowns: opts.meta.modelCooldowns?.() ?? [],
        ...(opts.meta.ingressHealth ? { ingress: opts.meta.ingressHealth() } : {}),
        ...(opts.meta.appBackup ? { appBackup: opts.meta.appBackup() } : {}),
        ...(opts.meta.sandboxSessions ? { sandboxSessions: opts.meta.sandboxSessions() } : {}),
      }),
    )
  }

  function handleEvents(req: IncomingMessage, res: ServerResponse): void {
    if (guardBrowserOrigin(req, res)) return
    if (!authorize(req, res)) return
    writeSseHead(res)
    res.write(`: connected\n\n`)
    const off = opts.events.onAny((ev: RuntimeEvent) => {
      res.write(`data: ${JSON.stringify(ev)}\n\n`)
    })
    // Same 25s keep-alive comment as the other SSE routes. The bus can be
    // silent for minutes, and relays cut a quiet stream: the tunnel server's
    // inter-chunk idle bound (120s on `serve --connect` and pairing channels),
    // proxies, and the rendezvous idle timeout.
    const ping = setInterval(() => {
      try {
        res.write(`: keep-alive\n\n`)
      } catch {
        clearInterval(ping)
      }
    }, EVENTS_KEEPALIVE_MS)
    req.on("close", () => {
      clearInterval(ping)
      off()
    })
  }

  async function handleListConversations(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (guardBrowserOrigin(req, res)) return
    if (!authorize(req, res)) return
    const list = await opts.conversations.list()
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(list))
  }

  async function handleGetConversation(
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
  ): Promise<void> {
    if (guardBrowserOrigin(req, res)) return
    if (!authorize(req, res)) return
    try {
      const data = await opts.conversations.read(id)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(data))
    } catch (err) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "not_found",
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }

  async function handleHeartbeatTick(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!authorize(req, res)) return
    await opts.heartbeat.fireNow()
    res.writeHead(202, { "content-type": "application/json" })
    res.end(JSON.stringify({ status: "fired" }))
  }

  /**
   * POST /files/upload?cwd=<abs-dir>&name=<filename>
   *
   * Writes the raw request body bytes to
   * `{cwd}/.agentproto-attachments/{safe-name}`, creating the
   * subdirectory on demand, and returns `{path}` with the absolute
   * path the agent CLI can read. Used by the host UI's terminal
   * drag-drop: the browser can't read the dragged file's source path
   * (security), so we copy the bytes to a known location and tell the
   * UI to paste THAT path into the terminal — claude-code (and any
   * CLI with a Read tool) picks it up natively.
   *
   * Gated by `checkSessionsToken` so a drive-by HTTP request can't
   * write arbitrary files: only sessions-authorized callers (CLI or
   * an allow-listed browser origin) can hit it.
   *
   * Hardening:
   *   - `cwd` must be absolute and exist as a directory.
   *   - `name` is basename-sanitized (no `/`, `..`, NULs).
   *   - The resolved write target must stay within
   *     `{cwd}/.agentproto-attachments/` (defense-in-depth in case the
   *     name sanitizer ever drifts).
   *   - Body capped at 32 MiB. Larger uploads error 413 instead of
   *     filling the daemon's disk.
   */
  async function handleFileUpload(
    req: IncomingMessage,
    res: ServerResponse,
    url: string,
  ): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body))
    }
    const qs = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "")
    const cwd = qs.get("cwd")
    const rawName = qs.get("name")
    if (!cwd || !rawName) {
      reply(400, { error: "missing_cwd_or_name" })
      return
    }
    if (!isAbsolute(cwd)) {
      reply(400, { error: "cwd_not_absolute" })
      return
    }
    // basename-style sanitize: strip path separators + parent refs +
    // NUL bytes; collapse leading dots so the file is visible. The
    // resolvePath check below catches anything this misses.
    const safeName = rawName
      .replace(/[\x00/\\]/g, "_")
      .replace(/\.\.+/g, ".")
      .replace(/^\.+/, "")
      .slice(0, 200)
    if (safeName.length === 0) {
      reply(400, { error: "invalid_name" })
      return
    }
    try {
      const st = await stat(cwd)
      if (!st.isDirectory()) {
        reply(400, { error: "cwd_not_a_directory" })
        return
      }
    } catch {
      reply(400, { error: "cwd_not_found" })
      return
    }
    const dir = join(cwd, ".agentproto-attachments")
    const target = resolvePath(dir, safeName)
    // Defense-in-depth: the sanitized name should never escape `dir`,
    // but if the sanitizer ever drifts, this catches the escape.
    if (!target.startsWith(resolvePath(dir) + (dir.endsWith("/") ? "" : "/"))) {
      reply(400, { error: "path_traversal_blocked" })
      return
    }
    const MAX_BYTES = 32 * 1024 * 1024 // 32 MiB
    const chunks: Buffer[] = []
    let total = 0
    let aborted = false
    await new Promise<void>((resolveBody, rejectBody) => {
      req.on("data", chunk => {
        if (aborted) return
        const buf = chunk as Buffer
        total += buf.length
        if (total > MAX_BYTES) {
          aborted = true
          reply(413, { error: "file_too_large", maxBytes: MAX_BYTES })
          rejectBody(new Error("too_large"))
          return
        }
        chunks.push(buf)
      })
      req.on("end", () => {
        if (!aborted) resolveBody()
      })
      req.on("error", err => rejectBody(err))
    }).catch(() => undefined)
    if (aborted) return
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(target, Buffer.concat(chunks))
      reply(200, { path: target, bytes: total })
    } catch (err) {
      reply(500, {
        error: "write_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Browser drive-by guard for Origin-sensitive READ routes that leak local
   * session state (`/conversations`, `/events`, `/workspaces`, `/worktrees`).
   * These are otherwise gated only by `authorize()` (loopback bypass) or not
   * at all, so — combined with CORS — a malicious page the user visits could
   * `fetch()` them cross-origin and read conversation transcripts, the live
   * event stream, and local workspace/worktree paths. Same threat and signal
   * as `authorizeMcp`: a browser ALWAYS sets `Origin` cross-origin and can't
   * forge it to a trusted value; native clients (CLI, curl) send none.
   *
   * Returns `true` when it has REJECTED the request (wrote a 403) — the caller
   * must stop. Returns `false` when the request may proceed to its normal
   * auth path (no Origin, an allowlisted Origin, a valid per-boot widget
   * embed token — see `embedTokenTrusted` — or a valid bearer token).
   */
  function guardBrowserOrigin(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const origin = req.headers.origin
    if (
      typeof origin === "string" &&
      origin.length > 0 &&
      !originAllowed(origin) &&
      !embedTokenTrusted(req)
    ) {
      const auth = readAuth()
      const header = req.headers.authorization
      if (bearerTokenMatches(auth, bearerFromHeader(header))) {
        return false
      }
      res.writeHead(403, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "forbidden_origin",
          message:
            "Cross-origin browser access to this route is refused. It " +
            "exposes local session state (transcripts, events, workspace " +
            "paths); a web page cannot read it. Add the origin to the " +
            "daemon's allowlist or present the bearer token.",
        }),
      )
      return true
    }
    return false
  }

  // CORS for the loopback gateway. The Acme web app (localhost:3041) and
  // other local dev pages probe /health + read-only routes from the browser;
  // without these headers the browser blocks the response. But a credentialed
  // response reflected back to an ARBITRARY origin lets an untrusted page read
  // it (data exfil) — so we only reflect + allow credentials for allowlisted
  // origins (localhost dev, plus any `--allow-origin`). Everything else gets a bare
  // `*` with NO credentials: enough for a public /health probe, useless for
  // reading a credentialed/sensitive response (which the route gate also 403s).
  //
  // Private Network Access (Chrome 105+): an HTTPS page fetching a loopback
  // URL sends a preflight with `Access-Control-Request-Private-Network: true`.
  // We only grant `Access-Control-Allow-Private-Network` to allowlisted
  // origins — an untrusted page shouldn't be waved through the PNA gate.
  function applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin
    // A valid widget embed token (embed-tokens.ts) rides in the URL — an
    // unforgeable per-boot proof that the caller chain includes a legitimate
    // MCP-Apps host rendering this daemon's own panel resource. MCP-Apps
    // widget contexts are sandboxed/opaque origins no allowlist can name, so
    // the token — not the origin — is what unlocks the PNA preflight for
    // them. (Frame DISPLAY stays governed by the route's own CSP; this only
    // keeps the preflight from failing before that CSP is ever consulted.)
    const tokenTrusted = embedTokenTrusted(req)
    const originTrusted =
      typeof origin === "string" && origin.length > 0 && originAllowed(origin)
    const trusted = originTrusted || tokenTrusted
    if (originTrusted) {
      res.setHeader("Access-Control-Allow-Origin", origin as string)
      res.setHeader("Access-Control-Allow-Credentials", "true")
    } else if (tokenTrusted && origin && origin !== "null") {
      // Reflect without credentials — enough for the widget preflight, and
      // never pairs Allow-Credentials with a non-allowlisted origin.
      res.setHeader("Access-Control-Allow-Origin", origin)
    } else {
      res.setHeader("Access-Control-Allow-Origin", "*")
    }
    res.setHeader("Vary", "Origin")
    res.setHeader(
      "Access-Control-Allow-Headers",
      req.headers["access-control-request-headers"] ??
        "authorization,content-type,mcp-session-id",
    )
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    )
    if (
      trusted &&
      req.headers["access-control-request-private-network"] === "true"
    ) {
      res.setHeader("Access-Control-Allow-Private-Network", "true")
    }
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const url = req.url ?? "/"
        const path = url.split("?")[0] ?? "/"
        // Diagnostic: emit forwarded requests (those carrying XFF) onto
        // the events stream so /events tailers can see what cloudflared
        // actually sends. Loopback-only traffic stays quiet to avoid
        // flooding subscribers during normal local use.
        if (req.headers["x-forwarded-for"]) {
          // Redact the query string: it can carry secrets (`?token=`,
          // `?scope=`) that must not land in the event log / stderr.
          const loggedUrl = url.includes("?")
            ? url.slice(0, url.indexOf("?")) + "?<redacted>"
            : url
          opts.events.emit({
            type: "remote-log",
            at: new Date().toISOString(),
            line: `[http-in] ${req.method} ${loggedUrl} host=${req.headers.host ?? "?"} xff=${String(req.headers["x-forwarded-for"])}`,
          })
        }

        // MCP App sandbox origin (R1/R2): a request addressed to a sandbox
        // host is served by the sandbox handler alone (document-only, no CORS)
        // and never reaches a daemon route; a request to the daemon that
        // CARRIES a sandbox origin (Origin/Referer) is refused, before CORS
        // and before every allowlist, so no allowlist entry can re-admit it.
        const sandboxKind = mcpSandbox.classifyHost(req.headers.host)
        if (sandboxKind) {
          mcpSandbox.handle(req, res, sandboxKind)
          return
        }
        if (mcpSandbox.isSandboxRequest(req)) {
          res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
          res.end(
            JSON.stringify({
              error: "forbidden_sandbox_origin",
              message: "MCP App sandbox origins are never trusted by the daemon.",
            }),
          )
          return
        }

        applyCors(req, res)
        // The events origin is not a browser surface: its OPTIONS is routed on (405, Allow: POST), not answered by CORS.
        if (req.method === "OPTIONS" && !(opts.eventsMcp && path.startsWith("/mcp/events/"))) {
          res.writeHead(204)
          res.end()
          return
        }

        // DNS-rebinding guard on the loopback path. /health is exempt — it's a
        // harmless public probe uptime monitors may hit via any hostname.
        if (path !== "/health" && !validateHost(req)) {
          res.writeHead(403, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              error: "forbidden_host",
              message:
                "Request rejected: a loopback request must use a loopback Host " +
                "(127.0.0.1/localhost). This blocks DNS-rebinding against the " +
                "local daemon.",
            }),
          )
          return
        }

        // P0 tunnel-auth gate — see `tunnelBearerAllowed`'s doc. Runs once,
        // before any route dispatch, so no per-route mechanism below (Origin
        // allowlist, widget embed token) can be mistaken for a substitute
        // for the bearer once a request has crossed the network boundary.
        if (!tunnelBearerAllowed(req, path, req.method ?? "GET")) {
          rejectTunnelUnauthorized(res)
          return
        }

        if (deviceRoute(req.method ?? "GET", path) !== undefined) {
          await handleDeviceRoute(req, res, req.method ?? "GET", path, {
            ...(opts.approvals ? { approvals: opts.approvals } : {}),
            ...(opts.appRegistry ? { appRegistry: opts.appRegistry } : {}),
            ...(opts.assetLinksPath ? { assetLinksPath: opts.assetLinksPath } : {}),
          })
          return
        }

        // Cross-origin READ gate. CORS answers `*` to an untrusted origin (that is
        // what lets a page probe `/health`), so every other GET/HEAD route that
        // returns local state must refuse a foreign browser Origin (including
        // `null`) itself: otherwise any web page the user visits could read it.
        // `guardBrowserOrigin` lets through no-Origin native clients, allowlisted
        // origins, a widget embed token and the bearer; a link-session credential
        // keeps its own path. Exempt: `/health` (public probe), `/apps/*`, `/mcp*`
        // and `/approvals*` (their own origin/token gates). Writes keep their own gates
        // (and their 401 contract).
        if (
          (req.method === "GET" || req.method === "HEAD") &&
          path !== "/health" &&
          !path.startsWith("/apps/") &&
          path !== "/mcp" &&
          !path.startsWith("/mcp/") &&
          // `/approvals*` runs `guardBrowserOrigin` itself (with the link-session and
          // `approvals.webOrigins` rules), so it keeps its own contract.
          path !== "/approvals" &&
          !path.startsWith("/approvals/") &&
          // A device token reads sessions only when its grant says so (checked by the route).
          !(extractDeviceToken(req) !== undefined && SESSION_READ_RE.test(path) && deviceMaySessionRead(req)) &&
          !isScreencastSessionsRoute(path) && // gated (401) by `checkSessionsToken` below
          !presentsPerBootToken(req) &&
          appLinkSessionReadAuth(req, path, req.method, opts.appLinkKeyPath) === undefined &&
          guardBrowserOrigin(req, res)
        ) {
          return
        }

        if (path === "/health" && req.method === "GET") {
          handleHealth(req, res)
          return
        }
        if (path === "/events" && req.method === "GET") {
          handleEvents(req, res)
          return
        }
        if (path.startsWith("/mcp/events/")) {
          let presented: string | undefined
          try {
            presented = decodeURIComponent(path.slice("/mcp/events/".length))
          } catch (error) {
            if (!(error instanceof URIError)) throw error
          }
          if (presented === undefined) {
            res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" })
            res.end(JSON.stringify({ error: "not_found" }))
            return
          }
          await handleEventsMcp(req, res, presented)
          return
        }
        if (path === "/mcp/orchestrator") {
          await handleOrchestratorMcp(req, res)
          return
        }
        // Per-import passthrough (PLAN D phase 1) — checked before the bare
        // `/mcp` match below since it's a distinct, longer prefix.
        if (path.startsWith("/mcp/imported/")) {
          const importId = decodeURIComponent(path.slice("/mcp/imported/".length))
          await handleImportedMcp(req, res, importId)
          return
        }
        if (path === "/mcp") {
          await handleMcp(req, res)
          return
        }
        if (path === "/conversations" && req.method === "GET") {
          await handleListConversations(req, res)
          return
        }
        if (path.startsWith("/conversations/") && req.method === "GET") {
          const id = path.slice("/conversations/".length)
          await handleGetConversation(req, res, id)
          return
        }
        if (path === "/heartbeat/tick" && req.method === "POST") {
          await handleHeartbeatTick(req, res)
          return
        }

        if (path === "/mcp-app-sandbox/views" && req.method === "POST") {
          if (!mcpSandbox.enabled) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "sandbox_disabled" }))
            return
          }
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          // A cross-origin page can send a `text/plain` POST without a
          // preflight (no-cors "simple" request); requiring JSON forces the
          // preflight, hence the CORS/Origin allowlist, before anything is stored.
          if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
            res.writeHead(415, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "unsupported_media_type" }))
            return
          }
          let raw: unknown
          try {
            // JSON-escaping can expand HTML up to 6x (\u00XX), plus the CSP arrays
            // parseRegistration accepts (4 x 100 x 512 chars, escaped the same way).
            raw = await readBoundedJson(req, mcpSandbox.maxHtmlBytes * 6 + 4 * 100 * 512 * 6 + 4096)
          } catch {
            res.writeHead(413, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "body_too_large" }))
            return
          }
          const parsed = parseRegistration(raw, mcpSandbox.maxHtmlBytes)
          if (!parsed.ok) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: parsed.error }))
            return
          }
          const originHeader = req.headers.origin
          const view = mcpSandbox.register({
            html: parsed.html,
            ...(parsed.csp ? { csp: parsed.csp } : {}),
            ...(typeof originHeader === "string" ? { ancestor: originHeader } : {}),
            ...(req.headers.host ? { requestHost: req.headers.host } : {}),
          })
          if (!view) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "sandbox_unavailable_for_remote_host" }))
            return
          }
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          res.end(JSON.stringify({ url: view.url, origin: view.origin, token: view.token, mode: view.mode, shared: view.shared }))
          return
        }

        if (path === "/files/upload" && req.method === "POST") {
          // Same auth gate as the mutating /sessions/* routes — drive-by
          // HTTP shouldn't be able to write arbitrary files to disk.
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          await handleFileUpload(req, res, url)
          return
        }

        // GET /sessions/:id/attachments/:filename — read back a content-
        // addressed attachment `recordPrompt` materialized from an inline
        // image block (see transcript-writer.ts's `materializeAttachment`),
        // so a host UI can re-render the thumbnail after a reload (the
        // durable transcript keeps only the `{attachmentPath, sha256}`
        // reference, never the raw base64). Same auth gate as the other
        // session-scoped reads — drive-by HTTP shouldn't read a user's files.
        const attachmentMatch = path.match(/^\/sessions\/([^/]+)\/attachments\/([^/]+)$/)
        if (attachmentMatch && req.method === "GET") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const replyJson = (status: number, body: unknown): void => {
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(body))
          }
          const id = attachmentMatch[1]
          const rawName = attachmentMatch[2]
          if (!id || !rawName) {
            replyJson(400, { error: "invalid_request" })
            return
          }
          const safeName = decodeURIComponent(rawName).replace(/[\x00/\\]/g, "_")
          const dir = sessionAttachmentsDir(id)
          const target = resolvePath(dir, safeName)
          // Defense-in-depth against a `..`-laden name, same check as upload.
          if (!target.startsWith(resolvePath(dir) + sep)) {
            replyJson(400, { error: "path_traversal_blocked" })
            return
          }
          try {
            const bytes = await readFile(target)
            const contentType = mimeTypeForExtension(extname(safeName).slice(1).toLowerCase())
            res.writeHead(200, {
              "content-type": contentType,
              "content-length": String(bytes.length),
              // Content-addressed (the filename IS the sha256) — safe to
              // cache forever, unlike the session's own mutable state.
              "cache-control": "public, max-age=31536000, immutable",
            })
            res.end(bytes)
          } catch {
            replyJson(404, { error: "attachment_not_found" })
          }
          return
        }

        // Session artifact store — durable, content-addressed documents kept
        // across restarts (`session-artifacts.ts`). Same auth gate as the
        // attachments route above; the raw-serve route additionally sends a
        // strict CSP so an embedded html/site artifact can render but never
        // phone home to the daemon or any other origin.
        const artifactRawMatch = path.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/raw(?:\/(.*))?$/)
        if (artifactRawMatch && req.method === "GET") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const id = artifactRawMatch[1]!
          const key = decodeURIComponent(artifactRawMatch[2]!)
          const subPath = artifactRawMatch[3] ? decodeURIComponent(artifactRawMatch[3]) : ""
          const versionParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("version")
          const record = listSessionArtifacts(id).find(r => r.key === key)
          const version = record
            ? versionParam
              ? record.versions.find(v => v.version === Number(versionParam))
              : record.versions[record.versions.length - 1]
            : undefined
          if (!record || !version) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "artifact_not_found" }))
            return
          }
          const target = version.isDirectory
            ? resolveSiteFile(id, version, subPath)
            : resolveArtifactPath(id, version)
          if (!target) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "artifact_not_found" }))
            return
          }
          try {
            const bytes = await readFile(target)
            const contentType = version.isDirectory
              ? appUiContentType(extname(target))
              : (version.contentType ?? mimeTypeForExtension(extname(target).slice(1).toLowerCase()))
            res.writeHead(200, {
              "content-type": contentType,
              "content-length": String(bytes.length),
              "cache-control": "public, max-age=31536000, immutable",
              // Sandboxed rendering: scripts/styles may run (an html/site
              // artifact needs them to render at all) but the page can reach
              // nowhere — no fetch/XHR/WS back to the daemon or anywhere
              // else, no form submission, no framing by a third party.
              "content-security-policy":
                "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; " +
                "style-src 'unsafe-inline'; img-src data: 'self'; font-src data: 'self'; " +
                "connect-src 'none'; form-action 'none'; frame-ancestors 'self'",
              "x-content-type-options": "nosniff",
            })
            res.end(bytes)
          } catch {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "artifact_not_found" }))
          }
          return
        }

        const artifactPinMatch = path.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)\/pin$/)
        if (artifactPinMatch && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          if (!opts.sessions) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "sessions_not_configured" }))
            return
          }
          const id = artifactPinMatch[1]!
          const key = decodeURIComponent(artifactPinMatch[2]!)
          const body = (await readJsonBody(req)) as { pinned?: boolean } | null
          try {
            const record = opts.sessions.setArtifactPinned(id, key, body?.pinned === true)
            if (!record) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "artifact_not_found" }))
              return
            }
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(record))
          } catch (err) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
          }
          return
        }

        const artifactKeyMatch = path.match(/^\/sessions\/([^/]+)\/artifacts\/([^/]+)$/)
        if (artifactKeyMatch && req.method === "GET") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          if (!opts.sessions) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "sessions_not_configured" }))
            return
          }
          const id = artifactKeyMatch[1]!
          const key = decodeURIComponent(artifactKeyMatch[2]!)
          const versionParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("version")
          try {
            const result = opts.sessions.getSessionArtifact(id, key, {
              ...(versionParam ? { version: Number(versionParam) } : {}),
            })
            if (!result) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "artifact_not_found" }))
              return
            }
            const isText =
              result.version.contentType?.startsWith("text/") || result.version.contentType === "application/json"
            res.writeHead(200, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                record: result.record,
                version: result.version,
                truncated: result.truncated,
                ...(result.content
                  ? isText
                    ? { text: result.content.toString("utf8") }
                    : { base64: result.content.toString("base64") }
                  : {}),
              }),
            )
          } catch (err) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
          }
          return
        }

        if (path.match(/^\/sessions\/([^/]+)\/artifacts$/) && (req.method === "GET" || req.method === "POST")) {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          if (!opts.sessions) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "sessions_not_configured" }))
            return
          }
          const id = path.slice("/sessions/".length, -"/artifacts".length)
          if (req.method === "GET") {
            try {
              const artifacts = opts.sessions.listSessionArtifacts(id)
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ artifacts }))
            } catch (err) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
            }
            return
          }
          const body = (await readJsonBody(req)) as
            | {
                key?: string
                kind?: string
                label?: string
                sourceRef?: string
                bytes?: string
                name?: string
                mimeType?: string
                sourcePath?: string
              }
            | null
          if (!body || (!body.bytes && !body.sourcePath)) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_request", message: "one of `bytes`/`sourcePath` is required" }))
            return
          }
          try {
            const record = opts.sessions.addSessionArtifact(id, {
              ...(body.key ? { key: body.key } : {}),
              ...(body.kind ? { kind: body.kind as import("./session-artifacts.js").ArtifactKind } : {}),
              ...(body.label ? { label: body.label } : {}),
              createdBy: "user",
              ...(body.sourceRef ? { sourceRef: body.sourceRef } : {}),
              ...(body.bytes ? { bytes: body.bytes } : {}),
              ...(body.name ? { name: body.name } : {}),
              ...(body.mimeType ? { mimeType: body.mimeType } : {}),
              ...(body.sourcePath ? { sourcePath: body.sourcePath } : {}),
            })
            res.writeHead(201, { "content-type": "application/json" })
            res.end(JSON.stringify(record))
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
          }
          return
        }

        if (path === "/inbound" && req.method === "POST") {
          // Legacy native path — bearer-gated, unchanged.
          await journaledInbound(opts.inboundJournal, req, res, "/inbound", () =>
            handleNativeInbound(req, res, { routeInboundMessage: opts.routeInboundMessage, endpointStore: opts.endpointStore, checkSessionsToken, rejectUnauthorizedSession, isPublicRequest: r => !isLoopback(r) }),
          )
          return
        }

        if (path === INGRESS_PROBE_PATH && req.method === "GET") {
          if (!opts.ingressProbe) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "not_found" }))
            return
          }
          // Behind a tunnel every request arrives from loopback: the client is
          // then whoever the edge says it is (the global limit backs this up
          // against a spoofed header).
          const fwd = (req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"]) as string | undefined
          const client = isLoopback(req) && fwd ? fwd.split(",")[0]!.trim() : (req.socket.remoteAddress ?? "unknown")
          const nonce = new URL(req.url ?? "", "http://x").searchParams.get("nonce")
          const reply = opts.ingressProbe.handle(client, nonce)
          res.writeHead(reply.status, {
            "content-type": "application/json",
            "cache-control": "no-store",
            ...(reply.retryAfter ? { "retry-after": String(reply.retryAfter) } : {}),
          })
          res.end(JSON.stringify(reply.body))
          return
        }

        if (path === "/inbound-journal" && req.method === "GET") {
          const journalGate = checkSessionsToken(req)
          if (journalGate !== "ok") {
            rejectUnauthorizedSession(req, res, journalGate)
            return
          }
          if (!opts.inboundJournal) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "inbound_journal_not_enabled" }))
            return
          }
          const q = new URL(req.url ?? "", "http://x").searchParams
          const id = q.get("id")
          const body: Record<string, unknown> = { window: opts.inboundJournal.window() }
          if (id) {
            const at = Number(q.get("at") ?? Date.now())
            const found = opts.inboundJournal.classify(id, Number.isFinite(at) ? at : Date.now())
            body.delivery = { id, class: found.class, ...(found.entry ? { entry: found.entry } : {}) }
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(body))
          return
        }

        const inboundSlugMatch = path.match(/^\/inbound\/([^/]+)$/)
        if (inboundSlugMatch && req.method === "POST") {
          await journaledInbound(opts.inboundJournal, req, res, `/inbound/${inboundSlugMatch[1] ?? ""}`, trace =>
          handleProviderInbound(req, res, decodeURIComponent(inboundSlugMatch[1] ?? ""), {
            ...(opts.sentinels?.runtime
              ? {
                  sentinelInbound: (hookKey, inbound) =>
                    handleSentinelInbound(hookKey, inbound, {
                      store: opts.sentinels!.store,
                      runtime: opts.sentinels!.runtime!,
                      resolveProvider: opts.sentinels!.resolveProvider,
                    }).then(result => {
                      // A verified request reached the feed: keep its last-ingress time.
                      if (result && result.status >= 200 && result.status < 300) opts.onSentinelIngress?.(hookKey)
                      return result
                    }),
                }
              : {}),
            routeInboundMessage: opts.routeInboundMessage,
            ...(opts.permissionCallbacks ? { permissionCallbacks: opts.permissionCallbacks } : {}),
            endpointStore: opts.endpointStore,
            checkSessionsToken,
            rejectUnauthorizedSession,
            isPublicRequest: r => !isLoopback(r),
            trace,
          })
          )
          return
        }

        // GET /host/load?detail=summary|full&fresh=true&budgetMs=<ms> - host-wide
        // load report (loadavg vs cores, CPU, RAM/swap, per-disk IO, heaviest
        // processes with their owning session, warnings). Same JSON the
        // `host_load` MCP tool returns; bounded to ~2s by default, slow probes
        // land in `partial`. Read-only, like the other sessions GETs.
        if (opts.sessions && path === "/host/load" && req.method === "GET") {
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(body))
          }
          const reqUrl = req.url ?? ""
          const params = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
          const detail = params.get("detail")
          if (detail !== null && detail !== "summary" && detail !== "full") {
            json(400, {
              error: "invalid_detail",
              message: `?detail must be "summary" or "full", got ${JSON.stringify(detail)}.`,
            })
            return
          }
          const budgetRaw = params.get("budgetMs")
          const budgetMs = budgetRaw === null ? undefined : Number(budgetRaw)
          if (budgetMs !== undefined && (!Number.isInteger(budgetMs) || budgetMs < 300 || budgetMs > 60_000)) {
            json(400, {
              error: "invalid_budget",
              message: `?budgetMs must be an integer between 300 and 60000, got ${JSON.stringify(budgetRaw)}.`,
            })
            return
          }
          try {
            json(
              200,
              await getHostLoadService().report(opts.sessions.list({ includeArchived: true }), {
                ...(detail ? { detail } : {}),
                ...(params.get("fresh") === "true" ? { fresh: true } : {}),
                ...(budgetMs !== undefined ? { budgetMs } : {}),
              }),
            )
          } catch (err) {
            json(500, { error: "host_load_failed", message: err instanceof Error ? err.message : String(err) })
          }
          return
        }

        // POST /host/processes/:pid/stop {reason, graceMs?} - stop ONE process
        // that descends from a live session (never the daemon, a session root,
        // or anything outside every session; see host-stop-process.ts for the
        // rules). Logged with the attested caller and the reason; the owning
        // session gets a system notice. 200 stopped, 403 refused, 400 bad input.
        const stopMatch = /^\/host\/processes\/(\d+)\/stop$/.exec(path)
        if (opts.sessions && stopMatch && req.method === "POST") {
          // Destructive: same gate as every mutating sessions route (a web
          // page must not be able to stop a session's process).
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(body))
          }
          const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>
          const reason = typeof body.reason === "string" ? body.reason : ""
          const graceRaw = body.graceMs
          if (graceRaw !== undefined && (typeof graceRaw !== "number" || !Number.isInteger(graceRaw) || graceRaw < 0 || graceRaw > MAX_STOP_GRACE_MS)) {
            json(400, { error: "invalid_grace", message: `graceMs must be an integer between 0 and ${MAX_STOP_GRACE_MS}` })
            return
          }
          const registry = opts.sessions
          const result = await stopSessionProcess(
            {
              pid: Number(stopMatch[1]),
              reason,
              by: resolveCallerSessionId(req) ?? "operator",
              ...(typeof graceRaw === "number" ? { graceMs: graceRaw } : {}),
            },
            {
              table: createProcessTableSource(10_000),
              sessions: () =>
                registry.list({ includeArchived: false }).map(d => ({
                  id: d.id,
                  pid: d.pid ?? null,
                  live: d.status === "running" || d.status === "starting",
                  ...(d.label ?? d.slug ? { label: (d.label ?? d.slug)! } : {}),
                })),
              daemonPid: process.pid,
              ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
              kill: (pid, signal) => {
                process.kill(pid, signal)
              },
              alive: pid => {
                try {
                  process.kill(pid, 0)
                  return true
                } catch (err) {
                  return (err as NodeJS.ErrnoException).code === "EPERM"
                }
              },
              sleep: ms => new Promise(r => setTimeout(r, ms)),
              // A zombie (exited, not yet reaped by its parent) still answers
              // kill(pid, 0): read its state so it reports as stopped.
              isZombie: pid =>
                new Promise(resolve => {
                  execFile("ps", ["-o", "stat=", "-p", String(pid)], { timeout: 2000 }, (err, stdout) => {
                    resolve(!err && stdout.trim().startsWith("Z"))
                  })
                }),
              log: jsonlLogger(opts.hostStopProcessLogPath ?? defaultStopProcessLogPath()),
              notify: async (owner, text, data) => {
                await registry.sendMessage(
                  createSessionMessage({
                    to: owner.sessionId,
                    from: { relation: "system" },
                    kind: "notice",
                    urgency: "next-turn",
                    correlationId: `host-stop-process:${String(data.pid)}`,
                    text,
                    data,
                  }),
                  { source: "host-stop-process" },
                )
                return true
              },
            },
          )
          const status = result.ok ? 200 : result.code === "invalid-reason" || result.code === "invalid-pid" ? 400 : 403
          json(status, result)
          return
        }

        // PARENT RELAY: a session running INSIDE a box (E2B / computer)
        // reports UP to a parent session that lives in THIS daemon's
        // registry. The box POSTs the report here with the short-lived,
        // single-session-scoped token the host minted at spawn time; the
        // token - never the payload - names the recipient, and the delivery
        // goes through the ordinary `registry.sendMessage` path (so the
        // parent sees a normal `session-message`, kind/urgency preserved).
        // See `parent-relay.ts` and `docs/lineage-handover.md`.
        if (path === PARENT_RELAY_PATH && req.method === "POST") {
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(body))
          }
          if (!opts.sessions) {
            json(501, { error: "no_registry" })
            return
          }
          const token = req.headers[PARENT_RELAY_TOKEN_HEADER]
          const relayToken = Array.isArray(token) ? token[0] : token
          // The relay token IS this route's authentication (the route is
          // exempt from the tunnel-bearer gate because a box carries only
          // this token): refuse an absent or unknown token BEFORE any
          // work, so a bad caller never reaches the body parser or the
          // registry.
          if (!relayToken) {
            json(401, { error: "relay_token_missing", message: "no relay token presented" })
            return
          }
          if (!resolveParentRelayGrant(relayToken)) {
            json(401, { error: "relay_token_unknown", message: "the relay token is unknown or expired" })
            return
          }
          const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
          if (typeof body.message !== "string" || body.message.length === 0) {
            json(400, { error: "message_required" })
            return
          }
          const kind = body.kind ?? "report"
          if (!MESSAGE_KINDS.includes(kind as MessageKind)) {
            json(400, { error: "invalid_kind", allowed: MESSAGE_KINDS })
            return
          }
          const urgency = body.urgency ?? "next-turn"
          if (!MESSAGE_URGENCIES.includes(urgency as MessageUrgency)) {
            json(400, { error: "invalid_urgency", allowed: MESSAGE_URGENCIES })
            return
          }
          const messagingDefaults = await (opts.resolveMessagingDefaults ?? resolveMessagingDefaults)()
          const result = await deliverParentRelayMessage({
            token: relayToken,
            payload: {
              message: body.message,
              kind: kind as MessageKind,
              urgency: urgency as MessageUrgency,
              ...(typeof body.replyTo === "string" ? { replyTo: body.replyTo } : {}),
            },
            registry: opts.sessions,
            allowInterrupt: messagingDefaults.agentInterrupt === "allow",
          })
          if (!result.ok) {
            // A token that went bad between the pre-check and the delivery
            // (revoked when the box session ended, expired in between) is
            // an AUTHENTICATION failure, not a bad request: answer 401, the
            // same code the pre-check above uses.
            const status = result.code === "relay_token_unknown" ? 401 : 400
            json(status, { error: result.code, message: result.message })
            return
          }
          json(200, {
            ok: true,
            messageId: result.messageId,
            delivery: result.delivery,
            urgencyApplied: result.urgencyApplied,
          })
          return
        }

        // CREDENTIAL RELAY: a box-side nested spawn asks THIS daemon to
        // resolve an auth profile the host owns (the box holds no profiles).
        // Same per-session relay token as the parent relay; the grant's
        // allowlist, never the payload, decides which profiles may be billed.
        // The answer carries a credential: never cached, never logged.
        // See `credential-relay.ts`.
        if (path === CREDENTIAL_RELAY_PATH && req.method === "POST") {
          const json = (status: number, body: unknown): void => {
            res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
            res.end(JSON.stringify(body))
          }
          if (!opts.resolveAgentAdapter) {
            json(501, { error: "no_adapter_resolver" })
            return
          }
          const header = req.headers[PARENT_RELAY_TOKEN_HEADER]
          const relayToken = Array.isArray(header) ? header[0] : header
          if (!relayToken) {
            json(401, { error: "relay_token_missing", message: "no relay token presented" })
            return
          }
          if (!resolveParentRelayGrant(relayToken)) {
            json(401, { error: "relay_token_unknown", message: "the relay token is unknown or expired" })
            return
          }
          const credentialRequest = parseCredentialRelayRequest(await readJsonBody(req))
          if (!credentialRequest) {
            json(400, { error: "relay_request_invalid", message: "a credential request names an adapter and at least one profile" })
            return
          }
          const granted = await grantRelayedCredential({
            token: relayToken,
            request: credentialRequest,
            resolveAgentAdapter: opts.resolveAgentAdapter,
            resolveAccessProfileAuth,
          })
          if (!granted.ok) {
            json(granted.status, { error: granted.code, message: granted.message })
            return
          }
          const { ok: _ok, ...resolved } = granted
          json(200, { ok: true, ...resolved })
          return
        }

        // Sessions routes — only registered when the gateway was
        // built with a SessionsRegistry. /sessions, /sessions/:id,
        // /sessions/:id/stream (SSE), POST /sessions/:id/kill,
        // DELETE /sessions/:id (forget after exit).
        if (opts.sessions && (path.startsWith("/sessions") || path === "/usage/rollup")) {
          // chrome-live screencast reads stream the pixels of the agent tab
          // inside the user's own Chrome. Unlike the other read-only GETs they
          // are gated like a mutating route (bearer / ?token= / allowlisted
          // Origin / embed token): CORS answers `*` to an untrusted origin, so
          // without this any web page could fetch a frame from loopback.
          // A link-session token reads the screencast of its OWN session or of
          // the browser session named by its `browserSessionId` claim, and
          // nothing else (`?token=` for an <img>, which cannot send headers);
          // The tunnel gate already admitted it through the same
          // `appLinkSessionReadAuth` predicate; this keeps the bearer check
          // from refusing it a second time.
          const linkScreencast =
            isScreencastSessionsRoute(path) &&
            (appLinkSessionReadAuth(req, path, req.method ?? "GET", opts.appLinkKeyPath) !== undefined ||
              (req.method === "GET" && SESSION_READ_RE.test(path) && deviceMaySessionRead(req)))
          if (!linkScreencast && (isScreencastSessionsRoute(path) || isMutatingSessionsRoute(req.method ?? "GET", path))) {
            const gate = checkSessionsToken(req)
            if (gate !== "ok") {
              rejectUnauthorizedSession(req, res, gate)
              return
            }
          }
          if (isIdentityGatedSessionRoute(req.method ?? "GET", path) && (await enforceCallerIdentity(req, res, path))) {
            return
          }
          const liveMjpeg = req.method === "GET" ? /^\/sessions\/([^/]+)\/live\.mjpeg$/.exec(path) : null
          if (liveMjpeg) {
            await sessionLiveRelay.serveLive(req, res, liveMjpeg[1] as string)
            return
          }
          const liveReplay =
            req.method === "GET" || req.method === "HEAD"
              ? /^\/sessions\/([^/]+)\/live\/([^/]+)\/replay\.mp4$/.exec(path)
              : null
          if (liveReplay) {
            await sessionLiveRelay.serveReplay(req, res, liveReplay[1] as string, liveReplay[2] as string)
            return
          }
          const bureauScreencast =
            req.method === "GET" ? /^\/sessions\/([^/]+)\/screencast\.jpg$/.exec(path) : null
          if (bureauScreencast) {
            const wanted = opts.sessions.get(bureauScreencast[1] as string)
            if (!wanted || wanted.kind !== "browser" || wanted.browserAdapterId !== "chrome-live") {
              await serveSessionScreencast(res, sessionScreencast, bureauScreencast[1] as string)
              return
            }
          }
          const handled = await handleSessions(
            req,
            res,
            path,
            opts.sessions,
            opts.resolveAgentAdapter,
            opts.ptyEnabled === true,
            opts.resolveBrowserAdapter,
            opts.listBrowserAdapters,
            opts.sessionEvents,
            opts.eventRing,
            opts.buildOrchestratorMcp,
            opts.daemonMcpUrl,
            opts.provisionWorktree,
            opts.listCatalogModels,
            opts.resolveSandboxProvider,
            opts.webhookNotifier,
            opts.ensureLlmEndpointRunning,
            opts.listAgentAdapters,
            opts.loadCommandAllowlist,
            opts.deviceMirrorSync,
            opts.mcpObservations,
            opts.cronScheduler,
            resolveCallerSessionIdObserved,
            credentialSessionOf,
            externalClaimTrusted,
            opts.resolveMessagingDefaults ?? resolveMessagingDefaults,
            opts.ledgerPath,
          )
          if (handled) return
        }

        if (path === "/workspaces" && req.method === "GET") {
          if (guardBrowserOrigin(req, res)) return
          // Surface ~/.agentproto/workspaces.json for UIs that
          // want a workspace dropdown (spawn dialog, MCP discovery
          // grouping, etc.). Read-only variant; mutation lives just
          // below (POST /workspaces, PUT /workspaces/active,
          // DELETE /workspaces/:slug) and via the CLI's
          // `agentproto workspace add/remove/use` verbs — both paths
          // go through the same pure helpers in workspaces-config.ts.
          try {
            const config = await loadWorkspacesConfig()
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(config))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "workspaces_load_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // GET /brain/query?q=<query>&topK=<n>&workspace=<slug|all> — fuzzy
        // keyword (BM25) search over ingested session transcripts, over
        // HTTP. Same engine as the `workspace_brain_query` MCP tool
        // (brain-tools.ts), but the daemon splits its corpus across
        // MULTIPLE per-workspace brains (default / agentproto /
        // demo-app / …) — a single-workspace query misses every
        // other bucket's sessions. `workspace` therefore defaults to
        // `all`: enumerate the SAME workspace list `GET /workspaces`
        // reads (`loadWorkspacesConfig`, plus the implicit `default`
        // bucket every daemon has even unregistered), query each one's
        // provider one at a time, tag every hit with the bucket it came
        // from, merge, sort by score desc, and take `topK` overall. A
        // per-bucket provider throw in federated mode is swallowed and
        // that slug listed in `workspacesErrored` — one bad brain must
        // never blank out every other bucket's hits. A single NAMED
        // `workspace` slug keeps today's single-brain behavior: unknown
        // slug -> 404, provider throw -> 500 (no swallowing — the
        // caller asked for exactly that bucket).
        if (path === "/brain/query" && req.method === "GET") {
          if (guardBrowserOrigin(req, res)) return
          if (!opts.brains) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "brain_not_configured",
                message:
                  "GET /brain/query is not enabled — the daemon was started " +
                  "without a workspace brain registry. The host must wire " +
                  "`brains` in createGateway.",
              }),
            )
            return
          }
          const reqUrl = req.url ?? ""
          const queryString = reqUrl.includes("?")
            ? reqUrl.slice(reqUrl.indexOf("?") + 1)
            : ""
          const qs = new URLSearchParams(queryString)
          const q = qs.get("q") ?? ""
          if (q.length < 1) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "missing_query",
                message: "GET /brain/query requires a non-empty `q` query param.",
              }),
            )
            return
          }
          const topK = clampInt(qs.get("topK"), 10, 1, 50)
          const explicitWorkspace = qs.get("workspace") ?? undefined
          const federated = !explicitWorkspace || explicitWorkspace === "all"

          const mapHit = (
            hit: { sourceId: string; text: string; score: number; metadata?: unknown },
            workspaceSlug: string,
          ) => {
            const meta = (hit.metadata ?? {}) as Record<string, unknown>
            const sessionId =
              typeof meta.sessionId === "string"
                ? meta.sessionId
                // Fallback for a source with no `sessionId` in its
                // metadata (e.g. a knowledge-file source, not a
                // conversation) — parse the `sess-<id>` id form off
                // the raw sourceId instead of inventing one.
                : (hit.sourceId.match(/^(sess-[^#]+)/)?.[1] ?? undefined)
            return {
              sourceId: hit.sourceId,
              workspace: workspaceSlug,
              ...(sessionId ? { sessionId } : {}),
              ...(typeof meta.title === "string" ? { title: meta.title } : {}),
              score: hit.score,
              snippet: hit.text,
            }
          }

          if (!federated) {
            if (explicitWorkspace !== DEFAULT_BUCKET && !readRegisteredSlugs().has(explicitWorkspace!)) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "unknown_workspace",
                  message: `Workspace "${explicitWorkspace}" is not registered.`,
                }),
              )
              return
            }
            // No caller session on this surface — resolution is just the
            // explicit slug (already verified above), else the registry's
            // own default-bucket fallback.
            const workspace = opts.brains.resolveWorkspaceSlug(explicitWorkspace, undefined)
            try {
              const brain = opts.brains.getBrain(workspace)
              const result = await brain.getProvider().query({ query: q, topK })
              const hits = result.hits.map(hit => mapHit(hit, workspace))
              res.writeHead(200, { "content-type": "application/json" })
              // `partial`: the brain's index is still being built (or capped),
              // so documents not indexed yet cannot appear.
              res.end(JSON.stringify({ workspace, hits, ...(result.partial ? { partial: true } : {}) }))
            } catch (err) {
              res.writeHead(500, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "brain_query_failed",
                  message: err instanceof Error ? err.message : String(err),
                }),
              )
            }
            return
          }

          // Federated: every registered workspace slug, plus the
          // implicit `default` bucket (every daemon has one even when
          // unregistered — same fallback `resolveWorkspaceSlug` uses).
          let slugs: string[]
          try {
            const config = await loadWorkspacesConfig()
            slugs = Array.from(new Set([DEFAULT_BUCKET, ...config.workspaces.map(w => w.slug)]))
          } catch {
            slugs = [DEFAULT_BUCKET]
          }

          // One brain at a time, never `Promise.all`: on the in-memory
          // fallback a cold query builds that brain's whole in-process index,
          // and building every brain at once stacks their peaks (E96: a
          // federated cold query needed the sum of all brains' heaps). A brain
          // answering from an incomplete index is listed in
          // `workspacesPartial`.
          const workspacesErrored: string[] = []
          const workspacesPartial: string[] = []
          const perBrain: Array<Array<ReturnType<typeof mapHit>>> = []
          for (const slug of slugs) {
            try {
              const brain = opts.brains!.getBrain(slug)
              const result = await brain.getProvider().query({ query: q, topK })
              if (result.partial) workspacesPartial.push(slug)
              perBrain.push(result.hits.map(hit => mapHit(hit, slug)))
            } catch {
              workspacesErrored.push(slug)
            }
          }
          const hits = perBrain
            .flat()
            .sort((a, b) => b.score - a.score)
            .slice(0, topK)

          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              workspace: "all",
              hits,
              ...(workspacesErrored.length > 0 ? { workspacesErrored } : {}),
              ...(workspacesPartial.length > 0 ? { partial: true, workspacesPartial } : {}),
            }),
          )
          return
        }

        if (path === "/worktrees" && req.method === "GET") {
          if (guardBrowserOrigin(req, res)) return
          // Read-only worktree status surface — lists linked worktrees,
          // their live PR integration, and the sessions whose cwd sits in
          // each worktree. The heavy join is delegated to an injected lister
          // so the runtime stays free of `@agentproto/worktree`.
          if (!opts.listWorktreeStatuses) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "worktree_status_not_configured",
                message:
                  "GET /worktrees is not enabled — the daemon was started " +
                  "without a worktree status lister. The host must wire " +
                  "`listWorktreeStatuses` in createGateway.",
              })
            )
            return
          }
          const reqUrl = req.url ?? ""
          const queryString = reqUrl.includes("?")
            ? reqUrl.slice(reqUrl.indexOf("?") + 1)
            : ""
          const qs = new URLSearchParams(queryString)
          const repoRoot = qs.get("repoRoot") ?? undefined
          const workspaceSlug = qs.get("workspaceSlug") ?? undefined
          const openOnly =
            qs.get("openOnly") === "1" || qs.get("openOnly") === "true"
          // Transport twin of the tool's `sessionId`: just that session's
          // worktree, computed alone.
          const sessionRef = qs.get("sessionId")
          if (sessionRef) {
            const desc = opts.sessions?.findByIdOrName(sessionRef)
            if (!desc) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "session_not_found" }))
              return
            }
            const scope = sessionWorktreeScope(desc)
            try {
              const worktrees = scope
                ? await opts.listWorktreeStatuses(scope.repoRoot, {
                    paths: [scope.worktreePath],
                  })
                : []
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ worktrees }))
            } catch (err) {
              res.writeHead(500, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "worktree_status_failed",
                  message: err instanceof Error ? err.message : String(err),
                })
              )
            }
            return
          }
          const resolved = await resolveWorktreeQueryRoot({
            repoRoot: repoRoot ?? undefined,
            workspaceSlug: workspaceSlug ?? undefined,
          })
          if (!resolved.ok) {
            res.writeHead(resolved.status, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: resolved.error }))
            return
          }
          try {
            let worktrees = await opts.listWorktreeStatuses(resolved.repoRoot)
            if (openOnly) {
              worktrees = worktrees.filter(w => w.pr?.state === "open")
            }
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ worktrees }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "worktree_status_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/worktrees/gc" && req.method === "POST") {
          if (guardBrowserOrigin(req, res)) return
          // Transport twin of `GET /worktrees`, over the `gc` engine
          // (`planGc` / `applyGc`). DEFAULTS TO A DRY RUN — `apply` must be
          // explicitly true to mutate. All classification + safety
          // (merge-gated reclaim, open-PR-is-hold, dirty-is-salvage-only)
          // lives in the injected runner's engine, untouched here.
          if (!opts.runWorktreeGc) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "worktree_gc_not_configured",
                message:
                  "POST /worktrees/gc is not enabled — the daemon was started " +
                  "without a worktree gc runner. The host must wire " +
                  "`runWorktreeGc` in createGateway.",
              })
            )
            return
          }
          const body = await readJsonBody(req)
          const obj: object =
            typeof body === "object" && body !== null ? body : {}
          const repoRoot =
            "repoRoot" in obj && typeof obj.repoRoot === "string"
              ? obj.repoRoot
              : undefined
          const workspaceSlug =
            "workspaceSlug" in obj && typeof obj.workspaceSlug === "string"
              ? obj.workspaceSlug
              : undefined
          // Accept a real JSON boolean or its "true"/"false" string form, so
          // the HTTP surface is as lenient as the MCP tool's `mcpBool`.
          const apply = "apply" in obj && (obj.apply === true || obj.apply === "true")
          const salvageDirty =
            "salvageDirty" in obj &&
            (obj.salvageDirty === true || obj.salvageDirty === "true")
          const includeDetached =
            "includeDetached" in obj &&
            (obj.includeDetached === true || obj.includeDetached === "true")
          // Numeric, lenient like the MCP tool's `mcpNumber`: a real number or
          // its string form; anything else is dropped (the engine's default
          // window applies).
          const rawActiveMinutes = "activeMinutes" in obj ? obj.activeMinutes : undefined
          const activeMinutes =
            typeof rawActiveMinutes === "number" && Number.isFinite(rawActiveMinutes)
              ? rawActiveMinutes
              : typeof rawActiveMinutes === "string" &&
                  rawActiveMinutes.trim() !== "" &&
                  Number.isFinite(Number(rawActiveMinutes))
                ? Number(rawActiveMinutes)
                : undefined
          let expectedPlan: ReturnType<typeof parseExpectedPlan>
          try {
            expectedPlan = parseExpectedPlan("expectedPlan" in obj ? obj.expectedPlan : undefined)
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "invalid_expected_plan",
                message: err instanceof Error ? err.message : String(err),
              })
            )
            return
          }
          const resolved = await resolveWorktreeQueryRoot({
            repoRoot,
            workspaceSlug,
          })
          if (!resolved.ok) {
            res.writeHead(resolved.status, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: resolved.error }))
            return
          }
          try {
            const result = await opts.runWorktreeGc({
              repoRoot: resolved.repoRoot,
              apply,
              salvageDirty,
              includeDetached,
              // The daemon's own live in-memory registry — fresher than
              // whatever's on disk, and always available here since this
              // route is only reachable when a SessionsRegistry is wired
              // (`opts.sessions`, e.g. the /sessions family above).
              protectedPaths: opts.sessions ? livingSessionCwds(opts.sessions) : undefined,
              ...("noisePaths" in obj && Array.isArray(obj.noisePaths)
                ? { noisePaths: obj.noisePaths.filter((p): p is string => typeof p === "string") }
                : {}),
              ...("ignoredArtifacts" in obj && Array.isArray(obj.ignoredArtifacts)
                ? { ignoredArtifacts: obj.ignoredArtifacts.filter((p): p is string => typeof p === "string") }
                : {}),
              ...(activeMinutes !== undefined ? { activeMinutes } : {}),
              ...(expectedPlan ? { expectedPlan } : {}),
              ...("reviewedPaths" in obj && Array.isArray(obj.reviewedPaths)
                ? { reviewedPaths: obj.reviewedPaths.filter((p): p is string => typeof p === "string") }
                : {}),
            })
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(result))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "worktree_gc_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/branches/gc" && req.method === "POST") {
          if (guardBrowserOrigin(req, res)) return
          // Transport twin of the `branch_gc` MCP tool. DEFAULTS TO A DRY
          // RUN — `apply` must be explicitly true, and then `scopes` too.
          if (!opts.runBranchGc) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "branch_gc_not_configured",
                message:
                  "POST /branches/gc is not enabled — the daemon was started " +
                  "without a branch gc runner. The host must wire `runBranchGc` in createGateway.",
              })
            )
            return
          }
          const body = await readJsonBody(req)
          const obj: Record<string, unknown> =
            typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
          const str = (k: string): string | undefined => (typeof obj[k] === "string" ? (obj[k] as string) : undefined)
          const bool = (k: string): boolean => obj[k] === true || obj[k] === "true"
          const scopes = Array.isArray(obj.scopes)
            ? obj.scopes.filter((x): x is BranchGcKind => x === "local" || x === "remote" || x === "orphan")
            : undefined
          const minAgeRaw = obj.minAgeDays
          const minAgeDays =
            typeof minAgeRaw === "number" ? minAgeRaw : typeof minAgeRaw === "string" && minAgeRaw.trim() !== "" ? Number(minAgeRaw) : undefined
          const minLineRaw = obj.minLineCoverage
          const minLineCoverage =
            typeof minLineRaw === "number" ? minLineRaw : typeof minLineRaw === "string" && minLineRaw.trim() !== "" ? Number(minLineRaw) : undefined
          const apply = bool("apply")
          if (apply && !scopes?.length) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "scopes_required", message: "`apply: true` requires explicit `scopes`." }))
            return
          }
          const resolved = await resolveWorktreeQueryRoot({ repoRoot: str("repoRoot"), workspaceSlug: str("workspaceSlug") })
          if (!resolved.ok) {
            res.writeHead(resolved.status, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: resolved.error }))
            return
          }
          try {
            const base = str("base")
            const anchor = str("anchor")
            const result = withBranchGcApplySummary(
              await opts.runBranchGc({
                repoRoot: resolved.repoRoot,
                apply,
                includeReviewed: bool("includeReviewed"),
                ...(base ? { base } : {}),
                ...(scopes?.length ? { scopes } : {}),
                ...(minAgeDays !== undefined && Number.isFinite(minAgeDays) ? { minAgeDays } : {}),
                ...(minLineCoverage !== undefined && Number.isFinite(minLineCoverage) ? { minLineCoverage } : {}),
                ...(bool("requireOperatorBelowGuard") ? { requireOperatorBelowGuard: true } : {}),
                ...(anchor ? { anchor } : {}),
              }),
            )
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(result))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({ error: "branch_gc_failed", message: err instanceof Error ? err.message : String(err) })
            )
          }
          return
        }

        if (path === "/branches/gc/verdict" && req.method === "POST") {
          if (guardBrowserOrigin(req, res)) return
          if (!opts.recordBranchGcVerdict) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "branch_gc_verdict_not_configured",
                message: "POST /branches/gc/verdict is not enabled — the host must wire `recordBranchGcVerdict`.",
              })
            )
            return
          }
          const body = await readJsonBody(req)
          const obj: Record<string, unknown> =
            typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
          const { repoRoot, workspaceSlug, ...verdict } = obj
          // This loopback REST route carries no caller identity, so it is not
          // an operator surface: refuse `operator` here and require the
          // authenticated operator MCP call for a guard override.
          if ("operator" in verdict) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "operator_requires_operator_surface",
                message: "operator approval must be recorded through the operator MCP surface, not POST /branches/gc/verdict",
              })
            )
            return
          }
          const resolved = await resolveWorktreeQueryRoot({
            repoRoot: typeof repoRoot === "string" ? repoRoot : undefined,
            workspaceSlug: typeof workspaceSlug === "string" ? workspaceSlug : undefined,
          })
          if (!resolved.ok) {
            res.writeHead(resolved.status, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: resolved.error }))
            return
          }
          try {
            const record = await opts.recordBranchGcVerdict({ repoRoot: resolved.repoRoot, verdict })
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ recorded: true, record }))
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({ error: "invalid_branch_verdict", message: err instanceof Error ? err.message : String(err) })
            )
          }
          return
        }

        if (path === "/branches/gc/approve" && req.method === "POST") {
          if (guardBrowserOrigin(req, res)) return
          if (!opts.approveBranchGcVerdict) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "branch_gc_approve_not_configured",
                message: "POST /branches/gc/approve is not enabled — the host must wire `approveBranchGcVerdict`.",
              })
            )
            return
          }
          // The operator trust boundary for a guard override (the session
          // refusal in `branch_gc_verdict` stays as it is). Two checks:
          //  1. The per-boot bearer from runtime.json (mode 0600), in the
          //     Authorization header ONLY: no loopback bypass, no allowlisted
          //     Origin, no `?token=`, no embed token. That is what the CLI's
          //     daemon client sends; a browser page cannot.
          //  2. No session identity at all: a valid session token, or ANY
          //     caller-session claim (query or header, trusted or not), is
          //     refused. The CLI forwards `$AGENTPROTO_SESSION_ID` as that
          //     header, so `agentproto branch gc approve` run from inside a
          //     daemon-spawned session is refused here, not just by the CLI.
          if (!opts.token || req.headers.authorization !== `Bearer ${opts.token}`) {
            res.writeHead(401, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "operator_bearer_required",
                message: `POST /branches/gc/approve requires \`Authorization: Bearer <token>\`. ${SESSIONS_TOKEN_HINT}`,
              })
            )
            return
          }
          if (
            credentialSessionOf(req) !== undefined ||
            parseCallerSessionIdQuery(req.url ?? "") !== undefined ||
            parseCallerSessionIdHeader(req) !== undefined
          ) {
            res.writeHead(403, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "operator_requires_operator_surface",
                message: "operator approval must be recorded by the operator, not by a session",
              })
            )
            return
          }
          const body = await readJsonBody(req)
          const obj: Record<string, unknown> =
            typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
          const target = typeof obj.target === "string" ? obj.target.trim() : ""
          const by = typeof obj.by === "string" ? obj.by.trim() : ""
          if (!target || !by) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_input", message: "`target` (sha or branch) and `by` are required" }))
            return
          }
          const resolved = await resolveWorktreeQueryRoot({
            repoRoot: typeof obj.repoRoot === "string" ? obj.repoRoot : undefined,
            workspaceSlug: typeof obj.workspaceSlug === "string" ? obj.workspaceSlug : undefined,
          })
          if (!resolved.ok) {
            res.writeHead(resolved.status, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: resolved.error }))
            return
          }
          try {
            const result = await opts.approveBranchGcVerdict({
              repoRoot: resolved.repoRoot,
              target,
              by,
              ...(typeof obj.note === "string" && obj.note.trim() ? { note: obj.note.trim() } : {}),
              ...(obj.dryRun === true || obj.dryRun === "true" ? { dryRun: true } : {}),
            })
            res.writeHead(result.ok ? 200 : 409, { "content-type": "application/json" })
            res.end(JSON.stringify(result))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({ error: "branch_gc_approve_failed", message: err instanceof Error ? err.message : String(err) })
            )
          }
          return
        }

        // /activities/:id/wait — blocking long-poll on ONE activity record:
        // resolves with the freshly-projected ActivityRecord when it next
        // announces a change (`activity:changed` — state/waitingOn really
        // moved), immediately when it is already terminal (terminal records
        // are immutable, so there is nothing left to wait for), or with
        // `{timedOut:true}` when `timeoutMs` elapses (default 25000, cap
        // 55000 to stay under typical HTTP client/proxy timeouts — same
        // budget and response split as GET /policies/:id/wait; callers chain
        // requests for longer waits). Same origin guard + 501-when-unwired
        // as GET /activities below.
        const activityWaitMatch = path.match(/^\/activities\/([^/]+)\/wait$/)
        if (activityWaitMatch && req.method === "GET") {
          if (guardBrowserOrigin(req, res)) return
          if (!opts.activityProjector) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "activities_not_configured",
                message:
                  "GET /activities/:id/wait is not enabled — the daemon was " +
                  "started without an activity projector.",
              })
            )
            return
          }
          const activityId = decodeURIComponent(activityWaitMatch[1] ?? "")
          const reqUrl = req.url ?? ""
          const qs = new URLSearchParams(
            reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
          )
          const timeoutMs = clampInt(qs.get("timeoutMs"), 25_000, 1_000, 55_000)
          try {
            // Fast 404 when no owner projects this id at all — no point
            // blocking on an id nothing will ever announce (mirrors the
            // policy wait's fast policy_not_found).
            const known = opts.activityProjector
              .list({ includeTerminal: true })
              .some(rec => rec.id === activityId)
            if (!known) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "activity_not_found", activityId }))
              return
            }
            const activity = await opts.activityProjector.wait(activityId, { timeoutMs })
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(activity ?? { timedOut: true, activityId }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "activities_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/activities" && req.method === "GET") {
          if (guardBrowserOrigin(req, res)) return
          // Read-only Activity ledger surface — the unified active/pending
          // read-model over completion policies, session turns, routine/
          // workflow steps, and opened PRs. Recomputed from the owners on
          // every call (a projection, never a registry). Mirrors the MCP
          // `activities_list` tool — same projector, same filter, same shape.
          if (!opts.activityProjector) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "activities_not_configured",
                message:
                  "GET /activities is not enabled — the daemon was started " +
                  "without an activity projector.",
              })
            )
            return
          }
          const reqUrl = req.url ?? ""
          const qs = new URLSearchParams(
            reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
          )
          const sessionId = qs.get("sessionId")
          const state = parseActivityState(qs.get("state"))
          const kind = parseActivityKind(qs.get("kind"))
          const source = parseActivitySource(qs.get("source"))
          const includeTerminal =
            qs.get("includeTerminal") === "1" || qs.get("includeTerminal") === "true"
          const filter: ActivityListFilter = {
            ...(sessionId !== null ? { sessionId } : {}),
            ...(state !== undefined ? { state } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(source !== undefined ? { source } : {}),
            ...(includeTerminal ? { includeTerminal } : {}),
          }
          try {
            const activities = opts.activityProjector.list(filter)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ activities, counts: activityCounts(activities) }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "activities_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // Workspace registry mutation — makes `agentproto workspace
        // add/remove/use` reachable off the CLI (e.g. the VS Code
        // "create workspace here" CTA). Same per-boot token gate as
        // other local mutating routes (POST /files/upload,
        // POST /permissions/:id, the /mcps/imports writes): these edit
        // ~/.agentproto/workspaces.json
        // and register directories the daemon will later use as a
        // session cwd, so they get the same protection as other
        // filesystem-mutating routes.
        //
        // NOTE: this is hand-wired REST, not a `defineTool` isomorphic
        // verb — there's no existing machinery in this repo that
        // projects one `defineTool` contract to cli+http+mcp+sdk (see
        // packages/worktree for the closest precedent: defineTool
        // contracts wired to CLI only, by hand, per call site). Doing
        // that generically was out of scope for unblocking the VS Code
        // extension; a follow-up could promote `commands/workspace.ts`
        // + these three routes to share one `defineTool` contract each.
        if (path === "/workspaces" && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as {
            path?: unknown
            slug?: unknown
            label?: unknown
          } | null
          if (!body || typeof body.path !== "string" || !body.path) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "missing_path" }))
            return
          }
          if (!isAbsolute(body.path)) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "workspace_path_not_absolute",
                message: `path must be absolute, got "${body.path}".`,
              })
            )
            return
          }
          try {
            await stat(body.path)
          } catch {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "workspace_path_not_found",
                message: `"${body.path}" doesn't exist.`,
              })
            )
            return
          }
          if (body.slug !== undefined && typeof body.slug !== "string") {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_slug" }))
            return
          }
          if (body.label !== undefined && typeof body.label !== "string") {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_label" }))
            return
          }
          try {
            const config = await loadWorkspacesConfig()
            const next = addWorkspace(config, {
              slug: body.slug || basename(body.path),
              path: body.path,
              ...(body.label ? { label: body.label } : {}),
            })
            await saveWorkspacesConfig(next)
            res.writeHead(201, { "content-type": "application/json" })
            res.end(JSON.stringify(next))
          } catch (err) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "workspace_add_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/workspaces/active" && req.method === "PUT") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as { slug?: unknown } | null
          if (!body || typeof body.slug !== "string" || !body.slug) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "missing_slug" }))
            return
          }
          try {
            const config = await loadWorkspacesConfig()
            const next = setActiveWorkspace(config, body.slug)
            await saveWorkspacesConfig(next)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(next))
          } catch (err) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "workspace_not_found",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // Generic /workspaces/:slug — checked after the fixed
        // /workspaces/active path above so PUT-active never gets
        // mis-parsed as a slug (matters if this ever grows a same-path
        // method; today DELETE vs PUT already disambiguate, but the
        // ordering keeps that true even if a GET or PATCH variant is
        // added here later).
        const workspaceSlugMatch = path.match(/^\/workspaces\/([^/]+)$/)
        if (workspaceSlugMatch && req.method === "DELETE") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const slug = decodeURIComponent(workspaceSlugMatch[1] ?? "")
          const config = await loadWorkspacesConfig()
          if (!findWorkspace(config, slug)) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "workspace_not_found", slug }))
            return
          }
          const next = removeWorkspace(config, slug)
          await saveWorkspacesConfig(next)
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(next))
          return
        }

        // REST twin of the MCP `config_get`/`config_set` tools
        // (config-tools.ts) — `~/.agentproto/config.json` over the
        // `config-schema.ts` key registry. BOTH routes require the per-boot
        // session token, same gate as `DELETE /workspaces/:slug`: even a
        // read here can surface `set`/fingerprint presence for every secret
        // field on the box (`daemon.authToken`, `tunnel.token`, per-adapter
        // auth, nested per-profile overrides), unlike the plain directory
        // listing `GET /workspaces` returns — defense in depth on top of the
        // deep secret-value redaction in `config-tools.ts` itself. The
        // built-in `@agentproto/config` app reaches this through
        // `app_tool_call`, not this route, so gating it costs that app
        // nothing.
        if (path === "/config" && req.method === "GET" && opts.configTools) {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const reqUrl = new URL(req.url ?? "/", "http://localhost")
          const keysParam = reqUrl.searchParams.get("keys")
          const sectionParam = reqUrl.searchParams.get("section")
          try {
            const result = await configGet(
              {
                ...(keysParam ? { keys: keysParam.split(",").map(k => k.trim()).filter(Boolean) } : {}),
                ...(sectionParam ? { section: sectionParam as ConfigKeySection } : {}),
              },
              opts.configTools,
            )
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(result))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "config_get_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/config" && req.method === "PATCH" && opts.configTools) {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as {
            key?: unknown
            value?: unknown
            unset?: unknown
            revision?: unknown
          } | null
          if (!body || typeof body.key !== "string" || !body.key) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_input", message: "missing `key`" }))
            return
          }
          const result = await configSet(
            {
              key: body.key,
              value: body.value,
              ...(typeof body.unset === "boolean" ? { unset: body.unset } : {}),
              ...(typeof body.revision === "string" ? { revision: body.revision } : {}),
            },
            opts.configTools,
            {
              credentialSessionId: credentialSessionOf(req),
              claimedSessionId: resolveCallerSessionId(req),
              isHostSpawned: id => {
                const desc = opts.sessions?.get(id)
                return desc !== undefined && desc.kind !== "external"
              },
            },
          )
          if (!result.ok) {
            const status =
              result.error === "not_writable" || result.error === "operator_only"
                ? 403
                : result.error === "stale_revision"
                  ? 409
                  : 400
            res.writeHead(status, { "content-type": "application/json" })
            res.end(JSON.stringify(result))
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(result))
          return
        }

        // Operator-only heap diagnostics (E99, heap-diagnostics.ts). Stricter
        // than the session-token gate: the exact daemon bearer, or loopback
        // with no Origin (no browser page, allowlisted or not, may trigger a
        // snapshot that blocks the event loop), and never a session
        // principal (a valid session token, or a claim naming a session the
        // daemon spawned), same rule as config_set's operator-only keys.
        // The snapshot takes the bearer alone once a token is configured: a
        // loopback proxy that drops Origin must not unlock it.
        if (
          opts.heapDiagnostics &&
          ((path === "/debug/heap" && req.method === "GET") ||
            (path === "/debug/heap-snapshot" && req.method === "POST"))
        ) {
          const bearerOk = !!opts.token && req.headers.authorization === `Bearer ${opts.token}`
          const localOk =
            isLoopback(req) &&
            req.headers.origin === undefined &&
            !(path === "/debug/heap-snapshot" && opts.token)
          if (!bearerOk && !localOk) {
            res.writeHead(401, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "unauthorized", message: "the daemon bearer (or a local, non-browser call) is required" }))
            return
          }
          const claimed = resolveCallerSessionId(req)
          const sessionPrincipal =
            credentialSessionOf(req) !== undefined ||
            (claimed !== undefined && (() => {
              const desc = opts.sessions?.get(claimed)
              return desc !== undefined && desc.kind !== "external"
            })())
          if (sessionPrincipal) {
            res.writeHead(403, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "operator_only", message: "heap diagnostics are reserved to the operator; this call came from a session" }))
            return
          }
          if (path === "/debug/heap") {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(opts.heapDiagnostics.report()))
            return
          }
          const result = opts.heapDiagnostics.snapshot()
          const status = result.ok ? 200 : result.error === "insufficient_memory" ? 507 : 500
          res.writeHead(status, { "content-type": "application/json" })
          res.end(JSON.stringify(result))
          return
        }

        // Hot-reload `providers.json` into the daemon's own env after
        // `agentproto auth provider set`. A restart would pick the key up
        // too, but it would also kill every live session — this mutates
        // only env vars that are not already set (explicit env wins, same
        // rule as boot) and never returns key material.
        if (path === "/providers/reload" && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          try {
            const providers = await injectProviderKeysIntoEnv(process.env)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ ok: true, providers }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "providers_reload_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        if (path === "/mcps/imports" && req.method === "GET") {
          const config = await loadImportedMcps()
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(config))
          return
        }
        if (path === "/mcps/imports" && req.method === "POST") {
          // Writes ~/.agentproto/imported-mcps.json — same per-boot token
          // gate as the other mutating routes (see /workspaces above).
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as {
            sourceMcpId?: string
            alias?: string
            callTimeoutMs?: number | null
          } | null
          if (!body || typeof body.sourceMcpId !== "string") {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "missing_sourceMcpId" }))
            return
          }
          const callTimeout = parseCallTimeoutInput(body.callTimeoutMs)
          if (!callTimeout.ok) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "invalid_callTimeoutMs", value: body.callTimeoutMs, min: MIN_CALL_TIMEOUT_MS, max: MAX_CALL_TIMEOUT_MS }))
            return
          }
          const discovered = await discoverMcps()
          const snapshot = discovered.find(d => d.id === body.sourceMcpId)
          if (!snapshot) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "discovered_mcp_not_found",
                sourceMcpId: body.sourceMcpId,
              })
            )
            return
          }
          const added = await withImportsLock(async () => {
            const cfg = await loadImportedMcps()
            const out = await addImportWithSecrets(
              cfg,
              {
                snapshot,
                ...(body.alias ? { alias: body.alias } : {}),
                ...(callTimeout.value !== undefined ? { callTimeoutMs: callTimeout.value } : {}),
              },
              getMcpCredentialDeps()
            )
            await saveImportedMcps(out.config)
            return out
          })
          res.writeHead(201, { "content-type": "application/json" })
          res.end(
            JSON.stringify(
              added.warnings.length > 0
                ? { ...added.entry, warnings: added.warnings }
                : added.entry
            )
          )
          return
        }
        const importMatch = path.match(/^\/mcps\/imports\/(.+)$/)
        if (importMatch && req.method === "DELETE") {
          // Writes ~/.agentproto/imported-mcps.json — same per-boot token
          // gate as the other mutating routes (see /workspaces above).
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          // The id is URL-encoded since it contains colons + slashes
          // (e.g. claude-code:project:/path:name).
          const id = decodeURIComponent(importMatch[1] ?? "")
          const cfg = await loadImportedMcps()
          if (!cfg.imports.some(e => e.id === id)) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "import_not_found", id }))
            return
          }
          const sessionIds = sessionsUsingMcpImport(id, opts.sessions?.list() ?? [])
          if (sessionIds.length && new URL(req.url ?? "/", "http://localhost").searchParams.get("confirmInUse") !== "true") {
            res.writeHead(409, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "import_in_use", sessionIds }))
            return
          }
          await saveImportedMcps(removeImport(cfg, id))
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true, id }))
          return
        }

        if (path === "/mcps/discovered" && req.method === "GET") {
          // No host wiring needed — the scanner reads
          // ~/.claude.json + ~/.cursor/mcp.json + goose config
          // directly. Always available; cheap (~5ms typical).
          try {
            const mcps = await discoverMcps()
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ mcps }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "discovery_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // Browser-friendly proxy surface — same operations the MCP
        // tools expose (mcp_imported_status / list_tools / call) but
        // over plain HTTP so the /providers/mcp page can render them
        // without embedding an MCP client.
        if (path === "/mcps/proxy/status" && req.method === "GET") {
          if (!opts.mcpProxy) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "mcp_proxy_not_configured" }))
            return
          }
          try {
            const imports = await opts.mcpProxy.listAliases()
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ imports }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "proxy_status_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }
        const proxyToolsMatch = path.match(/^\/mcps\/proxy\/tools\/(.+)$/)
        if (proxyToolsMatch && req.method === "GET") {
          if (!opts.mcpProxy) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "mcp_proxy_not_configured" }))
            return
          }
          const alias = decodeURIComponent(proxyToolsMatch[1] ?? "")
          const out = await opts.mcpProxy.listTools(alias)
          res.writeHead(out.ok ? 200 : 502, {
            "content-type": "application/json",
          })
          res.end(JSON.stringify(out))
          return
        }
        if (path === "/mcps/proxy/call" && req.method === "POST") {
          // Invokes a tool on an imported MCP server, which may hold
          // third-party credentials — same per-boot token gate as the
          // other mutating routes (see /workspaces above), so a
          // browser drive-by can't reach the proxy without a token or
          // trusted Origin.
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          if (!opts.mcpProxy) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "mcp_proxy_not_configured" }))
            return
          }
          const body = (await readJsonBody(req)) as {
            alias?: unknown
            toolName?: unknown
            args?: unknown
          } | null
          if (
            !body ||
            typeof body.alias !== "string" ||
            typeof body.toolName !== "string"
          ) {
            res.writeHead(400, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "invalid_body",
                message: "expected { alias, toolName, args? }",
              })
            )
            return
          }
          // Same caller carriers as `/mcp`: a claim the caller is allowed to
          // make (trusted query, else trusted header), so an imported-call
          // hold on this route is attributed to the calling session instead
          // of the `"daemon"` pseudo-session. No claim stays a host call.
          const callerSessionId = resolveCallerSessionId(req)
          const result = await opts.mcpProxy.callTool(
            body.alias,
            body.toolName,
            body.args ?? {},
            ...(callerSessionId ? [{ callerSessionId }] : []),
          )
          res.writeHead(result.ok ? 200 : 502, {
            "content-type": "application/json",
          })
          res.end(JSON.stringify(result))
          return
        }

        // `GET /harnesses` is canonical (`{ harnesses }`, plus the same rows
        // under the deprecated `adapters` key for old readers); `GET
        // /adapters` is the deprecated spelling and carries a dated warning.
        if ((path === "/harnesses" || path === "/adapters") && req.method === "GET") {
          const canonical = path === "/harnesses"
          if (!opts.listAgentAdapters) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "lister_not_configured",
                message:
                  "Daemon was started without `listAgentAdapters` — see " +
                  "@agentproto/cli's `listInstalledAdapters` for the canonical impl.",
              })
            )
            return
          }
          try {
            const adapters = await opts.listAgentAdapters()
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(canonical
              ? { harnesses: adapters, adapters }
              : { adapters, warnings: [adapterDeprecation("GET /adapters", "GET /harnesses")] }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "list_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // HTTP twin of the MCP `capabilities_inventory` tool — same shared
        // builder (capabilities-inventory.ts) so the two surfaces can never
        // drift. Always 200s: per-source failures become an `error` string
        // on that block alone (see the builder's docblock).
        if (path === "/capabilities/inventory" && req.method === "GET") {
          const inventory = await computeCapabilitiesInventory({
            registry: opts.sessions,
            listAgentAdapters: opts.listAgentAdapters,
            mcpProxy: opts.mcpProxy,
          })
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(inventory))
          return
        }

        // Install an adapter by slug. Companion mutation to `GET /adapters`:
        // drives the cli's install path (npm-global for acp-catalog CLIs, the
        // manifest install[] pipeline for first-party adapters) and returns
        // the re-read status. Ordinary install failures come back as
        // `{ ok:false }` with 200 — a non-2xx is reserved for "not wired" /
        // "bad slug". `POST /adapters/:slug/install`.
        {
          const installMatch = path.match(
            /^\/(harnesses|adapters)\/([^/]+)\/install$/,
          )
          if (installMatch && req.method === "POST") {
            if (!opts.installAgentAdapter) {
              res.writeHead(501, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "installer_not_configured",
                  message:
                    "Daemon was started without `installAgentAdapter` — see " +
                    "@agentproto/cli's `installAdapter` for the canonical impl.",
                }),
              )
              return
            }
            const legacyInstall = installMatch[1] === "adapters"
            const slug = decodeURIComponent(installMatch[2]!)
            if (!/^[a-z][a-z0-9-]*$/.test(slug)) {
              res.writeHead(400, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "invalid_slug",
                  message: `invalid harness slug '${slug}': slugs are lower-kebab.`,
                }),
              )
              return
            }
            try {
              const result = await opts.installAgentAdapter(slug)
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify(legacyInstall
                ? { ...result, warnings: [adapterDeprecation("POST /adapters/:slug/install", "POST /harnesses/:slug/install")] }
                : result))
            } catch (err) {
              res.writeHead(500, { "content-type": "application/json" })
              res.end(
                JSON.stringify({
                  error: "install_failed",
                  message: err instanceof Error ? err.message : String(err),
                }),
              )
            }
            return
          }
        }

        // Read-only catalog/vendor endpoint (SPEC §5) — no session, no auth
        // gate (same policy as /adapters and /presets). Query params:
        // adapter, vendor, route, runnableOnly.
        if (path === "/catalog/models" && req.method === "GET") {
          if (!opts.listCatalogModels) {
            res.writeHead(501, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "lister_not_configured",
                message:
                  "Daemon was started without `listCatalogModels` — see " +
                  "`buildCatalogModels` in `catalog-models.ts`.",
              })
            )
            return
          }
          try {
            const qs = new URLSearchParams(
              url.includes("?") ? url.slice(url.indexOf("?") + 1) : "",
            )
            const runnableOnlyParam = qs.get("runnableOnly")
            const catalog = await opts.listCatalogModels({
              // `?harness=` is canonical, `?adapter=` its deprecated alias.
              ...((qs.get("harness") || qs.get("adapter")) ? { adapter: (qs.get("harness") || qs.get("adapter"))! } : {}),
              ...(qs.get("vendor") ? { vendor: qs.get("vendor")! } : {}),
              ...(qs.get("route") ? { route: qs.get("route")! } : {}),
              ...(runnableOnlyParam === "true" ? { runnableOnly: true } : {}),
            })
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify(catalog))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "list_failed",
                message: err instanceof Error ? err.message : String(err),
              })
            )
          }
          return
        }

        // Named auth-profile lifecycle (SPEC §1c). The daemon owns the
        // keychain + `~/.agentproto/auth-profiles.json`, so a remote client
        // (VS Code, cloud operator) provisions through these routes rather
        // than writing the files itself. The credential is INPUT-only: the
        // create response returns metadata + a fingerprint, never the secret.
        // Reads share the policy of the peer read routes above (no session
        // gate); writes (create / patch / delete) take the per-boot token,
        // see `refuseUnlessAuthorizedWrite`.
        if (path === "/auth/profiles" && req.method === "GET") {
          try {
            const qs = new URLSearchParams(
              url.includes("?") ? url.slice(url.indexOf("?") + 1) : "",
            )
            const endpoint = qs.get("endpoint")
            const profiles = await listAuthProfiles(endpoint ?? undefined)
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ profiles }))
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: "list_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        if (path === "/auth/profiles" && req.method === "POST") {
          if (refuseUnlessAuthorizedWrite(req, res, "/auth/profiles")) return
          const body = (await readJsonBody(req)) as {
            id?: unknown
            endpoint?: unknown
            method?: unknown
            credential?: unknown
            source?: unknown
            label?: unknown
            credentialRef?: unknown
            routes?: unknown
          } | null
          try {
            const created = await createAuthProfile(
              {
                id: String(body?.id ?? ""),
                endpoint: String(body?.endpoint ?? ""),
                method: body?.method as "oauth-bearer" | "api-key",
                ...(typeof body?.credential === "string" ? { credential: body.credential } : {}),
                ...(typeof body?.source === "string" ? { source: body.source } : {}),
                ...(typeof body?.label === "string" ? { label: body.label } : {}),
                ...(typeof body?.credentialRef === "string"
                  ? { credentialRef: body.credentialRef }
                  : {}),
                ...(Array.isArray(body?.routes)
                  ? { routes: body.routes.filter((r): r is string => typeof r === "string") }
                  : {}),
              },
              defaultProfileProvisionDeps(),
            )
            res.writeHead(201, { "content-type": "application/json" })
            res.end(JSON.stringify({ profile: created }))
          } catch (err) {
            const status = err instanceof AuthProfileValidationError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error:
                  err instanceof AuthProfileValidationError
                    ? "invalid_input"
                    : "create_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        const authProfileMatch = path.match(/^\/auth\/profiles\/(.+)$/)
        if (authProfileMatch && req.method === "DELETE") {
          if (refuseUnlessAuthorizedWrite(req, res, "/auth/profiles")) return
          const id = decodeURIComponent(authProfileMatch[1] ?? "")
          try {
            const result = await deleteAuthProfile(id, defaultProfileProvisionDeps())
            res.writeHead(result.deleted ? 200 : 404, {
              "content-type": "application/json",
            })
            res.end(JSON.stringify(result))
          } catch (err) {
            const status = err instanceof AuthProfileValidationError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error:
                  err instanceof AuthProfileValidationError
                    ? "invalid_input"
                    : "delete_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        if (authProfileMatch && req.method === "PATCH") {
          if (refuseUnlessAuthorizedWrite(req, res, "/auth/profiles")) return
          const id = decodeURIComponent(authProfileMatch[1] ?? "")
          const body = (await readJsonBody(req)) as {
            label?: unknown
            costBudget?: unknown
          } | null
          try {
            const patch = {
              ...(body && "label" in body ? { label: body.label as string | null } : {}),
              ...(body && "costBudget" in body
                ? { costBudget: body.costBudget as CostBudget | null }
                : {}),
            }
            const updated = await updateAuthProfile(id, patch, defaultProfileProvisionDeps())
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ profile: updated }))
          } catch (err) {
            // updateAuthProfile throws the same AuthProfileValidationError
            // for "unknown id" as for a bad field — split 404 from 400 on
            // the message, same disambiguation used elsewhere in this file
            // (e.g. the session-lookup routes above).
            const message = err instanceof Error ? err.message : String(err)
            const notFound = err instanceof AuthProfileValidationError && message.startsWith("no profile with id")
            const status = notFound ? 404 : err instanceof AuthProfileValidationError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: notFound
                  ? "not_found"
                  : err instanceof AuthProfileValidationError
                    ? "invalid_input"
                    : "update_failed",
                message,
              }),
            )
          }
          return
        }

        // User presets are private saved spawn configurations. Keep this
        // deliberately distinct from `/presets` below, which is the static
        // provider-preset catalog retained for compatibility.
        // `?includeRecent=1` ALSO returns up to 5 distinct recent spawn
        // configs (adapter, model, profileRef, cwd) derived from this
        // host's own session history, each marked `recent: true` — not
        // persisted, mirrors `user_preset_list({ includeRecent: true })`.
        if (path === "/user-presets" && req.method === "GET") {
          const includeRecent = new URL(req.url ?? "/", "http://localhost").searchParams.get("includeRecent") === "1"
          const presets = await listUserPresets()
          const recent = includeRecent ? deriveRecentSpawnConfigs(opts.sessions?.list() ?? []) : undefined
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ presets, ...(recent ? { recent } : {}) }))
          return
        }
        // POST /user-presets — create or update a favorite (upsert by id).
        // `saveUserPreset` is the single validation boundary (the same Zod
        // parse the CLI goes through), so a bad body surfaces as a 400 with
        // the parse message rather than a silent 500. Token-gated like the
        // other filesystem-mutating routes (POST /workspaces above): a preset
        // pins a `cwd` the daemon will later spawn into and a profileRef the
        // spawn bills against, so it earns the same protection as a GET does
        // not. The body still carries only a profileRef *reference*, never
        // credential material.
        if (path === "/user-presets" && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as Partial<UserPreset> | null
          try {
            await saveUserPreset((body ?? {}) as UserPreset)
            const saved = await getUserPreset(String(body?.id ?? ""))
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({
              preset: saved,
              ...(body?.adapter !== undefined
                ? { warnings: [`POST /user-presets: ${ADAPTER_FIELD_DEPRECATION}`] }
                : {}),
            }))
          } catch (err) {
            const status = err instanceof ZodError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: err instanceof ZodError ? "invalid_input" : "save_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        // DELETE /user-presets/:id — remove a favorite. 404 when it never
        // existed, mirroring DELETE /auth/profiles/:id above.
        const userPresetMatch = path.match(/^\/user-presets\/(.+)$/)
        if (userPresetMatch && req.method === "DELETE") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const id = decodeURIComponent(userPresetMatch[1] ?? "")
          const deleted = await deleteUserPreset(id)
          res.writeHead(deleted ? 200 : 404, { "content-type": "application/json" })
          res.end(JSON.stringify({ deleted }))
          return
        }

        // Capability bundles (PLAN D phase 1) — HTTP twins of the
        // bundle_list/bundle_create/bundle_update/bundle_delete MCP tools.
        // GET /bundles → { bundles: (Bundle & { dangling: string[] })[] }
        if (path === "/bundles" && req.method === "GET") {
          const [bundlesFile, importedConfig, config] = await Promise.all([
            loadBundles(),
            loadImportedMcps(),
            loadConfig(),
          ])
          const importedIds = new Set(importedConfig.imports.map(e => e.id))
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              bundles: effectiveBundles(
                bundlesFile.bundles,
                config.defaults?.browser?.proxyImport,
                importedConfig,
              ).map(b => ({ ...b, dangling: danglingImports(b, importedIds) })),
            }),
          )
          return
        }
        // POST /bundles — create. Token-gated like POST /user-presets: a
        // bundle grants MCP-mount capability to any future spawn naming it.
        if (path === "/bundles" && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const body = (await readJsonBody(req)) as Partial<Bundle> | null
          try {
            const bundle = await createBundle({
              id: String(body?.id ?? ""),
              label: String(body?.label ?? ""),
              ...(body?.description ? { description: body.description } : {}),
              mcpImports: Array.isArray(body?.mcpImports) ? body.mcpImports : body?.mcpImports === "*" ? "*" : [],
              ...(body?.includeDaemon !== undefined ? { includeDaemon: body.includeDaemon } : {}),
              ...(body?.toolFilters !== undefined ? { toolFilters: body.toolFilters } : {}),
              skills: Array.isArray(body?.skills) ? body.skills : [],
            })
            res.writeHead(201, { "content-type": "application/json" })
            res.end(JSON.stringify({ bundle }))
          } catch (err) {
            const status = err instanceof ZodError || err instanceof BundleValidationError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: err instanceof ZodError || err instanceof BundleValidationError ? "invalid_input" : "create_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        // PUT /bundles/:id — partial update (merge). 404 when `id` doesn't
        // exist. Token-gated.
        const bundleUpdateMatch = path.match(/^\/bundles\/(.+)$/)
        if (bundleUpdateMatch && req.method === "PUT") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const id = decodeURIComponent(bundleUpdateMatch[1] ?? "")
          const body = (await readJsonBody(req)) as Partial<Bundle> | null
          try {
            const bundle = await updateBundle(id, body ?? {})
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ bundle }))
          } catch (err) {
            const notFound = err instanceof BundleValidationError && err.message.includes("not found")
            const status = notFound ? 404 : err instanceof ZodError || err instanceof BundleValidationError ? 400 : 500
            res.writeHead(status, { "content-type": "application/json" })
            res.end(
              JSON.stringify({
                error: notFound
                  ? "not_found"
                  : err instanceof ZodError || err instanceof BundleValidationError
                    ? "invalid_input"
                    : "update_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          }
          return
        }
        // DELETE /bundles/:id — 404 when it never existed. Token-gated.
        if (bundleUpdateMatch && req.method === "DELETE") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const id = decodeURIComponent(bundleUpdateMatch[1] ?? "")
          const deleted = await deleteBundle(id)
          res.writeHead(deleted ? 200 : 404, { "content-type": "application/json" })
          res.end(JSON.stringify({ deleted }))
          return
        }

        // Preset routes — static data, always available (no registry opt-in).
        // GET /presets → { presets: AdapterEntry<PresetInfo>[] }
        if (path === "/presets" && req.method === "GET") {
          const handled = await handlePresets(req, res, path)
          if (handled) return
        }

        // Tunnel routes — only registered when the gateway was built with
        // a TunnelRegistry. /tunnels, /tunnels/:id.
        if (opts.tunnels && path.startsWith("/tunnels")) {
          // Creating / deleting / revoking tunnels and storing provider
          // credentials are mutating: same gate as mutating /sessions/*.
          if (refuseUnlessAuthorizedWrite(req, res, "/tunnels")) return
          const handled = await handleTunnels(req, res, path, opts.tunnels)
          if (handled) return
        }

        // Sentinel routes — the daemon-HTTP surface `agentproto sentinel`
        // talks to (no in-process registry to call from a separate CLI
        // invocation, unlike the MCP sentinel_* tools). /sentinels,
        // /sentinels/:id.
        if (opts.sentinels && path.startsWith("/sentinels")) {
          const handled = await handleSentinels(req, res, path, opts.sentinels)
          if (handled) return
        }

        // Session-follow routes — /follows, /follows/:idOrKey.
        if (opts.follows && (path === "/follows" || path.startsWith("/follows/"))) {
          const handled = await handleFollows(req, res, path, opts.follows)
          if (handled) return
        }

        // llm-endpoint routes — only registered when the gateway was built
        // with an LlmEndpointRegistry (features.llmEndpoint on).
        // /llm-endpoint/status, /llm-endpoint/restart.
        if (opts.llmEndpoint && path.startsWith("/llm-endpoint")) {
          const handled = await handleLlmEndpoint(req, res, path, opts.llmEndpoint)
          if (handled) return
        }

        // Device-inference routes (DEVICES-PLAN item 1) — a read-only proxy
        // onto this daemon's own llm-endpoint sidecar, reachable ONLY over a
        // channel the tunnel server marked host-scoped (see
        // HOST_SCOPE_HEADER's doc comment) — never a plain remote-control
        // pairing. Only registered when the sidecar itself is wired; the
        // opt-in flag is checked (and can 403 even when the route exists)
        // inside the handler, mirroring `handleDevices`'s own
        // "wired vs. enabled" split. /device-inference/v1/models,
        // /device-inference/v1/chat/completions.
        if (opts.llmEndpoint && path.startsWith("/device-inference")) {
          const handled = await handleDeviceInference(
            req,
            res,
            path,
            opts.llmEndpoint,
            opts.deviceInferenceShare === true,
          )
          if (handled) return
        }

        // Device-spawn routes (DEVICES-PLAN PR-D) — the RECEIVING side of a
        // `device:<name>` sandbox spawn: this daemon self-proxies its own
        // /mcp + /sessions/:id/events/stream for a paired HOST-scoped
        // controller. The opt-in flag (and the host-scope header) are
        // checked inside the handler, mirroring /device-inference's own
        // "wired vs. enabled" split — here there's no optional dependency
        // to gate registration on (the self-proxy only needs this daemon's
        // own port, always known), so the route is always registered and
        // 403s until both gates pass. /device-spawn/mcp,
        // /device-spawn/sessions/:id/events/stream, etc.
        if (path === "/device-spawn" || path.startsWith("/device-spawn/")) {
          const handled = await handleDeviceSpawn(
            req,
            res,
            path,
            opts.port,
            opts.deviceSpawnAllow === true,
          )
          if (handled) return
        }

        // Device-prompt route (BOOTSTRAP P4 item 1) — the RECEIVING side of
        // `device_prompt` / `agentproto devices prompt`: self-proxies onto
        // this daemon's own POST /sessions/:id/prompt for a paired
        // HOST-scoped controller. Registered beside /device-spawn and gated
        // by the same two gates (checked inside the handler): the host-scope
        // header, then the deviceSpawnAllow opt-in.
        if (path.startsWith("/device-prompt/")) {
          const handled = await handleDevicePrompt(
            req,
            res,
            path,
            opts.port,
            opts.deviceSpawnAllow === true,
          )
          if (handled) return
        }

        // Remote-control routes — the REST twin of the MCP remote_enable/
        // remote_disable/remote_status tools, for `agentproto remote
        // enable/disable/status`. Only registered when the gateway was
        // built with a RemoteController.
        if (opts.remote && path.startsWith("/remote")) {
          // enable / disable publish or tear down the public tunnel: same
          // gate as mutating /sessions/*. /remote/status (GET) stays open.
          if (refuseUnlessAuthorizedWrite(req, res, "/remote")) return
          const handled = await handleRemoteControl(req, res, path, opts.remote)
          if (handled) return
        }

        // GET /routines — AIP-41 routine DEFINITIONS from the registrar.
        // Mirrors the MCP `routine_list` tool (orchestration-tools.ts).
        if (opts.routineRegistrar && path === "/routines") {
          const handled = await handleRoutinesListing(req, res, path, opts.routineRegistrar)
          if (handled) return
        }

        // GET /reactions — reaction runner health plus the wiring accessor.
        if (opts.reactions && path === "/reactions") {
          const handled = await handleReactionsHealth(req, res, path, opts.reactions)
          if (handled) return
        }

        // GET /identity - caller identity observation counters. Read-only
        // and open like `/reactions` and `/routines` above: it serves counts,
        // a start time and what enforce mode covers (AIP-46 rule 8), never a
        // token, a hash or a session id. Mutating routes keep their own gate.
        // `since` is the first boot recorded when the counters persist; the
        // totals then add up across restarts. `bootedAt` and `boots` say when,
        // and with what build, the daemon restarted.
        if (opts.identity && path === "/identity" && req.method === "GET") {
          const mode = await opts.identity.mode()
          const totals = identityTotals()
          const requireProof = opts.identity.resolveRequireProof
            ? await opts.identity.resolveRequireProof()
            : ((await loadConfig()).defaults?.identity?.requireProof ?? [])
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              mode,
              counters: totals.counters,
              refused: totals.refused,
              byRoute: totals.byRoute,
              claimOnlyByClass: totals.claimOnlyByClass,
              spawnProof: spawnProofReport(requireProof),
              enforces: {
                mode,
                surfaces: ["/mcp", ...IDENTITY_GATED_SESSION_ROUTES.map(r => r.label)],
                adapters: [...SESSION_TOKEN_ADAPTERS],
                sandboxed: false,
              },
              since: identitySince,
              bootedAt: identityBootedAt,
              ...(identityObservations ? { boots: identityBoots } : {}),
            }),
          )
          return
        }

        // GET /spawn-admission - spawn admission observation counters.
        // Read-only and open like `/identity` above: it serves counts, a
        // start time and per-stage outcomes, never a label, a session id or
        // a token. Counters are in memory and reset on a restart.
        if (path === "/spawn-admission" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(spawnAdmissionReport()))
          return
        }

        // Workflow routes — only registered when the gateway was built with
        // a WorkflowRunner. /workflows, /workflows/:id, /workflows/:id/cancel,
        // /workflows/:id/escalation/resolve. Mirrors the MCP `workflow_*`
        // tools (orchestration-tools.ts) — same WorkflowRunner instance.
        if (
          opts.workflowRunner &&
          (path === "/workflows" || path.startsWith("/workflows/"))
        ) {
          const handled = await handleWorkflows(req, res, path, opts.workflowRunner)
          if (handled) return
        }

        // Policy routes — POST /policies (attach), GET /policies (list),
        // POST /policies/:id/cancel, POST /policies/:id/ack, and the
        // blocking long-poll `GET /policies/:id/wait` (resolves when the
        // policy leaves watching/gating → done/blocked/awaiting-ack/
        // cancelled, or timeoutMs elapses). Mirrors the MCP `policy_attach/
        // status/cancel/ack/list` tools — same CompletionPolicySupervisor
        // instance. Only mounted when a supervisor is wired.
        if (
          opts.supervisor &&
          (path === "/policies" || path.startsWith("/policies/"))
        ) {
          const handled = await handlePolicies(
            req,
            res,
            path,
            opts.supervisor,
            opts.sessions,
          )
          if (handled) return
        }

        // Task ledger routes — GET/POST /tasks, GET/PATCH /tasks/:id.
        // Mirrors the /policies block: thin adapters over the same
        // TaskLedger the MCP `task_*` tools mutate. HTTP callers are
        // OPERATOR context (the subtree-scoped surface is the
        // /mcp/orchestrator gateway — same split as the policy tools).
        // Browser-origin guarded like /activities; PATCH is the human-UI
        // write path, rev-CAS answers 409 {conflict, current}.
        if (
          opts.taskLedger &&
          (path === "/tasks" || path.startsWith("/tasks/"))
        ) {
          if (guardBrowserOrigin(req, res)) return
          const handled = await handleTasks(req, res, path, opts.taskLedger)
          if (handled) return
        }

        // Approvals routes — HTTP twins over the approvals engine
        // (approvals/engine.ts): POST /approvals, GET /approvals?status=,
        // GET /approvals/:id, GET /approvals/:id/wait, POST
        // /approvals/:id/consume, GET /approvals/:id/attachments and
        // GET /approvals/:id/attachments/:name (an approval's files), plus two decide routes: web_click
        // (POST /approvals/:id/decision) and every configured adapter
        // channel (POST /approvals/:id/decision/:channel). HTTP callers are
        // OPERATOR context, same split as /tasks and /policies. Neither
        // decide route goes through the general `guardBrowserOrigin` gate:
        // web_click enforces its own, stricter Origin check against
        // `approvalsWebOrigins` (a DIFFERENT allowlist than
        // `daemon.allowedOrigins`) plus the per-boot token — applying both
        // gates would reject an origin that's correctly listed in one but
        // not the other; an adapter channel has no Origin at all (a webhook
        // callback isn't a browser) and is gated solely by that surface's
        // shared secret in `approvalsAdapterSurfaces`.
        // An approval link (a link-session token on `GET /approvals/:id`, its
        // attachments pair, or the link channel's decision route, `app-link-gate.ts`) is
        // served in link mode by the handler, never as the operator; like
        // `link-auth`, the page the link opened may call it same-origin.
        if (
          opts.approvals &&
          (path === "/approvals" || path.startsWith("/approvals/"))
        ) {
          const approvalLink = appLinkApprovalRequest(req, path, req.method ?? "GET", opts.appLinkKeyPath)
          const isDecisionRoute =
            /^\/approvals\/[^/]+\/decision$/.test(path) ||
            /^\/approvals\/[^/]+\/decision\/[^/]+$/.test(path)
          if (approvalLink) {
            if (!isSameOriginRequest(req) && guardBrowserOrigin(req, res)) return
          } else if (!isDecisionRoute && guardBrowserOrigin(req, res)) return
          const handled = await handleApprovals(req, res, path, opts.approvals, {
            ...(opts.token !== undefined ? { token: opts.token } : {}),
            webOrigins: opts.approvalsWebOrigins ?? [],
            ...(opts.approvalsAdapterSurfaces ? { adapterSurfaces: opts.approvalsAdapterSurfaces } : {}),
            ...(approvalLink
              ? { link: approvalLink, ...(opts.approvalsLinkChannel ? { linkChannel: opts.approvalsLinkChannel } : {}) }
              : {}),
            linkActorIds: opts.approvalsHumanTelegramIds ?? [],
            ...(opts.approvalsAttachmentDir ? { attachmentDir: opts.approvalsAttachmentDir } : {}),
            ...(opts.sessions
              ? { sessionExists: (id: string) => opts.sessions?.get(id) !== undefined }
              : {}),
            ...(!approvalLink && /^\/approvals\/[^/]+\/cancel$/.test(path) &&
            presentsAppLinkSession(req, opts.appLinkKeyPath)
              ? { presentsLinkSession: true }
              : {}),
          })
          if (handled) return
        }

        // Sandbox ledger routes — GET /sandboxes/:id/alive probes the box's
        // PROVIDER for liveness and stamps the verdict into the ledger. The
        // ledger `state` alone is not trustworthy (an e2b box can vanish
        // while the row still says paused/connected and still advertises its
        // app URL) — this route is the box-death signal, distinct from any
        // session-death signal. GET is read-only-but-probing, ungated.
        if (path.startsWith("/sandboxes")) {
          if ((req.method ?? "GET") !== "GET") {
            const gate = checkSessionsToken(req)
            if (gate !== "ok") {
              rejectUnauthorizedSession(req, res, gate)
              return
            }
          }
          const handled = await handleSandboxes(req, res, path, opts.resolveSandboxProvider)
          if (handled) return
        }

        // Permission inbox routes — GET /permissions (list pending across all
        // permission-hold sessions), POST /permissions/:id (approve/deny).
        // Mirrors the MCP `permissions_list` / `permissions_respond` tools —
        // same SessionsRegistry inbox. Only mounted when a registry is wired.
        if (opts.sessions && path.startsWith("/permissions")) {
          // Non-GET (approve/deny) is a mutating action — same per-boot token
          // gate as the mutating /sessions/* routes. GET is read-only, ungated.
          if ((req.method ?? "GET") !== "GET") {
            const gate = checkSessionsToken(req)
            if (gate !== "ok") {
              rejectUnauthorizedSession(req, res, gate)
              return
            }
          }
          const handled = await handlePermissions(
            req,
            res,
            path,
            opts.sessions,
            opts.resolveMessagingDefaults ?? resolveMessagingDefaults,
            opts.resolveOperatorDelegates ?? resolveOperatorDelegates,
            opts.resolveDelegationGateMode ?? resolveDelegationGateMode,
            opts.resolveProfileGateMode ?? resolveProfileGateMode,
            opts.resolveStdioMountGateMode ?? resolveStdioMountGateMode,
          )
          if (handled) return
        }

        // Pairing routes — E2E daemon pairing. POST /pairings/offer,
        // GET /pairings, DELETE /pairings/:fingerprint. All mutating routes
        // (and the offer route, which starts an outbound rendezvous dial) take
        // the per-boot token gate; GET is read-only. Only mounted when a
        // registry is wired.
        if (opts.pairings && path.startsWith("/pairings")) {
          if ((req.method ?? "GET") !== "GET") {
            const gate = checkSessionsToken(req)
            if (gate !== "ok") {
              rejectUnauthorizedSession(req, res, gate)
              return
            }
          }
          const handled = await handlePairings(req, res, path, opts.pairings)
          if (handled) return
        }

        // Device routes — role/kind/online layered on the same registries
        // /pairings and (PR-C) hostRegistry drive. GET /devices, PATCH
        // /devices/:fingerprint (rename), DELETE /devices/:fingerprint
        // (revoke — same effect as DELETE /pairings/:fingerprint for a
        // client device), POST /devices/add (register a host), POST
        // /devices/:id/exec (forward one HTTP request to a host), POST
        // /devices/:id/exec-stream/<subpath> (streaming counterpart, always
        // POST outer verb so it always takes the token gate below). Same
        // token gate as /pairings: mutating routes take the per-boot token;
        // GET is read-only.
        if (opts.pairings && path.startsWith("/devices")) {
          if ((req.method ?? "GET") !== "GET") {
            const gate = checkSessionsToken(req)
            if (gate !== "ok") {
              rejectUnauthorizedSession(req, res, gate)
              return
            }
          }
          const handled = await handleDevices(req, res, path, opts.pairings, opts.hostRegistry, opts.joinTokens, opts.sessions)
          if (handled) return
        }

        // Cron routes — only registered when the gateway was built with
        // a CronScheduler. /cron, /cron/:id, /cron/:id/run.
        if (opts.cronScheduler && path.startsWith("/cron")) {
          // Non-GET is a mutating action (create / update / delete / fire a
          // job that can spawn agents or run commands): same gate as the
          // mutating /sessions/* routes. GET stays open, like the other
          // read-only routes.
          if (refuseUnlessAuthorizedWrite(req, res, "/cron")) return
          const handled = await handleCron(req, res, path, opts.cronScheduler)
          if (handled) return
        }

        // AIP-41 routine-def manual trigger + reconcile — deliberately NOT
        // under /routines/* (see routine-registrar.ts). /routine-defs/:id/trigger
        // and /routine-defs/reconcile.
        if (opts.routineRegistrar && path.startsWith("/routine-defs/")) {
          const handled = await handleRoutineDefs(req, res, path, opts.routineRegistrar)
          if (handled) return
        }

        // A2A Agent Cards (a2a-card-http.ts) — daemon index + one per app.
        const a2aCardRoute = opts.appRegistry ? matchA2aCardRoute(req.method, path) : null
        if (a2aCardRoute) {
          if (guardBrowserOrigin(req, res)) return
          if (!authorize(req, res)) return
          await handleA2aCardRoute(req, res, a2aCardRoute, {
            appRegistry: opts.appRegistry!,
            baseUrl: requestHttpBaseUrl(req),
          })
          return
        }

        // GET /store — the App Store panel's short url, redirecting to the
        // builtin panel's standalone `GET /apps/:appId/ui` shell at the same
        // encoded spelling appStandaloneUrl (packages/vscode) emits, with the
        // query string preserved (?install=<appId> deep-links a catalog
        // entry's confirmation). Checked ahead of the `/apps/` block below so
        // it can never be swallowed by an appId's greedy match.
        if (path === "/store" && req.method === "GET") {
          const target = resolveStoreRedirectUrl(req.url ?? "/store", opts.appRegistry)
          res.writeHead(302, { location: target })
          res.end()
          return
        }

        // Standalone app UI host — GET /apps/:appId/ui serves an installed
        // app's html, or (falling back via resolveBuiltinPanelUi when the
        // appId isn't installed) a builtin panel's, with a REST
        // `window.McpApp` bridge injected (the same UI that renders in an
        // MCP-Apps iframe works in a plain browser tab), POST
        // /apps/:appId/tool-call is the REST twin of the MCP app_tool_call
        // gateway, same builtin fallback. `(.+)` (not `[^/]+`): appIds are
        // `@scope/name`, so both the literal-slash and the %2F-encoded
        // spelling of the id must route. Gated like the other browser-
        // reachable routes: guardBrowserOrigin blocks a non-allowlisted
        // page's drive-by (the served UI itself is same-origin ⇒ loopback
        // ⇒ allowlisted) — except a proven trusted embedder's iframe nav
        // (vscode-webview://, app csp.frameDomains; see
        // iframeEmbedOriginAllowed). `/tool-call` and `/external-blob` are
        // additionally gated by `authorize()` for the tunnel path; the `/ui`
        // GET itself is NOT — it's the P0 tunnel-auth gate's one static-shell
        // exemption (`tunnelBearerAllowed`'s doc), so a phone can load the
        // page before it has anywhere to put the bearer.
        if (opts.appRegistry && path.startsWith("/apps/")) {
          // Optional trailing slash: a basepath-mounted @tanstack/react-router
          // app (session-chat) rewrites the address bar to ".../ui/" on first
          // render regardless of `trailingSlash`, so a reload requests it.
          // Scoped guardBrowserOrigin pass-through for proven trusted
          // embedders (vscode-webview:// scheme, app-declared
          // csp.frameDomains — origins a hostile web page cannot hold;
          // see iframeEmbedOriginAllowed) and for holders of a valid
          // per-boot widget embed token (`?et=` — an MCP-Apps host's
          // opaque widget context passes no origin check; see
          // iframeEmbedAllowed). Every other cross-origin browser request
          // keeps taking the guard's 403, unchanged. Shared by the page
          // and its assets route so the two can never drift apart.
          const appUiShellBlocked = (appId: string): boolean =>
            !iframeEmbedOriginAllowed(req, opts.appRegistry!.getApp(appId) ?? {}) &&
            !isValidAppEmbedToken(requestEmbedToken(req)) &&
            guardBrowserOrigin(req, res)
          // Checked before the page route: its greedy appId group would
          // otherwise swallow `…/ui/assets` as part of an appId.
          const assetMatch = path.match(APP_UI_ASSET_RE)
          if (assetMatch && req.method === "GET") {
            const assetAppId = decodeURIComponent(assetMatch[1]!)
            if (appUiShellBlocked(assetAppId)) return
            await handleAppUiAsset(req, res, assetAppId, assetMatch[2]!, opts.appRegistry)
            return
          }
          // Installable UI (AIP-53): the derived web app manifest and its
          // icons. Same gate as the page they describe.
          const manifestMatch = path.match(APP_MANIFEST_RE)
          const iconMatch = manifestMatch ? null : path.match(APP_ICON_RE)
          if ((manifestMatch || iconMatch) && req.method === "GET") {
            const installAppId = decodeURIComponent((manifestMatch ?? iconMatch)![1]!)
            if (appUiShellBlocked(installAppId)) return
            const installBase = appBasePath(path)
            if (installBase === undefined) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "not_found" }))
              return
            }
            if (manifestMatch) await handleAppManifest(res, installAppId, opts.appRegistry, installBase)
            else await handleAppIcon(res, installAppId, Number(iconMatch![2]), opts.appRegistry)
            return
          }
          const uiMatch = parseAppUiPagePath(path)
          if (uiMatch && req.method === "GET") {
            const uiAppId = decodeURIComponent(uiMatch.rawAppId)
            if (appUiShellBlocked(uiAppId)) return
            // No `authorize()` call here (unlike /tool-call and
            // /external-blob below): this exact route is the P0 tunnel-auth
            // gate's static-shell exemption (`tunnelBearerAllowed`'s doc) —
            // the phone must be able to load the page before it has
            // anywhere to put the bearer. `guardBrowserOrigin` above still
            // blocks a non-allowlisted browser's drive-by.
            await handleAppUiPage(
              req,
              res,
              uiAppId,
              opts.appRegistry,
              [...DEFAULT_FRAME_ANCESTORS, ...(opts.frameAncestors ?? [])],
            )
            return
          }
          const toolCallMatch = path.match(/^\/apps\/(.+)\/tool-call$/)
          if (toolCallMatch && req.method === "POST") {
            const routeAppId = decodeURIComponent(toolCallMatch[1]!)
            // AIP-53 link-token scoping: a valid Telegram-authorized
            // link-SESSION token for THIS appId (app-link-gate.ts) bypasses
            // the browser-origin + bearer gates below — it's the whole
            // point of a link opened from outside this daemon's normal
            // trust boundary. `dispatchAllowlistedAppTool`'s scoped mode
            // (app-tools.ts) is the actual enforcement; a bypass here only
            // decides whether the request reaches it at all.
            const linkAuth = appLinkToolCallAuth(req, routeAppId, opts.appLinkKeyPath)
            // A paired device (device-access.ts): limited to the apps of its
            // grant and, like the app's own local UI, to `ui.tools`.
            const deviceAuth = linkAuth
              ? ({ kind: "none" } as const)
              : deviceToolCallAuth(req, routeAppId, {
                  sameOrigin: isSameOriginRequest,
                  remoteAllowed: id => opts.appRegistry!.getApp(id)?.access?.remote !== false,
                })
            if (deviceAuth.kind === "refused") {
              res.writeHead(deviceAuth.status, { "content-type": "application/json", "cache-control": "no-store" })
              res.end(JSON.stringify({ error: deviceAuth.error }))
              return
            }
            if (linkAuth) {
              logAppLinkAccess({ route: "tool-call", auth: linkAuth, ...(req.socket.remoteAddress ? { ip: req.socket.remoteAddress } : {}) })
            } else if (deviceAuth.kind === "ok") {
              // authenticated by the device token: no browser-origin or daemon-bearer gate
            } else {
              // The blob-frame widget path POSTs here from an opaque origin
              // (`Origin: null`) with `?et=` — guardBrowserOrigin itself
              // honours the token (embedTokenTrusted), no scoped bypass needed.
              if (guardBrowserOrigin(req, res)) return
              if (!authorize(req, res)) return
            }
            // The calling session (same trust rules as the /mcp gateway): it
            // reaches an imported tool, its AGENT.md opt-in and app grants
            // decide whether a write/approve exposed tool may run, and its
            // deny grants refuse one like the gateway does.
            const toolCallerId = linkAuth || deviceAuth.kind === "ok" ? undefined : resolveCallerSessionId(req)
            const toolCallerDesc = toolCallerId ? opts.sessions?.get(toolCallerId) : undefined
            await handleAppUiToolCall(
              req,
              res,
              routeAppId,
              opts.appRegistry,
              {
                // Scoped `permissions_respond` checks the id against the
                // same inbox `permissions_list` reads (app-tools.ts,
                // `LINK_OWNERSHIP_CHECKS`).
                ...(opts.sessions
                  ? { findPendingPermission: (id: string) => opts.sessions?.listPendingPermissions().find(p => p.id === id) }
                  : {}),
                ...opts.appToolCallDeps,
                ...(toolCallerId
                  ? {
                      caller: {
                        sessionId: toolCallerId,
                        optIn: toolCallerDesc?.exposedToolOptIn,
                        grants: exposedToolGrantsFor(opts.appRegistry, toolCallerDesc?.meta),
                        denyGrants: toolCallerDesc?.toolDenyGrants,
                      },
                    }
                  : {}),
                // Same `?denyTools=` / `?allowTools=` wire contract as `/mcp`.
                toolLists: {
                  denyTools: parseToolListQuery(req.url ?? "", "denyTools"),
                  allowTools: parseToolListQuery(req.url ?? "", "allowTools"),
                },
              },
              linkAuth ? linkAuth.claims : undefined,
            )
            return
          }
          // AIP-53 link-token scoping: exchange a Telegram-gated link token
          // for a short-lived session token — see app-link-auth.ts's
          // `authorizeAppLink` for the whole flow. Same gating as the
          // `/ui` shell above (not `/tool-call`): the opener has nothing
          // but the link yet, so this route can't require the bearer
          // either; it has its own, narrower credential
          // instead (the link token itself, verified inside the handler).
          // A same-origin browser POST (the page the link opened) skips the
          // allowlist refusal; any other cross-origin Origin still gets it.
          const linkAuthMatch = path.match(/^\/apps\/(.+)\/link-auth$/)
          if (linkAuthMatch && req.method === "POST") {
            if (!isSameOriginRequest(req) && guardBrowserOrigin(req, res)) return
            await handleAppLinkAuth(req, res, decodeURIComponent(linkAuthMatch[1]!), opts.telegramCreds, opts.appLinkKeyPath)
            return
          }
          // Binary sibling of the app_external_read MCP tool — streams a
          // file's raw bytes from a granted externalReadRoots entry instead
          // of returning them in a JSON tool response. Same gating as
          // /ui and /tool-call: guardBrowserOrigin blocks a non-allowlisted
          // page's drive-by, authorize() gates the tunnel path by bearer.
          const blobMatch = path.match(/^\/apps\/(.+)\/external-blob$/)
          if (blobMatch && req.method === "GET") {
            if (guardBrowserOrigin(req, res)) return
            if (!authorize(req, res)) return
            await handleAppExternalBlob(req, res, decodeURIComponent(blobMatch[1]!), opts.appRegistry)
            return
          }
        }

        // App routes — POST /apps/:appId/apply, DELETE /apps/:appId/apply,
        // GET /scopes/:scopeId/apps. Mirrors the MCP app_apply/app_unapply/
        // app_list_applied tools. Only mounted when appRegistry is wired.
        if (
          opts.appRegistry &&
          opts.performAppInstall &&
          opts.listRegisteredToolIds &&
          (path.startsWith("/apps/") || path.startsWith("/scopes/"))
        ) {
          // Applying / unapplying installs or removes tools and agents (and
          // `POST` may install from a `dir`): same gate as the mutating
          // /sessions/* routes. `GET /scopes/:id/apps` stays open.
          if (/^\/apps\/[^/]+\/apply$/.test(path) && (req.method === "POST" || req.method === "DELETE")) {
            if (refuseUnlessAuthorizedWrite(req, res, "/apps/:appId/apply")) return
          }
          const handled = await handleApps(
            req,
            res,
            path,
            opts.appRegistry,
            opts.performAppInstall,
            opts.listRegisteredToolIds,
            opts.resolveAgentAdapter,
          )
          if (handled) return
        }

        // A2A task ingress — POST /a2a/apps/:appId (JSON-RPC 2.0), see a2a-task-http.ts.
        if (opts.appRegistry && path.startsWith("/a2a/apps/") && req.method === "POST") {
          if (guardBrowserOrigin(req, res)) return
          if (!authorize(req, res)) return
          if (await handleA2aTaskRequest(req, res, path, { ...opts.a2aTasks, appRegistry: opts.appRegistry, ...(opts.appToolCallDeps?.dispatchTool ? { dispatchTool: opts.appToolCallDeps.dispatchTool } : {}) })) return
        }

        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "not_found", path }))
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              error: "internal_error",
              message: err instanceof Error ? err.message : String(err),
            }),
          )
        }
      }
    })()
  })

  // ── WebSocket upgrade: /sessions/:id/pty ──
  // Single WSS bound to the HTTP server's `upgrade` event. Connections
  // are accepted only when the SessionsRegistry is wired AND PTY
  // support is advertised. Frames are JSON-encoded over text WS
  // messages (binary mode is a future optimization — JSON keeps
  // wireshark/devtools debuggable):
  //   server → client: {kind:"data", b64:"..."}
  //   server → client: {kind:"exit", exitCode:0, signal?:1}
  //   client → server: {kind:"input", b64:"..."}  (or {kind:"input", text:"..."})
  //   client → server: {kind:"resize", cols:80, rows:24}
  //   client → server: {kind:"ping"}              (no-op keepalive)
  const wss = new WebSocketServer({ noServer: true })
  server.on("upgrade", (req, socket, head) => {
    // R1/R2 for WebSocket: a sandbox host or a sandbox Origin never upgrades.
    if (mcpSandbox.classifyHost(req.headers.host) || mcpSandbox.isSandboxRequest(req)) {
      rejectUpgrade(socket, 403, "forbidden_sandbox_origin")
      return
    }
    const url = req.url ?? "/"
    const path = url.split("?")[0] ?? "/"
    const ptyMatch = path.match(/^\/sessions\/([^/]+)\/pty$/)
    if (!ptyMatch) {
      socket.destroy()
      return
    }
    if (!opts.sessions || opts.ptyEnabled !== true) {
      rejectUpgrade(socket, 501, "pty_not_configured")
      return
    }
    // P0 tunnel-auth gate — see `tunnelBearerAllowed`'s doc. A WS upgrade
    // can't send a normal 401 body, so this writes a raw HTTP rejection via
    // `rejectUpgrade` (same as every other pre-upgrade check below).
    if (!tunnelBearerAllowed(req, path, "GET")) {
      rejectUpgrade(
        socket,
        401,
        "tunnel_unauthorized",
        "This daemon is in bearer mode and the request did not arrive on " +
          "loopback. Present the tunnel bearer via ?token=<token> on the " +
          "WebSocket URL (browsers can't set headers on a WS upgrade).",
      )
      return
    }
    // Per-boot token gate, no loopback bypass — see comment on
    // checkSessionsToken for why.
    const gate = checkSessionsToken(req)
    if (gate !== "ok") {
      rejectUpgrade(socket, 401, gate === "missing" ? "missing_token" : "bad_token")
      return
    }
    const id = ptyMatch[1]
    if (!id) {
      rejectUpgrade(socket, 400, "missing_id")
      return
    }
    // Resolve id-or-name BEFORE upgrading so a typo returns a clean
    // 404 instead of a successful WS that immediately closes.
    const desc = opts.sessions.findByIdOrName(id)
    if (!desc) {
      rejectUpgrade(socket, 404, "session_not_found")
      return
    }
    if (desc.pty !== true) {
      rejectUpgrade(socket, 400, "session_not_pty")
      return
    }
    // A descriptor for an exited/killed/error session lives on as
    // history — its PTY child is gone. Reject the upgrade with a
    // clear reason so the CLI/web client can suggest `restart`
    // instead of letting the user see a generic 1011 mid-attach.
    if (
      desc.status === "exited" ||
      desc.status === "killed" ||
      desc.status === "error"
    ) {
      rejectUpgrade(
        socket,
        410,
        `session_${desc.status}`,
        `Session ${desc.id}${desc.name ? ` (${desc.name})` : ""} has ${desc.status}. ` +
          `Spawn a fresh one with: agentproto sessions restart ${desc.name ?? desc.id}`,
      )
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      handlePtyWebSocket(ws, req, desc.id, opts.sessions!)
    })
  })

  const bind = opts.bind ?? "127.0.0.1"
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(opts.port, bind, () => resolve())
  })
  await mcpSandbox.listen(bind)

  return {
    url: `http://${bind}:${opts.port}`,
    async stop() {
      if (identityFlushTimer) clearInterval(identityFlushTimer)
      flushIdentityObservations()
      // Per-request transports/servers are torn down on `res.close`,
      // so we only need to stop the HTTP listener here. The WSS is
      // bound `noServer:true` so closing the HTTP server also tears
      // down its underlying TCP socket; live WS connections receive
      // a close frame from the kernel.
      wss.close()
      await mcpSandbox.close()
      // Open `events/stream` responses end with their final frame (bounded wait), before sockets are severed.
      streamsClosing.abort()
      if (openStreams.size > 0) {
        await Promise.race([
          Promise.allSettled([...openStreams]),
          new Promise<void>(resolve => setTimeout(resolve, 2000).unref()),
        ])
      }
      // `server.close()`'s callback only fires once every existing
      // connection has ended on its own — it does NOT sever them.
      // This daemon's whole purpose is long-lived keep-alive/SSE
      // connections (session_monitor long-polls, output streaming,
      // WS PTYs), so under normal load at least one is always open
      // and `close()` would hang forever, leaving SIGTERM/SIGINT
      // looking "ignored". `closeAllConnections()` (Node 18.2+)
      // forcibly destroys every open socket so shutdown actually
      // completes.
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * Reject an HTTP upgrade attempt with a structured plaintext body.
 * `ws.handleUpgrade` is meant to be the success path — if we can't
 * accept the upgrade we write a minimal HTTP response and destroy
 * the socket, matching ws's own internal error path.
 */
function rejectUpgrade(
  socket: Duplex,
  status: number,
  reason: string,
  message?: string,
): void {
  const reasonText = `${status} ${reason}`
  const body: { error: string; message?: string } = { error: reason }
  if (message) body.message = message
  try {
    socket.write(
      `HTTP/1.1 ${reasonText}\r\n` +
        `Content-Type: application/json\r\n` +
        `Connection: close\r\n\r\n` +
        JSON.stringify(body) +
        `\n`,
    )
  } catch {
    // socket already gone — fall through
  }
  socket.destroy()
}

/** Above this many queued bytes, a PTY WS subscriber starts losing data
 *  frames (see {@link shouldDropPtyFrame}). */
export const PTY_WS_BACKPRESSURE_BYTES = 256 * 1024

/**
 * Whether a PTY data frame is dropped for a slow WS client. A slow client
 * must not stall the fan-out to the others, so its frames are dropped once
 * more than {@link PTY_WS_BACKPRESSURE_BYTES} are queued; except a frame
 * carrying terminal queries this client is the one expected to answer: the
 * child waits for that reply and nobody else would give it.
 */
export function shouldDropPtyFrame(bufferedAmount: number, carriesQueries: boolean): boolean {
  return bufferedAmount > PTY_WS_BACKPRESSURE_BYTES && !carriesQueries
}

/** `answers` query parameter of `WS /sessions/:id/pty`: only the literal
 *  `0` marks a client that never answers terminal queries; absent or any
 *  other value means it does (see attachPty's `answersQueries`). */
export function ptyClientAnswersQueries(answersParam: string | null): boolean {
  return answersParam !== "0"
}

/**
 * Per-connection WS handler for /sessions/:id/pty. Attaches as a
 * subscriber to the SessionsRegistry; bridges JSON frames in both
 * directions. Per-subscriber backpressure: if the WS's `bufferedAmount`
 * exceeds a threshold, the next chunk is dropped (slow client must
 * not stall the daemon's fan-out to other subscribers).
 */
function handlePtyWebSocket(
  ws: WebSocket,
  req: IncomingMessage,
  sessionId: string,
  registry: SessionsRegistry,
): void {
  // Parse cols/rows from the query string for the initial dimension
  // hint. Real clients will send a {kind:"resize"} immediately after
  // connecting; this seeds the registry's min-size calculation so the
  // first replay frames render at a sensible width if no resize comes.
  const query = new URLSearchParams(
    (req.url ?? "").includes("?") ? (req.url ?? "").split("?")[1] : "",
  )
  const cols = clampPositiveInt(query.get("cols"), 80)
  const rows = clampPositiveInt(query.get("rows"), 24)
  const answersQueries = ptyClientAnswersQueries(query.get("answers"))

  const handle = registry.attachPty(
    sessionId,
    { cols, rows },
    (chunk, info) => {
      if (ws.readyState !== ws.OPEN) return
      // Drop under backpressure, never a chunk with queries to answer.
      if (shouldDropPtyFrame(ws.bufferedAmount, info?.carriesQueries === true)) return
      ws.send(
        JSON.stringify({ kind: "data", b64: chunk.toString("base64") }),
      )
    },
    evt => {
      if (ws.readyState !== ws.OPEN) return
      ws.send(
        JSON.stringify({
          kind: "exit",
          exitCode: evt.exitCode,
          ...(evt.signal != null ? { signal: evt.signal } : {}),
        }),
      )
      // Close ourselves once we've emitted exit — the session can be
      // reattached for a buffer replay but this socket is done.
      try {
        ws.close(1000, "session exited")
      } catch {
        // ignore
      }
    },
    { answersQueries },
  )

  if (!handle) {
    // Race: the session may have vanished between the upgrade and
    // attach. Close politely.
    try {
      ws.close(1011, "session not attachable")
    } catch {
      // ignore
    }
    return
  }

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      // Binary frames not supported yet — wire format is JSON-only.
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(raw.toString("utf8"))
    } catch {
      return // malformed
    }
    if (!frame || typeof frame !== "object") return
    const f = frame as Record<string, unknown>
    switch (f.kind) {
      case "input": {
        // Accept either {text} (UTF-8) or {b64} (arbitrary bytes,
        // useful for clients sending raw key sequences). Same
        // bracketed-paste wrap as terminal_input/POST .../terminal/input
        // — see applyBracketedPasteWrap's doc in sessions.ts. `b64`
        // frames are typically control-key sequences, not pasted text,
        // so only `text` is wrap-checked here (matching the other two
        // call sites' `text`-only wrap scope).
        if (typeof f.text === "string") {
          handle.write(applyBracketedPasteWrap(registry, sessionId, f.text))
        } else if (typeof f.b64 === "string") {
          try {
            handle.write(Buffer.from(f.b64, "base64").toString("utf8"))
          } catch {
            // ignore malformed base64
          }
        }
        break
      }
      case "resize": {
        const c =
          typeof f.cols === "number" && f.cols > 0 ? Math.floor(f.cols) : null
        const r =
          typeof f.rows === "number" && f.rows > 0 ? Math.floor(f.rows) : null
        if (c && r) handle.resize(c, r)
        break
      }
      case "ping":
        // Reply with pong so client keepalive logic works. Optional.
        try {
          ws.send(JSON.stringify({ kind: "pong" }))
        } catch {
          // ignore
        }
        break
      // Unknown kinds silently dropped; reserved for forward compat.
    }
  })

  ws.on("close", () => {
    handle.detach()
  })
  ws.on("error", () => {
    handle.detach()
  })
}

function clampPositiveInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function clampInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return fallback
  if (n < min) return min
  if (n > max) return max
  return n
}

/**
 * The exactly-once replay→live handoff for `GET /sessions/:id/events/stream`,
 * pulled out of the route handler so the race it exists to close can be unit
 * tested with a fully controlled disk iterator and a fully controlled
 * subscribe callback instead of racing real fs/network timing.
 *
 * `subscribe` is called SYNCHRONOUSLY, before this function does anything
 * else — including before it starts consuming `diskRecords` — and the
 * returned `unsubscribe` is handed back to the caller before `done` even
 * starts resolving, so a caller can wire cleanup (e.g. `req.once("close",
 * unsubscribe)`) immediately, with zero awaited statements between
 * subscribing and the disk read starting. That ordering is what makes the
 * handoff gap-free: a record written after subscribe() is ALWAYS observed
 * by the live callback, whether or not the disk read also happens to reach
 * it first.
 *
 * Both channels feed the same `gate`, keyed on the highest seq sent so far
 * (seeded at `since`). Live records arriving while the disk read is still
 * in flight are parked in `buffered` rather than sent immediately — sending
 * them immediately would risk interleaving them ahead of not-yet-read disk
 * records, breaking ordering. Once the disk read finishes, `gate` already
 * reflects the highest seq it actually delivered, so draining `buffered`
 * through it for-free skips anything the disk read already sent and
 * forwards only what's new — that's what makes the handoff dupe-free too.
 */
export function deliverRecordsExactlyOnce(opts: {
  since: number
  diskRecords: AsyncIterable<Record<string, unknown>>
  subscribe: (onRecord: (record: Record<string, unknown>) => void) => () => void
  send: (record: Record<string, unknown>) => void
}): { unsubscribe: () => void; done: Promise<void> } {
  let lastSeqSent = opts.since
  let replaying = true
  const buffered: Record<string, unknown>[] = []
  const gate = (record: Record<string, unknown>): void => {
    const seq = record.seq
    if (typeof seq !== "number" || seq <= lastSeqSent) return
    lastSeqSent = seq
    opts.send(record)
  }
  const unsubscribe = opts.subscribe(record => {
    if (replaying) {
      buffered.push(record)
    } else {
      gate(record)
    }
  })
  const done = (async (): Promise<void> => {
    for await (const rec of opts.diskRecords) {
      gate(rec)
    }
    // Synchronous from here — no `await` between flipping `replaying` and
    // draining `buffered`, so no write can land in the gap between them.
    replaying = false
    for (const rec of buffered) gate(rec)
    buffered.length = 0
  })()
  return { unsubscribe, done }
}

/**
 * AI-SDK v6 "UI message stream" writer — the wire protocol the
 * `/sessions/:id/chat` and `/sessions/chat` routes speak. Same SSE framing
 * `createUIMessageStreamResponse` / `JsonToSseTransformStream` emit
 * (`data: <JSON UIMessageChunk>\n\n`, `x-vercel-ai-ui-message-stream: v1`),
 * but driven here by the daemon's RAW transcript records instead of a model
 * stream. Backlog + live are merged via `deliverRecordsExactlyOnce` (no dupe,
 * no hole); each record is mapped to chunk(s) and written as its own `data:`
 * frame. On a `turn-end` record the stream finalizes (`data: [DONE]\n\n`).
 */
function startAiUiMessageStream(opts: {
  res: ServerResponse
  since: number
  diskRecords: AsyncIterable<Record<string, unknown>>
  subscribe: (onRecord: (record: Record<string, unknown>) => void) => () => void
  map: (record: AgentprotoRawTranscriptRecord) => UIMessageChunk[]
}): { finalize: () => void; disconnect: () => void; done: Promise<void> } {
  const { res } = opts
  writeSseHead(res, { "x-vercel-ai-ui-message-stream": "v1" })
  // Unblocks `writeHead` (Node buffers it until the first write) so a session
  // with nothing new to replay doesn't hang the client — same `: connected`
  // convention `/events/stream` uses.
  res.write(`: connected\n\n`)
  let finalized = false
  let unsubscribeFn: (() => void) | null = null
  const ping = setInterval(() => {
    try {
      res.write(`: keep-alive\n\n`)
    } catch {
      finalize()
    }
  }, 25_000)
  const unwind = (): void => {
    clearInterval(ping)
    if (unsubscribeFn) {
      unsubscribeFn()
      unsubscribeFn = null
    }
  }
  const finalize = (): void => {
    if (finalized) return
    finalized = true
    try {
      res.write(`data: [DONE]\n\n`)
      res.end()
    } catch {
      // Socket already gone — nothing left to flush.
    }
    unwind()
  }
  const writeChunk = (chunk: UIMessageChunk): void => {
    try {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    } catch {
      finalize()
    }
  }
  const { unsubscribe, done } = deliverRecordsExactlyOnce({
    since: opts.since,
    diskRecords: opts.diskRecords,
    subscribe: opts.subscribe,
    send: record => {
      // The `turn-end` record finalized the response (`res.end()`). The
      // transcript writer can still emit POST-terminal records after it —
      // `runAgentTurn` writes the durable `usage_snapshot` (and possibly a
      // `usage_update`) in its finally block AFTER recording the turn-end
      // (sessions.ts). Those are turn bookkeeping, not part of the assistant
      // message stream, and writing them to the now-ended response would
      // raise ERR_STREAM_WRITE_AFTER_END. Drop them entirely — no map, no
      // write — once the stream is finalized.
      if (finalized) return
      for (const chunk of opts.map(record as unknown as AgentprotoRawTranscriptRecord))
        writeChunk(chunk)
      if (record.kind === "turn-end") finalize()
    },
  })
  unsubscribeFn = unsubscribe
  return { finalize, disconnect: unwind, done }
}

/** Highest `seq` currently on disk for a session's events.jsonl (0 if absent).
 *  Used as the chat stream's `since` edge so a continuation only replays the
 *  records that land AFTER the caller's prompt — never the session's prior
 *  turn history. */
async function currentTranscriptSeq(id: string): Promise<number> {
  const filePath = sessionEventsPath(id)
  let stream: ReturnType<typeof createReadStream>
  try {
    stream = createReadStream(filePath, { encoding: "utf8" })
    await new Promise<void>((resolve, reject) => {
      stream.once("error", reject)
      stream.once("open", resolve)
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw err
  }
  let last = 0
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof rec.seq === "number") last = rec.seq
    } catch {
      continue
    }
  }
  return last
}

/** Async-iterable of a session's on-disk events.jsonl records with
 *  `seq > since` (seeked via the offset index). Tolerates a
 *  missing file (yields nothing) — unlike /events/stream's 404-on-ENOENT, a
 *  chat against a session with no transcript yet is a live-only stream. */
async function* transcriptDiskRecords(
  id: string,
  since: number,
): AsyncGenerator<Record<string, unknown>> {
  let records: AsyncGenerator<Record<string, unknown>, void, undefined>
  try {
    records = await openEventRecords(sessionEventsPath(id), since)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  yield* records
}

/** JSON response compressed per `accept-encoding` (br, then gzip — see
 *  `negotiateContentEncoding`) once the body is big enough to be worth it.
 *  Async zlib so a multi-MB events page doesn't stall the event loop. */
const JSON_COMPRESS_MIN_BYTES = 1024
async function sendJsonNegotiated(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): Promise<void> {
  const raw = Buffer.from(JSON.stringify(body), "utf8")
  const prior = res.getHeader("vary")
  const priorVary = Array.isArray(prior) ? prior.join(", ") : prior === undefined ? "" : String(prior)
  const vary = /(^|,)\s*accept-encoding\s*(,|$)/i.test(priorVary)
    ? priorVary
    : priorVary
      ? `${priorVary}, accept-encoding`
      : "accept-encoding"
  const headers: Record<string, string> = { "content-type": "application/json", vary }
  const coding =
    raw.length >= JSON_COMPRESS_MIN_BYTES
      ? negotiateContentEncoding(req.headers["accept-encoding"])
      : "identity"
  let out = raw
  if (coding === "br") {
    out = await brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
  } else if (coding === "gzip") {
    out = await gzipAsync(raw, { level: 6 })
  }
  if (coding !== "identity") headers["content-encoding"] = coding
  headers["content-length"] = String(out.length)
  res.writeHead(status, headers)
  res.end(out)
}

/** The harness slug of a spawn body: `harness ?? adapter ?? preset.harness
 *  ?? preset.adapter` (`adapter` is the deprecated alias; the warning for it
 *  rides `harnessWarnings`, see `buildSpawnSessionHttpArgs`). */
function httpHarnessOf(
  b: Record<string, unknown>,
  preset: { harness?: string; adapter?: string } | undefined,
): string | undefined {
  const harness = typeof b.harness === "string" && b.harness.length > 0 ? b.harness : undefined
  const adapter = typeof b.adapter === "string" && b.adapter.length > 0 ? b.adapter : undefined
  return harness ?? adapter ?? preset?.harness ?? preset?.adapter
}

/**
 * Shared body → `spawnAgentSession` input mapper used by BOTH
 * `POST /sessions/agent` and the create-variant `POST /sessions/chat`, so the
 * two surfaces can't drift from each other (or from the MCP `agent_start` core
 * they both delegate to).
 */
/** Map a `POST /sessions/agent` JSON body onto `SpawnAgentSessionInput` — the
 *  HTTP twin of the MCP `agent_start` arg mapping. Exported for unit tests
 *  (`session-http-agent-spawn.test.ts`) that assert field-forwarding parity —
 *  notably that the inline `sandbox` spec's `extraPorts`/`env` survive the map
 *  (the #1150 drop this guards against). */
export function buildSpawnSessionHttpArgs(
  b: Record<string, unknown>,
  adapter: string,
  preset?: UserPreset,
  sessionPresets?: readonly UserPreset[],
): SpawnAgentSessionInput {
  // Spend caps — the HTTP twins of the MCP `agent_start` tool's `maxCostUsd`
  // (hard turn-end kill) and `costBudget` (windowed governance cap, never
  // kills) fields, so `sessions start --max-cost-usd / --cost-budget` reaches
  // the same spawn core. Tolerant of a JSON-stringified costBudget like the
  // other object fields; a malformed value is dropped here rather than
  // misbehaving daemon-side. Built as a typed `Pick` and merged into the
  // literal below — inline conditional spreads here blow past TS2590's
  // union-type complexity limit.
  const maxCostUsdCap =
    b.maxCostUsd !== undefined ? parseMaxCostUsdField(b.maxCostUsd) : undefined
  const costBudgetCap =
    b.costBudget !== undefined ? parseCostBudgetField(b.costBudget) : undefined
  const spendCaps: Pick<SpawnAgentSessionInput, "maxCostUsd" | "costBudget"> = {
    ...(maxCostUsdCap !== undefined ? maxCostUsdCap : {}),
    ...(costBudgetCap !== undefined ? { costBudget: costBudgetCap } : {}),
  }
  // HTTP twins of the `agent_start` fields this mapper used to drop
  // silently — built as a typed `Pick` for the same TS2590 reason as
  // `spendCaps`. `commandSandbox` is pre-validated by the route
  // (`invalidSpawnHttpField` → 400): a confinement request must never
  // degrade to an unconfined spawn. Deliberately NOT mapped: `wait` (would
  // hold the HTTP request open for the child's whole first turn; use
  // `agentproto sessions wait`), and the daemon-derived `appId` /
  // `autoParentSessionId`, which no caller may set.
  const commandSandbox = parseCommandSandboxField(b.commandSandbox)
  const skills = b.skills !== undefined ? parseSkillsField(b.skills) : undefined
  const bundles = b.bundles !== undefined ? parseSkillsField(b.bundles) : undefined
  const daemonMount = parseBooleanField(b.daemonMount)
  const contextContinuity =
    b.contextContinuity !== undefined
      ? parseWithJsonTolerance(contextContinuityInputSchema, b.contextContinuity)
      : undefined
  const contextSettings =
    b.contextSettings !== undefined
      ? parseWithJsonTolerance(contextContinuityInputSchema, b.contextSettings)
      : undefined
  const deferredTools = parseBooleanField(b.deferredTools)
  // Agent-level clerk hook — the HTTP twin of `agent_start.hooks`. Without
  // this mapping a Orchestrator spawn through `POST /sessions/agent` silently
  // dropped the manifest's `metadata.hooks.clerk` (the MCP path forwarded it).
  const hooks =
    b.hooks !== undefined
      ? parseWithJsonTolerance(clerkHooksInputSchema, b.hooks)
      : undefined
  const attach =
    b.attach !== undefined ? parseWithJsonTolerance(attachFieldSchema, b.attach) : undefined
  const notifyUrl = parseNotifyUrlField(b.notifyUrl)
  const notifySecret = parseNotifySecretField(b.notifySecret)
  const agentStartParity: Pick<
    SpawnAgentSessionInput,
    | "commandSandbox"
    | "skills"
    | "bundles"
    | "daemonMount"
    | "contextContinuity"
    | "contextSettings"
    | "deferredTools"
    | "hooks"
    | "attach"
    | "notifyUrl"
    | "notifySecret"
  > = {
    ...(commandSandbox !== undefined ? { commandSandbox } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(bundles !== undefined ? { bundles } : {}),
    ...(daemonMount !== undefined ? { daemonMount } : {}),
    ...(contextContinuity !== undefined ? { contextContinuity } : {}),
    ...(contextSettings !== undefined ? { contextSettings } : {}),
    ...(deferredTools !== undefined ? { deferredTools } : {}),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(attach !== undefined ? { attach } : {}),
    ...(notifyUrl !== undefined ? { notifyUrl } : {}),
    ...(notifySecret !== undefined ? { notifySecret } : {}),
  }
  // Per-session headless browser — the HTTP twin of the MCP `agent_start`
  // tool's `browser` field (`true` is sugar for "headless"). Hoisted into a
  // typed `Pick` for the same TS2590 reason as `spendCaps`.
  const browser = parseBrowserMode(b.browser === true || b.browser === "true" ? "headless" : b.browser)
  const browserField: Pick<SpawnAgentSessionInput, "browser"> =
    browser !== undefined ? { browser } : {}
  // Sentinel auto-link opt-out — the HTTP twin of the MCP `agent_start`
  // tool's `sentinel` field. Only an explicit `false` (or its stringified
  // form) is forwarded — `true`/absent both mean "allowed" (the default).
  // Hoisted for the same TS2590 reason as `browserField`/`spendCaps`.
  const sentinelOptOut =
    typeof b.sentinel === "boolean"
      ? b.sentinel
      : b.sentinel === "true"
        ? true
        : b.sentinel === "false"
          ? false
          : undefined
  const sentinelField: Pick<SpawnAgentSessionInput, "sentinel"> =
    sentinelOptOut === false ? { sentinel: false } : {}
  // `inference` (SESSION-INFERENCE-BINDING) — hoisted for the same TS2590
  // reason as `browserField`/`sentinelField`/`spendCaps`.
  const inferenceParsed = b.inference !== undefined ? parseInferenceField(b.inference) : undefined
  const inferenceField: Pick<SpawnAgentSessionInput, "inference"> =
    inferenceParsed !== undefined ? { inference: inferenceParsed } : {}
  // Opt-in turn retry — the HTTP twin of `agent_start.turnRetry`. Accepts the
  // object, a JSON string, or the CLI shorthand ("all" / a comma list of
  // classes); an invalid value is dropped, never half-applied. Hoisted for the
  // same TS2590 reason as `inferenceField`.
  const turnRetryParsed = b.turnRetry !== undefined ? parseTurnRetryPolicy(b.turnRetry) : undefined
  // Preflight probe ids: the HTTP twin of `agent_start.preflight`. An array of
  // non-empty strings (or a JSON-stringified one); anything else is dropped.
  const preflightIds = b.preflight !== undefined ? parsePreflightField(b.preflight) : undefined
  const preflightField: Pick<SpawnAgentSessionInput, "preflight"> =
    preflightIds !== undefined ? { preflight: preflightIds } : {}
  const turnRetryField: Pick<SpawnAgentSessionInput, "turnRetry"> =
    turnRetryParsed !== undefined ? { turnRetry: turnRetryParsed } : {}
  // Placement ladder: the HTTP twin of `agent_start.placement`. A malformed or
  // sandbox-conflicting value is refused up front by `invalidSpawnHttpField`.
  const placementParsed =
    b.placement !== undefined && b.placement !== null
      ? parseWithJsonTolerance(placementInputSchema, b.placement)
      : undefined
  const placementField: Pick<SpawnAgentSessionInput, "placement"> =
    placementParsed !== undefined ? { placement: placementParsed } : {}
  const modelPolicyParsed =
    b.modelPolicy !== undefined ? normalizeModelPolicy(parseWithJsonTolerance(modelPolicyInputSchema, b.modelPolicy)) : undefined
  const modelPolicyField: Pick<SpawnAgentSessionInput, "modelPolicy"> =
    modelPolicyParsed !== undefined ? { modelPolicy: modelPolicyParsed } : {}
  return {
    adapter,
    // The ONE resolved slug under both keys (`harness ?? adapter ?? preset`),
    // so the spawn core's `harness ?? adapter` and `adapter` reads agree.
    ...(adapter && adapter !== CLOUD_ADAPTER_PLACEHOLDER ? { harness: adapter } : {}),
    ...(typeof b.origin === "string" && b.origin.length > 0 ? { origin: b.origin } : {}),
    // ONE `agent` reference (AGENT.md path, agent id, or role name) resolved
    // into `agentId`/`agentPath`/`role` by the spawn core (agent-ref.ts).
    ...(typeof b.agent === "string" && b.agent.length > 0 ? { agent: b.agent } : {}),
    // Legacy aliases of `agent`; the MCP schema declares all three too.
    ...(typeof b.agentId === "string" && b.agentId.length > 0 ? { agentId: b.agentId } : {}),
    ...(typeof b.agentPath === "string" && b.agentPath.length > 0 ? { agentPath: b.agentPath } : {}),
    // AIP-46 operator binding. Validated and canonicalized in the spawn core;
    // `callerSessionId` is deliberately NOT read from the body (rule 4).
    ...(typeof b.operator === "string" && b.operator.length > 0 ? { operator: b.operator } : {}),
    ...(typeof b.operatorDigest === "string" && b.operatorDigest.length > 0
      ? { operatorDigest: b.operatorDigest }
      : {}),
    // AIP-66 managed cloud vendor — the HTTP twin of the MCP `agent_start`
    // tool's `cloud` field. Forwarded verbatim; spawnAgentSession's
    // resolveCloudSpawn refuses an unknown vendor or a §4 field by name
    // (`cloud_spawn_refused`, 400 via spawnFailureStatus) before any side
    // effect, and resolves the vendor's own adapter/harness in its place.
    ...(typeof b.cloud === "string" && b.cloud.length > 0 ? { cloud: b.cloud } : {}),
    ...(typeof b.cwd === "string" && b.cwd.length > 0 ? { cwd: b.cwd } : {}),
    ...(typeof b.workspaceSlug === "string" && b.workspaceSlug.length > 0
      ? { workspaceSlug: b.workspaceSlug }
      : {}),
    ...(typeof b.resumeSessionId === "string" && b.resumeSessionId.length > 0
      ? { resumeSessionId: b.resumeSessionId }
      : {}),
    ...(typeof b.mode === "string" && b.mode.length > 0 ? { mode: b.mode } : {}),
    ...(typeof b.model === "string" && b.model.length > 0 ? { model: b.model } : {}),
    ...(typeof b.effort === "string" && b.effort.length > 0 ? { effort: b.effort } : {}),
    ...(b.route !== undefined
      ? (() => {
          const parsed = parseRouteField(b.route)
          return parsed !== undefined ? { route: parsed } : {}
        })()
      : {}),
    ...(b.access !== undefined
      ? (() => {
          const parsed = parseAccessField(b.access)
          return parsed !== undefined ? { access: parsed } : {}
        })()
      : {}),
    ...inferenceField,
    ...(typeof b.posture === "string" && b.posture.length > 0
      ? { posture: parsePostureInput(b.posture) }
      : {}),
    ...(typeof b.contextProfile === "string" && b.contextProfile.length > 0
      ? { contextProfile: b.contextProfile }
      : {}),
    ...(preset ? { preset } : {}),
    ...(b.options !== undefined
      ? (() => {
          const parsed = parseOptionsField(b.options)
          return parsed !== undefined ? { options: parsed } : {}
        })()
      : {}),
    ...(b.auth !== undefined
      ? (() => {
          const parsed = parseAuthField(b.auth)
          return parsed !== undefined ? { auth: parsed } : {}
        })()
      : {}),
    // Spend caps (parsed above) — see `spendCaps`.
    ...spendCaps,
    // commandSandbox / skills / contextContinuity / deferredTools / attach /
    // notifyUrl (parsed above) — see `agentStartParity`.
    ...agentStartParity,
    ...(typeof b.prompt === "string" ? { prompt: b.prompt } : {}),
    ...(typeof b.label === "string" ? { label: b.label } : {}),
    // Explicit title override (SPEC-3 FIX C, `--title`) — wins over the
    // first-sentence derivation from the prompt (see session-spawn.ts).
    ...(typeof b.title === "string" ? { title: b.title } : {}),
    ...(typeof b.idempotencyKey === "string" && b.idempotencyKey.length > 0
      ? { idempotencyKey: b.idempotencyKey }
      : {}),
    // Per-call escape hatch for the daemon's `spawn.dedupe` policy — the
    // HTTP twin of the MCP `agent_start` tool's `dedupe` field. Tolerate
    // a stringified boolean like `trace`/`permissionHold`.
    ...(b.dedupe !== undefined
      ? (() => {
          const d =
            typeof b.dedupe === "boolean"
              ? b.dedupe
              : b.dedupe === "true"
                ? true
                : b.dedupe === "false"
                  ? false
                  : undefined
          return d !== undefined ? { dedupe: d } : {}
        })()
      : {}),
    // Parent-lineage hint (WP-R1) — the HTTP twin of the MCP `agent_start`
    // tool's `parentSessionId` field. This route carries no `callerScope`
    // (it's the anonymous root trust boundary), so the hint is honoured and
    // the child's depth is derived from the parent — see spawnAgentSession.
    ...(typeof b.parentSessionId === "string" && b.parentSessionId.length > 0
      ? { parentSessionId: b.parentSessionId }
      : {}),
    // Task-board pin — the HTTP twin of the MCP `agent_start` tool's
    // `boardId` field. Stamped onto the child's `meta.boardId`; the task
    // ledger prefers it over the lineage walk — see session-spawn.ts.
    ...(typeof b.boardId === "string" && b.boardId.length > 0
      ? { boardId: b.boardId }
      : {}),
    ...(typeof b.role === "string" && b.role.length > 0 ? { role: b.role } : {}),
    ...((): { harnessWarnings?: string[] } => {
      const harnessWarnings = [
        ...(typeof b.role === "string" && b.role.length > 0 && !(typeof b.agent === "string" && b.agent.length > 0)
          ? [ROLE_ALIAS_DEPRECATION]
          : []),
        ...(typeof b.adapter === "string" ? [`POST /sessions/agent: ${ADAPTER_FIELD_DEPRECATION}`] : []),
      ]
      return harnessWarnings.length > 0 ? { harnessWarnings } : {}
    })(),
    ...(typeof b.promptAppend === "string" ? { promptAppend: b.promptAppend } : {}),
    ...browserField,
    ...(b.orchestrator !== undefined
      ? (() => {
          const parsed = parseOrchestratorField(b.orchestrator)
          return parsed !== undefined ? { orchestrator: parsed } : {}
        })()
      : {}),
    ...(b.mcpServers !== undefined
      ? (() => {
          const parsed = parseMcpServersField(b.mcpServers)
          return parsed !== undefined ? { mcpServers: parsed } : {}
        })()
      : {}),
    // Opt this session into Langfuse tracing — the HTTP twin of the
    // MCP `agent_start` tool's `trace` field. Tolerate a stringified
    // boolean (JSON `true`, or `"true"`/`"false"` from form-ish callers)
    // so the REST driver reaches the same registry gate the MCP tool does.
    ...(b.trace !== undefined
      ? (() => {
          const t =
            typeof b.trace === "boolean"
              ? b.trace
              : b.trace === "true"
                ? true
                : b.trace === "false"
                  ? false
                  : undefined
          return t !== undefined ? { trace: t } : {}
        })()
      : {}),
    // Permission-hold mode — the HTTP twin of the MCP `agent_start` tool's
    // `permissionHold` field (and `agentproto sessions start
    // --hold-permissions`). Tolerate a stringified boolean like `trace`.
    ...(b.permissionHold !== undefined
      ? (() => {
          const h =
            typeof b.permissionHold === "boolean"
              ? b.permissionHold
              : b.permissionHold === "true"
                ? true
                : b.permissionHold === "false"
                  ? false
                  : undefined
          return h ? { permissionHold: true } : {}
        })()
      : {}),
    // Opt into direct in-band crash notification — the HTTP twin of the
    // MCP `agent_start` tool's `notifyParentOnCrash` field. Tolerate a
    // stringified boolean like `permissionHold`/`trace`.
    ...(b.notifyParentOnCrash !== undefined
      ? (() => {
          const n =
            typeof b.notifyParentOnCrash === "boolean"
              ? b.notifyParentOnCrash
              : b.notifyParentOnCrash === "true"
                ? true
                : b.notifyParentOnCrash === "false"
                  ? false
                  : undefined
          return n !== undefined ? { notifyParentOnCrash: n } : {}
        })()
      : {}),
    ...sentinelField,
    // Worktree isolation — the HTTP twin of the MCP `agent_start` tool's
    // `worktree` field. Same `spawnAgentSession` core resolves the
    // `worktrees.isolation` policy, so `always` bites here too and there's
    // no policy-bypassing spawn path.
    ...(b.worktree !== undefined
      ? (() => {
          const parsed = parseWorktreeField(b.worktree)
          return parsed !== undefined ? { worktree: parsed } : {}
        })()
      : {}),
    // Opt-in auto-restart policy — the HTTP twin of the MCP `agent_start`
    // tool's `restartPolicy` field (restart-scheduler PR-2).
    ...(b.restartPolicy !== undefined
      ? (() => {
          const parsed = parseRestartPolicyField(b.restartPolicy)
          return parsed !== undefined ? { restartPolicy: parsed } : {}
        })()
      : {}),
    ...turnRetryField,
    ...modelPolicyField,
    // Acknowledge an in-place spawn into a shared, dirty cwd — the HTTP
    // twin of the MCP `agent_start` tool's `allowSharedCwd` field. Tolerate
    // a stringified boolean like `permissionHold`/`trace`.
    ...(b.allowSharedCwd !== undefined
      ? (() => {
          const a =
            typeof b.allowSharedCwd === "boolean"
              ? b.allowSharedCwd
              : b.allowSharedCwd === "true"
                ? true
                : b.allowSharedCwd === "false"
                  ? false
                  : undefined
          return a ? { allowSharedCwd: true } : {}
        })()
      : {}),
    // Idle-reaper exemption — the HTTP twin of the MCP `agent_start` tool's
    // `keepAlive` field. Tolerate a stringified boolean like
    // `permissionHold`/`trace`/`allowSharedCwd`.
    ...(b.keepAlive !== undefined
      ? (() => {
          const k =
            typeof b.keepAlive === "boolean"
              ? b.keepAlive
              : b.keepAlive === "true"
                ? true
                : b.keepAlive === "false"
                  ? false
                  : undefined
          return k ? { keepAlive: true } : {}
        })()
      : {}),
    // Sandbox spawn — the HTTP twin of the MCP `agent_start` tool's `sandbox`
    // field. Accepts a provider slug string or an inline SandboxSpec object
    // (optionally carrying `reuse` for the reconnect path). Provider-specific
    // config is validated by the sandbox provider at boot time.
    ...(b.sandbox !== undefined
      ? (() => {
          const parsed = parseSandboxField(b.sandbox)
          return parsed !== undefined ? { sandbox: parsed } : {}
        })()
      : {}),
    ...preflightField,
    ...placementField,
    // WP3 in-box app serve — the HTTP twin of the MCP `agent_start` tool's
    // `appServe` field. Accepts an object or a JSON-stringified one; requires
    // `dir` (and an integer `port` when given).
    ...(b.appServe !== undefined
      ? (() => {
          const parsed = parseAppServeField(b.appServe)
          return parsed !== undefined ? { appServe: parsed } : {}
        })()
      : {}),
    ...(sessionPresets && sessionPresets.length > 0 ? { sessionPresets } : {}),
  }
}

/**
 * /sessions routes — split out of the main switch so the surface
 * stays scannable. Returns `true` when it handled the request, so
 * the dispatcher knows to skip the 404 path.
 *
*   GET    /sessions              → list of SessionDescriptor[]
  *   GET    /sessions/summaries    → paginated SessionSummary[] (lightweight panel projection)
  *   GET    /sessions/:id          → one SessionDescriptor
  *                                    NOTE: 200 means the RECORD exists — a
  *                                    dead session still returns 200 with
  *                                    status "killed"/"exited"/"error".
  *                                    Liveness is the descriptor's `alive`
  *                                    field (or /sessions/:id/alive below).
  *   GET    /sessions/:id/alive    → liveness probe: {alive, status}. 200 when
  *                                    alive (status "running"/"starting"),
  *                                    410 Gone when the record exists but
  *                                    the session is dead, 404 when no
  *                                    record. The unambiguous signal for
  *                                    consumers that must not treat
  *                                    res.ok on /sessions/:id as liveness.
 *   GET    /sessions/:id/stream   → SSE stream {line,stream} events
 *   GET    /sessions/:id/export   → ExportAgentSessionResult (transcript as markdown or JSON)
 *   GET    /sessions/:id/events   → raw structured events.jsonl records for a session.
 *                                    Query: since=<seq> (default 0), limit=<n> (default 500,
 *                                    max 2000). Returns {sessionId, events, nextSeq, complete};
 *                                    404 {error:"no_transcript"} when the file doesn't exist.
 *                                    Read-only GET, no auth gate (same policy as /export).
 *   POST   /sessions/:id/chat → enqueue a prompt + stream the turn as `ai` v6
 *                                    UI-message-stream `UIMessageChunk`s.
 *   POST   /sessions/chat      → create-and-chat: spawn (reusing /sessions/agent's
 *                                    spawnAgentSession) and stream the first turn.
 *   GET    /sessions/:id/events/stream → SSE live-push sibling of /events: replays every
 *                                    record after since=<seq> (default 0) from disk, then
 *                                    switches to live push as new records are written — one
 *                                    `data:` frame per record, same JSON shape /events returns
 *                                    per array element. 404 {error:"no_transcript"} parity with
 *                                    /events. Read-only GET, no auth gate (same policy as /events).
 *   GET    /sessions/:id/wait     → block until a lifecycle event fires (long-poll;
 *                                    requires sessionEvents + eventRing wired). Query:
 *                                    event=turn-end|awaiting-input|exited|any (default any),
 *                                    since=<cursor>, timeoutMs=<n> (default 25000, cap 55000).
 *   POST   /sessions/:id/checkpoint → build + persist a context-continuity
 *                                    checkpoint; body { notes? }; returns
 *                                    { checkpointId, path, checkpoint }
 *   POST   /sessions/:id/handoff  → checkpoint + spawn a NEW session on another
 *                                    harness; body { to, model?, access?,
 *                                    notes?, dryRun? }; dryRun builds the
 *                                    checkpoint only (no write, no spawn)
 *   POST   /sessions/:id/migrate  → resume a SANDBOX session on a NEW box from
 *                                    its checkpoint; body { sandbox?, model?,
 *                                    profile?, notes? }; 201 { migratedFrom,
 *                                    migratedTo, restore, oldSessionKilled,
 *                                    session }. 400/409 + `error` code when the
 *                                    session can't be migrated; old session is
 *                                    untouched on failure
 *   POST   /sessions/:id/reap     → the host guard's idle close: reaps a
 *                                    running agent-cli row via
 *                                    `registry.reapIdle`, tagging
 *                                    `endedReason: "guard-reaped"` (never
 *                                    `operator-stopped`); body { idleMs? };
 *                                    returns {ok, sessionId}. 409 when not
 *                                    reapable.
 *   POST   /sessions/:id/kill     → SIGTERM, returns {ok}
 *   POST   /sessions/:id/pin      → set/clear the pin, body {pinned: boolean};
 *                                    returns {ok, sessionId, pinned}. Sorts the
 *                                    session to the top and exempts it from the
 *                                    idle reaper; the HTTP twin of the
 *                                    `session_set_pinned` MCP verb, never
 *                                    touches keepAlive.
 *   POST   /sessions/:id/prompt-policy → (re-)grant allowPromptFrom on an
 *                                    ALREADY-LIVE session, body
 *                                    {allowPromptFrom: string[]}; returns
 *                                    {ok, sessionId, allowPromptFrom}. The
 *                                    HTTP twin of `agent_set_prompt_policy`
 *                                    - unlike the spawn-time field, works on
 *                                    a session that was already running
 *                                    before the grant existed.
 *   POST   /sessions/:id/archive  → hide a TERMINAL session (exited/killed/
 *                                    error) from the default list; returns
 *                                    {ok, sessionId, archived, archivedAt}. The
 *                                    HTTP twin of the `session_archive` MCP
 *                                    verb: 404 unknown session, 409
 *                                    "session_not_terminal" while it is still
 *                                    running/starting. Transcript stays readable.
 *   POST   /sessions/pinned/order  → manually reorder the pinned group, body
 *                                    {ids: string[]}; returns {ok, ids}. Every
 *                                    id must exist and be pinned (404 unknown,
 *                                    400 unpinned/duplicate, error
 *                                    "reorder_pinned_failed"). Unlisted pinned
 *                                    sessions keep their relative order and
 *                                    follow. Matched BEFORE the /sessions/:id
 *                                    routes so "pinned" isn't read as an id.
 *   POST   /sessions/:id/interrupt → cancel the in-flight turn, leave the
 *                                    session alive and idle; returns
 *                                    {ok, id, wasBusy}. No-op (wasBusy:
 *                                    false) on an idle or terminal session.
 *   POST   /sessions/:id/terminal/input → write raw input into a live PTY
 *                                    session (terminal-view reply); mirrors
 *                                    the MCP `terminal_input` verb. Body:
 *                                    { text, enter? (default true) }. 404 no
 *                                    session, 400 not a live PTY.
 *   DELETE /sessions/:id          → forget (drop from registry); a live
 *                                    session is killed first, same
 *                                    teardown as /kill; returns
 *                                    { ok, id, killed }
 *   POST   /sessions/continue-interrupted
 *                                  → continue sessions the last restart cut
 *                                    off mid-turn (session_continue_interrupted's
 *                                    HTTP twin); body { dryRun? (default
 *                                    true), ids?, prompt? }
 *   POST   /sessions/gc           → bulk GC terminal sessions (session_gc's
 *                                    HTTP twin); body { olderThanDays?,
 *                                    forget? }; returns { mode, ids, count }
 *   POST   /sessions/browser      → start a browser adapter and register
 *                                    as a tracked session; body:
 *                                    { adapter, port?, camofoxPort?, label?,
 *                                      location?, baseUrl?, binPath? }
 *                                    (requires `resolveBrowserAdapter` wired)
 */
/** AIP-46 rule 4 on the HTTP spawn routes: the caller identity comes from the
 *  trusted header/query, never the body, and overwrites anything the body set. */
function withHttpCaller<T extends object>(
  args: T,
  callerSessionId: string | undefined,
): T & { callerSessionId?: string } {
  return callerSessionId ? { ...args, callerSessionId } : args
}

/** HTTP status for a `spawnAgentSession` failure code — shared by
 *  `POST /sessions/agent` and `POST /sessions/:id/handoff`. */
function spawnFailureStatus(code: string): number {
  if (code === "adapter_not_found" || code === "no_cwd") return 404
  if (code === "orchestrator_not_enabled") return 501
  if (
    code === "orchestrator_max_depth_exceeded" ||
    code === "orchestrator_child_quota_exceeded" ||
    code === "role_spawn_denied" ||
    code === "already_continued"
  ) {
    return 409
  }
  if (code === "delegation_denied") return 403
  // The box booted but cannot do what the spawn needs from where it sits: not
  // a caller mistake, and a different placement may work.
  if (code === "sandbox_preflight_failed" || code === "sandbox_placement_exhausted") return 502
  // Every egress address is cooling down for the model: nothing to boot right now.
  if (code === "sandbox_egress_all_cooling") return 503
  if (code === "auth_profile_denied") return 403
  if (code === "stdio_mount_denied") return 403
  if (code === "identity_unverified" || code === "identity_mismatch") return 403
  if (
    code === "invalid_role" ||
    code === "invalid_agent" ||
    code === "invalid_context_settings" ||
    code === "browser_unsupported" ||
    code === "worktree_requires_explicit_repo" ||
    code === "device_spawn_requires_repo_identity" ||
    code === "device_bridge_workspace_unknown" ||
    code === "access_profile_not_found" ||
    code === "access_profile_ineligible" ||
    code === "sandbox_cwd_invalid" ||
    code === "sandbox_preflight_invalid" ||
    code === "sandbox_spec_invalid" ||
    code === "placement_invalid" ||
    code === "device_spawn_unreachable" ||
    code === "device_offline" ||
    code === "cloud_spawn_refused" ||
    code === "model_policy_refused" ||
    code === "session_preset_invalid" ||
    code === "operator_unresolvable"
  ) {
    return 400
  }
  return 500
}

/** `reason` of the projected PreCompact hook's checkpoint request. */
const NATIVE_PRE_COMPACT_REASON = "native-pre-compact"
const CHECKPOINT_REASON_MAX = 64
/** `reason` lands in a transcript notice line: words, digits and ". _ : -"
 *  only, no control character, no newline, no escape, never empty. */
const CHECKPOINT_REASON_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,63}$/
const CHECKPOINT_OCCURRENCE_RE = /^[^\s/\u0000-\u001f\u007f-\u009f]{1,128}$/
/** First response per occurrence key, in this process. Bounded: the oldest
 *  entry goes first. */
const CHECKPOINT_OCCURRENCES_MAX = 500
const checkpointOccurrences = new Map<string, Record<string, unknown>>()
/** Builds in flight, so a concurrent request with the same key waits for the
 *  first one instead of building a second checkpoint. */
const checkpointInflight = new Map<string, Promise<Record<string, unknown>>>()

function rememberCheckpointOccurrence(key: string, response: Record<string, unknown>): void {
  checkpointOccurrences.set(key, response)
  while (checkpointOccurrences.size > CHECKPOINT_OCCURRENCES_MAX) {
    const oldest = checkpointOccurrences.keys().next().value
    if (oldest === undefined) break
    checkpointOccurrences.delete(oldest)
  }
}

/** Preconditions shared by `POST /sessions/:id/checkpoint` and `.../handoff`. */
function checkpointableSession(
  desc: SessionDescriptor,
): { status: number; error: string; message: string } | undefined {
  if (desc.kind !== "agent-cli") {
    return { status: 400, error: "not_agent_session", message: `session "${desc.id}" is not an agent-cli session` }
  }
  return undefined
}

/** Parse the `orchestrator` body field on `POST /sessions/agent` — the
 *  same flexible `boolean | object` shape the MCP `agent_start` tool's
 *  `jsonTolerant` schema accepts, including a JSON-stringified form of
 *  either (some HTTP clients serialize nested fields as strings the
 *  same way the MCP-over-stdio clients that motivated `jsonTolerant`
 *  do). Malformed values are dropped (undefined) rather than 400'd —
 *  matches this route's existing lenient body-field parsing. */
function parseOrchestratorField(
  raw: unknown,
): boolean | { tools?: string[]; maxDepth?: number; maxChildren?: number } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (typeof value === "boolean") return value
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const tools = Array.isArray(obj.tools)
      ? obj.tools.filter((t): t is string => typeof t === "string")
      : undefined
    const maxDepth = typeof obj.maxDepth === "number" ? obj.maxDepth : undefined
    const maxChildren = typeof obj.maxChildren === "number" ? obj.maxChildren : undefined
    return {
      ...(tools ? { tools } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(maxChildren !== undefined ? { maxChildren } : {}),
    }
  }
  return undefined
}

/** Parse the `worktree` body field — the same `boolean | { slug?, base? }`
 *  shape the MCP tool accepts, tolerant of a JSON-stringified value and a
 *  stringified boolean (see `parseOrchestratorField`). An object is reduced
 *  to only its recognised string keys; anything unparseable ⇒ undefined. */
function parseWorktreeField(raw: unknown): WorktreeField | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  if (typeof value === "boolean") return value
  if (value === "true") return true
  if (value === "false") return false
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const slug = typeof obj.slug === "string" ? obj.slug : undefined
    const base = typeof obj.base === "string" ? obj.base : undefined
    const async = typeof obj.async === "boolean" ? obj.async : undefined
    const ms = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined
    const stallTimeoutMs = ms(obj.stallTimeoutMs)
    const maxMs = ms(obj.maxMs)
    return {
      ...(slug !== undefined ? { slug } : {}),
      ...(base !== undefined ? { base } : {}),
      ...(async !== undefined ? { async } : {}),
      ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
      ...(maxMs !== undefined ? { maxMs } : {}),
    }
  }
  return undefined
}

/** Parse the `mcpServers` body field — the same `AcpMcpServer[]` shape
 *  the MCP tool accepts, tolerant of a JSON-stringified array (see
 *  `parseOrchestratorField`). Entries missing a valid `name`/`transport`
 *  are dropped rather than failing the whole array. `headers` and
 *  `credentialRef` MUST survive this parse: they carry the mount's
 *  credentials, and a parser that rebuilds only `name`/`transport`/`ref`
 *  silently turns a credentialed mount into an anonymous one (observed
 *  live 2026-09-13: every `POST /sessions/agent` mcpServers entry lost
 *  its Authorization header here, while the same payload through the MCP
 *  `agent_start` tool — whose zod schema keeps both fields — reached the
 *  agent authenticated). Same rule for a `stdio` entry's `args`/`env`:
 *  dropping them launches the bare command without its flags. */
function parseMcpServersField(raw: unknown): AcpMcpServer[] | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!Array.isArray(value)) return undefined
  const servers: AcpMcpServer[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    const o = item as Record<string, unknown>
    if (typeof o.name !== "string") continue
    if (o.transport !== "stdio" && o.transport !== "http" && o.transport !== "sse") continue
    servers.push({
      name: o.name,
      transport: o.transport,
      ...(typeof o.ref === "string" ? { ref: o.ref } : {}),
      ...(isStringRecord(o.headers) ? { headers: o.headers } : {}),
      ...(typeof o.credentialRef === "string" ? { credentialRef: o.credentialRef } : {}),
      ...(Array.isArray(o.args) && o.args.every(a => typeof a === "string")
        ? { args: o.args as string[] }
        : {}),
      ...(isStringRecord(o.env) ? { env: o.env } : {}),
    })
  }
  return servers
}

/** Parse the `options` body field — the same manifest-declared option
 *  id → value map (AIP-45 `options`, e.g. claude-code/claude-sdk's
 *  `base_url`/`auth_token`) the MCP `agent_start` tool accepts, tolerant of
 *  a JSON-stringified object (see `parseOrchestratorField`). Non-primitive
 *  values are dropped rather than failing the whole map — `composeSpawn`
 *  validates the survivors against each option's declared type. */
function parseOptionsField(
  raw: unknown,
): Record<string, boolean | number | string> | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const out: Record<string, boolean | number | string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      out[k] = v
    }
  }
  return out
}

/** Parse the `auth` body field — `{ mode?, token?, apiKey?, loginFile? }`,
 *  tolerant of a
 *  JSON-stringified object (see `parseOrchestratorField`). Deliberately
 *  narrow: only the known keys survive, so an unrelated stray field can't
 *  smuggle anything unexpected into the resolved spawn config. */
function parseAuthField(
  raw: unknown,
): DefaultsAdapterAuthConfig | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const mode = obj.mode === "subscription" || obj.mode === "api-key" ? obj.mode : undefined
  const token = typeof obj.token === "string" ? obj.token : undefined
  const apiKey = typeof obj.apiKey === "string" ? obj.apiKey : undefined
  const credentialEnv = typeof obj.credentialEnv === "string" ? obj.credentialEnv : undefined
  const rawExtra = obj.extraEnv
  const extraEnv =
    rawExtra && typeof rawExtra === "object" && !Array.isArray(rawExtra)
      ? Object.fromEntries(
          Object.entries(rawExtra as Record<string, unknown>).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : undefined
  return {
    ...(mode ? { mode } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(credentialEnv !== undefined ? { credentialEnv } : {}),
    ...(extraEnv !== undefined ? { extraEnv } : {}),
    ...(obj.isolateDataHome === false ? { isolateDataHome: false } : {}),
    // BOX-LOGIN BRIDGE: the host's forward-to-box marker — `true` only when
    // the redacted login copy was actually uploaded into this box (see
    // `box-login-bridge.ts`). Deliberately boolean-strict so a stray truthy
    // value can't convince the box to skip its fail-loud verify for a file
    // that never landed.
    ...(obj.loginFile === true ? { loginFile: true } : {}),
  }
}

function parseRouteField(raw: unknown): { gateway: string; baseUrl?: string } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  if (typeof obj.gateway !== "string" || obj.gateway.length === 0) return undefined
  return {
    gateway: obj.gateway,
    ...(typeof obj.baseUrl === "string" && obj.baseUrl.length > 0 ? { baseUrl: obj.baseUrl } : {}),
  }
}

/** Parse the `maxCostUsd` body field — the HTTP twin of the MCP `agent_start`
 *  tool's scalar hard-cost ceiling. Tolerates a numeric string; only a finite
 *  positive number survives (anything else is dropped, never guessed). */
function parseMaxCostUsdField(raw: unknown): { maxCostUsd: number } | undefined {
  const n = typeof raw === "string" ? Number(raw) : raw
  return typeof n === "number" && Number.isFinite(n) && n > 0
    ? { maxCostUsd: n }
    : undefined
}

/** Parse the `costBudget` body field — the HTTP twin of the MCP `agent_start`
 *  tool's windowed governance cap `{ maxCostUsd, window, scope }`. Tolerant
 *  of a JSON-stringified object (see `parseOrchestratorField`). All three
 *  fields must be well-formed or the whole field is dropped — never a partial
 *  budget that would silently misbehave. */
function parseCostBudgetField(
  raw: unknown,
): { maxCostUsd: number; window: string; scope: "session" | "profile" } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const usd = typeof obj.maxCostUsd === "string" ? Number(obj.maxCostUsd) : obj.maxCostUsd
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return undefined
  if (typeof obj.window !== "string" || obj.window.length === 0) return undefined
  if (obj.scope !== "session" && obj.scope !== "profile") return undefined
  return { maxCostUsd: usd, window: obj.window, scope: obj.scope }
}

function parseAccessField(raw: unknown): { profileRef?: string; profileRefs?: string[] } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const out: { profileRef?: string; profileRefs?: string[] } = {}
  if (typeof record.profileRef === "string" && record.profileRef.length > 0) {
    out.profileRef = record.profileRef
  }
  if (Array.isArray(record.profileRefs)) {
    const refs = record.profileRefs.filter((r): r is string => typeof r === "string" && r.length > 0)
    if (refs.length > 0) out.profileRefs = refs
  }
  return out.profileRef !== undefined || out.profileRefs !== undefined ? out : undefined
}

/** Parse the `inference` body field — the HTTP twin of the MCP `agent_start`
 *  tool's `inference` field (SESSION-INFERENCE-BINDING). Tolerant of a
 *  JSON-stringified object (see `parseOrchestratorField`). */
function parseInferenceField(
  raw: unknown,
): { endpoint?: string; model?: string; force?: boolean; headroomPct?: number } | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const force =
    typeof obj.force === "boolean" ? obj.force : obj.force === "true" ? true : obj.force === "false" ? false : undefined
  const headroomPctRaw = typeof obj.headroomPct === "string" ? Number(obj.headroomPct) : obj.headroomPct
  const headroomPct =
    typeof headroomPctRaw === "number" && Number.isFinite(headroomPctRaw) && headroomPctRaw >= 0 && headroomPctRaw <= 95
      ? headroomPctRaw
      : undefined
  return {
    ...(typeof obj.endpoint === "string" && obj.endpoint.length > 0 ? { endpoint: obj.endpoint } : {}),
    ...(typeof obj.model === "string" && obj.model.length > 0 ? { model: obj.model } : {}),
    ...(force !== undefined ? { force } : {}),
    ...(headroomPct !== undefined ? { headroomPct } : {}),
  }
}

/** Parse the `restartPolicy` body field on `POST /sessions/agent` — the HTTP
 *  twin of the MCP `agent_start` tool's `restartPolicy` field (restart-
 *  scheduler PR-2). Tolerates a JSON-stringified object (see
 *  `parseOrchestratorField`). All six required fields must parse to their
 *  expected primitive type or the whole field is dropped (`undefined`) —
 *  never a partial/malformed policy that would silently misbehave. */
function parseRestartPolicyField(raw: unknown): RestartPolicy | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  const on = Array.isArray(obj.on)
    ? obj.on.filter(
        (v): v is "crashed" | "error" | "sandbox-gone" =>
          v === "crashed" || v === "error" || v === "sandbox-gone",
      )
    : undefined
  const maxRetries = typeof obj.maxRetries === "number" ? obj.maxRetries : undefined
  const windowMs = typeof obj.windowMs === "number" ? obj.windowMs : undefined
  const baseDelayMs = typeof obj.baseDelayMs === "number" ? obj.baseDelayMs : undefined
  const factor = typeof obj.factor === "number" ? obj.factor : undefined
  const maxDelayMs = typeof obj.maxDelayMs === "number" ? obj.maxDelayMs : undefined
  if (
    !on ||
    on.length === 0 ||
    maxRetries === undefined ||
    windowMs === undefined ||
    baseDelayMs === undefined ||
    factor === undefined ||
    maxDelayMs === undefined
  ) {
    return undefined
  }
  const resume = typeof obj.resume === "boolean" ? obj.resume : undefined
  return {
    on,
    maxRetries,
    windowMs,
    baseDelayMs,
    factor,
    maxDelayMs,
    ...(resume !== undefined ? { resume } : {}),
  }
}

/** Parse the `sandbox` body field — a provider slug string (e.g. `"e2b"`) or
 *  an inline `SandboxSpecInput` object, optionally carrying `reuse:
 *  "<sandboxId>"` for the reconnect path. Tolerates a JSON-stringified value.
 *
 *  The inline object is validated against the SAME `sandboxSpecWithReuseSchema`
 *  the MCP `agent_start` tool uses, and the WHOLE validated spec is forwarded.
 *  The previous hand-rolled version pulled out only `provider`/`config`/`reuse`
 *  and silently dropped `extraPorts`, `env` (passthrough/auth), `lifecycle`,
 *  and everything else — so a box booted via HTTP came up with no ports and no
 *  secrets while the identical MCP call worked (the #1150 regression). An
 *  object that fails validation yields `undefined` (the caller then spawns
 *  with no sandbox) rather than a half-populated spec. */
function parseSandboxField(raw: unknown): string | SandboxSpecInput | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  if (typeof value === "string" && value.length > 0) return value
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  // `config` is required by the schema; default it so a minimal `{provider}`
  // spec still validates (matching the prior tolerant behaviour) while every
  // other field flows through the schema untouched.
  const candidate = { config: {}, ...(value as Record<string, unknown>) }
  const parsed = sandboxSpecWithReuseSchema.safeParse(candidate)
  if (!parsed.success) return undefined
  return parsed.data as SandboxSpecInput
}

/** Parse the `preflight` body field: an array of probe ids, or its JSON string. */
function parsePreflightField(raw: unknown): string[] | undefined {
  let value = raw
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!Array.isArray(value)) return undefined
  const ids = value.filter((v): v is string => typeof v === "string" && v.length > 0)
  return ids.length > 0 ? ids : undefined
}

/** Parse the `appServe` body field (WP3) — `{ dir, port? }`, tolerant of a
 *  JSON-stringified value (same lenient shape as `parseSandboxField`).
 *  `port` defaults to `DEFAULT_APP_SERVE_PORT`; anything without a non-empty
 *  string `dir` ⇒ undefined (dropped, matching this route's body parsing). */
function parseAppServeField(raw: unknown): SandboxAppServeSpec | undefined {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw)
  const record = parseJsonRecordText(text)
  if (!record) return undefined
  const dir = record.dir
  const port = record.port
  if (typeof dir !== "string" || dir.length === 0) return undefined
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
    return undefined
  }
  return { dir, port: typeof port === "number" ? port : DEFAULT_APP_SERVE_PORT }
}

/** The `commandSandbox` body field — `"off" | "workspace" | "strict"`, the
 *  same enum as `agent_start`. Anything else ⇒ undefined; the route rejects
 *  that case first (`invalidSpawnHttpField`), so it never reaches a spawn. */
function parseCommandSandboxField(raw: unknown): SandboxMode | undefined {
  const parsed = commandSandboxSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** Body-level rejections for `POST /sessions/agent` / `POST /sessions/chat`,
 *  checked before spawning. Only fields where silently dropping a bad value
 *  would be unsafe land here — today just `commandSandbox`: a typo'd mode
 *  would otherwise spawn the adapter unconfined while the caller believes
 *  it's confined. Returns the 400 body, or undefined when the body is fine. */
function invalidSpawnHttpField(
  b: Record<string, unknown>,
): { error: string; message: string } | undefined {
  if (b.commandSandbox !== undefined && parseCommandSandboxField(b.commandSandbox) === undefined) {
    return {
      error: "invalid_command_sandbox",
      message: `commandSandbox must be one of "off", "workspace", "strict" (got ${JSON.stringify(b.commandSandbox)}).`,
    }
  }
  if (b.placement !== undefined && b.placement !== null) {
    if (parseWithJsonTolerance(placementInputSchema, b.placement) === undefined) {
      return {
        error: "placement_invalid",
        message:
          "placement must be { ladder: [{ sandbox, model?, access?, preflight?, turnRetry? }, ...] } with 1 to " +
          `${MAX_PLACEMENT_RUNGS} rungs; unknown keys are rejected.`,
      }
    }
    if (b.sandbox !== undefined && b.sandbox !== null && b.sandbox !== "") {
      return {
        error: "placement_invalid",
        message: "placement and sandbox are mutually exclusive; put the sandbox on a ladder rung.",
      }
    }
  }
  if (
    b.modelPolicy !== undefined &&
    b.modelPolicy !== null &&
    parseWithJsonTolerance(modelPolicyInputSchema, b.modelPolicy) === undefined
  ) {
    return {
      error: "invalid_model_policy",
      message: 'modelPolicy must be { allow?: string[], block?: string[] } of model list ids; unknown keys are rejected.',
    }
  }
  return undefined
}

/** Validate a body field against the SAME zod shape `agent_start` uses,
 *  tolerating a JSON-stringified value like this route's other object
 *  fields. A value that fails validation ⇒ undefined (dropped). */
function parseWithJsonTolerance<T>(schema: ZodType<T>, raw: unknown): T | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) ?? raw : raw
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** The `skills` body field — a string array, or a JSON-stringified one. */
function parseSkillsField(raw: unknown): string[] | undefined {
  const value = typeof raw === "string" ? tryParseJson(raw) : raw
  if (!Array.isArray(value) || !value.every(s => typeof s === "string")) return undefined
  return value
}

/** A boolean body field, tolerating `"true"`/`"false"` like `trace`. */
function parseBooleanField(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw
  if (raw === "true") return true
  if (raw === "false") return false
  return undefined
}

/** The `notifyUrl` body field — an absolute http(s) URL, as `agent_start`'s
 *  `z.string().url()` requires. Anything else ⇒ undefined (dropped). */
function parseNotifyUrlField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === "http:" || url.protocol === "https:" ? raw : undefined
  } catch {
    return undefined
  }
}

/** The `notifySecret` body field — a `whsec_...` Standard Webhooks secret,
 *  as `agent_start`'s schema requires. Anything else ⇒ undefined (dropped;
 *  `notifyUrl` still fires, unauthenticated, same as when no secret is set). */
function parseNotifySecretField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  return decodeWhsecSecret(raw) !== null ? raw : undefined
}

/**
 * Reverse-map a cwd onto a registered workspace slug — the same rule
 * spawnAgentSession applies (session-spawn.ts), hoisted here so the terminal
 * and raw spawn paths agree with the agent path.
 *
 * Why: a SessionDescriptor carries only `workspaceSlug`, and until this existed
 * only POST /sessions/agent derived it from cwd. Every other spawn path dumped
 * the session into "default" even when its cwd sat inside a registered
 * workspace — measured at 160/209 sessions on one real daemon — which made the
 * slug useless as a grouping key for any client.
 *
 * Never throws: an unreadable/absent registry yields undefined and the caller
 * keeps its "default".
 */
async function resolveSlugFromCwd(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined
  try {
    const config = await loadWorkspacesConfig()
    return findWorkspaceByPath(config, cwd)?.slug
  } catch {
    return undefined
  }
}

/**
 * Sandbox ledger routes. `GET /sandboxes/:id/alive` — probe the box's
 * provider (`SandboxProvider.probe`) and stamp `sandboxAlive`/
 * `sandboxCheckedAt` into the ledger (also flipping a dead row to "gone").
 *
 * Statuses: 200 `{alive:true,state,checkedAt}` · 410 `{alive:false,...}`
 * when the provider answers the box is gone · 404 when the id is not in
 * the ledger · 501 when the provider can't probe · 502 when the provider
 * itself (resolution or probe call) failed — "unknown", never "dead".
 */
async function handleSandboxes(
  _req: IncomingMessage,
  res: ServerResponse,
  path: string,
  resolveSandboxProvider?: SpawnAgentSessionDeps["resolveSandboxProvider"],
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  // POST /sandboxes/exec — the CLI twin of the `sandbox_exec` MCP tool (same
  // input schema, same function). Token-gated by the caller (non-GET). Runs in
  // the daemon so `envProfiles` resolve against the daemon's keychain/profiles;
  // the response never carries a resolved secret (redacted in execSandboxCommand).
  if (path === "/sandboxes/exec") {
    if (_req.method !== "POST") return false
    const parsed = sandboxExecInputSchema.safeParse(await readJsonBody(_req))
    if (!parsed.success) {
      json(400, {
        ok: false,
        code: "sandbox_exec_invalid_input",
        message: `sandbox_exec: invalid request body — ${parsed.error.issues
          .map(i => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ")}`,
      })
      return true
    }
    const result = await execSandboxCommand(sandboxExecChoicesFromInput(parsed.data), {
      ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
    })
    json(result.ok ? 200 : 422, result)
    return true
  }
  // GET /sandboxes/egress-health[?provider&model] - the egress pool with the
  // per-IP model cooldowns; read-only, boots nothing.
  if (path === "/sandboxes/egress-health") {
    if (_req.method !== "GET") return false
    const query = new URL(_req.url ?? "/", "http://localhost").searchParams
    const provider = query.get("provider") || undefined
    const model = query.get("model") || undefined
    const report = await readEgressHealth(
      { ...(provider ? { provider } : {}), ...(model ? { model } : {}) },
      { ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}) },
    )
    json(report.ok ? 200 : report.code === "egress_provider_not_found" ? 404 : report.code === "egress_pool_unsupported" ? 501 : 502, report)
    return true
  }
  // POST /sandboxes/egress-health/probe - boots one box per pool slot and
  // re-probes the model from each address (token-gated by the caller).
  if (path === "/sandboxes/egress-health/probe") {
    if (_req.method !== "POST") return false
    const parsed = sandboxEgressProbeInputSchema.safeParse(await readJsonBody(_req))
    if (!parsed.success) {
      json(400, {
        ok: false,
        code: "egress_probe_invalid_input",
        message: `sandbox egress-health: invalid request body - ${parsed.error.issues
          .map(i => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ")}`,
      })
      return true
    }
    const report = await probeEgressSlots(
      {
        model: parsed.data.model,
        ...(parsed.data.provider ? { provider: parsed.data.provider } : {}),
        ...((parsed.data.harness ?? parsed.data.adapter) ? { adapter: parsed.data.harness ?? parsed.data.adapter } : {}),
      },
      { ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}) },
    )
    json(
      report.ok ? 200 : report.code === "egress_provider_not_found" ? 404 : report.code === "egress_pool_unsupported" ? 501 : 502,
      parsed.data.adapter !== undefined
        ? { ...report, warnings: [`sandbox egress-health probe: ${ADAPTER_FIELD_DEPRECATION}`] }
        : report,
    )
    return true
  }
  const match = path.match(/^\/sandboxes\/([^/]+)\/alive$/)
  if (!match || _req.method !== "GET") return false
  const sandboxId = decodeURIComponent(match[1]!)
  const row = readSandboxLedger().find(e => e.sandboxId === sandboxId)
  if (!row) {
    json(404, {
      error: `sandbox "${sandboxId}" is not in the sandbox ledger (~/.agentproto/sandboxes.json)`,
    })
    return true
  }
  const resolver = resolveSandboxProvider ?? makeSandboxResolver(makeSandboxCredsStore())
  let handle: Awaited<ReturnType<typeof resolver>>
  try {
    handle = await resolver(row.provider)
  } catch (err) {
    json(502, {
      alive: null,
      state: row.state,
      error: `sandbox provider "${row.provider}" could not be resolved — ${
        err instanceof Error ? err.message : String(err)
      }`,
    })
    return true
  }
  if (!handle?.provider?.probe) {
    json(501, {
      alive: null,
      state: row.state,
      error: `sandbox provider "${row.provider}" has no probe() — liveness unknown`,
    })
    return true
  }
  let probe: { alive: boolean; state?: string }
  try {
    probe = await handle.provider.probe(row.sandboxId)
  } catch (err) {
    json(502, {
      alive: null,
      state: row.state,
      error: `liveness probe failed — ${err instanceof Error ? err.message : String(err)}`,
    })
    return true
  }
  recordSandboxLiveness(row.sandboxId, probe.alive)
  const checkedAt = new Date().toISOString()
  if (!probe.alive) {
    json(410, { alive: false, state: "gone", checkedAt })
    return true
  }
  json(200, { alive: true, ...(probe.state ? { state: probe.state } : { state: row.state }), checkedAt })
  return true
}

async function handleSessions(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: SessionsRegistry,
  resolveAgentAdapter?: AgentAdapterResolver,
  ptyEnabled = false,
  resolveBrowserAdapter?: BrowserAdapterResolver,
  listBrowserAdapters?: BrowserAdapterLister,
  sessionEvents?: SessionEventBus,
  eventRing?: EventRing,
  buildOrchestratorMcp?: BuildOrchestratorMcp,
  daemonMcpUrl?: string,
  provisionWorktree?: WorktreeProvisioner,
  listCatalogModels?: CatalogModelsLister,
  resolveSandboxProvider?: SpawnAgentSessionDeps["resolveSandboxProvider"],
  webhookNotifier?: SpawnAgentSessionDeps["webhookNotifier"],
  ensureLlmEndpointRunning?: SpawnAgentSessionDeps["ensureLlmEndpointRunning"],
  // Lets the generic `adapter_not_found` error name the installed adapters
  // (session-spawn.ts) instead of only saying "install it".
  listAgentAdapters?: AgentAdapterLister,
  // Workspace command allowlist loader for the stdio mount gate: the SAME
  // list `command_execute` gates against. Absent ⇒ an empty list.
  loadCommandAllowlist?: () => Promise<readonly AllowlistEntry[]>,
  // BOOTSTRAP P7b — the device-mirror read-sync hook. Absent ⇒ no sync
  // (older wiring keeps today's behaviour unchanged).
  deviceMirrorSync?: (idOrName: string) => Promise<unknown>,
  mcpObservations?: McpObservationStore,
  // The daemon's cron scheduler: `POST /sessions/:id/restart` re-arms the
  // `prompt-session` jobs that targeted the restarted session (the restart
  // continues the conversation under a NEW id). Absent ⇒ no re-arm.
  cronScheduler?: import("./cron-scheduler.js").CronScheduler,
  // The caller identity resolver `/mcp` uses (`?callerSessionId=` query,
  // else the trusted `x-agentproto-caller-session-id` header). Absent ⇒
  // the query only.
  resolveCallerSessionIdFor?: (req: IncomingMessage) => string | undefined,
  // The session a valid session token on the request was minted for: the
  // spawn proof gate's credential leg (AIP-46 §Session principals). Never
  // read from the request body.
  resolveCredentialSessionIdFor?: (req: IncomingMessage) => string | undefined,
  // The trust test for an external-session touch claim (loopback socket or
  // daemon bearer). Absent ⇒ `POST /sessions/:id/touch` refuses every claim.
  externalClaimTrustedFor?: (req: IncomingMessage) => boolean,
  messagingDefaultsFor: () => Promise<ResolvedMessagingDefaults> = resolveMessagingDefaults,
  ledgerPathOverride?: string,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  // Path ids are percent-encoded by the CLI (`cc%3Achat-1`); decode them so
  // every /sessions route matches the row the client means.
  const decodePathId = (rawId: string): string | undefined => {
    try {
      return decodeURIComponent(rawId)
    } catch {
      json(400, { error: "invalid_session_id", id: rawId })
      return undefined
    }
  }

  if (path === "/sessions" && req.method === "GET") {
    // ?includeArchived=true opts into the rows session_archive hides by
    // default (the VSCode extension's "show archived" tree toggle).
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const params = new URLSearchParams(queryString)
    const includeArchived = params.get("includeArchived") === "true"
    const kindParam = params.get("kind")
    const includeCommands = params.get("includeCommands") === "true"
    const includeExternal = params.get("includeExternal") === "true"
    const collapseLineage = params.get("collapseLineage") === "true"
    const sinceParam = params.get("since")
    const fields = parseSessionFields(params)
    const matchesFilter = (s: SessionDescriptor): boolean => {
      if (kindParam && kindParam !== "all") return s.kind === kindParam
      if (s.kind === "external") return includeExternal
      return includeCommands || s.kind !== "command"
    }
    // Same server-side narrowing as the `session_list` MCP tool (q,
    // excludeLabelPrefix, excludeLabels, excludeKinds, rootOnly,
    // parentSessionId, updatedSince, startedSince, excludeNoise, status,
    // onlyAlive, limit, ids). Absent ⇒ the response is byte-identical to before.
    const listFilters = parseSessionListFilterParams(params)
    if (listFilters.parentSessionId) {
      listFilters.parentSessionId =
        registry.findByIdOrName(listFilters.parentSessionId)?.id ?? listFilters.parentSessionId
    }
    const statusParam = params.get("status")
    const onlyAlive = params.get("onlyAlive") === "true"
    const limitParam = params.get("limit")
    const limit = limitParam === null ? undefined : Number.parseInt(limitParam, 10)
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      json(400, {
        error: "invalid_limit",
        message: `?limit must be a positive integer, got ${JSON.stringify(limitParam)}.`,
      })
      return true
    }
    const narrowed =
      hasSessionListFilters(listFilters) || statusParam !== null || onlyAlive || limit !== undefined
    let narrow: (list: SessionDescriptor[]) => SessionDescriptor[]
    try {
      const keep = compileSessionListFilters(listFilters)
      narrow = list =>
        list.filter(s => {
          if (statusParam) {
            if (s.status !== statusParam) return false
          } else if (onlyAlive && s.status !== "running" && s.status !== "starting") {
            return false
          }
          return keep(s)
        })
    } catch (err) {
      if (err instanceof SessionListFilterError) {
        json(400, { error: "invalid_filter", message: err.message })
        return true
      }
      throw err
    }
    let rows = registry.list({ includeArchived })
    // Same default-view semantics as the `session_list` MCP tool: a
    // `kind:"command"` row is a shell-execution LOG (already reachable via
    // `command_list` / `?kind=command`), not a resumable session, so it's
    // excluded from the default (unfiltered / `?kind=all`) view unless
    // `?includeCommands=true` opts into the union.
    rows = narrow(rows.filter(matchesFilter))
    if (narrowed) rows = sortNewestActivityFirst(rows)
    if (collapseLineage) rows = collapseLineageChains(rows)
    const total = rows.length
    if (limit !== undefined && sinceParam === null) rows = rows.slice(0, limit)

    let body: unknown
    if (sinceParam !== null) {
      const sinceMs = Date.parse(sinceParam)
      if (Number.isNaN(sinceMs)) {
        json(400, {
          error: "invalid_since",
          message: `?since must be an ISO-8601 timestamp, got ${JSON.stringify(sinceParam)}.`,
        })
        return true
      }
      // Delta view (deliverable 5): only rows that changed at/after `since`
      // (by `lastActivityAt`, falling back to `startedAt` for a row that
      // never bumped it) — the client keeps everything else from its held
      // list. `removed` covers the one way a row leaves the default
      // (`includeArchived=false`) view post-creation: `session_archive`.
      // Rows carry archivedAt (set by archiveSession); only those archived at/after since are reported. Rows archived before the field existed have no timestamp and are always reported.
      const changed = rows.filter(s => {
        const ts = Date.parse(s.lastActivityAt ?? s.startedAt)
        return Number.isNaN(ts) || ts >= sinceMs
      })
      const removed = includeArchived
        ? []
        : registry
            .list({ includeArchived: true })
            .filter(
              s =>
                s.archived &&
                matchesFilter(s) &&
                narrow([s]).length > 0 &&
                (s.archivedAt === undefined || Date.parse(s.archivedAt) >= sinceMs),
            )
            .map(s => s.id)
      body = { sessions: changed.map(s => projectSessionForHttp(s, fields)), removed }
    } else {
      body = {
        sessions: rows.map(s => projectSessionForHttp(s, fields)),
        ...(narrowed ? { total } : {}),
      }
    }

    // Strong etag over the exact serialized body (app-ui-delivery.ts
    // conventions) — changes whenever any listed session's status, busy,
    // awaitingInput or lastActivityAt changes, since all four are part of
    // the serialized descriptor. 304 short-circuits the body entirely on a
    // match, letting a poller that hasn't changed skip re-sending ~173 KB.
    const serialized = JSON.stringify(body)
    const etag = strongEtag(serialized)
    if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
      res.writeHead(304, { etag, "content-type": "application/json" })
      res.end()
      return true
    }
    res.writeHead(200, { etag, "content-type": "application/json" })
    res.end(serialized)
    return true
  }

  // GET /sessions/stats?detail=summary|full&fresh=true - per-session process
  // resource stats (RSS, %CPU, process count, top commands) from the shared
  // sampler, plus the daemon / provisioning / orphan buckets and host
  // load + free memory. Same report the `session_stats` MCP tool returns.
  if (path === "/sessions/stats" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const params = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
    const detail = params.get("detail")
    if (detail !== null && detail !== "summary" && detail !== "full") {
      json(400, {
        error: "invalid_detail",
        message: `?detail must be "summary" or "full", got ${JSON.stringify(detail)}.`,
      })
      return true
    }
    try {
      json(
        200,
        await buildLabeledStatsReport({
          sessions: registry.list({ includeArchived: true }),
          ...(detail ? { detail } : {}),
          ...(params.get("fresh") === "true" ? { fresh: true } : {}),
        }),
      )
    } catch (err) {
      json(500, { error: "stats_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // GET /sessions/report?since=<w>&topN=<n> — fleet-wide session stats over a
  // start-time window (default "12h"): counts by harness/model, status +
  // end-reason breakdown, total/average wall-clock duration, tokens/cost
  // (subscription vs api-key), PRs opened, top-N costliest/longest sessions,
  // every currently-active session, and every alive `keepAlive` "permanent"
  // agent. Full daemon view (REST has no callerScope / subtree scoping). Same
  // collector + reducer the `sessions_report` MCP tool uses.
  if (path === "/sessions/report" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const params = new URLSearchParams(queryString)
    const since = params.get("since") ?? "12h"
    const topNRaw = params.get("topN")
    const topN = topNRaw !== null ? Number.parseInt(topNRaw, 10) : undefined
    if (topN !== undefined && (!Number.isInteger(topN) || topN < 1)) {
      json(400, { error: "invalid_topN", message: `?topN must be a positive integer, got ${JSON.stringify(topNRaw)}.` })
      return true
    }
    try {
      json(200, buildSessionReportFromRegistry(registry, { since, ...(topN !== undefined ? { topN } : {}) }))
    } catch (err) {
      json(400, { error: "report_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  if (path === "/sessions/summaries" && req.method === "GET") {
    // Lightweight, paginated panel projection of list(). Query params:
    //   includeArchived=true  (default false)
    //   lane=agents|auto      (default unfiltered)
    //   limit=N               (default 50, clamped to [1,200])
    //   offset=N              (default 0, min 0)
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const params = new URLSearchParams(queryString)
    const includeArchived = params.get("includeArchived") === "true"
    const laneParam = params.get("lane")
    const lane = laneParam === "agents" || laneParam === "auto" ? laneParam : undefined
    const limit = Number.parseInt(params.get("limit") ?? "", 10)
    const offset = Number.parseInt(params.get("offset") ?? "", 10)
    const result = registry.listSummaries({
      includeArchived,
      lane,
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
    })
    json(200, result)
    return true
  }

  // GET /usage/rollup?window=<w>&profileRef=<ref>&probe=<bool> — local-derived,
  // provider-agnostic spend estimate over a rolling window, aggregated from the
  // durable per-session usage_snapshot records. Full daemon view (REST has no
  // callerScope / subtree scoping). Same collector + reducer the `usage_rollup`
  // MCP tool uses, so the two surfaces can't drift. `probe=true` opts into a
  // live provider refresh of `byProfile[].remaining` (default: side-effect-free,
  // last-seen only).
  if (path === "/usage/rollup" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const params = new URLSearchParams(queryString)
    const window = params.get("window") ?? ""
    const profileRef = params.get("profileRef") ?? undefined
    const probe = params.get("probe") === "true"
    const parsed = parseWindow(window)
    if ("error" in parsed) {
      json(400, { error: "invalid_window", message: parsed.error })
      return true
    }
    const sessions = await collectSessionSnapshots(
      registry,
      profileRef ? { profileRef } : {},
    )
    const baseRollup = rollupUsage(sessions, { window, nowMs: Date.now() })
    // Best-effort per-provider "remaining quota" enrichment — never fatal:
    // any failure returns the un-enriched rollup unchanged.
    const rollup = await enrichRollupWithProviderQuota(baseRollup, window, { probe })
    // Best-effort per-provider "account credits" (prepaid balance) enrichment —
    // also never fatal: any failure returns the rollup unchanged.
    const rollupWithCredits = await enrichRollupWithAccountCredits(rollup)
    json(200, rollupWithCredits)
    return true
  }

  // Long-running agent session — spawn via the cli's adapter
  // resolver, hold across multiple turns. Body shape:
  //   {adapter: "claude-code"|"hermes"|...,
  //    workspaceSlug, cwd, prompt?, label?, orchestrator?, mcpServers?}
  // Delegates to the same `spawnAgentSession` the MCP `agent_start`
  // tool uses (session-spawn.ts) — keeps this route from re-implementing
  // (and re-drifting from) the orchestrator/mcpServers/hermes-default
  // logic that lives there.
  if (path === "/sessions/agent" && req.method === "POST") {
    if (!resolveAgentAdapter) {
      json(501, {
        error: "agent_resolver_not_configured",
        message:
          "POST /sessions/agent needs the host to inject `resolveAgentAdapter` " +
          "(e.g. via @agentproto/cli's resolveAdapter shim).",
      })
      return true
    }
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const presetId = typeof b.presetId === "string" && b.presetId.length > 0 ? b.presetId : undefined
    const sessionPresets = await listUserPresets()
    const preset = presetId
      ? sessionPresets.find(entry => entry.id === presetId)
      : undefined
    if (presetId && !preset) {
      json(400, { error: "preset_not_found", message: `No user preset "${presetId}" found.` })
      return true
    }
    // Default harness for a local endpoint bind: `inference` with no
    // explicit adapter/harness/preset defaults to "pi" (SESSION-INFERENCE-
    // BINDING item 3) — mirrors agent-tools.ts's `agent_start` handler.
    // AIP-66 managed cloud: a `cloud` spawn with no adapter/harness/preset
    // does NOT fail `missing_adapter` — the VENDOR's cloud adapter is
    // resolved inside spawnAgentSession (resolveCloudSpawn), so the
    // placeholder its `adapter: string` type demands is passed instead.
    const cloud = typeof b.cloud === "string" && b.cloud.length > 0 ? b.cloud : undefined
    const adapter =
      httpHarnessOf(b, preset) ?? (b.inference ? "pi" : cloud ? CLOUD_ADAPTER_PLACEHOLDER : "")
    if (!adapter) {
      json(400, { error: "missing_adapter" })
      return true
    }
    const invalidSpawnField = invalidSpawnHttpField(b)
    if (invalidSpawnField) {
      json(400, invalidSpawnField)
      return true
    }
    // The HTTP twin of `agent_start.succeeds` (agent-tools.ts): the new
    // session takes over the replaced session's live children. Checked BEFORE
    // the spawn so a refused declaration never creates a session. Orchestrator's
    // `EngineClient` spawns its brain through this route.
    const succeedsId = typeof b.succeeds === "string" ? b.succeeds.trim() : ""
    let succeedsFrom: SessionDescriptor | undefined
    if (succeedsId) {
      succeedsFrom = registry.get(succeedsId)
      if (!succeedsFrom) {
        json(400, {
          error: "succeeds_not_found",
          message: `\`succeeds\` names session "${succeedsId}", which does not exist.`,
        })
        return true
      }
      const gate = checkSuccessorDeclaration({
        callerSessionId: resolveCallerSessionIdFor?.(req),
        from: succeedsFrom,
      })
      if (!gate.ok) {
        json(403, { error: "succeeds_forbidden", message: gate.message })
        return true
      }
    }
    const spawnArgs = buildSpawnSessionHttpArgs(b, adapter, preset, sessionPresets)
    // The session a valid session token on THIS request was minted for (header only, never the body).
    const callerCredentialSessionId = resolveCredentialSessionIdFor?.(req)
    const result = await spawnAgentSession(
      {
        registry,
        resolveAgentAdapter,
        buildOrchestratorMcp,
        daemonMcpUrl,
        ...(provisionWorktree ? { provisionWorktree } : {}),
        ...(listCatalogModels ? { listCatalogModels } : {}),
        ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
        ...(webhookNotifier ? { webhookNotifier } : {}),
        ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
        ...(listAgentAdapters ? { listAgentAdapters } : {}),
        ...(loadCommandAllowlist ? { loadCommandAllowlist } : {}),
        ...(callerCredentialSessionId ? { callerCredentialSessionId } : {}),
      },
      withHttpCaller(spawnArgs, resolveCallerSessionIdFor?.(req)),
    )
    if (!result.ok) {
      const status = spawnFailureStatus(result.code)
      json(status, {
        error: result.code,
        message: result.message,
        ...result.details,
      })
      return true
    }
    // Operator-assigned label (`SessionDescriptor.operatorLabel`): the HTTP
    // twin of `agent_start`'s "Operator-assigned label" block
    // (agent-tools.ts), same rule: stamped ONLY on an operator spawn (no
    // caller session identity, no resolved `parentSessionId`) that created a
    // fresh session. It is what `label:` entries in `allowPromptFrom` match
    // on, and Orchestrator launches its persistent agents through this route
    // with `label`, so its `label:orchestrator-brain-persistent` grants were
    // inert without it. The parent check must use the resolved descriptor
    // (not the raw body) because `attach` can derive a parent. Same
    // discipline as `allowPromptFrom` below: a failure is a warning, never a
    // failed spawn.
    const operatorLabel = typeof b.label === "string" ? b.label.trim() : undefined
    let operatorLabelWarning: string | undefined
    const callerSessionId = resolveCallerSessionIdFor?.(req)
    const hasParent =
      typeof result.descriptor.parentSessionId === "string" &&
      result.descriptor.parentSessionId.length > 0
    if (operatorLabel && !result.deduped && !hasParent && !callerSessionId) {
      try {
        registry.setOperatorLabel(result.descriptor.id, operatorLabel)
      } catch (err) {
        operatorLabelWarning = `operatorLabel apply failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    // The HTTP twin of `agent_start.allowPromptFrom`: applied post-spawn,
    // same as the MCP tool handler (agent-tools.ts) — `allowPromptFrom` is
    // never a `spawnAgentSession` field, only a registry row mutated after
    // the spawn succeeds. Without this the field was silently accepted and
    // dropped by every caller using `POST /sessions/agent` (Orchestrator's
    // `EngineClient`, notably), never reaching the session-owner gate.
    // Gated on `!result.deduped` (like the operatorLabel attach): a dedupe
    // lands on an existing session that may belong to a different caller, so
    // this spawn must not rewrite that session's policy.
    const allowPromptFrom = parseSkillsField(b.allowPromptFrom)
    let allowPromptFromWarning: string | undefined
    if (b.allowPromptFrom !== undefined && allowPromptFrom === undefined) {
      allowPromptFromWarning = `allowPromptFrom ignored: expected an array of strings (got ${JSON.stringify(b.allowPromptFrom)})`
    } else if (allowPromptFrom?.length && !result.deduped) {
      try {
        registry.setPromptPolicy(result.descriptor.id, allowPromptFrom)
      } catch (err) {
        allowPromptFromWarning = `allowPromptFrom apply failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    let lineageHandoverWarning: string | undefined
    if (succeedsFrom && !result.deduped) {
      try {
        handoverLineage({
          registry,
          from: succeedsFrom.id,
          to: result.descriptor.id,
          reason: "succeeds",
          actor: promptCallerLabel(resolveCallerSessionIdFor?.(req)),
        })
      } catch (err) {
        lineageHandoverWarning = `lineage handover failed: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    json(201, {
      ...sessionDescriptorForHttp(result.descriptor),
      ...(result.warnings || operatorLabelWarning || allowPromptFromWarning || lineageHandoverWarning
        ? {
            warnings: [
              ...(result.warnings ?? []),
              ...(operatorLabelWarning ? [operatorLabelWarning] : []),
              ...(allowPromptFromWarning ? [allowPromptFromWarning] : []),
              ...(lineageHandoverWarning ? [lineageHandoverWarning] : []),
            ],
          }
        : {}),
      ...(result.deduped ? { deduped: true } : {}),
      ...(result.dedupeSource ? { dedupeSource: result.dedupeSource } : {}),
    })
    return true
  }

  // POST /sessions/chat — create-style sibling of POST /sessions/:id/chat.
  // Spawns a fresh agent session via the SAME core `/sessions/agent` feeds
  // (`spawnAgentSession`, shared body→args mapper `buildSpawnSessionHttpArgs`)
  // and, unlike /sessions/agent, REQUIRES a `prompt` and immediately bleeds
  // the new session's first turn into the `ai` UI message stream instead of
  // returning a JSON descriptor. Body = the /sessions/agent spawn fields
  // PLUS `prompt` (the opening user message). On success the response is the
  // /sessions/:id/chat SSE stream (first turn), not a 201 descriptor.
  if (path === "/sessions/chat" && req.method === "POST") {
    if (!resolveAgentAdapter) {
      json(501, {
        error: "agent_resolver_not_configured",
        message:
          "POST /sessions/chat needs the host to inject `resolveAgentAdapter` " +
          "(e.g. via @agentproto/cli's resolveAdapter shim).",
      })
      return true
    }
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const chatPrompt = typeof b.prompt === "string" ? b.prompt.trim() : ""
    if (!chatPrompt) {
      json(400, { error: "missing_prompt", message: "body.prompt (non-empty string) is required" })
      return true
    }
    const presetId = typeof b.presetId === "string" && b.presetId.length > 0 ? b.presetId : undefined
    const sessionPresets = await listUserPresets()
    const preset = presetId
      ? sessionPresets.find(entry => entry.id === presetId)
      : undefined
    if (presetId && !preset) {
      json(400, { error: "preset_not_found", message: `No user preset "${presetId}" found.` })
      return true
    }
    const adapter = httpHarnessOf(b, preset) ?? (b.inference ? "pi" : "")
    if (!adapter) {
      json(400, { error: "missing_adapter" })
      return true
    }
    const invalidSpawnField = invalidSpawnHttpField(b)
    if (invalidSpawnField) {
      json(400, invalidSpawnField)
      return true
    }
    const spawnArgs = buildSpawnSessionHttpArgs(b, adapter, preset, sessionPresets)
    // The session a valid session token on THIS request was minted for (header only, never the body).
    const callerCredentialSessionId = resolveCredentialSessionIdFor?.(req)
    const result = await spawnAgentSession(
      {
        registry,
        resolveAgentAdapter,
        buildOrchestratorMcp,
        daemonMcpUrl,
        ...(provisionWorktree ? { provisionWorktree } : {}),
        ...(listCatalogModels ? { listCatalogModels } : {}),
        ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
        ...(webhookNotifier ? { webhookNotifier } : {}),
        ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
        ...(listAgentAdapters ? { listAgentAdapters } : {}),
        ...(loadCommandAllowlist ? { loadCommandAllowlist } : {}),
        ...(callerCredentialSessionId ? { callerCredentialSessionId } : {}),
      },
      withHttpCaller(spawnArgs, resolveCallerSessionIdFor?.(req)),
    )
    if (!result.ok) {
      const status = spawnFailureStatus(result.code)
      json(status, {
        error: result.code,
        message: result.message,
        ...result.details,
      })
      return true
    }
    const id = result.descriptor.id
    // `since` edge is 0 (a fresh session has no prior turn history), but the
    // replay must tolerate the spawn already having flushed early records.
    const since = await currentTranscriptSeq(id)
    const stream = startAiUiMessageStream({
      res,
      since,
      diskRecords: transcriptDiskRecords(id, since),
      subscribe: onRecord => registry.subscribeToRecords(id, onRecord),
      map: createTranscriptToUiMapper(id),
    })
    req.once("close", () => stream.disconnect())
    await stream.done
    return true
  }

  // Browser service session — start the adapter and register as a tracked
  // session. HTTP equivalent of the MCP `start_browser` tool.
  // Body: { adapter: string, port?: number, camofoxPort?: number, label?: string,
  //         location?: "local"|"cloud", baseUrl?: string, binPath?: string }
  if (path === "/sessions/browser" && req.method === "POST") {
    if (!resolveBrowserAdapter) {
      json(501, {
        error: "browser_resolver_not_configured",
        message:
          "POST /sessions/browser needs the host to inject `resolveBrowserAdapter` " +
          "(e.g. via `agentproto serve`).",
      })
      return true
    }
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const adapterId = typeof b.adapter === "string" ? b.adapter : ""
    if (!adapterId) {
      json(400, { error: "missing_adapter" })
      return true
    }
    const rawPort = b.port
    if (rawPort !== undefined) {
      const p = typeof rawPort === "number" ? rawPort : Number(rawPort)
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        json(400, {
          error: "invalid_port",
          message: `port must be an integer in range 1–65535 (got ${JSON.stringify(rawPort)})`,
        })
        return true
      }
    }
    const rawCamofoxPort = b.camofoxPort
    if (rawCamofoxPort !== undefined) {
      const p = typeof rawCamofoxPort === "number" ? rawCamofoxPort : Number(rawCamofoxPort)
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        json(400, {
          error: "invalid_camofox_port",
          message: `camofoxPort must be an integer in range 1–65535 (got ${JSON.stringify(rawCamofoxPort)})`,
        })
        return true
      }
    }
    const adapter = resolveBrowserAdapter(adapterId)
    if (!adapter) {
      const available = listBrowserAdapters
        ? listBrowserAdapters()
            .map(a => a.id)
            .join(", ")
        : defaultBrowserAdapterIds().join(", ")
      json(404, {
        error: "adapter_not_found",
        adapter: adapterId,
        message: `Browser adapter "${adapterId}" not found. Available: ${available}.`,
      })
      return true
    }
    const rawLocation = b.location
    if (rawLocation !== undefined && rawLocation !== "local" && rawLocation !== "cloud") {
      json(400, {
        error: "invalid_location",
        message: `location must be "local" or "cloud" (got ${JSON.stringify(rawLocation)})`,
      })
      return true
    }
    const location = rawLocation as "local" | "cloud" | undefined
    const baseUrl = typeof b.baseUrl === "string" ? b.baseUrl : undefined
    const binPath = typeof b.binPath === "string" ? b.binPath : undefined
    try {
      const instance = await adapter.ensure({
        port: typeof b.port === "number" ? b.port : undefined,
        camofoxPort: typeof b.camofoxPort === "number" ? b.camofoxPort : undefined,
        location,
        baseUrl,
        binPath,
        initialWaitMs: 6_000,
      })
      const pendingId: { current?: string } = {}
      const stopInstance = instance.stop.bind(instance)
      const desc = registry.registerBrowser({
        adapterId: instance.id,
        port: instance.port,
        baseUrl: instance.baseUrl,
        location: location ?? adapter.location,
        pid: instance.pid,
        wasAlreadyRunning: instance.wasAlreadyRunning,
        status: instance.healthy ? "running" : "starting",
        stop: async () => {
          if (pendingId.current) forgetLiveBrowserInstance(pendingId.current)
          await stopInstance()
        },
        label: typeof b.label === "string" ? b.label : undefined,
      })
      pendingId.current = desc.id
      setLiveBrowserInstance(desc.id, instance)
      json(201, desc)
    } catch (err) {
      json(500, {
        error: "browser_start_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // chrome-live live screencast surfaces — same frames the MCP
  // browser_screencast_* tools read (through the module-scope liveInstances
  // map, so they survive mcpServerFactory's per-request runs). Chrome Live's
  // agent tab inside the user's Chrome only, never the desktop. The chrome-live
  // path is retired: for any other id, `.jpg` is answered before this handler
  // from the Bureau recording of a tab the session owns (session-screencast.ts),
  // and `.mjpg` and the viewer stay 404 here.
  const screencastMatch =
    /^\/sessions\/([^/]+)\/screencast(?:\.(jpg|mjpg))?$/.exec(path)
  if (screencastMatch && req.method === "GET") {
    const ext = screencastMatch[2]
    const browserDescriptor = registry.get(screencastMatch[1] as string)
    if (!browserDescriptor || browserDescriptor.kind !== "browser" || browserDescriptor.browserAdapterId !== "chrome-live") {
      json(404, {
        error: "screencast_session_not_found",
        message: "No chrome-live browser session with that id.",
      })
      return true
    }
    const liveBrowser = getLiveBrowserInstance(browserDescriptor.id)
    const lastFrame = async (): Promise<
      { data: string; format: string; index?: number } | null
    > => {
      const inst = liveBrowser as
        | { screencastFrame?: () => Promise<{ data: string; format: string; index?: number } | null> }
        | undefined
      if (!inst?.screencastFrame) return null
      try {
        return await inst.screencastFrame()
      } catch {
        return null
      }
    }

    if (ext === "jpg") {
      const frame = await lastFrame()
      if (!frame) {
        json(404, {
          error: "no_screencast_frame",
          message: "No frame captured yet — call `browser_screencast_start` first.",
        })
        return true
      }
      res.writeHead(200, {
        "content-type": `image/${frame.format}`,
        "cache-control": "no-store",
      })
      res.end(Buffer.from(frame.data, "base64"))
      return true
    }

    if (ext === "mjpg") {
      res.writeHead(200, {
        "content-type": "multipart/x-mixed-replace; boundary=screencastframe",
        "cache-control": "no-store, must-revalidate",
        connection: "close",
      })
      let sentUpTo = -1
      let sentSignature = ""
      let nullStreak = 0
      let streaming = true
      req.once("close", () => {
        streaming = false
      })
      const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
      while (streaming && !res.writableEnded && !res.destroyed) {
        const frame = await lastFrame()
        if (!frame) {
          // After a stop (or loss of the provider instance) the frame source
          // stays null — wrap the stream up once we've sent something.
          nullStreak++
          if (sentUpTo >= 0 && nullStreak > 30) break
          await sleep(100)
          continue
        }
        nullStreak = 0
        if (frame.data && (frame.index === undefined || frame.index > sentUpTo)) {
          // Dedupe on the frame index when present; fall back to content when an
          // older provider instance doesn't carry the counter.
          if (frame.index !== undefined) sentUpTo = frame.index
          else {
            if (frame.data === sentSignature) {
              await sleep(100)
              continue
            }
            sentSignature = frame.data
          }
          const payload = Buffer.from(frame.data, "base64")
          res.write(
            `--screencastframe\r\nContent-Type: image/${frame.format}\r\nContent-Length: ${payload.length}\r\n\r\n`
          )
          res.write(payload)
          res.write("\r\n")
        }
        await sleep(100)
      }
      res.end()
      return true
    }

    // Extensionless: a minimal same-origin HTML viewer around the MJPEG stream.
    // The <img> request carries no Origin and no Authorization header, so the
    // credential that let this page through the gate (?token= or ?et=) is
    // echoed onto the stream URL. Everything interpolated is HTML-escaped.
    const escapeHtml = (value: string): string =>
      value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;")
    const viewerQuery = new URLSearchParams()
    const pageQuery = new URLSearchParams((req.url ?? "").split("?")[1] ?? "")
    for (const key of ["token", "et"]) {
      const value = pageQuery.get(key)
      if (value) viewerQuery.set(key, value)
    }
    const viewerQueryString = viewerQuery.toString()
    const streamQuery = viewerQueryString ? `?${viewerQueryString}` : ""
    const safeId = escapeHtml(browserDescriptor.id)
    const streamSrc = escapeHtml(
      `/sessions/${encodeURIComponent(browserDescriptor.id)}/screencast.mjpg${streamQuery}`
    )
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>agentproto chrome-live screencast</title>
<style>
body { margin: 0; background: #111; color: #ddd; font: 14px/1.5 system-ui, sans-serif; }
img { max-width: 100vw; max-height: 88vh; display: block; margin: 0 auto; }
header { padding: 8px 12px; }
code { color: #9ad; }
</style>
</head>
<body>
<header>
  <strong>chrome-live screencast</strong> · session <code>${safeId}</code> ·
  agent tab inside the user's Chrome (CDP <code>Page.startScreencast</code>; not a desktop capture).
</header>
<img alt="chrome-live screencast" src="${streamSrc}"/>
</body>
</html>
`
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
    res.end(html)
    return true
  }

  // Long-running PTY session — spawn argv under node-pty. Bytes flow
  // through the registry's byte ring buffer; attach via the WebSocket
  // upgrade at /sessions/:id/pty. Body shape:
  //   {argv: string[], cwd?, workspaceSlug?, cols, rows, env?, name?, label?}
  if (path === "/sessions/terminal" && req.method === "POST") {
    if (!ptyEnabled) {
      json(501, {
        error: "pty_not_configured",
        message:
          "POST /sessions/terminal needs the host to inject `spawnPty` into createGateway " +
          "(node-pty optional dep — install in @agentproto/cli).",
      })
      return true
    }
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const argv = Array.isArray(b.argv)
      ? (b.argv as unknown[]).filter((v): v is string => typeof v === "string")
      : []
    if (argv.length === 0) {
      json(400, { error: "missing_argv" })
      return true
    }
    const cols = typeof b.cols === "number" && b.cols > 0 ? Math.floor(b.cols) : 80
    const rows = typeof b.rows === "number" && b.rows > 0 ? Math.floor(b.rows) : 24
    // cwd resolution mirrors /sessions/agent exactly.
    let cwd: string | null =
      typeof b.cwd === "string" && b.cwd.length > 0 ? b.cwd : null
    let workspaceSlug =
      typeof b.workspaceSlug === "string" ? b.workspaceSlug : ""
    if (!cwd) {
      try {
        const config = await loadWorkspacesConfig()
        const ws = workspaceSlug
          ? findWorkspace(config, workspaceSlug)
          : getActiveWorkspace(config)
        if (ws) {
          cwd = ws.path
          workspaceSlug = ws.slug
        }
      } catch {
        // fall through to process.cwd()
      }
    }
    if (!cwd) {
      cwd = process.cwd()
      console.warn(
        `[/sessions/terminal] no cwd resolvable for argv=${argv.join(" ")} ` +
          `— falling back to daemon's cwd ${cwd}`
      )
    }
    if (!workspaceSlug) {
      // cwd given (or defaulted) but no explicit slug — reverse-map it, exactly
      // as spawnAgentSession does (session-spawn.ts). Without this a terminal
      // whose cwd sits inside a registered workspace still lands in "default",
      // so it can never be grouped or filtered by project.
      workspaceSlug = (await resolveSlugFromCwd(cwd)) ?? "default"
    }
    // Optional billing pin: the same named profile an agent-cli spawn takes,
    // resolved into the PTY's env (credential set, conflicting vars scrubbed).
    // Fail closed — a profile that cannot be resolved never falls back to the
    // daemon's ambient login.
    let access: Awaited<ReturnType<typeof resolveTerminalAccess>> | undefined
    const profileRef =
      typeof b.accessProfile === "string" && b.accessProfile.length > 0 ? b.accessProfile : undefined
    if (profileRef) {
      if (!resolveAgentAdapter) {
        json(501, {
          error: "agent_resolver_not_configured",
          message: "accessProfile on POST /sessions/terminal needs the host to inject `resolveAgentAdapter`.",
        })
        return true
      }
      access = await resolveTerminalAccess({ argv, profileRef, resolveAgentAdapter })
      if (!access.ok) {
        json(400, { error: access.code, message: access.message })
        return true
      }
    }
    try {
      const desc = registry.spawnPty({
        argv,
        cwd,
        workspaceSlug,
        cols,
        rows,
        ...(access?.ok
          ? { accessProfile: access.echo, unsetEnv: access.unsetEnv }
          : {}),
        ...(b.env && typeof b.env === "object" || access?.ok
          ? {
              env: {
                ...(b.env && typeof b.env === "object" ? (b.env as Record<string, string>) : {}),
                ...(access?.ok ? access.env : {}),
              },
            }
          : {}),
        ...(typeof b.slug === "string" ? { slug: b.slug } : {}),
        ...(typeof b.name === "string" ? { name: b.name } : {}),
        ...(typeof b.label === "string" ? { label: b.label } : {}),
      })
      json(201, sessionDescriptorForHttp(desc))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("already in use")
        ? 409
        : msg.includes("no PTY factory")
          ? 501
          : 500
      json(status, { error: "pty_spawn_failed", message: msg })
    }
    return true
  }

  // Send a follow-up turn to a live agent session.
  // Body: { prompt: string | ContentBlock | ContentBlock[], interrupt?: boolean, queue?: boolean, force?: boolean }
  //   - string                → auto-wrapped to a single text block by
  //                             the registry (legacy / convenience).
  //   - ContentBlock          → e.g. `{type:"image", source:{...}}`
  //   - ContentBlock[]        → text + image mix for multimodal turns.
  //                             Forwarded as-is to `agentSession.send`
  //                             so the adapter (claude-agent-acp, …)
  //                             negotiates its own content shape.
  //   - interrupt             → when true and the session is mid-turn,
  //                             cancel the in-flight turn and deliver
  //                             this prompt on the same session instead
  //                             of the usual mid-turn rejection. No-op
  //                             on an idle session. Default false.
  //   - queue                 → when true and the session is mid-turn
  //                             (and `interrupt` didn't already settle
  //                             it), append this prompt to the
  //                             session's FIFO instead of the usual
  //                             mid-turn rejection — dispatched once
  //                             the current (and any earlier-queued)
  //                             turns finish. No-op on an idle session.
  //                             Default false — omitted reproduces the
  //                             busy rejection byte-for-byte.
  //   - force                 → only meaningful alongside `queue`:
  //                             insert at the FRONT of the FIFO instead
  //                             of the back, jumping everything already
  //                             waiting WITHOUT touching the live turn
  //                             (that's `interrupt`'s job). Default false.
  //
  // Validation is intentionally loose — we accept anything object-
  // shaped + non-empty arrays + non-empty strings. The adapter will
  // reject ill-formed blocks with a clear error projected into the
  // session's ring buffer; throwing here would just duplicate that.
  //
  // Query: ?wait=false → fire-and-forget (return 202 after sync
  //   validation; output streams via /sessions/:id/stream). Default
  //   wait=true keeps the call blocking until the turn drains, which
  //   is what curl scripts + the MCP bridge expect. `interrupt` /
  //   `queue` / `force` only take effect on this fire-and-forget arm
  //   (mirroring MCP `agent_prompt`, which always calls `enqueuePrompt`).
  const promptMatch = path.match(/^\/sessions\/([^/]+)\/prompt$/)
  if (promptMatch && req.method === "POST") {
    const id = promptMatch[1]
    if (!id) return false
    const body = await readJsonBody(req)
    const prompt = (body as { prompt?: unknown } | null)?.prompt
    const interrupt = (body as { interrupt?: unknown } | null)?.interrupt === true
    const queue = (body as { queue?: unknown } | null)?.queue === true
    const force = (body as { force?: unknown } | null)?.force === true
    const forceResume = (body as { forceResume?: unknown } | null)?.forceResume === true
    const validPrompt =
      (typeof prompt === "string" && prompt.length > 0) ||
      (Array.isArray(prompt) &&
        prompt.length > 0 &&
        prompt.every(b => b !== null && typeof b === "object")) ||
      (prompt !== null && typeof prompt === "object" && !Array.isArray(prompt))
    if (!validPrompt) {
      json(400, {
        error: "missing_prompt",
        message:
          "Body `prompt` must be a non-empty string, a content block object, or an array of content blocks.",
      })
      return true
    }
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?")
      ? reqUrl.slice(reqUrl.indexOf("?") + 1)
      : ""
    const wait = new URLSearchParams(queryString).get("wait")
    const fireAndForget = wait === "false" || wait === "0"
    try {
      if (fireAndForget) {
        // Awaited: enqueuePrompt only resolves once the resume attempt
        // (if any) + admission checks pass — a dead or busy session
        // rejects here, before the 202 goes out, instead of us
        // reporting `queued: true` for a prompt nothing will dispatch.
        // `interrupt: true` lets a mid-turn session redirect instead of
        // rejecting — see `SessionsRegistry.enqueuePrompt`'s doc comment.
        // `queueId` is minted here (not by the registry) so it can be
        // echoed straight back in the response below without a second
        // round-trip to read the descriptor back for it.
        const queueId = queue ? `q_${randomUUID().slice(0, 8)}` : undefined
        // `origin: "user"` labels a queued item as coming from the human/
        // operator surface (POST /sessions/:id/prompt — the CLI, the VS Code
        // panel, curl). It only affects the after-the-fact queue origin
        // badge; transcript provenance is untouched (`source` is not set).
        // `steer: true`: a human instruction to a mid-turn steering-capable
        // agent is injected into the running turn instead of waiting for it to
        // end (a plain non-steering target still queues).
        const enq = await registry.enqueuePrompt(id, prompt, {
          interrupt,
          queue,
          force,
          queueId,
          origin: "user",
          ...(forceResume ? { forceResume: true } : {}),
          ...(queue && !force ? { steer: true } : {}),
        })
        const promptQueue = queueId ? registry.get(id)?.promptQueue : undefined
        const queuePosition = promptQueue?.findIndex(p => p.id === queueId) ?? -1
        json(202, {
          ok: true,
          id,
          queued: true,
          pending: enq.pending ?? enq.queued,
          delivery: enq.delivery ?? (enq.queued ? "queued-mid-turn" : "delivered"),
          ...(enq.deliveredAt ? { deliveredAt: enq.deliveredAt } : {}),
          // Present only when this prompt actually landed in the FIFO
          // (busy + `queue: true`) rather than dispatching immediately —
          // an idle session's `queueId` never appears in `promptQueue`,
          // so `queuePosition` stays -1 and this is omitted.
          ...(queuePosition >= 0
            ? { queueId, queuePosition: queuePosition + 1 }
            : {}),
        })
      } else {
        // `interrupt` used to be parsed and then silently DROPPED on this
        // arm — it only took effect under ?wait=false. A caller asking to
        // redirect a mid-turn session got the busy 409 it explicitly asked
        // not to get. Both arms now honour it identically. `queue`/`force`
        // are NOT supported here — a blocking caller can't be told "your
        // prompt is waiting" without a second read; use ?wait=false.
        await registry.sendPrompt(id, prompt, { interrupt, ...(forceResume ? { forceResume: true } : {}) })
        json(200, { ok: true, id })
      }
    } catch (err) {
      if (err instanceof SessionRetiredError) {
        json(409, retiredErrorWire(err))
        return true
      }
      if (err instanceof SessionNotAliveError) {
        json(409, { error: "session_not_alive", status: err.status })
        return true
      }
      const msg = err instanceof Error ? err.message : String(err)
      // Differentiate "not found" / "wrong kind" / "busy" — they
      // surface as readable thrown messages from the registry.
      const status = msg.includes("no session")
        ? 404
        : msg.includes("not an agent")
          ? 400
          : msg.includes("mid-turn")
            ? 409
            : 500
      json(status, { error: "send_prompt_failed", message: msg })
    }
    return true
  }

  // Cancel one not-yet-dispatched item in a session's prompt FIFO before
  // it fires — the composer's per-item "remove" action. Idempotent: an
  // id that's already gone (dispatched, already removed, or never
  // existed) still returns 200 with `removed: false` rather than 404 —
  // same no-op-is-not-an-error shape as `POST /sessions/:id/interrupt`.
  const queueItemMatch = path.match(/^\/sessions\/([^/]+)\/queue\/([^/]+)$/)
  if (queueItemMatch && req.method === "DELETE") {
    const id = queueItemMatch[1]
    const queueId = queueItemMatch[2]
    if (!id || !queueId) return false
    const { removed } = registry.removeQueuedPrompt(id, queueId)
    json(200, { ok: true, id, queueId, removed })
    return true
  }
  // Promote an already-queued item to the FRONT without touching the
  // in-flight turn — the reorder-only force (`session_queue_promote`). The
  // after-the-fact counterpart of the enqueue-time `force` opt.
  const queuePromoteMatch = path.match(/^\/sessions\/([^/]+)\/queue\/([^/]+)\/promote$/)
  if (queuePromoteMatch && req.method === "POST") {
    const id = queuePromoteMatch[1]
    const queueId = queuePromoteMatch[2]
    if (!id || !queueId) return false
    const result = registry.promoteQueuedPrompt(id, queueId)
    if (!result.promoted) {
      json(404, { error: "queued_item_not_found", id, queueId })
      return true
    }
    json(200, { ok: true, id, queueId, position: result.position })
    return true
  }
  // Deliver-now: interrupt whatever's mid-flight and dispatch THIS item as
  // the new turn (`session_queue_deliver`). The "I need this NOW" op.
  const queueDeliverMatch = path.match(/^\/sessions\/([^/]+)\/queue\/([^/]+)\/deliver$/)
  if (queueDeliverMatch && req.method === "POST") {
    const id = queueDeliverMatch[1]
    const queueId = queueDeliverMatch[2]
    if (!id || !queueId) return false
    try {
      const result = await registry.deliverQueuedPrompt(id, queueId)
      if (!result.delivered) {
        json(404, { error: "queued_item_not_found", id, queueId })
        return true
      }
      json(200, { ok: true, id, queueId, interrupted: result.interrupted })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("no session") ? 404 : 409, { error: "deliver_queued_failed", message: msg })
    }
    return true
  }
  // ── Typed session messages (AIP-46 §Session messages) ─────────────
  // POST /sessions/:id/messages: send a message TO :id. The sender is
  // resolved exactly as on `/mcp`: the `?callerSessionId=<id>` query, else
  // the trusted `x-agentproto-caller-session-id` header. A caller that
  // names a session is held to the same ACL as the `message_send` tool
  // (`decide()` in permissions.ts, honouring `allowSiblings` and
  // `agentInterrupt`). A caller with NO session identity (the CLI, a local
  // HTTP client, Claude Desktop / Cowork) is the operator (relation
  // `human`) and may message, and interrupt, any session. The body can
  // never set the sender.
  const messagesMatch = path.match(/^\/sessions\/([^/]+)\/messages$/)
  if (messagesMatch && req.method === "POST") {
    const id = decodePathId(messagesMatch[1] ?? "")
    if (!id) return true
    const recipient = registry.get(id)
    if (!recipient) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    if (b.from !== undefined) {
      json(400, { error: "from_not_settable", message: "the daemon attests the sender" })
      return true
    }
    if (typeof b.text !== "string" || b.text.length === 0) {
      json(400, { error: "text_required" })
      return true
    }
    if (b.kind !== undefined && !MESSAGE_KINDS.includes(b.kind as MessageKind)) {
      json(400, { error: "invalid_kind", allowed: MESSAGE_KINDS })
      return true
    }
    if (b.urgency !== undefined && !MESSAGE_URGENCIES.includes(b.urgency as MessageUrgency)) {
      json(400, { error: "invalid_urgency", allowed: MESSAGE_URGENCIES })
      return true
    }
    const reqUrl = req.url ?? ""
    const callerId = resolveCallerSessionIdFor
      ? resolveCallerSessionIdFor(req)
      : (new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "").get(
          "callerSessionId",
        ) ?? undefined)
    const sender = callerId ? registry.get(callerId) : undefined
    if (callerId && !sender) {
      json(404, { error: "no_such_caller", callerSessionId: callerId })
      return true
    }
    // Same ACL decision as the `message_send` tool (siblings,
    // same-workspace, peer groups) - read fresh from config per request.
    const messaging = await messagingDefaultsFor()
    // The same shared context as `message_send` / `message_reply`, including
    // any explicit `defaults.messaging.grants`; `operatorLabelOf` is what
    // makes a sender's `session-label://<label>` principal resolvable.
    const basePolicy = buildMessagingPermissionContext({
      defaults: messaging,
      registry,
      workspaceOfCwd: createWorkspaceOfCwd(),
    })
    // A reply to a message the sender received is admitted whatever the
    // relation (permissions.ts REPLY_RULE) — to the original's attested
    // sender, or to the reply address that message declared.
    const policy: PermissionContext =
      sender && typeof b.replyTo === "string" && b.replyTo.startsWith("msg_")
        ? {
            ...basePolicy,
            reply: {
              messageId: b.replyTo,
              originalSenderOf: (sid, mid) => registry.findReceivedMessage(sid, mid)?.from.sessionId,
              replyAddressOf: (sid, mid) => {
                const original = registry.findReceivedMessage(sid, mid)
                return original ? (original.replyAddress ?? original.from.declaredSender) : undefined
              },
            },
          }
        : basePolicy
    const principal: Principal = sender
      ? { kind: "session", session: sender }
      : { kind: "operator", via: "anonymous-local" }
    const resource = { kind: "session", session: recipient } as const
    const decision = decide(principal, "session.message", resource, policy)
    const relation = decision.relation
    // The message answers one the sender received — from this recipient, or
    // at the reply address that message declared: its original sender decides
    // whether the reply is labelled (the replier's own identity does not —
    // parity with the `message_send` tool).
    const answersReceived =
      sender !== undefined &&
      typeof b.replyTo === "string" &&
      (policy.reply?.originalSenderOf(sender.id, policy.reply.messageId) === recipient.id ||
        policy.reply?.replyAddressOf?.(sender.id, policy.reply.messageId) === recipient.id)
    const originalFrom =
      answersReceived && sender && typeof b.replyTo === "string"
        ? registry.findReceivedMessage(sender.id, b.replyTo)?.from
        : undefined
    const originalUnverified = originalFrom?.unverified === true || originalFrom?.anonymous === true
    const replyToUnverified = decision.rule === REPLY_RULE && originalUnverified
    // Admitted only because the sender is an unverified (claimed) identity, or
    // because the reply answers an unverified original: prefix the text;
    // `decide("session.message.interrupt")` already caps it.
    const unverifiedLabel =
      sender !== undefined && decision.allow && (decision.rule === ANONYMOUS_SEND_RULE || replyToUnverified)
    if (decision.allow && decision.relation === "granted" && decision.peerVerified === false) {
      warnPeerUnverified({
        senderId: sender?.id,
        recipientId: recipient.id,
        slug: sender?.workspaceSlug,
        rule: decision.rule,
      })
    }
    if (!decision.allow || !relation) {
      json(403, { error: "forbidden_recipient", id, callerSessionId: callerId, rule: decision.rule, reason: decision.reason })
      return true
    }
    const interruptDecision = decide(principal, "session.message.interrupt", resource, policy)
    // A reply admitted only by `messaging.reply` (to the attested sender or
    // to the declared reply address) is capped at steer: an interrupt is
    // never requested, whatever the caller asked.
    const urgency: MessageUrgency | undefined =
      (decision.rule === REPLY_RULE || (sender !== undefined && isDesktopConversationRow(recipient))) &&
      b.urgency === "interrupt"
        ? "steer"
        : (b.urgency as MessageUrgency | undefined)
    let msg
    try {
      msg = createSessionMessage({
        to: id,
        from: messageFrom(sender, relation),
        text: unverifiedLabel
          ? (replyToUnverified
              ? replyToUnverifiedSenderPrefix(originalFrom?.label ?? originalFrom?.sessionId) + b.text
              : unverifiedSenderPrefix(sender?.label ?? sender?.id) + b.text)
          : b.text,
        ...(b.kind !== undefined ? { kind: b.kind as MessageKind } : {}),
        ...(urgency !== undefined ? { urgency } : {}),
        ...(typeof b.replyTo === "string" ? { replyTo: b.replyTo } : {}),
        ...(typeof b.correlationId === "string" ? { correlationId: b.correlationId } : {}),
        ...(b.data && typeof b.data === "object" ? { data: b.data as Record<string, unknown> } : {}),
      })
    } catch (err) {
      json(400, { error: "invalid_message", message: err instanceof Error ? err.message : String(err) })
      return true
    }
    const provenance = sender ? `${relation}:${sender.id}` : "user"
    const ledgerPath = ledgerPathOverride ?? join(agentprotoHome(), DELIVERY_LEDGER_FILE)
    const writeLedger = (outcome: LedgerOutcome, routed?: { applied: boolean; routedTo?: string }): void => {
      const line: LedgerLine = {
        ts: new Date().toISOString(),
        producer: "message",
        subscriptionId: "message:http",
        target: { kind: "session", id },
        eventId: msg.id,
        type: `message.${msg.kind ?? "message"}`,
        subject: sender?.id ?? "user",
        level: urgencyLevel(msg.urgency),
        cap: 3,
        rule: "sender-urgency",
        applied: routed?.applied === true,
        grant: shadowDeliveryGrant({
          producer: {},
          subject: sender?.id ?? "user",
          target: id,
        }),
        outcome,
        ...(routed?.routedTo !== undefined ? { routedTo: routed.routedTo } : {}),
        messageId: msg.id,
      }
      appendLedgerLine(ledgerPath, line)
    }
    try {
      const routed = await sendMessageWithDeadRecipientRoute(
        registry,
        msg,
        {
          source: sender ? provenance : "user",
          origin: provenance,
          decision,
          // A human operator keeps `interrupt`; session senders follow
          // `defaults.messaging.agentInterrupt` (AIP-46: hosts SHOULD NOT grant
          // it to session senders by default — they get `steer` instead). A
          // reply — to the attested sender or to the declared reply address —
          // never carries it either.
          ...(interruptDecision.allow && !answersReceived ? { allowInterrupt: true } : {}),
        },
        messaging.deliveryApply,
        parent => decide(principal, "session.message", { kind: "session", session: parent } as const, policy),
      )
      const r = routed.result
      writeLedger(routed.routedTo !== undefined ? "retargeted" : messageOutcome(r), routed)
      json(200, {
        ok: true,
        id: routed.routedTo ?? id,
        relation,
        ...r,
        ...(routed.routedTo ? { routedFrom: id } : {}),
        ...(unverifiedLabel
          ? replyToUnverified
            ? { replyToUnverified: true }
            : { unverified: true }
          : {}),
        ...(sender !== undefined && isDesktopConversationRow(recipient) ? { recipientUnverified: true } : {}),
      })
    } catch (err) {
      writeLedger("dropped")
      if (err instanceof SessionRetiredError) {
        json(409, retiredErrorWire(err))
        return true
      }
      if (err instanceof SessionNotAliveError) {
        json(409, { error: "session_not_alive", status: err.status })
        return true
      }
      json(500, { error: "send_message_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }
  // POST /sessions/:id/touch — register or refresh an `external` row before
  // it reads its inbox. Body `{ host, name?, hostSessionId?, entrypoint?, cwd?, permissionMode? }`. Only
  // honoured on a trusted request (loopback or daemon bearer, as `/mcp`).
  const touchMatch = path.match(/^\/sessions\/([^/]+)\/touch$/)
  if (touchMatch && req.method === "POST") {
    const id = decodePathId(touchMatch[1] ?? "")
    if (!id) return true
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
      json(400, { error: "invalid_session_id", id })
      return true
    }
    if (!externalClaimTrustedFor?.(req)) {
      json(403, { error: "forbidden_external_claim" })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    const host = typeof b.host === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(b.host) ? b.host : undefined
    if (!host) {
      json(400, { error: "host_required", message: "host must match [A-Za-z0-9._-]{1,64}" })
      return true
    }
    const desc = registry.touchExternal({
      id,
      host,
      ...(typeof b.name === "string" ? { name: b.name } : {}),
      ...(typeof b.cwd === "string" ? { cwd: b.cwd } : {}),
      ...(typeof b.hostSessionId === "string" ? { hostSessionId: b.hostSessionId } : {}),
      ...(typeof b.entrypoint === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(b.entrypoint)
        ? { entrypoint: b.entrypoint }
        : {}),
      ...(typeof b.permissionMode === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(b.permissionMode)
        ? { permissionMode: b.permissionMode }
        : {}),
    })
    if (!desc) {
      json(409, { error: "not_external", id })
      return true
    }
    json(200, { ok: true, session: desc })
    return true
  }
  // GET /sessions/:id/inbox — un-consumed messages, oldest first.
  const inboxMatch = path.match(/^\/sessions\/([^/]+)\/inbox$/)
  if (inboxMatch && req.method === "GET") {
    const id = decodePathId(inboxMatch[1] ?? "")
    if (!id) return true
    const inbox = registry.listInbox(id)
    if (inbox === null) {
      json(404, { error: "no_such_session", id })
      return true
    }
    // An inbox poll is a sign of life for an `external` session (no-op for any other kind).
    registry.touchExternal({ id })
    json(200, { ok: true, id, inbox })
    return true
  }
  // POST /sessions/:id/inbox/ack — body `{ ids: string[] | "all" }`.
  const inboxAckMatch = path.match(/^\/sessions\/([^/]+)\/inbox\/ack$/)
  if (inboxAckMatch && req.method === "POST") {
    const id = decodePathId(inboxAckMatch[1] ?? "")
    if (!id) return true
    if (!registry.get(id)) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as { ids?: unknown }
    const ids =
      b.ids === "all"
        ? ("all" as const)
        : Array.isArray(b.ids) && b.ids.every(x => typeof x === "string")
          ? (b.ids as string[])
          : undefined
    if (!ids) {
      json(400, { error: "ids_required", message: 'ids must be a string[] or "all"' })
      return true
    }
    json(200, { ok: true, id, ...registry.ackInbox(id, ids) })
    return true
  }

  // POST /sessions/:id/checkpoint — build + persist a context-continuity
  // checkpoint (the REST twin of `session_checkpoint`). Body `{ notes?,
  // reason?, occurrenceId?, trigger? }`. `reason` names what the checkpoint
  // precedes in its notice line; `reason: "native-pre-compact"` (the
  // projected PreCompact hook, `agentproto hook pre-compact`) never asks the
  // source session for a handoff turn: it is busy inside its own compaction.
  // A repeated `occurrenceId` for the same session answers the first
  // checkpoint (`deduped: true`) without building another.
  const checkpointMatch = path.match(/^\/sessions\/([^/]+)\/checkpoint$/)
  if (checkpointMatch && req.method === "POST") {
    const id = checkpointMatch[1]
    if (!id) return false
    const desc = registry.findByIdOrName(id)
    if (!desc) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    if (b.notes !== undefined && typeof b.notes !== "string") {
      json(400, { error: "invalid_notes", message: "notes must be a string" })
      return true
    }
    if (b.reason !== undefined && (typeof b.reason !== "string" || !CHECKPOINT_REASON_RE.test(b.reason))) {
      json(400, {
        error: "invalid_reason",
        message: `reason must be 1 to ${CHECKPOINT_REASON_MAX} chars: letters, digits, spaces and . _ : - (starting with a letter or digit)`,
      })
      return true
    }
    if (b.occurrenceId !== undefined && (typeof b.occurrenceId !== "string" || !CHECKPOINT_OCCURRENCE_RE.test(b.occurrenceId))) {
      json(400, {
        error: "invalid_occurrence_id",
        message: "occurrenceId must be 1 to 128 chars with no whitespace, control character or \"/\"",
      })
      return true
    }
    if (b.trigger !== undefined && b.trigger !== "auto" && b.trigger !== "manual") {
      json(400, { error: "invalid_trigger", message: 'trigger must be "auto" or "manual"' })
      return true
    }
    const gate = checkpointableSession(desc)
    if (gate) {
      json(gate.status, { error: gate.error, message: gate.message, id: desc.id })
      return true
    }
    const reason = b.reason as string | undefined
    const occurrenceKey =
      typeof b.occurrenceId === "string"
        ? buildOccurrenceKey({
            sessionId: desc.id,
            event: "compact-start",
            occurrenceId: b.occurrenceId,
            bindingId: "builtin:pre-compact-checkpoint",
          })
        : undefined
    const prior = occurrenceKey ? checkpointOccurrences.get(occurrenceKey) : undefined
    if (prior) {
      json(200, { ...prior, deduped: true })
      return true
    }
    // A request for the same occurrence that is already building: wait for it
    // and answer its checkpoint instead of building a second one.
    const pending = occurrenceKey ? checkpointInflight.get(occurrenceKey) : undefined
    if (pending) {
      try {
        json(200, { ...(await pending), deduped: true })
      } catch (err) {
        json(500, { error: "checkpoint_failed", message: err instanceof Error ? err.message : String(err) })
      }
      return true
    }
    const buildResponse = async (): Promise<Record<string, unknown>> => {
      const { source, policy } = withContextPolicy(desc)
      const pct = computeContextPct(desc.contextSize, desc.contextUsed) ?? policy.continueFreshAtPct
      const checkpoint = await buildContextCheckpoint(source, {
        contextPct: pct,
        ...(b.notes ? { notes: b.notes as string } : {}),
        ...(reason === NATIVE_PRE_COMPACT_REASON ? { askSource: false } : {}),
      })
      await persistCheckpoint(checkpoint)
      registry.noteCheckpointWritten(
        desc.id,
        reason
          ? {
              checkpointId: checkpoint.checkpointId,
              checkpointPath: checkpoint.checkpointPath,
              // The trigger ("auto" | "manual") rides in the notice line so
              // the transcript says which kind of compaction it preceded.
              before: typeof b.trigger === "string" ? `${reason} (${b.trigger})` : reason,
            }
          : undefined,
      )
      return {
        ok: true,
        checkpointId: checkpoint.checkpointId,
        path: checkpoint.checkpointPath,
        checkpoint,
      }
    }
    try {
      const run = buildResponse()
      if (occurrenceKey) checkpointInflight.set(occurrenceKey, run)
      let response: Record<string, unknown>
      try {
        response = await run
      } finally {
        if (occurrenceKey) checkpointInflight.delete(occurrenceKey)
      }
      // Nothing awaits between the delete above and this store, so a request
      // arriving now finds one of the two maps populated.
      if (occurrenceKey) rememberCheckpointOccurrence(occurrenceKey, response)
      json(200, response)
    } catch (err) {      json(500, { error: "checkpoint_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }
  // POST /sessions/:id/handoff — checkpoint :id and spawn a NEW session on
  // another harness/model/access profile that resumes from it (the REST twin
  // of `session_continue_fresh`). Body `{ to, model?, access?, notes?,
  // dryRun? }`. `dryRun: true` builds the checkpoint and the resume prompt
  // only: nothing is persisted, nothing is spawned, :id is left untouched.
  const handoffMatch = path.match(/^\/sessions\/([^/]+)\/handoff$/)
  if (handoffMatch && req.method === "POST") {
    const id = handoffMatch[1]
    if (!id) return false
    const prev = registry.findByIdOrName(id)
    if (!prev) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    if (typeof b.to !== "string" || b.to.length === 0) {
      json(400, { error: "to_required", message: "`to` (the target harness slug) is required" })
      return true
    }
    if (b.model !== undefined && (typeof b.model !== "string" || b.model.length === 0)) {
      json(400, { error: "invalid_model", message: "model must be a non-empty string" })
      return true
    }
    if (b.notes !== undefined && typeof b.notes !== "string") {
      json(400, { error: "invalid_notes", message: "notes must be a string" })
      return true
    }
    if (b.dryRun !== undefined && typeof b.dryRun !== "boolean") {
      json(400, { error: "invalid_dry_run", message: "dryRun must be a boolean" })
      return true
    }
    const access = b.access as Record<string, unknown> | undefined
    if (
      b.access !== undefined &&
      (!access || typeof access !== "object" || typeof access.profileRef !== "string" || access.profileRef.length === 0)
    ) {
      json(400, { error: "invalid_access", message: "access must be { profileRef: string }" })
      return true
    }
    const gate = checkpointableSession(prev)
    if (gate) {
      json(gate.status, { error: gate.error, message: gate.message, id: prev.id })
      return true
    }
    const to = b.to
    const notes = b.notes as string | undefined
    if (b.dryRun === true) {
      // Dry runs must fail EARLY with the SAME refusal the real handoff would
      // give (issue 2026-11-21): validate the target harness resolves and the
      // access the successor would spawn with — explicit `access.profileRef`
      // or the source's carried wallet — against the profile ↔ adapter ↔
      // route ↔ model eligibility ladder BEFORE building the checkpoint
      // preview. Read-only, like the rest of the branch.
      if (resolveAgentAdapter) {
        const refusal = await validateHandoffSpawnEligibility(
          {
            resolveAgentAdapter,
            ...(listAgentAdapters ? { listAgentAdapters } : {}),
          },
          prev,
          {
            harness: to,
            ...(typeof b.model === "string" ? { model: b.model } : {}),
            ...(access ? { access: { profileRef: access.profileRef as string } } : {}),
          },
        )
        if (refusal) {
          json(spawnFailureStatus(refusal.code), {
            error: refusal.code,
            message: refusal.message,
            ...(refusal.details ? refusal.details : {}),
          })
          return true
        }
      }
      try {
        const { source, policy } = withContextPolicy(prev)
        const pct = computeContextPct(prev.contextSize, prev.contextUsed) ?? policy.continueFreshAtPct
        // Read-only: never prompt the source session from a dry run.
        const checkpoint = await buildContextCheckpoint(source, {
          contextPct: pct,
          askSource: false,
          ...(notes ? { notes } : {}),
        })
        json(200, {
          ok: true,
          dryRun: true,
          approximate: true,
          approximateNote: HANDOFF_DRY_RUN_NOTE,
          continuedFrom: prev.id,
          to,
          ...(typeof b.model === "string" ? { model: b.model } : {}),
          checkpoint,
          prompt: renderCheckpointPrompt(checkpoint),
        })
      } catch (err) {
        json(500, { error: "handoff_failed", message: err instanceof Error ? err.message : String(err) })
      }
      return true
    }
    if (!resolveAgentAdapter) {
      json(501, {
        error: "handoff_not_enabled",
        message: "POST /sessions/:id/handoff needs the host to inject `resolveAgentAdapter`.",
      })
      return true
    }
    try {
      const result = await continueAgentSessionFresh(
        {
          registry,
          resolveAgentAdapter,
          buildOrchestratorMcp,
          daemonMcpUrl,
          ...(provisionWorktree ? { provisionWorktree } : {}),
          ...(listCatalogModels ? { listCatalogModels } : {}),
          ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
          ...(webhookNotifier ? { webhookNotifier } : {}),
          ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
          ...(listAgentAdapters ? { listAgentAdapters } : {}),
        },
        withContextPolicy(prev).source,
        {
          harness: to,
          ...(typeof b.model === "string" ? { model: b.model } : {}),
          ...(access ? { access: { profileRef: access.profileRef as string } } : {}),
          ...(notes ? { notes } : {}),
        },
      )
      json(201, {
        ok: true,
        continuedFrom: result.continuedFrom,
        continuedTo: result.descriptor.id,
        checkpointId: result.checkpoint.checkpointId,
        path: result.checkpoint.checkpointPath,
        handoff: result.descriptor.handoff,
        session: sessionDescriptorForHttp(result.descriptor),
      })
    } catch (err) {
      if (err instanceof ContinueFreshSpawnError) {
        json(spawnFailureStatus(err.code), { error: err.code, message: err.message, ...err.details })
        return true
      }
      json(500, { error: "handoff_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /sessions/:id/migrate — resume a sandbox session on a NEW box from
  // its checkpoint (the REST twin of `session_migrate`). Body `{ sandbox?,
  // model?, profile?, notes? }`; the old session is left untouched on any
  // failure.
  const migrateMatch = path.match(/^\/sessions\/([^/]+)\/migrate$/)
  if (migrateMatch && req.method === "POST") {
    const id = decodeURIComponent(migrateMatch[1] ?? "")
    if (!id) return false
    const prev = registry.findByIdOrName(id)
    if (!prev) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>
    for (const field of ["sandbox", "model", "profile", "notes"] as const) {
      const v = b[field]
      if (v !== undefined && (typeof v !== "string" || v.length === 0)) {
        json(400, { error: `invalid_${field}`, message: `${field} must be a non-empty string` })
        return true
      }
    }
    if (!resolveAgentAdapter) {
      json(501, {
        error: "migrate_not_enabled",
        message: "POST /sessions/:id/migrate needs the host to inject `resolveAgentAdapter`.",
      })
      return true
    }
    try {
      const result = await migrateSandboxSession(
        {
          registry,
          resolveAgentAdapter,
          buildOrchestratorMcp,
          daemonMcpUrl,
          ...(provisionWorktree ? { provisionWorktree } : {}),
          ...(listCatalogModels ? { listCatalogModels } : {}),
          ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
          ...(webhookNotifier ? { webhookNotifier } : {}),
          ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
          ...(listAgentAdapters ? { listAgentAdapters } : {}),
        },
        prev,
        {
          ...(typeof b.sandbox === "string" ? { sandbox: b.sandbox } : {}),
          ...(typeof b.model === "string" ? { model: b.model } : {}),
          ...(typeof b.profile === "string" ? { access: { profileRef: b.profile } } : {}),
          ...(typeof b.notes === "string" ? { notes: b.notes } : {}),
        },
      )
      json(201, {
        ok: true,
        ...summarizeMigration(result),
        session: sessionDescriptorForHttp(result.descriptor),
      })
    } catch (err) {
      if (err instanceof SessionMigrateError) {
        json(err.code === "not_sandbox_session" || err.code === "unsupported_sandbox" || err.code === "no_work_branch" ? 400 : 409, {
          error: err.code,
          message: err.message,
          id: prev.id,
        })
        return true
      }
      if (err instanceof ContinueFreshSpawnError) {
        json(spawnFailureStatus(err.code), { error: err.code, message: err.message, ...err.details })
        return true
      }
      json(500, { error: "migrate_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // GET /sessions/:id/usage[?includeSubtree=true] — the REST twin of the
  // `session_usage` MCP tool (same projection, same subtree rollup). Full
  // daemon view: REST has no callerScope, same as /usage/rollup.
  const usageMatch = path.match(/^\/sessions\/([^/]+)\/usage$/)
  if (usageMatch && req.method === "GET") {
    const id = decodeURIComponent(usageMatch[1] ?? "")
    if (!id) return false
    const desc = registry.findByIdOrName(id)
    if (!desc) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const includeSubtree = ["1", "true"].includes(
      new URLSearchParams(queryString).get("includeSubtree") ?? "",
    )
    json(
      200,
      includeSubtree
        ? {
            sessionId: desc.id,
            ...rollupSessionSubtree(desc, registry.list({ includeArchived: true })),
          }
        : { sessionId: desc.id, ...projectSessionUsage(desc) },
    )
    return true
  }

  // GET /sessions/:id/output?lastN=&clean= — the REST twin of the MCP
  // `agent_output` tool (SANDBOX-VISIBILITY-JOIN): a best-effort tail of the
  // ring buffer, so a plain HTTP forward (e.g. `HostRegistry.forwardHttp`,
  // no MCP session negotiation) can reach it. Mirrors `agent_output`'s
  // clean-mode + activity-fallback logic exactly.
  const outputMatch = path.match(/^\/sessions\/([^/]+)\/output$/)
  if (outputMatch && req.method === "GET") {
    const id = decodeURIComponent(outputMatch[1] ?? "")
    if (!id) return false
    // BOOTSTRAP P7b — make a device-mirrored session's HOST turns visible
    // before the ring-buffer tail is read (best-effort; absent ⇒ unchanged).
    if (deviceMirrorSync) {
      try {
        await deviceMirrorSync(id)
      } catch {
        // never fail a read over the sync hook
      }
    }
    const desc = registry.findByIdOrName(id)
    if (!desc) {
      json(404, { error: "no_such_session", id })
      return true
    }
    const reqUrl = req.url ?? ""
    const queryString = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : ""
    const query = new URLSearchParams(queryString)
    const lastNRaw = Number(query.get("lastN") ?? "80")
    const limit = Number.isInteger(lastNRaw) && lastNRaw >= 1 ? Math.min(lastNRaw, 500) : 80
    const clean = ["1", "true"].includes(query.get("clean") ?? "")
    // Live ring while the session has one; a terminal row's rings are cleared
    // at exit, so this recovers its final text instead of returning nothing.
    const tail = registry.readOutputTail(desc.id, limit)
    let output = clean ? cleanAgentLines(tail) : tail
    let activityFallback = false
    if (clean && output.length === 0 && tail.length > 0) {
      output = tail
        .map(stripAnsi)
        .map(l => l.trimEnd())
        .filter(l => l.trim().length > 0)
        .slice(-limit)
      activityFallback = output.length > 0
    }
    json(200, {
      sessionId: desc.id,
      status: desc.status,
      currentPhase: desc.currentPhase,
      lastOutputAt: desc.lastOutputAt,
      ...(activityFallback ? { activityFallback: true } : {}),
      lines: output,
    })
    return true
  }

  // Inspect the queue after the fact — GET /sessions/:id/queue returns the
  // ordered list (origin, preview, queuedAt, position). 0 = next to dispatch.
  const queueListMatch = path.match(/^\/sessions\/([^/]+)\/queue$/)
  if (queueListMatch && req.method === "GET") {
    const id = queueListMatch[1]
    if (!id) return false
    const queue = registry.listQueuedPrompts(id)
    if (queue === null) {
      json(404, { error: "no_such_session", id })
      return true
    }
    json(200, { ok: true, id, queue })
    return true
  }

  // Peek at a currently-running background task's output — the UI's "click
  // a live background-task row" affordance. Deliberately scoped to a
  // `taskId` already reported for THIS session (see
  // `SessionsRegistry.readBackgroundTaskTail`'s doc for why this can never
  // become an arbitrary-file-read route) rather than accepting a raw path.
  const bgTaskTailMatch = path.match(
    /^\/sessions\/([^/]+)\/background-tasks\/([^/]+)\/tail$/,
  )
  if (bgTaskTailMatch && req.method === "GET") {
    const id = decodeURIComponent(bgTaskTailMatch[1] ?? "")
    const taskId = decodeURIComponent(bgTaskTailMatch[2] ?? "")
    if (!id || !taskId) return false
    const result = registry.readBackgroundTaskTail(id, taskId)
    if (!result) {
      json(404, { error: "no_such_task", id, taskId })
      return true
    }
    json(200, { ok: true, id, taskId, ...result })
    return true
  }

  // Cancel the in-flight turn on a live agent session and leave the
  // session itself alive and idle — the bare "interrupt, no next prompt"
  // primitive `POST /sessions/:id/prompt`'s own `interrupt` option lacks,
  // since that option always redirects onto a NEW prompt. See
  // `SessionsRegistry.interruptSession`'s doc comment for the full
  // idempotency contract (idle/terminal/unknown-but-alive all no-op).
  const interruptMatch = path.match(/^\/sessions\/([^/]+)\/interrupt$/)
  if (interruptMatch && req.method === "POST") {
    const id = interruptMatch[1]
    if (!id) return false
    try {
      const { wasBusy } = await registry.interruptSession(id)
      json(200, { ok: true, id, wasBusy })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // "does not support interrupt" is a state/capability refusal (the
      // adapter's cancel() itself rejected) — not a server fault.
      const status = msg.includes("no session")
        ? 404
        : msg.includes("does not support interrupt")
          ? 409
          : 500
      json(status, { error: "interrupt_failed", message: msg })
    }
    return true
  }

  // Write raw input into a live PTY/terminal session — the terminal-view
  // sibling of `POST /sessions/:id/prompt` (which is agent-cli only and 400s
  // for kind=terminal, so the transcript composer can't reply on a terminal
  // through it). Mirrors the MCP `terminal_input` verb: the `text` is written
  // verbatim, then — unless `enter:false` — a LONE `\r` is written in a
  // SECOND, separate write so paste-detecting TUIs (Claude Code in bracketed-
  // paste mode) see the CR as the Enter key (submit) rather than a trailing
  // pasted newline. Body: { text: string, enter?: boolean (default true) }.
  const terminalInputMatch = path.match(/^\/sessions\/([^/]+)\/terminal\/input$/)
  if (terminalInputMatch && req.method === "POST") {
    const id = terminalInputMatch[1]
    if (!id) return false
    if (!ptyEnabled) {
      json(501, {
        error: "pty_not_configured",
        message:
          "POST /sessions/:id/terminal/input needs the host to inject `spawnPty` into createGateway " +
          "(node-pty optional dep — install in @agentproto/cli).",
      })
      return true
    }
    const desc = registry.get(id)
    if (!desc) {
      json(404, { error: "no_session", message: `no session "${id}"` })
      return true
    }
    const body = await readJsonBody(req)
    const text = (body as { text?: unknown } | null)?.text
    if (typeof text !== "string") {
      json(400, { error: "missing_text", message: "Body `text` must be a string." })
      return true
    }
    if (desc.kind !== "terminal" || desc.pty !== true) {
      json(400, {
        error: "not_a_pty",
        message: `session "${id}" is not a live PTY (kind=${desc.kind})`,
      })
      return true
    }
    const enter = (body as { enter?: unknown } | null)?.enter !== false
    let ok = true
    // Multi-line `text` gets the same \x1b[200~…\x1b[201~ bracketed-paste
    // wrap as the MCP `terminal_input` tool when the session's PTY has
    // last announced paste mode ON — see applyBracketedPasteWrap's doc in
    // sessions.ts. Shared helper so this route can't drift from the MCP
    // tool's wrap decision.
    if (text.length > 0) {
      const toWrite = applyBracketedPasteWrap(registry, id, text)
      ok = registry.writeTerminalInput(id, toWrite) && ok
    }
    if (enter) ok = registry.writeTerminalInput(id, "\r") && ok
    if (!ok) {
      json(400, {
        error: "not_a_pty",
        message: `session "${id}" has no live PTY to write to`,
      })
      return true
    }
    json(200, { ok: true })
    return true
  }

  // Switch the model on a LIVE agent-cli session without restarting it —
  // see `SessionsRegistry.setModel`'s doc comment for the full dispatch
  // (config/command/arg apply strategies) + event-emission contract. A
  // structured `{applied:false, reason}` (unsupported strategy, agent
  // rejected the id, no live driver support) is still a 200 — the request
  // was well-formed and got a definitive answer, it's just not "yes".
  const modelMatch = path.match(/^\/sessions\/([^/]+)\/model$/)
  if (modelMatch && req.method === "POST") {
    const id = modelMatch[1]
    if (!id) return false
    const body = await readJsonBody(req)
    const model =
      body && typeof body === "object" && typeof (body as Record<string, unknown>).model === "string"
        ? ((body as Record<string, unknown>).model as string)
        : undefined
    if (!model) {
      json(400, { error: "missing_model" })
      return true
    }
    try {
      const result = await registry.setModel(id, model)
      json(200, { ok: true, id, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("no session")
        ? 404
        : msg.includes("not an agent-cli session")
          ? 400
          : 500
      json(status, { error: "set_model_failed", message: msg })
    }
    return true
  }

  // Restart-with-override (SPEC §4.3, step 6) — the single HTTP path for all
  // four restart-only axes (incl. access/auth-profile). Body carries the same
  // optional axis overrides as the `session_restart` MCP verb; each present
  // axis overlays the prior session, an omitted one is carried forward. Always
  // forces the agent-cli resume path (auth re-resolution + fresh descriptor),
  // so it only applies to agent-cli sessions. An unknown/ineligible access
  // profile (SPEC Rx/Ry) is a real 400, never a silent wallet swap.
  const restartMatch = path.match(/^\/sessions\/([^/]+)\/restart$/)
  if (restartMatch && req.method === "POST") {
    const id = restartMatch[1]
    if (!id) return false
    if (!resolveAgentAdapter) {
      json(501, {
        error: "restart_not_enabled",
        message:
          "POST /sessions/:id/restart needs the host to inject `resolveAgentAdapter`.",
      })
      return true
    }
    const prev = registry.findByIdOrName(id)
    if (!prev) {
      json(404, { error: "no_session", message: `no session "${id}" found` })
      return true
    }
    if (!prev.adapterSlug) {
      const invalid = new RestartOverrideError(
        "restart-with-override only applies to agent-cli sessions " +
          "(a PTY/command session has no config axes to override).",
      )
      json(invalid.status, { ...sessionRestartErrorBody(invalid), sessionId: prev.id })
      return true
    }
    const body = (await readJsonBody(req)) as Record<string, unknown> | undefined
    const b = body && typeof body === "object" ? body : {}
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
    // Full replacement (not a merge) — the caller passes the complete new
    // MCP server list; see the apply-path comment in
    // session-restart-core.ts's buildRestartMcpServers. Validated with the
    // SAME zod schema the `session_restart` MCP verb uses
    // (`mcpServerMountsOverrideSchema`), so the two transports can't
    // disagree — and an `mcpServers` key that is PRESENT but malformed is a
    // real 400, never a silent drop: silently restarting with the stale
    // mounts is exactly the bug this axis exists to fix.
    let mcpServersOverride: RestartOverrides["mcpServers"]
    if (b.mcpServers !== undefined) {
      const parsed = mcpServerMountsOverrideSchema.safeParse(b.mcpServers)
      if (parsed.success) {
        mcpServersOverride = parsed.data
      } else {
        const invalid = new RestartOverrideError(
          "restart mcpServers override: " +
            parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "),
        )
        json(invalid.status, { ...sessionRestartErrorBody(invalid), sessionId: prev.id })
        return true
      }
    }
    // `contextSettings` is the AIP-46 name of the block, `contextContinuity`
    // its legacy alias: both land in the one per-key override the restart core
    // overlays on the prior policy (the new name wins key by key).
    let contextContinuityOverride: RestartOverrides["contextContinuity"]
    for (const field of ["contextContinuity", "contextSettings"] as const) {
      if (b[field] === undefined) continue
      const parsed = contextContinuityInputSchema.safeParse(b[field])
      if (!parsed.success) {
        const invalid = new RestartOverrideError(
          `restart ${field} override: ` +
            parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; "),
        )
        json(invalid.status, { ...sessionRestartErrorBody(invalid), sessionId: prev.id })
        return true
      }
      contextContinuityOverride = layerContextSettings(contextContinuityOverride, parsed.data)
    }
    const overrides: RestartOverrides = {
      ...(str(b.model) !== undefined ? { model: str(b.model)! } : {}),
      ...(str(b.effort) !== undefined ? { effort: str(b.effort) as RestartOverrides["effort"] } : {}),
      ...(b.access && typeof b.access === "object" &&
      str((b.access as Record<string, unknown>).profileRef) !== undefined
        ? { access: { profileRef: str((b.access as Record<string, unknown>).profileRef)! } }
        : {}),
      ...(b.route && typeof b.route === "object" &&
      str((b.route as Record<string, unknown>).gateway) !== undefined
        ? {
            route: {
              gateway: str((b.route as Record<string, unknown>).gateway)!,
              ...(str((b.route as Record<string, unknown>).baseUrl) !== undefined
                ? { baseUrl: str((b.route as Record<string, unknown>).baseUrl)! }
                : {}),
            },
          }
        : {}),
      ...(b.posture !== undefined ? { posture: b.posture as RestartOverrides["posture"] } : {}),
      ...(str(b.contextProfile) !== undefined ? { contextProfile: str(b.contextProfile)! } : {}),
      ...(contextContinuityOverride !== undefined ? { contextContinuity: contextContinuityOverride } : {}),
      ...(str(b.mode) !== undefined ? { mode: str(b.mode)! } : {}),
      ...(mcpServersOverride !== undefined ? { mcpServers: mcpServersOverride } : {}),
    }
    try {
      const restarted = await restartAgentSession(registry, resolveAgentAdapter, prev, {
        forceAgentResume: true,
        overrides,
        ...(listCatalogModels ? { listCatalogModels } : {}),
        ...(daemonMcpUrl ? { daemonMcpUrl } : {}),
      })
      // Cron re-arm: the restart retired `prev` and continued the same
      // conversation under `restarted.desc.id`. A `prompt-session` cron job
      // that named the OLD id would fail its next tick with "session not
      // found", so its target moves to the successor id (persisted with the
      // job file). Agent-label targets are resolved at fire time and need
      // no re-arm.
      const rearmedCrons = cronScheduler
        ? cronScheduler.rearmSessionTarget(prev.id, restarted.desc.id)
        : []
      json(200, {
        ...sessionDescriptorForHttp(restarted.desc),
        resumedFrom: restarted.resumedFrom,
        resumeVia: restarted.resumeVia,
        ...(restarted.resumeFallback ? { resumeFallback: true } : {}),
        ...(restarted.handoff ? { handoff: restarted.handoff } : {}),
        ...(rearmedCrons.length > 0 ? { rearmedCrons } : {}),
      })
    } catch (err) {
      // A coded failure goes out as `{error:{code,reason,action,message},
      // message}` (400 for a rejected override); anything uncoded keeps
      // today's `{error:"restart_failed", message}` at 500.
      json(sessionRestartErrorStatus(err), {
        ...sessionRestartErrorBody(err),
        sessionId: prev.id,
      })
    }
    return true
  }

  // Switch the reasoning/compute budget (effort) on a LIVE agent-cli session —
  // the effort-axis sibling of `POST /sessions/:id/model` (SPEC §4.2, step 5).
  // See `SessionsRegistry.setEffort`. Effort is model-dependent (SPEC §3.9); a
  // label the current model rejects is a well-formed `{applied:false, reason}`
  // (still 200 — the request got a definitive answer, just not "yes").
  const effortMatch = path.match(/^\/sessions\/([^/]+)\/effort$/)
  if (effortMatch && req.method === "POST") {
    const id = effortMatch[1]
    if (!id) return false
    const body = await readJsonBody(req)
    const effort =
      body && typeof body === "object" && typeof (body as Record<string, unknown>).effort === "string"
        ? ((body as Record<string, unknown>).effort as string)
        : undefined
    if (!effort) {
      json(400, { error: "missing_effort" })
      return true
    }
    try {
      const result = await registry.setEffort(id, effort)
      json(200, { ok: true, id, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("no session")
        ? 404
        : msg.includes("not an agent-cli session")
          ? 400
          : 500
      json(status, { error: "set_effort_failed", message: msg })
    }
    return true
  }

  // Switch the posture on a LIVE agent-cli session (SPEC §4.2/§3.4a, step 5).
  // A posture that maps to a native advertised harness mode switches live via
  // ACP `setSessionMode`; one with no native mode returns
  // `{applied:false, reason:"requires-restart"}` (still 200 — the caller routes
  // it through the restart-override, step 6). The wire `posture` string is a
  // canonical vocabulary value (`plan`/`bypass`/…) or a raw harness mode id;
  // `parsePostureInput` picks which.
  const postureMatch = path.match(/^\/sessions\/([^/]+)\/posture$/)
  if (postureMatch && req.method === "POST") {
    const id = postureMatch[1]
    if (!id) return false
    const body = await readJsonBody(req)
    const postureRaw =
      body && typeof body === "object" && typeof (body as Record<string, unknown>).posture === "string"
        ? ((body as Record<string, unknown>).posture as string)
        : undefined
    if (!postureRaw) {
      json(400, { error: "missing_posture" })
      return true
    }
    try {
      const result = await registry.setPosture(id, parsePostureInput(postureRaw))
      json(200, { ok: true, id, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("no session")
        ? 404
        : msg.includes("not an agent-cli session")
          ? 400
          : 500
      json(status, { error: "set_posture_failed", message: msg })
    }
    return true
  }

  // GET /sessions/:id/capabilities — the REST twin of the `session_capabilities`
  // MCP tool (same shared builder, same JSON body): harness slash commands,
  // modes/posture, model/effort, mounted MCP servers (redacted to name/
  // transport/ref), resolved skills, and permission-hold state. Full daemon
  // view: REST has no callerScope, same as `/sessions/:id/usage`.
  const capabilitiesMatch = path.match(/^\/sessions\/([^/]+)\/capabilities$/)
  if (capabilitiesMatch && req.method === "GET") {
    const id = decodeURIComponent(capabilitiesMatch[1] ?? "")
    if (!id) return false
    const desc = registry.findByIdOrName(id)
    if (!desc) {
      json(404, { error: "no_such_session", id })
      return true
    }
    // `get()` (not `findByIdOrName`'s own stamping) is what freshens
    // `availableModes` from the live agent session — see `stampLiveModes`.
    const fresh = registry.get(desc.id) ?? desc
    const pendingPermissions = registry.listPendingPermissions({ sessionId: fresh.id }).length
    json(200, buildSessionCapabilities(fresh, pendingPermissions, mcpObservations?.get(fresh.id)))
    return true
  }

  // Rename a session — set or clear its user-facing `title`/`label` (SPEC-3
  // FIX B write-path). The ONLY session mutation route that isn't a POST: it's
  // a partial update of the descriptor's display fields, so PATCH. Body:
  // `{ title?: string | null, label?: string | null }` — a string sets (the
  // registry trims + caps), `null` or `""` clears (reverts to derived/
  // fallback), an omitted key leaves that field untouched. Persist + the
  // `session:renamed` event are the registry's job. 404 on an unknown id.
  const renameMatch = path.match(/^\/sessions\/([^/]+)$/)
  if (renameMatch && req.method === "PATCH") {
    const rawIdOrName = renameMatch[1]
    if (!rawIdOrName) return false
    const resolved = registry.findByIdOrName(rawIdOrName)
    if (!resolved) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    // A present key with a string OR explicit null is honoured; any other
    // type (number, object) is ignored rather than 400 — a well-formed
    // rename should never fail because an unrelated stray field rode along.
    const field = (v: unknown): string | null | undefined =>
      typeof v === "string" ? v : v === null ? null : undefined
    const patch: { title?: string | null; label?: string | null } = {
      ...("title" in b ? { title: field(b.title) } : {}),
      ...("label" in b ? { label: field(b.label) } : {}),
    }
    try {
      const desc = registry.renameSession(resolved.id, patch)
      json(200, sessionDescriptorForHttp(desc))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("no session") ? 404 : 500, { error: "rename_failed", message: msg })
    }
    return true
  }

  // Bulk garbage-collect terminal-status sessions — the HTTP twin of the
  // `session_gc` MCP verb, powering `agentproto sessions gc`. Body:
  // `{ olderThanDays?: number, forget?: boolean, retention?: boolean,
  // dryRun?: boolean, reviewMaxAgeDays?: number, maxAgeDays?: number,
  // adapterCaches?: boolean }`.
  // `retention:true` runs the on-disk retention pass (deletes old terminal
  // session dirs, see session-retention.ts); `adapterCaches:true` reclaims
  // dead lineages' adapter-config cache content (adapter-config-retention.ts). Otherwise ARCHIVES by default
  // (reversible — hidden from the default list, still readable + importable);
  // `forget:true` DROPS each descriptor to reclaim sessions.json space (the
  // native conversation on disk survives). The registry never touches a live
  // (running/starting) session. Operator surface — no subtree scoping (unlike
  // the scoped MCP verb): the CLI operator GCs the whole registry. Collection
  // route, so it MUST precede the per-id `idMatch` below (which would else eat
  // `/sessions/gc` as an id).
  // Continue the sessions the last restart cut off mid-turn — the HTTP twin of
  // the `session_continue_interrupted` MCP verb, powering `agentproto sessions
  // continue-interrupted`. Body: `{ dryRun?: boolean (default true), ids?:
  // string[], prompt?: string }`; returns `ContinueInterruptedResult`.
  // Operator surface — no subtree scoping. Collection route: must precede the
  // per-id `idMatch` below.
  if (path === "/sessions/continue-interrupted" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const ids = Array.isArray(b.ids)
      ? b.ids
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .map(ref => registry.findByIdOrName(ref)?.id ?? ref)
      : undefined
    try {
      const res = await continueInterruptedSessions({
        registry,
        mode: "manual",
        dryRun: b.dryRun !== false,
        ...(ids ? { ids } : {}),
        ...(typeof b.prompt === "string" ? { prompt: b.prompt } : {}),
      })
      json(200, res)
    } catch (err) {
      json(500, {
        error: "continue_interrupted_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/sessions/gc" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const olderThanDays =
      typeof b.olderThanDays === "number" && b.olderThanDays > 0 ? b.olderThanDays : undefined
    const forget = b.forget === true
    try {
      if (b.adapterCaches === true) {
        // Adapter-config cache sweep (adapter-config-retention.ts): deletes
        // the cache content of dead lineages' config dirs. `dryRun` previews.
        const res = await registry.pruneAdapterConfigCaches({
          ...(b.dryRun === true ? { dryRun: true } : {}),
          ...(typeof b.maxAgeDays === "number" ? { maxAgeDays: b.maxAgeDays } : {}),
        })
        json(200, res)
        return true
      }
      if (b.retention === true) {
        // On-disk retention pass (session-retention.ts): DELETES terminal
        // session dirs past their age threshold. `dryRun` previews.
        const res = await registry.pruneSessionDirs({
          ...(b.dryRun === true ? { dryRun: true } : {}),
          ...(typeof b.reviewMaxAgeDays === "number" ? { reviewMaxAgeDays: b.reviewMaxAgeDays } : {}),
          ...(typeof b.maxAgeDays === "number" ? { maxAgeDays: b.maxAgeDays } : {}),
        })
        json(200, res)
        return true
      }
      const res = registry.gcSessions({
        ...(olderThanDays !== undefined ? { olderThanDays } : {}),
        ...(forget ? { forget: true } : {}),
      })
      json(200, res)
    } catch (err) {
      json(500, {
        error: "gc_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/sessions" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const argv = Array.isArray(b.argv)
      ? (b.argv as unknown[]).filter((v): v is string => typeof v === "string")
      : []
    if (argv.length === 0) {
      json(400, { error: "missing_argv" })
      return true
    }
    try {
      const rawCwd = typeof b.cwd === "string" ? b.cwd : process.cwd()
      const desc = registry.spawn({
        kind:
          b.kind === "terminal" || b.kind === "agent-cli" || b.kind === "command"
            ? b.kind
            : "command",
        // Same reverse-map as /sessions/terminal and spawnAgentSession: an
        // explicit slug wins, otherwise derive it from cwd rather than
        // dumping the session into "default".
        workspaceSlug:
          typeof b.workspaceSlug === "string"
            ? b.workspaceSlug
            : ((await resolveSlugFromCwd(rawCwd)) ?? "default"),
        cwd: rawCwd,
        argv,
        env:
          b.env && typeof b.env === "object"
            ? (b.env as Record<string, string>)
            : undefined,
        label: typeof b.label === "string" ? b.label : undefined,
      })
      json(201, sessionDescriptorForHttp(desc))
    } catch (err) {
      json(500, {
        error: "spawn_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // POST /sessions/pinned/order — manually reorder the pinned group (the
  // HTTP twin of the `session_reorder_pinned` MCP verb). MUST be matched
  // before the per-id regex below so "pinned" is not read as a session id.
  // Body: { ids: string[] } — the desired order; every id must exist and
  // be pinned. Unlisted pinned sessions keep their relative order and
  // follow. Pure sort/display state — never touches the live agent,
  // keepAlive, or the idle-reaper.
  if (path === "/sessions/pinned/order" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const ids = b.ids
    if (!Array.isArray(ids) || !ids.every(x => typeof x === "string")) {
      json(400, { error: "invalid_body", message: "`ids` must be an array of session id strings" })
      return true
    }
    try {
      registry.reorderPinned(ids)
      json(200, { ok: true, ids })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("no session") ? 404 : 400, { error: "reorder_pinned_failed", message: msg })
    }
    return true
  }

  // Per-id routes. The `:id` slot also accepts a session's `name`
  // when one was set at spawn time — `findByIdOrName` resolves both
  // and the rest of the handler operates on the canonical id.
  // `/events/stream` MUST be tried before the bare `/events` alternative:
  // both are valid suffixes and `/events` is a prefix of `/events/stream`,
  // so putting the longer one first matches it directly instead of relying
  // on regex backtracking (JS alternation does backtrack across `$`, so
  // either order technically works today, but ordering by specificity
  // keeps that from being a load-bearing accident).
  const idMatch = path.match(
    /^\/sessions\/([^/]+)(\/events\/stream|\/stream|\/reap|\/kill|\/retire|\/pin|\/prompt-policy|\/archive|\/preview|\/export|\/conversation|\/events|\/wait|\/chat|\/alive)?$/,
  )
  if (!idMatch) return false
  const [, rawIdOrName, suffix] = idMatch
  if (!rawIdOrName) return false
  const resolvedDesc = registry.findByIdOrName(rawIdOrName)
  const id = resolvedDesc?.id ?? rawIdOrName

  if (suffix === "/conversation" && req.method === "GET") {
    // Provider-native conversation behind this session, on ANY session kind
    // (agent-cli or PTY) — see conversation-read.ts. `conversation: null`
    // with a `reason` (no conversation, or ambiguous with `candidates`) is a
    // normal outcome, not an error — only an unresolvable session id is a
    // 404. Read-only GET, no auth gate (same policy as /preview / /export).
    if (!resolvedDesc) {
      json(404, {
        error: "session_not_found",
        message: `session "${rawIdOrName}" not found`,
        sessionId: rawIdOrName,
      })
      return true
    }
    // BOOTSTRAP P7b — sync a device-mirrored session's host turns in
    // before reading (best-effort; absent ⇒ unchanged).
    if (deviceMirrorSync) {
      try {
        await deviceMirrorSync(id)
      } catch {
        // never fail a read over the sync hook
      }
    }
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const fmt = qs.get("format") === "json" ? "json" as const : "markdown" as const
    const result = await readConversation(registry, { idOrName: rawIdOrName, format: fmt })
    json(200, result)
    return true
  }

  if (suffix === "/export" && req.method === "GET") {
    // Transcript export — reads the adapter's native persistence layer
    // (claude-code JSONL / hermes SQLite) and returns a rendered
    // transcript. Query params: format (markdown|json), adapter, cwd.
    // Read-only GET, no auth gate (same policy as /preview).
    // BOOTSTRAP P7b — sync a device-mirrored session's host turns in
    // before reading (best-effort; absent ⇒ unchanged).
    if (deviceMirrorSync) {
      try {
        await deviceMirrorSync(id)
      } catch {
        // never fail a read over the sync hook
      }
    }
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const fmt = qs.get("format") === "json" ? "json" as const : "markdown" as const
    // `?harness=` is canonical, `?adapter=` its deprecated alias.
    const adapterOverride = qs.get("harness") || qs.get("adapter") || undefined
    const cwdOverride = qs.get("cwd") ?? undefined
    const sourceParam = qs.get("source")
    const source =
      sourceParam === "native" || sourceParam === "daemon" ? sourceParam : undefined
    const result = await exportAgentSession({
      sessionId: rawIdOrName,
      registry,
      format: fmt,
      ...(adapterOverride ? { adapter: adapterOverride } : {}),
      ...(cwdOverride ? { cwd: cwdOverride } : {}),
      ...(source ? { source } : {}),
    })
    if (result.content.startsWith("Error:")) {
      const isNotFound =
        result.content.includes("not found in registry") ||
        result.content.includes("not found") ||
        result.content.includes("not found")
      json(isNotFound ? 404 : 422, {
        error: "export_failed",
        message: result.content,
        sessionId: rawIdOrName,
        adapter: result.adapter,
      })
    } else {
      json(200, result)
    }
    return true
  }

  if (suffix === "/events" && req.method === "GET") {
    // Raw structured events.jsonl records — the same on-disk capture
    // /export's daemon-events strategy reads, exposed directly so a web
    // panel can render rich components instead of the collapsed
    // markdown/JSON transcript. Read-only GET, no auth gate (same
    // policy as /export / /preview).
    // BOOTSTRAP P7b — sync a device-mirrored session's host turns into
    // events.jsonl BEFORE reading (best-effort; absent ⇒ unchanged).
    if (deviceMirrorSync) {
      try {
        await deviceMirrorSync(id)
      } catch {
        // never fail a read over the sync hook
      }
    }
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sinceRaw = qs.get("since")
    if (sinceRaw !== null && !/^\d+$/.test(sinceRaw)) {
      json(400, {
        error: "invalid_since",
        message: "since must be a non-negative integer",
      })
      return true
    }
    const since = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : 0
    const limit = clampInt(qs.get("limit"), 500, 1, 2000)

    // events.jsonl is always keyed by the agentproto session id (same
    // resolution export's daemon-events strategy relies on) — `id` above
    // already resolved to that via findByIdOrName, falling back to the
    // raw path segment when the registry doesn't know it.
    // Seeks via the cached seq→offset index, skips lines at/below the
    // cursor without JSON.parse, and stops at the first record past `limit`
    // (events-jsonl-reader.ts) — a tail read no longer scans the file.
    const filePath = sessionEventsPath(id)
    let records: AsyncGenerator<Record<string, unknown>, void, undefined>
    try {
      records = await openEventRecords(filePath, since)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        json(404, { error: "no_transcript" })
        return true
      }
      throw err
    }

    const events: Record<string, unknown>[] = []
    let truncated = false
    for await (const rec of records) {
      if (events.length >= limit) {
        // One record beyond the page is all `complete` needs.
        truncated = true
        break
      }
      events.push(rec)
    }

    const nextSeq =
      events.length > 0 ? (events[events.length - 1]?.seq as number) : since
    await sendJsonNegotiated(req, res, 200, {
      sessionId: id,
      events,
      nextSeq,
      complete: !truncated,
    })
    return true
  }

  if (suffix === "/events/stream" && req.method === "GET") {
    // SSE live-push sibling of /events — same source file, same record
    // shape per `data:` frame, so a client's poll-route reducer works
    // unchanged against this stream. Read-only GET, no auth gate (same
    // policy as /events).
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sinceRaw = qs.get("since")
    if (sinceRaw !== null && !/^\d+$/.test(sinceRaw)) {
      json(400, {
        error: "invalid_since",
        message: "since must be a non-negative integer",
      })
      return true
    }
    const since = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : 0

    // Existence check up front, same ENOENT→404 contract as /events —
    // lets a caller distinguish "no transcript" from "connection refused"
    // before any SSE bytes go out. The replay seeks to `since` through the
    // cached seq→offset index instead of re-parsing the file per (re)connect.
    const filePath = sessionEventsPath(id)
    let replay: AsyncGenerator<Record<string, unknown>, void, undefined>
    try {
      replay = await openEventRecords(filePath, since)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        json(404, { error: "no_transcript" })
        return true
      }
      throw err
    }

    writeSseHead(res)
    // Node buffers `writeHead` until the first `res.write` — without this,
    // a session with nothing new to replay would leave the client's
    // connection attempt hanging (no bytes at all) until the first live
    // record or the 25s keep-alive ping, whichever comes first. Matches
    // the `: connected` convention `/events` (the bus route) already uses.
    res.write(`: connected\n\n`)
    const ping = setInterval(() => {
      try {
        res.write(`: keep-alive\n\n`)
      } catch {
        clearInterval(ping)
      }
    }, 25_000)

    const { unsubscribe, done } = deliverRecordsExactlyOnce({
      since,
      diskRecords: replay,
      subscribe: onRecord => registry.subscribeToRecords(id, onRecord),
      send: record => {
        try {
          res.write(`data: ${JSON.stringify(record)}\n\n`)
        } catch {
          // Client gone — cleanup happens on `close`.
        }
      },
    })
    // Registered immediately after subscribing (deliverRecordsExactlyOnce
    // subscribes synchronously before returning) so a client that
    // disconnects mid-replay — a large backlog, a slow pipe — still tears
    // down the subscription instead of leaking it for the rest of the
    // daemon's life.
    req.once("close", () => {
      unsubscribe()
      clearInterval(ping)
    })

    await done
    return true
  }

  if (suffix === "/chat" && req.method === "POST") {
    // POST /sessions/:id/chat — enqueue a follow-up prompt on an EXISTING
    // /sessions/:id session and fan the daemon's RAW transcript records
    // (events.jsonl) into the `ai` v6 UI message stream as `UIMessageChunk`s
    // (same SSE framing + `x-vercel-ai-ui-message-stream` header the ai SDK
    // emits). Body: { prompt, interrupt?, source? }.
    //
    // Two-phase so a rejected prompt (dead session, or busy without
    // `interrupt`) surfaces as a clean HTTP error instead of a half-open
    // stream: we snapshot the current disk edge, await `enqueuePrompt`'s
    // admission gate (which is the only phase that can reject), then open the
    // stream. Turn records land either via the live subscribe or the disk
    // replay (deduped exactly-once by `deliverRecordsExactlyOnce`) — the
    // `since` edge is the pre-prompt seq so the session's PRIOR turn history
    // is never replayed into the chat wire.
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const prompt = typeof b.prompt === "string" ? b.prompt.trim() : ""
    if (!prompt) {
      json(400, { error: "missing_prompt", message: "body.prompt (non-empty string) is required" })
      return true
    }
    const interrupt = b.interrupt === true
    const source =
      typeof b.source === "string" && b.source.length > 0 ? b.source : "http:chat"
    const since = await currentTranscriptSeq(id)
    try {
      await registry.enqueuePrompt(id, prompt, {
        interrupt,
        ...(source ? { source } : {}),
      })
    } catch (err) {
      if (err instanceof SessionRetiredError) {
        json(409, retiredErrorWire(err))
        return true
      }
      if (err instanceof SessionNotAliveError) {
        json(409, { error: "session_not_alive", message: `session "${id}" not alive` })
        return true
      }
      const message = err instanceof Error ? err.message : String(err)
      json(409, { error: "prompt_rejected", message })
      return true
    }
    const stream = startAiUiMessageStream({
      res,
      since,
      diskRecords: transcriptDiskRecords(id, since),
      subscribe: onRecord => registry.subscribeToRecords(id, onRecord),
      map: createTranscriptToUiMapper(id),
    })
    req.once("close", () => stream.disconnect())
    await stream.done
    return true
  }

  if (suffix === "/preview" && req.method === "GET") {
    // Read-only snapshot of the recent ring buffer — used by the
    // dashboard's detail pane so the user sees what the session was
    // doing without committing to an attach. Returns BOTH lines
    // (for agent-cli/command sessions) and recent-bytes (for PTY).
    // Caller picks whichever is populated.
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const lineCap = clampInt(qs.get("lines"), 10, 1, 200)
    const byteCap = clampInt(qs.get("bytes"), 16 * 1024, 256, 64 * 1024)
    // No registry method exists for "give me the recent buffer
    // snapshot" — readTerminalOutput is the closest. For non-PTY
    // sessions, attach with a no-op subscriber, read backfill,
    // detach. Cheap; the backfill is synchronous on attach.
    const lines: string[] = []
    if (resolvedDesc.pty !== true) {
      const unsub = registry.attach(id, line => {
        lines.push(line)
      })
      if (unsub) unsub()
    }
    const bufBytes = registry.readTerminalOutput(id, byteCap)
    json(200, {
      id: resolvedDesc.id,
      lines: lines.slice(-lineCap),
      bytes: bufBytes ? bufBytes.toString("base64") : null,
    })
    return true
  }

  if (suffix === "/wait" && req.method === "GET") {
    // Blocking long-poll — same machinery as the MCP `session_monitor`
    // tool (monitorSessionWait). Resolves when the session fires a
    // matching lifecycle event, or when timeoutMs elapses. Read-only GET,
    // no auth gate (same policy as /preview / /stream).
    if (!sessionEvents || !eventRing) {
      json(501, {
        error: "wait_not_configured",
        message:
          "GET /sessions/:id/wait needs the host to wire `sessionEvents` + `eventRing` " +
          "into the HTTP server (the daemon does this in createGateway).",
      })
      return true
    }
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    // 404 when the session is unknown AND no `since` cursor was passed —
    // a cursor implies "replay events I might have missed", so we still
    // honour it for a now-dead session. Without a cursor, waiting on a
    // missing session would block until timeout for nothing.
    if (!resolvedDesc && qs.get("since") === null) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const rawEvent = qs.get("event")
    const event: SessionWaitEvent =
      rawEvent === "turn-end" ||
      rawEvent === "awaiting-input" ||
      rawEvent === "exited" ||
      rawEvent === "any"
        ? (rawEvent as SessionWaitEvent)
        : "any"
    const rawSince = qs.get("since")
    const since =
      rawSince !== null && /^\d+$/.test(rawSince)
        ? Number.parseInt(rawSince, 10)
        : undefined
    // Cap at 55s to stay under typical HTTP client/proxy timeouts; the
    // CLI chains multiple calls when its total --timeout exceeds this.
    const timeoutMs = clampInt(qs.get("timeoutMs"), 25_000, 1_000, 55_000)
    const result = await monitorSessionWait({
      registry,
      sessionEvents,
      eventRing,
      sessionIds: [id],
      event,
      timeoutMs,
      ...(since !== undefined ? { since } : {}),
    })
    json(200, result)
    return true
  }

  if (suffix === "/stream" && req.method === "GET") {
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    writeSseHead(res)
    // Keep-alive ping every 25s — proxies / browsers eventually
    // close idle SSE connections; the comment line keeps the pipe
    // warm without confusing the EventSource parser (it ignores
    // anything starting with `:`).
    const ping = setInterval(() => {
      try {
        res.write(`: keep-alive\n\n`)
      } catch {
        clearInterval(ping)
      }
    }, 25_000)
    const unsub = registry.attach(id, (line, stream) => {
      try {
        res.write(
          `data: ${JSON.stringify({ line, stream })}\n\n`
        )
      } catch {
        // Client gone — cleanup happens on `close`.
      }
    })
    if (!unsub) {
      clearInterval(ping)
      res.end()
      return true
    }
    req.once("close", () => {
      unsub()
      clearInterval(ping)
    })
    return true
  }

  // Reap (HTTP-only) — the host guard's close path. Reuses
  // `registry.reapIdle`: an agent-cli row that is running, idle and not busy
  // is retired with `endedReason: "guard-reaped"`, its binding cleared so a
  // later explicit prompt resumes it in place, and NO `operator-stopped`
  // label (it is an automatic teardown, not an operator kill). Body:
  // `{ idleMs?: number }` (stamped on the `session:reaped` event).
  // 404 unknown session, 409 when the row is not currently reapable.
  if (suffix === "/reap" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    if (b.idleMs !== undefined && (typeof b.idleMs !== "number" || !Number.isFinite(b.idleMs) || b.idleMs < 0)) {
      json(400, { error: "invalid_body", message: "`idleMs` must be a non-negative number" })
      return true
    }
    if (!registry.get(id)) {
      json(404, { error: "session_not_found", message: `session "${rawIdOrName}" not found`, sessionId: rawIdOrName })
      return true
    }
    const ok = registry.reapIdle(id, typeof b.idleMs === "number" ? b.idleMs : 0, "guard-reaped")
    json(ok ? 200 : 409, { ok, sessionId: id })
    return true
  }

  if (suffix === "/kill" && req.method === "POST") {
    // Optional `{ reason: "completed" | "stopped" }` body — an operator's
    // intent for WHY it's stopping this session, not just that it is. Omitted
    // (or an unrecognized value) still tags the kill as `operator-stopped`:
    // this call only ever fires from a deliberate operator action (this
    // route, or the `agent_kill` MCP tool), so it must never be mistaken for
    // one of the daemon's own automatic teardowns (idle-reap, crash, cost
    // cap, …) — see `parseOperatorKillReason`'s doc. On an ALREADY-ENDED
    // session, `{ reason: "completed" }` is the UI's "mark as completed"
    // affordance — see `registry.kill`'s doc — and still returns 200; every
    // other reason on a dead row stays today's 404 no-op.
    const body = await readJsonBody(req)
    const rawBody = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    // Optional `outcome` — the declared Level-2 label (verdict + reason /
    // question / errorKind / nextStep / by). With no `reason`, a live row is
    // stopped as `operator-completed` for a `done` verdict and
    // `operator-stopped` otherwise; an ALREADY-ended row is only relabeled.
    const parsedOutcome = parseStopOutcome(rawBody.outcome)
    if (!parsedOutcome.ok) {
      json(400, { error: "invalid_body", message: parsedOutcome.error })
      return true
    }
    const stopOutcome = parsedOutcome.outcome
    const status = registry.get(id)?.status
    const ended = status === "exited" || status === "killed" || status === "error"
    const reason =
      stopOutcome && rawBody.reason === undefined
        ? ended
          ? undefined
          : stopOutcome.verdict === "done"
            ? "operator-completed"
            : "operator-stopped"
        : parseOperatorKillReason(body)
    const ok = registry.kill(id, undefined, reason, stopOutcome)
    json(ok ? 200 : 404, { ok, sessionId: id })
    return true
  }

  // Retire (HTTP-only) — deliberately end a session and, with `successor`,
  // hand its follows + session-targeted sentinels to the replacement IN PLACE
  // (same ids, same cursors: no event loss, no re-baseline). Works on alive
  // and already-ended rows; idempotent. Body: `{ successor?: id|name,
  // reason?: "completed"|"stopped" }`. Live children keep their
  // `parentSessionId` (their `message_parent` reports to a superseded parent
  // are refused with `reason: "superseded"` + `continuedTo`).
  if (suffix === "/retire" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    if (b.successor !== undefined && (typeof b.successor !== "string" || b.successor.length === 0)) {
      json(400, { error: "invalid_body", message: "`successor` must be a non-empty string" })
      return true
    }
    if (b.reason !== undefined && typeof b.reason !== "string") {
      json(400, { error: "invalid_body", message: "`reason` must be a string" })
      return true
    }
    const result = retireSession(registry, id, {
      ...(typeof b.successor === "string" ? { successor: b.successor } : {}),
      ...(typeof b.reason === "string" ? { reason: b.reason } : {}),
    })
    if (!result.ok) {
      json(result.status, { error: result.error, message: result.message })
      return true
    }
    json(200, result)
    return true
  }

  // Pin/unpin — the HTTP twin of the `session_set_pinned` MCP verb, so the
  // CLI's `agentproto sessions pin`/`unpin` doesn't need to go through the
  // MCP JSON-RPC path for a simple toggle. Body: `{ pinned: boolean }`
  // (tolerates a stringified boolean, same convention as `keepAlive` on the
  // spawn route). Purely a sort/display flag — never touches the idle-reaper
  // or emits any notification.
  if (suffix === "/pin" && req.method === "POST") {
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const pinned =
      typeof b.pinned === "boolean"
        ? b.pinned
        : b.pinned === "true"
          ? true
          : b.pinned === "false"
            ? false
            : undefined
    if (pinned === undefined) {
      json(400, { error: "invalid_body", message: "`pinned` must be a boolean" })
      return true
    }
    try {
      registry.setPinned(id, pinned)
      json(200, { ok: true, sessionId: id, pinned })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("no session") ? 404 : 500, { error: "set_pinned_failed", message: msg })
    }
    return true
  }

  // Prompt policy — the HTTP twin of the `agent_set_prompt_policy` MCP
  // tool, so a non-MCP caller (Orchestrator's `EngineClient`, notably) can
  // (re-)grant `allowPromptFrom` on an ALREADY-LIVE session without going
  // through a fresh spawn: `POST /sessions/agent` only applies the field at
  // spawn time, so a permanent `keepAlive` agent that was already running
  // before a grant was added would otherwise never pick it up until it
  // happens to restart. Body: `{ allowPromptFrom: string[] }` (empty array
  // resets to owner+operator only). No separate owner-gate check here, same
  // as `/pin` / `/archive` / `/kill` above: a bearer-token-authenticated
  // REST caller is operator-equivalent, same trust boundary as every other
  // route on this surface.
  if (suffix === "/prompt-policy" && req.method === "POST") {
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const allowPromptFrom = parseSkillsField(b.allowPromptFrom)
    if (allowPromptFrom === undefined && b.allowPromptFrom !== undefined) {
      json(400, { error: "invalid_body", message: "`allowPromptFrom` must be an array of strings" })
      return true
    }
    try {
      const desc = registry.setPromptPolicy(id, allowPromptFrom)
      json(200, { ok: true, sessionId: id, allowPromptFrom: desc.allowPromptFrom ?? [] })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("no session") ? 404 : 500, { error: "set_prompt_policy_failed", message: msg })
    }
    return true
  }

  // Archive — the HTTP twin of the `session_archive` MCP verb. The
  // terminal-status guard lives in `registry.archiveSession`; a still-alive
  // session is refused with 409 rather than hidden while it keeps running.
  if (suffix === "/archive" && req.method === "POST") {
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    try {
      const desc = registry.archiveSession(id)
      json(200, { ok: true, sessionId: id, archived: true, archivedAt: desc.archivedAt })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes("no session")) json(404, { error: "session_not_found", id: rawIdOrName, message: msg })
      else if (msg.includes("is still")) json(409, { error: "session_not_terminal", message: msg })
      else json(500, { error: "archive_failed", message: msg })
    }
    return true
  }

  if (suffix === "/alive" && req.method === "GET") {
    // Unambiguous liveness probe. 200 = the session is alive (status
    // "running" or "starting"); 410 Gone = the record exists but the
    // session is dead (exited/killed/error); 404 = no record. The
    // distinction matters because a plain GET /sessions/:id always
    // returns 200 for an existing record — res.ok there means "record
    // exists", never "session alive".
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    const alive = resolvedDesc.status === "running" || resolvedDesc.status === "starting"
    json(alive ? 200 : 410, { alive, status: resolvedDesc.status })
    return true
  }

  if (!suffix && req.method === "GET") {
    // 200 means the RECORD exists — even for a dead session
    // (status: "killed"/"exited"/"error"). Liveness is the `alive`
    // field on the descriptor (or GET /sessions/:id/alive, which
    // escalates to 410 when dead).
    if (!resolvedDesc) {
      json(404, { error: "session_not_found", id: rawIdOrName })
      return true
    }
    // BOOTSTRAP P7b — read-time device mirror: sync (then reflect the host
    // snapshot in) a device-sandboxed session's descriptor BEFORE
    // projecting. Best-effort hook; absent ⇒ unchanged behaviour.
    // `findByIdOrName`/`get` return the LIVE descriptor object, so the sync's
    // in-place mutations are already visible on `resolvedDesc`.
    if (deviceMirrorSync) {
      try {
        await deviceMirrorSync(id)
      } catch {
        // never fail a read over the sync hook
      }
    }
    const reqUrlForFields = req.url ?? ""
    const qsForFields = reqUrlForFields.includes("?")
      ? reqUrlForFields.slice(reqUrlForFields.indexOf("?") + 1)
      : ""
    // The per-session descriptor is the live read surface: it keeps
    // `availableCommands` (the VS Code transcript panel reads it from here),
    // unlike the default list projection.
    json(200, projectSessionForHttp(
      resolvedDesc,
      parseSessionFields(new URLSearchParams(qsForFields)),
      new Set(),
    ))
    return true
  }

  if (!suffix && req.method === "DELETE") {
    // A live session is killed first (the agent_kill teardown — whole
    // adapter tree, browser sweep), then dropped; `killed` says which.
    // Tagged `"forgotten"` rather than an operator-stopped/-completed
    // label: the operator asked to DROP the row, not just stop the turn, so
    // its cause of death should read as "deleted", not "stopped".
    const killed = registry.kill(id, undefined, "forgotten")
    const ok = registry.forget(id)
    json(ok ? 200 : 404, { ok, id, killed })
    return true
  }

  return false
}

/**
 * /presets route — list built-in provider gateway presets with live key-env
 * status. Static data (no registry), so this route is registered
 * unconditionally — no opt-in flag like /tunnels's TunnelRegistry.
 *
 *   GET /presets → { presets: AdapterEntry<PresetInfo>[] }
 *
 * Status reflects THIS process's environment (the daemon's — i.e. where agents
 * spawn), not the CLI caller's: "ready" when the provider's key env var is set,
 * "available" otherwise.
 */
async function handlePresets(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/presets" && req.method === "GET") {
    json(200, { presets: listPresets() })
    return true
  }
  return false
}

/**
 * /tunnels routes — create, list, get, and stop public tunnels.
 * Returns `true` when it handled the request so the dispatcher
 * skips the 404 path.
 *
 *   GET    /tunnels              → { tunnels: TunnelDescriptor[] }
 *   POST   /tunnels              → TunnelDescriptor (creates a new tunnel)
 *   GET    /tunnels/:id          → TunnelDescriptor
 *   DELETE /tunnels/:id          → { ok, tunnelId }  (stop)
 *   DELETE /tunnels/:id?purge=true → { ok, tunnelId, deleted } (stop + delete remote state)
 *   POST   /tunnels/:id/revoke   → TunnelDescriptor (fresh signed link, tunnel stays up)
 *   POST   /tunnels/login        { slug, logout? } → device-login prompt / state (no token)
 *   GET    /tunnels/login?slug=  → login state, never starts a login
 *   PUT    /tunnels/providers/:slug  { …fields } → setup_tunnel_provider over HTTP
 *   POST   /tunnels/:id/hostnames            → TunnelDescriptor (swap: add `hostname`)
 *   DELETE /tunnels/:id/hostnames/:hostname  → TunnelDescriptor (swap: retire it)
 */
async function handleTunnels(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: TunnelRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/tunnels" && req.method === "GET") {
    const urlStr = req.url ?? ""
    const qs = urlStr.includes("?")
      ? new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1))
      : new URLSearchParams()
    const onlyActive = qs.get("onlyActive") === "true"
    let tunnels = registry.list()
    if (onlyActive) {
      tunnels = tunnels.filter(
        t => t.status === "starting" || t.status === "active",
      )
    }
    json(200, { tunnels })
    return true
  }

  if (path === "/tunnels" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const targetPort =
      typeof b.targetPort === "number" && b.targetPort > 0
        ? Math.floor(b.targetPort)
        : null
    if (!targetPort) {
      json(400, {
        error: "missing_targetPort",
        message: "body must include `targetPort` (integer 1-65535)",
      })
      return true
    }
    try {
      const desc = await registry.create({
        targetPort,
        // Any provider slug (built-in, legacy alias, or third-party) — the
        // registry resolves/validates it and surfaces an unknown slug as a
        // create_failed error below.
        ...(typeof b.provider === "string" ? { provider: b.provider } : {}),
        ...(typeof b.name === "string" ? { name: b.name } : {}),
        ...(typeof b.label === "string" ? { label: b.label } : {}),
        ...(typeof b.targetHost === "string" ? { targetHost: b.targetHost } : {}),
        ...(b.autostart === true ? { autostart: true } : {}),
        ...(b.role === "ingress" ? { role: "ingress" as const } : {}),
        ...(typeof b.hostname === "string" ? { hostname: b.hostname } : {}),
        ...(typeof b.root === "string" ? { root: b.root } : {}),
        ...(typeof b.tunnelId === "string" ? { tunnelId: b.tunnelId } : {}),
        ...(typeof b.credentialsFile === "string"
          ? { credentialsFile: b.credentialsFile }
          : {}),
        ...(typeof b.ttl === "string" ? { ttl: b.ttl } : {}),
        ...(b.public === true ? { public: true } : {}),
      })
      json(201, desc)
    } catch (err) {
      json(500, {
        error: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // Device login for providers that act on the user's behalf
  // (cloudflare-provisioned). Same logic as the `tunnel_login` MCP tool;
  // returns the prompt / state, never a token. POST begins (or continues)
  // a login; GET only reads the state.
  if (path === "/tunnels/login" && req.method === "POST") {
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const slug = typeof body?.slug === "string" ? body.slug : ""
    if (!slug) {
      json(400, { error: "missing_slug", message: "body must include `slug`" })
      return true
    }
    const result = await tunnelLogin(slug, { ...(body?.logout === true ? { logout: true } : {}) })
    json("error" in result ? 400 : 200, result)
    return true
  }
  if (path === "/tunnels/login" && req.method === "GET") {
    const slug = new URL(req.url ?? "/", "http://localhost").searchParams.get("slug") ?? ""
    if (!slug) {
      json(400, { error: "missing_slug", message: "query must include `slug`" })
      return true
    }
    const result = await tunnelLoginState(slug)
    json("error" in result ? 400 : 200, result)
    return true
  }

  // Same as the `setup_tunnel_provider` MCP tool: fields are validated by the
  // provider and stored 0600; the response never echoes a value. Behind the
  // same gate as every other route (`tunnelBearerAllowed` runs before any
  // dispatch): loopback, or the tunnel bearer once remote mode is on.
  const providerSetup = path.match(/^\/tunnels\/providers\/([^/]+)$/)
  if (providerSetup && req.method === "PUT") {
    let slug: string
    try {
      slug = decodeURIComponent(providerSetup[1] ?? "")
    } catch {
      json(400, { error: "bad_slug", message: "malformed provider slug" })
      return true
    }
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const fields: Record<string, string> = {}
    for (const [k, v] of Object.entries(body ?? {})) if (typeof v === "string") fields[k] = v
    const result = await setupTunnelProvider(slug, fields)
    json(result.ok ? 200 : 400, result)
    return true
  }

  const revokeMatch = path.match(/^\/tunnels\/([^/]+)\/revoke$/)
  if (revokeMatch && req.method === "POST") {
    const rawIdOrName = decodeURIComponent(revokeMatch[1] ?? "")
    try {
      const desc = registry.revoke(rawIdOrName)
      json(200, desc)
    } catch (err) {
      json(404, {
        error: "revoke_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  const hostnamesMatch = path.match(/^\/tunnels\/([^/]+)\/hostnames(?:\/([^/]+))?$/)
  if (hostnamesMatch) {
    const idOrName = decodeURIComponent(hostnamesMatch[1] ?? "")
    try {
      if (req.method === "POST" && !hostnamesMatch[2]) {
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        const hostname = typeof body?.hostname === "string" ? body.hostname : ""
        if (!hostname) {
          json(400, { error: "missing_hostname", message: "body must include `hostname`" })
          return true
        }
        json(200, await registry.addHostname(idOrName, hostname))
        return true
      }
      if (req.method === "DELETE" && hostnamesMatch[2]) {
        json(
          200,
          await registry.removeHostname(idOrName, decodeURIComponent(hostnamesMatch[2])),
        )
        return true
      }
    } catch (err) {
      json(400, {
        error: "hostname_change_failed",
        message: err instanceof Error ? err.message : String(err),
      })
      return true
    }
    return false
  }

  const tunnelMatch = path.match(/^\/tunnels\/([^/]+)$/)
  if (!tunnelMatch) return false
  const rawIdOrName = decodeURIComponent(tunnelMatch[1] ?? "")

  if (req.method === "GET") {
    const desc = registry.findByIdOrName(rawIdOrName)
    if (!desc) {
      json(404, { error: "tunnel_not_found", id: rawIdOrName })
      return true
    }
    json(200, desc)
    return true
  }

  if (req.method === "DELETE") {
    const urlStr = req.url ?? ""
    const purge =
      urlStr.includes("?") &&
      new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1)).get("purge") === "true"
    if (purge) {
      try {
        const deleted = await registry.delete(rawIdOrName)
        if (!deleted) {
          json(404, { error: "tunnel_not_found", id: rawIdOrName })
          return true
        }
        json(200, { ok: true, tunnelId: rawIdOrName, deleted: true })
      } catch (err) {
        json(500, {
          error: "delete_failed",
          message: err instanceof Error ? err.message : String(err),
        })
      }
      return true
    }
    const ok = await registry.stop(rawIdOrName)
    if (!ok) {
      json(404, { error: "tunnel_not_found", id: rawIdOrName })
      return true
    }
    json(200, { ok, tunnelId: rawIdOrName })
    return true
  }

  return false
}

/**
 * /sentinels routes — create, list, get, and stop sentinels. The daemon-HTTP
 * twin of `sentinel_watch`/`sentinel_list`/`sentinel_unwatch` (a separate CLI
 * invocation has no in-process `SentinelStore` to call directly), sharing the
 * exact same `createSentinelWatch`/`cancelSentinelWatch` logic those MCP
 * tools use. Returns `true` when it handled the request.
 *
 *   GET    /sentinels        → { sentinels: SentinelView[] }
 *   POST   /sentinels        → SentinelView (creates a new sentinel)
 *   GET    /sentinels/routes → SentinelRoutesListing (read-only, shadow)
 *   GET    /sentinels/routes/explain?subject=&types=&site=&provider=
 *                            → SentinelRouteExplanation
 *   GET    /sentinels/:id    → SentinelView
 *   DELETE /sentinels/:id    → { ok, id }
 */
async function handleSentinels(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: SentinelHttpDeps,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/sentinels" && req.method === "GET") {
    json(200, { sentinels: deps.store.list().map(s => sentinelViewWithDelivery(s, deps.deliveryStatus?.(s.id))) })
    return true
  }

  if (path === "/sentinels" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const until = b.until === "subject_terminal" || b.until === "never" ? b.until : undefined

    // Webhook-target branch (W-B): `target:{kind:"webhook", url, secret?}`
    // rides directly alongside the subject/prUrl sugar. The raw secret
    // never lands in the persisted spec — the store denatures it into its
    // secret sidecar (secretRef) and the response is always a REDACTED
    // sentinelView ({url, hasSecret:true, secretRedacted:true}).
    const target = b.target as { kind?: string; url?: string; secret?: string } | undefined
    if (target?.kind === "webhook") {
      await handleWebhookTargetSentinel(json, until, target, b, deps)
      return true
    }
    const input: SentinelWatchInput = {
      ...(typeof b.subject === "string" ? { subject: b.subject } : {}),
      ...(typeof b.prUrl === "string" ? { prUrl: b.prUrl } : {}),
      ...(typeof b.sessionId === "string" ? { sessionId: b.sessionId } : {}),
      ...(Array.isArray(b.types) ? { types: b.types.filter((t): t is string => typeof t === "string") } : {}),
      ...(typeof b.urgency === "string" ? { urgency: b.urgency as MessageUrgency } : {}),
      ...(until ? { until } : {}),
      ...(typeof b.batchMs === "number" ? { batchMs: b.batchMs } : {}),
      ...(typeof b.provider === "string" ? { provider: b.provider } : {}),
      ...(typeof b.expiresAt === "string" ? { expiresAt: b.expiresAt } : {}),
    }
    const result = await createSentinelWatch(
      {
        store: deps.store,
        resolveProvider: deps.resolveProvider,
        isSessionAlive: deps.isSessionAlive,
        ...(deps.activeIntervalMs !== undefined ? { activeIntervalMs: deps.activeIntervalMs } : {}),
        ...(deps.routing ? { routing: deps.routing, site: "http" as const } : {}),
      },
      input,
    )
    if (!result.ok) {
      json(400, { error: result.error, message: result.message })
      return true
    }
    json(201, sentinelView(result.sentinel))
    return true
  }

  // Read-only routing surfaces (`agentproto sentinel routes`). Matched before
  // `/sentinels/:id` so "routes" is never read as a sentinel id.
  if ((path === "/sentinels/routes" || path === "/sentinels/routes/explain") && req.method === "GET") {
    const config = deps.routing ? await deps.routing.config() : { routes: [] }
    if (path === "/sentinels/routes") {
      json(
        200,
        await listSentinelRoutes({
          resolveProvider: deps.resolveProvider,
          routes: config.routes,
          ...(config.warnings ? { parseWarnings: config.warnings } : {}),
          ...(config.mode ? { configuredMode: config.mode } : {}),
        }),
      )
      return true
    }
    const q = new URL(req.url ?? "/", "http://localhost").searchParams
    const subject = q.get("subject")
    if (!subject) {
      json(400, { error: "missing_subject", message: "provide ?subject=" })
      return true
    }
    const site = q.get("site") ?? "watch"
    if (!(SENTINEL_ROUTE_SITES as readonly string[]).includes(site)) {
      json(400, { error: "invalid_site", message: `site must be one of ${SENTINEL_ROUTE_SITES.join(", ")}` })
      return true
    }
    const types = q.get("types")?.split(",").map(t => t.trim()).filter(Boolean)
    const provider = q.get("provider")
    json(
      200,
      await explainSentinelRoute(
        {
          subject,
          site: site as SentinelRouteSite,
          ...(types && types.length > 0 ? { types } : {}),
          ...(provider ? { provider } : {}),
        },
        { resolveProvider: deps.resolveProvider, routes: config.routes, ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}) },
      ),
    )
    return true
  }

  const sentinelMatch = path.match(/^\/sentinels\/([^/]+)$/)
  if (!sentinelMatch) return false
  const id = decodeURIComponent(sentinelMatch[1] ?? "")

  if (req.method === "GET") {
    const sentinel = deps.store.get(id)
    if (!sentinel) {
      json(404, { error: "sentinel_not_found", id })
      return true
    }
    json(200, sentinelView(sentinel))
    return true
  }

  if (req.method === "DELETE") {
    const removed = await cancelSentinelWatch(
      { store: deps.store, resolveProvider: deps.resolveProvider, ...(deps.tombstones ? { tombstones: deps.tombstones } : {}) },
      id,
    )
    if (!removed) {
      json(404, { error: "sentinel_not_found", id })
      return true
    }
    json(200, { ok: true, id })
    return true
  }

  return false
}

/**
 * /follows routes — session-follow (wake a session on OTHER sessions'
 * turn-end / awaiting-input / exit / PR events). The daemon-HTTP twin of
 * `session_follow` / `session_unfollow` / `session_follows`, sharing their
 * validation. Returns `true` when it handled the request.
 *
 *   POST   /follows            → 201 follow (created) | 200 follow (upserted by `key`)
 *   GET    /follows[?follower=] → { follows: SessionFollow[] }
 *   DELETE /follows/:idOrKey[?follower=] → { ok: true, id } (a key is per follower)
 *
 * Errors: 400 `invalid_input` | `invalid_selector` | `no_follower`,
 * 404 `session_not_found` (unknown follower on POST), 404 `follow_not_found`.
 */
async function handleFollows(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: Pick<SessionFollowDeps, "store" | "hasSession">,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/follows" && req.method === "GET") {
    const follower = new URL(req.url ?? "/", "http://localhost").searchParams.get("follower") ?? undefined
    json(200, { follows: deps.store.list(follower ? { follower } : undefined).map(followView) })
    return true
  }

  if (path === "/follows" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    // No `parentOf` here (REST has no ambient caller identity), so the own-child
    // `turn-end` safety net of the MCP `session_follow` path does not apply.
    const result = upsertSessionFollow(deps, body)
    if (!result.ok) {
      json(result.status, { error: result.error, message: result.message })
      return true
    }
    json(result.created ? 201 : 200, followView(result.follow))
    return true
  }

  const match = path.match(/^\/follows\/([^/]+)$/)
  if (!match) return false
  const idOrKey = decodeURIComponent(match[1] ?? "")

  if (req.method === "DELETE") {
    const keyFollower = new URL(req.url ?? "/", "http://localhost").searchParams.get("follower") ?? undefined
    const removed = removeSessionFollow(deps, idOrKey, keyFollower)
    if (!removed) {
      json(404, { error: "follow_not_found", id: idOrKey })
      return true
    }
    json(200, { ok: true, id: removed.id })
    return true
  }

  return false
}

/**
 * POST /sentinels `target:{kind:"webhook"}` branch (W-B). Same validation
 * style as `createSentinelWatch`: subject (or prUrl sugar), types, until
 * (`subject_terminal` | `never` | an `untilMs` epoch-ms → `until:{kind:"at"}`),
 * optional explicit `provider` (else auto-select), the callback `url` and an
 * optional `secret` (`whsec_…`; a fresh one is minted when omitted). The
 * store denatures the secret into its sidecar at create — the response is
 * always a REDACTED sentinelView; the raw secret is never echoed.
 */
async function handleWebhookTargetSentinel(
  json: (status: number, body: unknown) => void,
  untilWire: string | undefined,
  target: { url?: string; secret?: string },
  b: Record<string, unknown>,
  deps: SentinelHttpDeps,
): Promise<void> {
  let subject: string
  let types = Array.isArray(b.types) ? b.types.filter((f): f is string => typeof f === "string") : undefined
  if (typeof b.subject === "string" && b.subject.length > 0) {
    subject = b.subject
  } else if (typeof b.prUrl === "string") {
    const parsed = parsePrUrl(b.prUrl)
    if (!parsed) {
      json(400, { error: "invalid_pr_url", message: `could not parse a github.com PR URL from "${b.prUrl}"` })
      return
    }
    subject = `github:${parsed.repo}#${parsed.number}`
    if (!types) types = [...GITHUB_DEFAULT_PR_TYPES]
  } else {
    json(400, { error: "missing_subject", message: "provide either `subject` or `prUrl`" })
    return
  }

  let until: SentinelUntil
  {
    const untilMs = typeof b.untilMs === "number" && Number.isFinite(b.untilMs) ? b.untilMs : undefined
    if (untilWire === "subject_terminal") until = { kind: "subject_terminal" }
    else if (untilMs !== undefined && untilMs > 0) until = { kind: "at", ms: untilMs }
    else until = { kind: "never" }
  }

  const url = target.url
  if (typeof url !== "string" || !/^https:\/\//.test(url)) {
    json(400, { error: "invalid_webhook_url", message: "target.url must be an https:// callback URL" })
    return
  }
  let secret: string
  if (typeof target.secret === "string" && decodeWhsecSecret(target.secret)) {
    secret = target.secret
  } else if (target.secret !== undefined) {
    json(400, {
      error: "invalid_webhook_secret",
      message: "target.secret must be whsec_... whose base64 decodes to 24..64 bytes",
    })
    return
  } else {
    secret = encodeWhsecSecret(randomBytes(32))
  }

  const providerSlug =
    typeof b.provider === "string" && b.provider.length > 0
      ? b.provider
      : await autoSelectProviderSlug({ resolveProvider: deps.resolveProvider })
  const provider = await deps.resolveProvider(providerSlug)
  if (!provider) {
    json(400, { error: "unknown_provider", message: `provider "${providerSlug}" is not available` })
    return
  }

  // Shadow only: decide, log, stamp. `providerSlug` above stays the one used.
  const route = deps.routing
    ? await shadowSentinelRoute(
        deps.routing,
        deps.resolveProvider,
        {
          subject,
          site: "http",
          targetKind: "webhook",
          ...(types ? { types } : {}),
          ...(typeof b.provider === "string" && b.provider.length > 0 ? { provider: b.provider } : {}),
        },
        providerSlug,
      )
    : undefined

  const spec: SentinelSpec = {
    match: singleMatch(subject, types),
    until,
    // Raw secret material never lands in the persisted spec — the store's
    // create path denatures it into the sidecar row under a `secretRef`.
    target: { kind: "webhook", url, secret } as SentinelTarget,
    provider: providerSlug,
  }

  // Minted before `create` so a provider that stamps the id remotely
  // (agentpush's consumerRef) names the same sentinel the store records —
  // same discipline as `createSentinelWatch`.
  const id = mintSentinelId()
  let handle: SentinelHandle
  try {
    handle = await provider.create(spec, deliveryPreferenceFor(provider, deps.activeIntervalMs ?? 15_000), { sentinelId: id })
  } catch (err) {
    json(400, {
      error: "provider_create_failed",
      message: err instanceof Error ? err.message : String(err),
    })
    return
  }

  try {
    const sentinel = deps.store.create({
      id,
      spec,
      provider: providerSlug,
      handle,
      ...(typeof b.expiresAt === "string" ? { expiresAt: b.expiresAt } : {}),
      ...(route ? { route } : {}),
    })
    json(201, sentinelView(sentinel))
  } catch (err) {
    // The provider-side watch exists but the record was refused — cancel to
    // avoid an orphaned remote monitor.
    try {
      await provider.cancel(handle)
    } catch {
      // best-effort — same tradeoff as `cancelSentinelWatch`
    }
    json(400, { error: "create_failed", message: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * /llm-endpoint routes — status + restart for the daemon-managed
 * `@agentproto/inference-endpoint` proxy sidecar. REST twin of the MCP
 * `llm_endpoint_status` / `llm_endpoint_start` / `llm_endpoint_stop` tools
 * (llm-endpoint-tools.ts), same `LlmEndpointRegistry` singleton — for
 * `agentproto llm gateway status|restart` and the "LLM gateway" doctor step,
 * both of which run as a separate CLI invocation from the live daemon and so
 * cannot reach the in-process registry directly.
 *
 *   GET  /llm-endpoint/status  → LlmEndpointStatusReport
 *   POST /llm-endpoint/restart → LlmEndpointDescriptor (stop, then start)
 */
async function handleLlmEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: LlmEndpointRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/llm-endpoint/status" && req.method === "GET") {
    json(200, await registry.status())
    return true
  }

  if (path === "/llm-endpoint/restart" && req.method === "POST") {
    // Preserve the CURRENTLY-configured port across the restart — `start()`
    // with no `port` falls back to the built-in default (18090), which
    // would silently relocate a sidecar an operator deliberately runs on a
    // different port (`LLM_ENDPOINT_PORT` at boot, or an explicit
    // `llm_endpoint_start` port) onto the wrong one. `owner:"external"`
    // never went through OUR `start()`, so there's no port of ours to keep —
    // `stop()` is a no-op for it (never spawned by us) and `start()` falls
    // through to the default, same as any first-ever start.
    const priorPort = registry.get()?.port
    try {
      await registry.stop()
      const desc = await registry.start(priorPort ? { port: priorPort } : {})
      json(200, desc)
    } catch (err) {
      json(500, {
        error: "restart_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  return false
}

/**
 * /device-inference routes (DEVICES-PLAN item 1) — a read-only proxy onto
 * this daemon's OWN `llmEndpoint` sidecar for a paired HOST-scoped
 * controller: list models, and forward (streaming) chat/completions. Gated
 * by BOTH the opt-in `deviceInferenceShare` flag AND `HOST_SCOPE_HEADER` (see
 * its doc comment for why this can't use the usual `isLoopback` bypass).
 * Never touches `checkSessionsToken` — an ordinary (non-host) pairing
 * already carries a valid bearer (injected unconditionally by
 * `buildDaemonTunnelServerOptions`) and would sail through that gate, which
 * is exactly the case this route must refuse.
 *
 *   GET  /device-inference/v1/models           → proxies the sidecar's own
 *                                                  GET /v1/models verbatim.
 *   POST /device-inference/v1/chat/completions  → proxies + STREAMS the
 *                                                  sidecar's own
 *                                                  POST /v1/chat/completions.
 */
async function handleDeviceInference(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: LlmEndpointRegistry,
  shareEnabled: boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  const isModels = path === "/device-inference/v1/models"
  const isChat = path === "/device-inference/v1/chat/completions"
  if (!isModels && !isChat) return false

  if (req.headers[HOST_SCOPE_HEADER] !== "1") {
    json(403, {
      error: "host_scope_required",
      message:
        "device-inference is reachable only over a host-scoped pairing " +
        "(the far end must have registered this daemon via `agentproto pair " +
        "offer --host` + `agentproto devices add`)",
    })
    return true
  }
  if (!shareEnabled) {
    json(403, {
      error: "sharing_disabled",
      message: "this host has not opted in — run `agentproto devices share-inference on` on it",
    })
    return true
  }

  const method = isModels ? "GET" : "POST"
  if ((req.method ?? "GET") !== method) {
    json(405, { error: "method_not_allowed", message: `${method} ${path}` })
    return true
  }

  let baseUrl: string
  try {
    baseUrl = (await registry.start()).baseUrl
  } catch (err) {
    json(502, {
      error: "sidecar_unavailable",
      message: `local llm-endpoint sidecar failed to start: ${err instanceof Error ? err.message : String(err)}`,
    })
    return true
  }

  // Hop-by-hop headers plus the scope marker itself — no reason for the
  // sidecar (or its own upstream) to see an internal daemon header.
  const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
    HOST_SCOPE_HEADER,
  ])
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue
    headers[k] = Array.isArray(v) ? v.join(", ") : v
  }

  let body: Buffer | undefined
  if (method === "POST") {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    body = Buffer.concat(chunks)
  }

  let upstreamRes: globalThis.Response
  try {
    upstreamRes = await fetch(`${baseUrl}${isModels ? "/v1/models" : "/v1/chat/completions"}`, {
      method,
      headers,
      ...(body ? { body } : {}),
      // Cast the whole init object via `fetch`'s own parameter type — its
      // exact shape (and whether a Node `Buffer` satisfies `body`) differs
      // across the DOM-lib vs. non-DOM-lib global `fetch` ambient typings
      // different packages in this monorepo compile against (there's no
      // universal `BodyInit` name to cast the field through directly: it
      // doesn't exist at all without the DOM lib). Node's runtime fetch
      // accepts a Buffer (a Uint8Array) regardless of which ambient type
      // wins.
    } as Parameters<typeof fetch>[1])
  } catch (err) {
    json(502, {
      error: "sidecar_unreachable",
      message: err instanceof Error ? err.message : String(err),
    })
    return true
  }

  const resHeaders: Record<string, string> = {}
  upstreamRes.headers.forEach((v, k) => {
    if (k === "content-length" || k === "connection") return
    resHeaders[k] = v
  })
  res.writeHead(upstreamRes.status, resHeaders)
  if (!upstreamRes.body) {
    res.end()
    return true
  }
  // Relay chunk-by-chunk as they arrive — required for the chat/completions
  // SSE stream; harmless (just one chunk) for the buffered /v1/models reply.
  // Cast through `unknown` — see the `body` cast above's comment: the DOM-lib
  // vs. non-DOM-lib global `ReadableStream` a package compiles against isn't
  // nominally the same type `Readable.fromWeb` (node:stream/web) declares,
  // even though both describe the identical runtime object.
  Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream<Uint8Array>).pipe(res)
  return true
}

/**
 * /device-spawn routes (DEVICES-PLAN PR-D) — the RECEIVING side of a
 * `device:<name>` sandbox spawn: this daemon self-proxies its OWN `/mcp` +
 * `/sessions/:id/events/stream` for a paired HOST-scoped controller,
 * exactly the shape `handleDeviceInference` above proxies onto the
 * llm-endpoint sidecar, just pointed at THIS daemon's own gateway instead
 * of a sidecar. Gated by BOTH the opt-in `deviceSpawnAllow` flag AND
 * `HOST_SCOPE_HEADER` — same two-gate shape and same rationale as
 * `handleDeviceInference` (see its doc comment): an ordinary remote-control
 * pairing must never reach this, only one the OTHER side registered as a
 * host (`pair offer --host` + `devices add`).
 *
 * The self-fetch to `http://127.0.0.1:${port}${subpath}` rides the same
 * loopback socket `handleDeviceInference` uses to reach its sidecar, so it
 * gets the existing loopback auth bypass for free: `/mcp` goes through
 * `authorizeMcp` → `authorize()` (loopback, no Origin ⇒ allowed regardless
 * of bearer mode) and `GET /sessions/:id/events/stream` is a read-only
 * route `checkSessionsToken` never gates in the first place (mutating
 * `/sessions/*` routes are the only ones it guards). No new auth surface
 * needed — this route is additive on top of both.
 *
 *   ALL /device-spawn/<subpath>  → self-proxies to this daemon's own
 *                                   `/<subpath>` (e.g. `/mcp`,
 *                                   `/sessions/:id/events/stream`),
 *                                   forwarding method/headers/body and
 *                                   relaying the response chunk-by-chunk.
 */
async function handleDeviceSpawn(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  port: number,
  spawnAllowed: boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (!path.startsWith("/device-spawn/") && path !== "/device-spawn") return false

  if (req.headers[HOST_SCOPE_HEADER] !== "1") {
    json(403, {
      error: "host_scope_required",
      message:
        "device-spawn is reachable only over a host-scoped pairing (the far end must have " +
        "registered this daemon via `agentproto pair offer --host` + `agentproto devices add`)",
    })
    return true
  }
  if (!spawnAllowed) {
    json(403, {
      error: "spawn_disabled",
      message: "this host has not opted in — run `agentproto devices allow-spawn on` on it",
    })
    return true
  }

  const subpath = path.slice("/device-spawn".length) || "/"
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (lower === "connection" || lower === "keep-alive" || lower === "transfer-encoding") continue
    if (lower === "upgrade" || lower === "host" || lower === "content-length") continue
    if (lower === HOST_SCOPE_HEADER) continue
    headers[k] = Array.isArray(v) ? v.join(", ") : v
  }

  let body: Buffer | undefined
  if ((req.method ?? "GET") !== "GET" && (req.method ?? "GET") !== "HEAD") {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    body = Buffer.concat(chunks)
  }

  let upstreamRes: globalThis.Response
  try {
    upstreamRes = await fetch(`http://127.0.0.1:${port}${subpath}`, {
      method: req.method ?? "GET",
      headers,
      ...(body ? { body } : {}),
      // Cast rationale — see `handleDeviceInference`'s identical cast above.
    } as Parameters<typeof fetch>[1])
  } catch (err) {
    json(502, {
      error: "self_proxy_unreachable",
      message: err instanceof Error ? err.message : String(err),
    })
    return true
  }

  const resHeaders: Record<string, string> = {}
  upstreamRes.headers.forEach((v, k) => {
    if (k === "content-length" || k === "connection") return
    resHeaders[k] = v
  })
  res.writeHead(upstreamRes.status, resHeaders)
  if (!upstreamRes.body) {
    res.end()
    return true
  }
  // Relay chunk-by-chunk — required for the SSE events stream; harmless
  // (one chunk) for a plain `/mcp` JSON reply.
  Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream<Uint8Array>).pipe(res)
  return true
}

/**
 * `/device-prompt/:sessionId` (BOOTSTRAP P4 item 1) — the RECEIVING side of
 * `device_prompt` / `agentproto devices prompt`: a paired HOST-scoped
 * controller prompting a session that lives on THIS daemon. Self-proxies the
 * request onto this daemon's own `POST /sessions/:id/prompt` — the exact
 * route a local `agentproto sessions prompt` drives — so the queueing rules
 * (FIFO behind an in-flight turn, `interrupt`/`force`) are identical by
 * construction, never re-implemented.
 *
 * Gated by BOTH `HOST_SCOPE_HEADER` AND the `deviceSpawnAllow` opt-in — the
 * same two-gate shape as `/device-spawn/*`, for the same reason: a forwarded
 * `http_request` lands as loopback traffic, so without these gates ANY
 * pairing (an ordinary remote-control one included) could write to this
 * daemon's sessions through its own forward path. Prompting is a write, and
 * it uses the same opt-in switch as spawning because it is the same class of
 * "drive agent sessions on this daemon from afar" capability —
 * `agentproto devices allow-spawn on|off` governs both.
 */
async function handleDevicePrompt(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  port: number,
  spawnAllowed: boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  const promptMatch = path.match(/^\/device-prompt\/([^/?]+)(\?.*)?$/)
  if (!promptMatch) return false
  const sessionId = decodeURIComponent(promptMatch[1] ?? "")
  if (!sessionId) return false

  if (req.headers[HOST_SCOPE_HEADER] !== "1") {
    json(403, {
      error: "host_scope_required",
      message:
        "device-prompt is reachable only over a host-scoped pairing (the far end must have " +
        "registered this daemon via `agentproto pair offer --host` + `agentproto devices add`)",
    })
    return true
  }
  if (!spawnAllowed) {
    json(403, {
      error: "spawn_disabled",
      message: "this host has not opted in — run `agentproto devices allow-spawn on` on it",
    })
    return true
  }
  if (req.method !== "POST") {
    json(405, { error: "method_not_allowed", message: "POST /device-prompt/:sessionId" })
    return true
  }

  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)

  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (lower === "connection" || lower === "keep-alive" || lower === "transfer-encoding") continue
    if (lower === "upgrade" || lower === "host" || lower === "content-length") continue
    if (lower === HOST_SCOPE_HEADER) continue
    headers[k] = Array.isArray(v) ? v.join(", ") : v
  }
  // The forwarded query rides along (`?wait=false` from the controller's
  // fire-and-forget arm) — the inner route's own wait semantics apply. Read
  // it off `req.url`: the dispatcher hands handlers a query-stripped `path`.
  const rawUrl = req.url ?? ""
  const query = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?")) : ""
  let upstreamRes: globalThis.Response
  try {
    upstreamRes = await fetch(
      `http://127.0.0.1:${port}/sessions/${encodeURIComponent(sessionId)}/prompt${query}`,
      {
        method: "POST",
        headers,
        ...(body.length > 0 ? { body } : {}),
        // Cast rationale — see `handleDeviceSpawn`'s identical cast above.
      } as Parameters<typeof fetch>[1],
    )
  } catch (err) {
    json(502, {
      error: "self_proxy_unreachable",
      message: err instanceof Error ? err.message : String(err),
    })
    return true
  }

  const resHeaders: Record<string, string> = {}
  upstreamRes.headers.forEach((v, k) => {
    if (k === "content-length" || k === "connection") return
    resHeaders[k] = v
  })
  res.writeHead(upstreamRes.status, resHeaders)
  if (!upstreamRes.body) {
    res.end()
    return true
  }
  // A prompt reply is always a small buffered JSON body — read it whole.
  const resBuf = Buffer.from(await upstreamRes.arrayBuffer())
  res.end(resBuf)
  return true
}

/**
 * REST twin of the MCP `remote_enable` / `remote_disable` / `remote_status`
 * tools (remote-tools.ts) — same `RemoteController` singleton, so the two
 * surfaces can never disagree about whether a tunnel is up. Exists for
 * `agentproto remote enable/disable/status`: unlike an MCP tool call, a CLI
 * subcommand talking to an already-running daemon goes over REST, the same
 * way `agentproto tunnel` / `agentproto sessions` do (see
 * `_daemon-helpers.ts`'s `discoverDaemon`).
 *
 * No gate beyond what already applies to every route (the P0 tunnel-bearer
 * gate for non-loopback traffic, `tunnelBearerAllowed`) — same trust model
 * as `/tunnels`, which has none either: a loopback CLI caller is trusted,
 * exactly as it is for `agent_start`/`file_write`/every other MCP tool.
 */
async function handleRemoteControl(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  controller: RemoteController,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/remote/status" && req.method === "GET") {
    json(200, controller.status())
    return true
  }

  if (path === "/remote/enable" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b: Record<string, unknown> =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
    const input: EnableInput = {
      ...(b.provider === "quick" ? { provider: "quick" as const } : {}),
      ...(typeof b.targetPort === "number" ? { targetPort: b.targetPort } : {}),
      ...(typeof b.targetHost === "string" ? { targetHost: b.targetHost } : {}),
      ...(typeof b.phoneLink === "boolean" ? { phoneLink: b.phoneLink } : {}),
    }
    try {
      const result = await controller.enable(input)
      json(200, result)
    } catch (err) {
      json(409, {
        error: "remote_enable_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/remote/disable" && req.method === "POST") {
    const result = await controller.disable()
    json(200, result)
    return true
  }

  return false
}

/**
 * GET /routines → { routines: RoutineFrontmatter[] } — the AIP-41
 * registrar's `list()` (routine DEFINITIONS from `.routines/*`), mirroring
 * the MCP `routine_list` tool in orchestration-tools.ts.
 *
 * Returns `true` when it handled the request so the dispatcher skips the
 * 404 path.
 */
async function handleRoutinesListing(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  routineRegistrar: import("./routine-registrar.js").RoutineRegistrar,
): Promise<boolean> {
  if (path !== "/routines" || req.method !== "GET") return false
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ routines: routineRegistrar.list() }))
  return true
}

/** One request's caller-identity classification (see `observeCallerIdentity`;
 *  the kinds and classes live in identity-observations.ts). */
interface IdentityObservation {
  mode: SessionTokenMode
  kind: IdentityKind
  claimClass?: ClaimOnlyClass
}

/** The `/sessions` routes that read the caller identity (through
 *  `resolveCallerSessionIdObserved`), each behind `enforceCallerIdentity`.
 *  A new route that reads the caller identity belongs here. */
const IDENTITY_GATED_SESSION_ROUTES: ReadonlyArray<{ method: string; re: RegExp; label: string }> = [
  { method: "POST", re: /^\/sessions\/agent$/, label: "POST /sessions/agent" },
  { method: "POST", re: /^\/sessions\/chat$/, label: "POST /sessions/chat" },
  { method: "POST", re: /^\/sessions\/[^/]+\/messages$/, label: "POST /sessions/:id/messages" },
]

function isIdentityGatedSessionRoute(method: string, path: string): boolean {
  return IDENTITY_GATED_SESSION_ROUTES.some(r => r.method === method && r.re.test(path))
}

/** Distinct (kind, claim, route) log lines kept per process. */
const IDENTITY_LOG_KEYS_MAX = 1000

/** The `byRoute` bucket of a path: `mcp`, `sessions`, else the path itself. */
function identityRouteClass(path: string): string {
  if (path === "/mcp" || path.startsWith("/mcp/")) return "mcp"
  if (path === "/sessions" || path.startsWith("/sessions/")) return "sessions"
  return path
}

/**
 * GET /reactions → the reaction runner health read model, plus `wiring` when
 * the wiring accessor is present. Returns `true` when it handled the request
 * so the dispatcher skips the 404 path.
 */
async function handleReactionsHealth(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  reactions: NonNullable<RuntimeHttpServerOptions["reactions"]>,
): Promise<boolean> {
  if (path !== "/reactions" || req.method !== "GET") return false
  const health = reactions.health()
  const wiring = reactions.wiring?.()
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(wiring === undefined ? health : { ...health, wiring }))
  return true
}

/**
 * /workflows routes — start, list, poll, cancel, and resolve escalations
 * for background workflow runs (ordered stages of steps that run
 * concurrently within a stage, gated by a barrier). Returns `true` when
 * it handled the request so the dispatcher skips the 404 path.
 *
 *   POST /workflows                          → start a run (WorkflowRun)
 *   GET  /workflows                          → { runs: WorkflowRun[] }
 *   GET  /workflows/:id                      → WorkflowRun
 *   POST /workflows/:id/cancel               → { runId, status }
 *   POST /workflows/:id/escalation/resolve   → { runId, ok }
 *
 * Thin adapters over the same WorkflowRunner the MCP `workflow_start/
 * status/cancel/escalation_resolve/list` tools call — no duplicated
 * orchestration logic between the two transports.
 */
async function handleWorkflows(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  workflowRunner: WorkflowRunner,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/workflows" && req.method === "GET") {
    json(200, { runs: workflowRunner.list() })
    return true
  }

  if (path === "/workflows" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const workflowId = typeof b.workflowId === "string" ? b.workflowId : ""
    if (!workflowId) {
      json(400, { error: "missing_workflowId" })
      return true
    }
    if (!Array.isArray(b.stages) || b.stages.length === 0) {
      json(400, {
        error: "missing_stages",
        message: "body must include a non-empty `stages` array",
      })
      return true
    }
    try {
      const run = await workflowRunner.start({
        workflowId,
        stages: b.stages as WorkflowStage[],
        ...(typeof b.workspaceSlug === "string" ? { workspaceSlug: b.workspaceSlug } : {}),
        ...(typeof b.cwd === "string" ? { cwd: b.cwd } : {}),
        ...(typeof b.notifyUrl === "string" ? { notifyUrl: b.notifyUrl } : {}),
      })
      json(201, run)
    } catch (err) {
      json(400, {
        error: "start_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /workflows/:id/cancel
  const cancelMatch = path.match(/^\/workflows\/([^/]+)\/cancel$/)
  if (cancelMatch && req.method === "POST") {
    const runId = decodeURIComponent(cancelMatch[1] ?? "")
    if (!workflowRunner.status(runId)) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    workflowRunner.cancel(runId)
    const run = workflowRunner.status(runId)
    json(200, { runId, status: run?.status ?? "not_found" })
    return true
  }

  // /workflows/:id/escalation/resolve
  const resolveMatch = path.match(/^\/workflows\/([^/]+)\/escalation\/resolve$/)
  if (resolveMatch && req.method === "POST") {
    const runId = decodeURIComponent(resolveMatch[1] ?? "")
    if (!workflowRunner.status(runId)) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const stageIndex = typeof b.stageIndex === "number" ? b.stageIndex : undefined
    const stepIndex = typeof b.stepIndex === "number" ? b.stepIndex : undefined
    const response = typeof b.response === "string" ? b.response : undefined
    if (stageIndex === undefined || stepIndex === undefined || response === undefined) {
      json(400, {
        error: "invalid_body",
        message:
          "body must include `stageIndex` (number), `stepIndex` (number), and `response` (string)",
      })
      return true
    }
    workflowRunner.resolve(runId, stageIndex, stepIndex, response)
    json(200, { runId, ok: true })
    return true
  }

  // /workflows/:id
  const idMatch = path.match(/^\/workflows\/([^/]+)$/)
  if (idMatch && req.method === "GET") {
    const runId = decodeURIComponent(idMatch[1] ?? "")
    const run = workflowRunner.status(runId)
    if (!run) {
      json(404, { error: "run_not_found", runId })
      return true
    }
    json(200, run)
    return true
  }

  return false
}

/**
 * /policies routes — attach, list, cancel, ack, and blocking-wait for
 * completion policies. Returns `true` when it handled the request so
 * the dispatcher skips the 404 path.
 *
 *   POST /policies              → attach a policy (PolicyRunState)
 *   GET  /policies              → { policies: PolicyRunState[] }
 *        ?sessionId=<id>        → only policies watching that session
 *                                 (its `sessionId` or any fan-in member)
 *   POST /policies/:id/cancel   → { policyId, status }
 *   POST /policies/:id/ack      → { policyId, status, sha?, error? }
 *   GET  /policies/:id/wait     → block until the policy resolves, then
 *                                 return the full PolicyRunState. Same
 *                                 shape the MCP `policy_status` tool
 *                                 returns. `{timedOut:true}` when
 *                                 `timeoutMs` elapses with no resolution.
 *
 * Thin adapters over the same CompletionPolicySupervisor the MCP
 * `policy_attach/status/cancel/ack/list` tools call — no duplicated
 * policy-state-machine logic between the two transports. Only mounted
 * when a supervisor is wired (the dispatcher guards on `opts.supervisor`).
 */
async function handlePolicies(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  supervisor: CompletionPolicySupervisor,
  registry?: SessionsRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/policies" && req.method === "GET") {
    // `?sessionId=<id>` answers the reverse question — which policies are
    // attached to this session — matching its single `sessionId` or any
    // member of its fan-in `sessionIds` group. Absent → the full list,
    // unchanged.
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sessionId = qs.get("sessionId")
    const policies = supervisor.list()
    json(200, {
      policies:
        sessionId === null
          ? policies
          : policies.filter(p => policyWatchesSession(p, sessionId)),
    })
    return true
  }

  if (path === "/policies" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const sessionId = typeof b.sessionId === "string" ? b.sessionId : undefined
    const sessionIds = Array.isArray(b.sessionIds)
      ? b.sessionIds.filter((s): s is string => typeof s === "string")
      : undefined
    if (!sessionId && !(sessionIds && sessionIds.length > 0)) {
      json(400, {
        error: "missing_sessions",
        message: "body must include `sessionId` or a non-empty `sessionIds`",
      })
      return true
    }
    const then = b.then as "emit" | "commit"
    if (then !== "emit" && then !== "commit") {
      json(400, { error: "invalid_then", message: 'body.then must be "emit" or "commit"' })
      return true
    }
    if (then === "commit" && !b.commit) {
      json(400, {
        error: "missing_commit",
        message: 'then:"commit" requires a `commit` spec',
      })
      return true
    }
    try {
      const state = supervisor.attach({
        ...(sessionId ? { sessionId } : {}),
        ...(sessionIds && sessionIds.length > 0 ? { sessionIds } : {}),
        ...(b.gate ? { gate: b.gate as AttachPolicyInput["gate"] } : {}),
        then,
        ...(b.commit ? { commit: b.commit as AttachPolicyInput["commit"] } : {}),
        ...(b.onFail ? { onFail: b.onFail as AttachPolicyInput["onFail"] } : {}),
        ...(b.next ? { next: b.next as AttachPolicyInput["next"] } : {}),
      })
      json(201, state)
    } catch (err) {
      json(400, {
        error: "attach_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /policies/:id/cancel
  const cancelMatch = path.match(/^\/policies\/([^/]+)\/cancel$/)
  if (cancelMatch && req.method === "POST") {
    const policyId = decodeURIComponent(cancelMatch[1] ?? "")
    if (!supervisor.getStatus(policyId)) {
      json(404, { error: "policy_not_found", policyId })
      return true
    }
    supervisor.cancel(policyId)
    const state = supervisor.getStatus(policyId)
    json(200, { policyId, status: state?.status ?? "not_found" })
    return true
  }

  // /policies/:id/ack
  const ackMatch = path.match(/^\/policies\/([^/]+)\/ack$/)
  if (ackMatch && req.method === "POST") {
    const policyId = decodeURIComponent(ackMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const approve = typeof b.approve === "boolean" ? b.approve : undefined
    if (approve === undefined) {
      json(400, { error: "missing_approve", message: "body must include boolean `approve`" })
      return true
    }
    const state = await supervisor.ack(policyId, approve)
    if (!state) {
      json(404, { error: "policy_not_found", policyId })
      return true
    }
    json(200, {
      policyId: state.policyId,
      status: state.status,
      ...(state.commitSha ? { sha: state.commitSha } : {}),
      ...(state.error ? { error: state.error } : {}),
    })
    return true
  }

  // /policies/:id/wait — block until the named completion policy
  // transitions out of watching/queued/gating/nudging (i.e. reaches
  // done/blocked/awaiting-ack/cancelled), then return the full
  // PolicyRunState. Query params: timeoutMs=<n> (default 25000, cap
  // 55000 to stay under typical HTTP client/proxy timeouts; the CLI
  // chains multiple calls for longer budgets). Read-only GET — no auth
  // gate, same policy as the other /sessions read routes.
  const waitMatch = path.match(/^\/policies\/([^/]+)\/wait$/)
  if (!waitMatch) return false
  const policyId = decodeURIComponent(waitMatch[1] ?? "")
  if (!policyId) return false
  if (req.method !== "GET") {
    json(405, { error: "method_not_allowed", message: "GET only" })
    return true
  }

  // Fast 404 when the policy doesn't exist at all — no point blocking.
  const current = supervisor.getStatus(policyId)
  if (!current) {
    json(404, { error: "policy_not_found", policyId })
    return true
  }

  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(
    reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
  )
  const timeoutMs = clampInt(qs.get("timeoutMs"), 25_000, 1_000, 55_000)

  const result = await monitorPolicyWait({
    supervisor,
    policyId,
    timeoutMs,
  })
  // monitorPolicyWait returns `{timedOut:false, state}` on resolution, or
  // `{timedOut:true}` on timeout. Forward the full PolicyRunState for parity
  // with policy_status — including the `awaitingQuestions` enrichment the
  // MCP policy_status tool applies (harness-parity): cross-reference the
  // watched sessions' live awaitingQuestion so a REST caller can tell
  // "stuck on a question" from "still legitimately running".
  if ("timedOut" in result && result.timedOut) {
    json(200, { timedOut: true, policyId })
    return true
  }
  const state = result.state
  if (registry) {
    const awaitingQuestions = state.sessionIds
      .map(id => ({ sessionId: id, desc: registry.get(id) }))
      .filter((s): s is { sessionId: string; desc: NonNullable<ReturnType<typeof registry.get>> } => !!s.desc?.awaitingInput)
      .map(s => ({ sessionId: s.sessionId, question: s.desc.awaitingQuestion }))
    if (awaitingQuestions.length > 0) {
      json(200, { ...state, awaitingQuestions })
      return true
    }
  }
  json(200, state)
  return true
}

/**
 * /tasks routes — the Task ledger's REST surface (human-UI write path).
 * Returns `true` when it handled the request so the dispatcher skips the
 * 404 path.
 *
 *   GET   /tasks                → { boardId, tasks: TaskRecord[] }
 *         ?boardId=&status=&includeClosed=1
 *   POST  /tasks                → 201 TaskRecord (create)
 *   GET   /tasks/:id            → TaskRecord | 404
 *   PATCH /tasks/:id            → 200 { task, verifying? }
 *                                 | 409 { conflict: true, current }
 *                                 | 400 { error }
 *
 * Thin adapters over the same TaskLedger the MCP `task_create/list/claim/
 * update` tools call — no duplicated state-machine logic between the two
 * transports (the /policies pattern). Every write takes/returns `rev`; a
 * CAS miss is 409 with the current record so the caller rebases. There is
 * no separate claim route: a REST claim is `PATCH {rev, owner, status:
 * "in_progress"}` in operator context, which may assign anyone.
 */

/** Plain-object narrow for parsed JSON bodies — a guard, not a cast. */
function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Minimal structural check for a `verify` gate spec arriving over REST —
 *  shell (`command`) or judge (`judge.adapter` + `judge.prompt`). The
 *  ledger reuses the supervisor's GateSpec verbatim, so this only needs to
 *  reject non-gate shapes, not re-validate every field. */
function isGateSpecShape(value: unknown): value is GateSpec {
  if (!isJsonRecord(value)) return false
  if ("judge" in value) {
    return (
      isJsonRecord(value.judge) &&
      typeof value.judge.adapter === "string" &&
      typeof value.judge.prompt === "string"
    )
  }
  return typeof value.command === "string"
}

/** string→string map narrow for `meta`. */
function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isJsonRecord(value) && Object.values(value).every(v => typeof v === "string")
  )
}

/** Structural narrow for a `TaskArtifactLink` arriving over REST — mirrors
 *  `task-tools.ts`'s `taskArtifactLinkSchema` union. */
function isTaskArtifactLink(value: unknown): value is TaskArtifactLink {
  if (!isJsonRecord(value)) return false
  if ("approvalId" in value) return typeof value.approvalId === "string"
  return (
    typeof value.sessionId === "string" &&
    typeof value.key === "string" &&
    typeof value.sha256 === "string"
  )
}

async function handleTasks(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ledger: TaskLedger,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  // HTTP callers are operator context — see the dispatcher comment.
  const caller: TaskCaller = { kind: "operator" }

  const writeResult = (result: TaskWriteResult, createdStatus = 200): void => {
    if (result.ok) {
      json(createdStatus, {
        task: result.task,
        ...(result.verifying ? { verifying: true } : {}),
      })
      return
    }
    if (result.conflict) {
      json(409, { conflict: true, current: result.current })
      return
    }
    json(400, { error: result.error })
  }

  if (path === "/tasks" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const boardId = qs.get("boardId")
    const status = parseTaskStatus(qs.get("status"))
    const includeClosed =
      qs.get("includeClosed") === "1" || qs.get("includeClosed") === "true"
    const filter = {
      ...(boardId !== null ? { boardId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(includeClosed ? { includeClosed } : {}),
    }
    json(200, {
      boardId: ledger.resolveBoardId(caller, boardId ?? undefined),
      tasks: ledger.list(filter, caller),
    })
    return true
  }

  if (path === "/tasks" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!isJsonRecord(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      json(400, { error: "missing_title", message: "body must include a non-empty `title`" })
      return true
    }
    const input: TaskCreateInput = {
      title: body.title,
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(typeof body.boardId === "string" ? { boardId: body.boardId } : {}),
      ...(typeof body.owner === "string" ? { owner: body.owner } : {}),
      ...(Array.isArray(body.blockedBy)
        ? { blockedBy: body.blockedBy.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(isGateSpecShape(body.verify) ? { verify: body.verify } : {}),
      ...(isStringRecord(body.meta) ? { meta: body.meta } : {}),
    }
    const result = ledger.create(input, caller)
    writeResult(result, 201)
    return true
  }

  // /tasks/:id
  const idMatch = path.match(/^\/tasks\/([^/]+)$/)
  if (!idMatch) return false
  const taskId = decodeURIComponent(idMatch[1] ?? "")
  if (!taskId) return false

  if (req.method === "GET") {
    const task = ledger.get(taskId, caller)
    if (!task) {
      json(404, { error: "task_not_found", taskId })
      return true
    }
    json(200, task)
    return true
  }

  if (req.method === "PATCH") {
    const body = await readJsonBody(req)
    if (!isJsonRecord(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body
    if (typeof b.rev !== "number" || !Number.isInteger(b.rev) || b.rev < 0) {
      json(400, { error: "missing_rev", message: "body must include the integer `rev` last read" })
      return true
    }
    if (!ledger.get(taskId, caller)) {
      json(404, { error: "task_not_found", taskId })
      return true
    }
    const status = typeof b.status === "string" ? parseTaskStatus(b.status) : undefined
    if (typeof b.status === "string" && status === undefined) {
      json(400, { error: "invalid_status", message: `unknown status "${b.status}"` })
      return true
    }
    const evidence =
      b.evidence &&
      typeof b.evidence === "object" &&
      "policyId" in b.evidence &&
      typeof b.evidence.policyId === "string"
        ? { policyId: b.evidence.policyId }
        : undefined
    if (
      b.approvalIds !== undefined &&
      !(Array.isArray(b.approvalIds) && b.approvalIds.every(t => typeof t === "string"))
    ) {
      json(400, { error: "invalid_approval_ids", message: "`approvalIds` must be an array of strings" })
      return true
    }
    if (
      b.artifacts !== undefined &&
      !(Array.isArray(b.artifacts) && b.artifacts.every(isTaskArtifactLink))
    ) {
      json(400, {
        error: "invalid_artifacts",
        message: "`artifacts` must be an array of { sessionId, key, sha256 } or { approvalId }",
      })
      return true
    }
    const approvalIds = b.approvalIds as string[] | undefined
    const artifacts = b.artifacts as TaskArtifactLink[] | undefined
    const input: TaskUpdateInput = {
      taskId,
      rev: b.rev,
      ...(status !== undefined ? { status } : {}),
      ...(typeof b.title === "string" ? { title: b.title } : {}),
      ...(typeof b.description === "string" ? { description: b.description } : {}),
      ...(Array.isArray(b.blockedBy)
        ? { blockedBy: b.blockedBy.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(typeof b.owner === "string" || b.owner === null ? { owner: b.owner } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(typeof b.note === "string" ? { note: b.note } : {}),
      ...(approvalIds !== undefined ? { approvalIds } : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
    }
    writeResult(ledger.update(input, caller))
    return true
  }

  json(405, { error: "method_not_allowed", message: "GET or PATCH only" })
  return true
}

/** `defaults.spawn.delegationGate`, read per call; a missing or malformed config gives observe. */
async function resolveDelegationGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<DelegationGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.delegationGate ?? DEFAULT_DELEGATION_GATE_MODE
  } catch {
    return DEFAULT_DELEGATION_GATE_MODE
  }
}

/** `defaults.spawn.stdioMountGate`, read per call; a missing or malformed config gives observe. */
async function resolveStdioMountGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<StdioMountGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.stdioMountGate ?? DEFAULT_STDIO_MOUNT_GATE_MODE
  } catch {
    return DEFAULT_STDIO_MOUNT_GATE_MODE
  }
}

/** `defaults.spawn.profileGate`, read per call; a missing or malformed config gives observe. */
async function resolveProfileGateMode(
  loadCfg: () => Promise<{ defaults?: SpawnDefaultsConfig }> = loadConfig,
): Promise<ProfileGateMode> {
  try {
    return (await loadCfg()).defaults?.spawn?.profileGate ?? DEFAULT_PROFILE_GATE_MODE
  } catch {
    return DEFAULT_PROFILE_GATE_MODE
  }
}

/**
 * /permissions routes — the cross-session permission inbox:
 *   GET  /permissions            → { permissions: [...] } across all sessions
 *                                  (optional ?sessionId=<id> filter)
 *   GET  /permissions/grants     → { grants, unmapped, inputs, delegation, profileUse }:
 *                                  the effective grants derived from the
 *                                  messaging switches and allowPromptFrom,
 *                                  plus the entries no grant expresses, plus
 *                                  the delegation and auth-profile gates'
 *                                  modes and counters.
 *                                  Read-only.
 *   POST /permissions/:id        → { decision, optionId?, scope?, feedback? } approve/deny,
 *                                  or { answers } to submit a multi-field question
 *
 * Mirrors the MCP `permissions_list` / `permissions_respond` tools over the
 * same SessionsRegistry inbox. Each list entry is enriched with the owning
 * session's adapter/title for a self-contained render, and carries the
 * request's raw tool input (`rawInput`) when the driver supplied one.
 */
async function handlePermissions(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: SessionsRegistry,
  messagingDefaultsFor: () => Promise<ResolvedMessagingDefaults> = resolveMessagingDefaults,
  operatorDelegatesFor: () => Promise<string[]> = resolveOperatorDelegates,
  delegationGateModeFor: () => Promise<DelegationGateMode> = resolveDelegationGateMode,
  profileGateModeFor: () => Promise<ProfileGateMode> = resolveProfileGateMode,
  stdioMountGateModeFor: () => Promise<StdioMountGateMode> = resolveStdioMountGateMode,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/permissions" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sessionId = qs.get("sessionId") ?? undefined
    const permissions = registry
      .listPendingPermissions(sessionId ? { sessionId } : undefined)
      .map(p => enrichPermission(p, registry))
    json(200, { permissions })
    return true
  }

  if (path === "/permissions/grants" && req.method === "GET") {
    const [messaging, operatorDelegates, delegationGateMode, profileGateMode, stdioMountGateMode] =
      await Promise.all([
        messagingDefaultsFor(),
        operatorDelegatesFor(),
        delegationGateModeFor(),
        profileGateModeFor(),
        stdioMountGateModeFor(),
      ])
    const report = deriveEffectiveGrants({
      messaging: {
        allowSiblings: messaging.allowSiblings,
        allowSameWorkspace: messaging.allowSameWorkspace,
        peerGroups: messaging.peerGroups.map(g => [...g]),
        peerBinding: messaging.peerBinding,
      },
      operatorDelegates,
      sessions: registry.list().map(d => ({
        id: d.id,
        ...(d.operatorLabel ? { operatorLabel: d.operatorLabel } : {}),
        ...(d.allowPromptFrom ? { allowPromptFrom: d.allowPromptFrom } : {}),
      })),
    })
    json(200, {
      ...report,
      // The explicit grants as the operator wrote them, beside the derived
      // list above.
      configured: messaging.grants,
      delegation: delegationReport(delegationGateMode ?? DEFAULT_DELEGATION_GATE_MODE),
      profileUse: profileReport(profileGateMode ?? DEFAULT_PROFILE_GATE_MODE),
      stdioMounts: stdioMountReport(stdioMountGateMode ?? DEFAULT_STDIO_MOUNT_GATE_MODE),
    })
    return true
  }

  const idMatch = path.match(/^\/permissions\/([^/]+)$/)
  if (idMatch && req.method === "POST") {
    const id = decodeURIComponent(idMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const answers =
      b.answers && typeof b.answers === "object" && !Array.isArray(b.answers)
        ? (b.answers as AgentPromptAnswers)
        : undefined
    if (b.answers !== undefined && !answers) {
      json(400, { error: "invalid_answers", message: "body.answers must be an object keyed by field id" })
      return true
    }
    const decision = b.decision ?? (answers ? "approve" : undefined)
    if (decision !== "approve" && decision !== "deny") {
      json(400, {
        error: "invalid_decision",
        message: 'body.decision must be "approve" or "deny"',
      })
      return true
    }
    const optionId = typeof b.optionId === "string" ? b.optionId : undefined
    const scope = b.scope === "always" || b.scope === "once" ? b.scope : undefined
    const feedback = typeof b.feedback === "string" ? b.feedback : undefined
    const result = await registry.respondPermission(id, {
      decision,
      ...(answers ? { answers } : {}),
      ...(optionId ? { optionId } : {}),
      ...(scope ? { scope } : {}),
      ...(feedback ? { feedback } : {}),
    })
    if (!result.ok) {
      const status =
        result.error === "not_found" || result.error === "session_gone"
          ? 404
          : result.error === "invalid_answers"
            ? 400
            : 409
      json(status, { error: result.error, message: result.message })
      return true
    }
    json(200, {
      ok: true,
      id,
      sessionId: result.permission.sessionId,
      decision: result.decision,
      ...(result.optionId ? { optionId: result.optionId } : {}),
    })
    return true
  }

  if (path === "/permissions" || idMatch) {
    json(405, { error: "method_not_allowed", message: "GET /permissions or POST /permissions/:id" })
    return true
  }
  return false
}

/** Enrich a raw PendingPermission with the owning session's adapter/title/age
 *  so a REST/MCP list entry is self-contained. */
function enrichPermission(
  p: import("./sessions.js").PendingPermission,
  registry: SessionsRegistry,
): Record<string, unknown> {
  const desc = registry.get(p.sessionId)
  const ageMs = Date.now() - new Date(p.requestedAt).getTime()
  return {
    ...p,
    ...(desc?.adapterSlug ? { adapter: desc.adapterSlug } : {}),
    ...(desc?.label ? { sessionLabel: desc.label } : {}),
    ...(desc?.command ? { sessionTitle: desc.command } : {}),
    ageMs: ageMs >= 0 ? ageMs : 0,
  }
}

/**
 * /pairings routes — E2E daemon pairing (design: DESIGN §6):
 *   POST   /pairings/offer         → { ttlMinutes?, rendezvous? } mint offer
 *                                    → { url, fingerprint, rendezvous,
 *                                        rendezvousIsHostedDefault, expiresAt }
 *   GET    /pairings               → { pairings: [...] } (persisted only)
 *   GET    /pairings/pending       → { pending: [...] } (awaiting confirm)
 *   POST   /pairings/confirm       → { target } promote a pending pairing
 *   POST   /pairings/decline       → { target } drop a pending pairing
 *   DELETE /pairings/:fingerprint  → revoke by fingerprint (or name);
 *                                    `?force=1` keeps no tombstone
 *   POST   /pairings/purge-revoked → { target? } drop tombstones now (one, or all)
 *
 * Mirrors the MCP `pair_offer` / `pair_list` / `pair_revoke` tools over the same
 * registry. Imitates the /permissions surface from #308.
 */
async function handlePairings(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: PairingRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/pairings/offer" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const ttlMinutes = typeof b.ttlMinutes === "number" ? b.ttlMinutes : undefined
    const rendezvous = typeof b.rendezvous === "string" ? b.rendezvous : undefined
    const host = b.host === true
    try {
      const offer = await registry.createOffer({
        ...(ttlMinutes ? { ttlMs: ttlMinutes * 60_000 } : {}),
        ...(rendezvous ? { rendezvousUrl: rendezvous } : {}),
        ...(host ? { scope: "host" } : {}),
      })
      json(200, {
        url: offer.url,
        fingerprint: offer.fingerprint,
        rendezvous: offer.rendezvousUrl,
        rendezvousIsHostedDefault: offer.rendezvousIsHostedDefault,
        expiresAt: new Date(offer.exp * 1000).toISOString(),
        ...(offer.scope ? { scope: offer.scope } : {}),
      })
    } catch (err) {
      json(400, {
        error: "offer_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/pairings" && req.method === "GET") {
    const pairings = (await registry.list()).map(p => ({
      name: p.name,
      fingerprint: p.fingerprint,
      createdAt: p.createdAt,
      lastSeen: p.lastSeen,
      rendezvous: p.rendezvousUrl,
      ...(p.legacy ? { legacy: true } : {}),
      ...(p.scope ? { scope: p.scope } : {}),
    }))
    json(200, { pairings })
    return true
  }

  if (path === "/pairings/pending" && req.method === "GET") {
    json(200, { pending: await registry.listPending() })
    return true
  }

  if ((path === "/pairings/confirm" || path === "/pairings/decline") && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const target = typeof b.target === "string" ? b.target : ""
    if (!target) {
      json(400, {
        error: "missing_target",
        message: "pass { target } (short code or full fingerprint; never a client name)",
      })
      return true
    }
    const result =
      path === "/pairings/confirm"
        ? await registry.confirmPending(target)
        : await registry.declinePending(target)
    if (!result.ok) {
      json(
        result.reason === "ambiguous" ? 409 : 404,
        { error: result.reason, message: result.message },
      )
      return true
    }
    json(
      200,
      path === "/pairings/confirm"
        ? { ok: true, confirmed: target }
        : { ok: true, declined: target },
    )
    return true
  }

  if (path === "/pairings/purge-revoked" && req.method === "POST") {
    if (!registry.purgeRevoked) {
      json(501, { error: "not_supported", message: "this pairing registry cannot purge revoked pairings" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const target = typeof b.target === "string" && b.target.trim() ? b.target.trim() : undefined
    const purged = await registry.purgeRevoked(target)
    if (target && purged.length === 0) {
      json(404, { error: "not_found", message: `no revoked pairing matched "${target}"` })
      return true
    }
    json(200, { ok: true, purged })
    return true
  }

  const fpMatch = path.match(/^\/pairings\/([^/]+)$/)
  if (fpMatch && req.method === "DELETE") {
    const target = decodeURIComponent(fpMatch[1] ?? "")
    const forceParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("force")
    const force = forceParam === "1" || forceParam === "true"
    const revoked = await registry.revoke(target, force ? { force: true } : undefined)
    if (!revoked) {
      json(404, { error: "not_found", message: `no pairing matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target, ...(force ? { force: true } : {}) })
    return true
  }

  if (
    path === "/pairings" ||
    path === "/pairings/offer" ||
    path === "/pairings/pending" ||
    path === "/pairings/confirm" ||
    path === "/pairings/decline" ||
    fpMatch
  ) {
    json(405, {
      error: "method_not_allowed",
      message:
        "POST /pairings/offer · GET /pairings · GET /pairings/pending · " +
        "POST /pairings/confirm · POST /pairings/decline · DELETE /pairings/:fingerprint[?force=1] · POST /pairings/purge-revoked",
    })
    return true
  }
  return false
}

/**
 * /devices routes — a device view over the pairing registry, plus (PR-C)
 * registered hosts:
 *   GET    /devices               → { devices: [...] } (role/kind/online on
 *                                    top of each pairing/host record)
 *   PATCH  /devices/:fingerprint   → { name } rename
 *   DELETE /devices/:fingerprint   → revoke by fingerprint (or name)
 *   POST   /devices/add            → { offerUrl, name? } register a host from
 *                                    a `--host`-scoped offer URL → { ok,
 *                                    fingerprint, name, rendezvousUrl } or
 *                                    400 `{error,message}` (mirrors POST
 *                                    /pairings/offer's error shape). 404s
 *                                    with a "no host registry wired" message
 *                                    when `hosts` wasn't passed.
 *   POST   /devices/:id/exec       → { method?, path, headers?, bodyBase64? }
 *                                    forward one HTTP request to a
 *                                    registered host over its E2E channel →
 *                                    { status, headers, bodyBase64 } (the
 *                                    body is arbitrary bytes, so it's
 *                                    base64-encoded on the wire both ways).
 *                                    404s the same way as /devices/add when
 *                                    no host registry is wired.
 *   POST   /devices/:id/exec-stream/<subpath>  (DEVICES-PLAN item 2) — raw
 *                                    streaming counterpart of /exec: no JSON
 *                                    envelope, the request body is forwarded
 *                                    verbatim as `/<subpath>` and the
 *                                    response is RELAYED chunk-by-chunk
 *                                    (never buffered) — required for the
 *                                    device-inference chat/completions SSE
 *                                    stream. The real forwarded method rides
 *                                    in `x-agentproto-forward-method`
 *                                    (`GET`|`POST`) since the outer verb is
 *                                    always POST, so this always passes the
 *                                    bearer gate below regardless of which
 *                                    method it's asking the host for. Same
 *                                    404 as /exec when no host registry is
 *                                    wired.
 *
 * A separate route family, `/device-spawn/*` (DEVICES-PLAN PR-D,
 * `handleDeviceSpawn` below), is the RECEIVING side of the above: it lives
 * on the device being spawned ONTO (not the controller driving it), self-
 * proxies this daemon's own `/mcp` + `/sessions/:id/events/stream` for a
 * paired HOST-scoped controller, and is gated by `features.deviceSpawnAllow`
 * (`agentproto devices allow-spawn on|off`) rather than anything in this
 * function.
 *
 * Mirrors the MCP `device_list` / `device_rename` / `device_revoke` /
 * `device_add` tools.
 */
async function handleDevices(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: PairingRegistry,
  hostRegistry?: HostRegistry,
  joinTokens?: JoinTokenRegistry,
  // BOOTSTRAP P7a — the session registry, so `POST /devices/:id/sessions/
  // :sessionId/prompt` can resolve a controller id to its mapped host id.
  devicePromptSessions?: DevicePromptSessionsLike,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const devices = createDeviceRegistry(registry, hostRegistry, getDeviceAccessStore())

  if (path === "/devices" && req.method === "GET") {
    const qs = new URLSearchParams((req.url ?? "").split("?")[1] ?? "")
    const includeEnded = ["1", "true"].includes(qs.get("includeEnded") ?? "")
    json(200, { devices: await devices.list({ includeEnded }) })
    return true
  }

  if (path === "/devices/add" && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const offerUrl = typeof b.offerUrl === "string" ? b.offerUrl : ""
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : undefined
    if (!offerUrl) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "offerUrl"' })
      return true
    }
    try {
      const result = await hostRegistry.add(offerUrl, name)
      json(200, { ok: true, ...result })
    } catch (err) {
      json(400, { error: "add_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const execMatch = path.match(/^\/devices\/([^/]+)\/exec$/)
  if (execMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(execMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const reqPath = typeof b.path === "string" ? b.path : ""
    if (!reqPath) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "path"' })
      return true
    }
    const method = typeof b.method === "string" && b.method ? b.method : "GET"
    const headers =
      b.headers && typeof b.headers === "object" ? (b.headers as Record<string, string>) : undefined
    const bodyBase64 = typeof b.bodyBase64 === "string" ? b.bodyBase64 : undefined
    try {
      const res2 = await hostRegistry.forwardHttp(target, {
        method,
        path: reqPath,
        ...(headers ? { headers } : {}),
        ...(bodyBase64 ? { body: new Uint8Array(Buffer.from(bodyBase64, "base64")) } : {}),
      })
      json(200, {
        status: res2.status,
        headers: res2.headers,
        bodyBase64: Buffer.from(res2.body).toString("base64"),
      })
    } catch (err) {
      json(502, { error: "exec_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /devices/:id/exec-stream/<subpath> — streaming counterpart of
  // /exec (DEVICES-PLAN item 2), for a target whose RESPONSE must be relayed
  // as it arrives (the device-inference chat/completions SSE, most notably)
  // instead of buffered-then-base64'd. The outer HTTP verb is ALWAYS POST —
  // same reasoning as /exec's own JSON-wrapped `method` field: this must
  // ALWAYS pass the bearer gate below, whatever the underlying forwarded
  // request's method is, rather than a caller dodging it by asking for an
  // (outer) GET. The REAL method rides in `x-agentproto-forward-method`;
  // the raw request body (unwrapped — no JSON envelope, no base64) is piped
  // straight through to the host. `<subpath>` becomes the forwarded
  // `/<subpath>` — this is what `llm-endpoint`'s device-endpoint routing
  // (`<id>@<device>` in the model string) targets, landing on the OTHER
  // daemon's own `/device-inference/*` (see http-server.ts's
  // `handleDeviceInference`).
  const execStreamMatch = path.match(/^\/devices\/([^/]+)\/exec-stream\/(.+)$/)
  if (execStreamMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(execStreamMatch[1] ?? "")
    const subPath = execStreamMatch[2] ?? ""
    const forwardMethodRaw = (req.headers["x-agentproto-forward-method"] ?? "").toString().toUpperCase()
    if (forwardMethodRaw !== "GET" && forwardMethodRaw !== "POST") {
      json(400, {
        error: "bad_request",
        message: 'request must include header "x-agentproto-forward-method: GET" or "POST"',
      })
      return true
    }

    const HOP_BY_HOP = new Set([
      "connection",
      "keep-alive",
      "transfer-encoding",
      "upgrade",
      "host",
      "content-length",
      "authorization",
      "x-agentproto-forward-method",
    ])
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue
      headers[k] = Array.isArray(v) ? v.join(", ") : v
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const bodyBuf = Buffer.concat(chunks)

    let streamRes: { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> }
    try {
      streamRes = await hostRegistry.forwardHttpStream(target, {
        method: forwardMethodRaw,
        path: `/${subPath}`,
        headers,
        ...(bodyBuf.length > 0 ? { body: new Uint8Array(bodyBuf) } : {}),
      })
    } catch (err) {
      json(502, {
        error: "exec_stream_failed",
        message: err instanceof Error ? err.message : String(err),
      })
      return true
    }
    res.writeHead(streamRes.status, streamRes.headers)
    Readable.fromWeb(streamRes.body as unknown as NodeWebReadableStream<Uint8Array>).pipe(res)
    return true
  }

  // Join tokens (SANDBOX-VISIBILITY-JOIN): mint/list/revoke a long-lived,
  // reusable credential a box daemon's AGENTPROTO_JOIN reads to auto-register
  // as a host — see join-token-registry.ts. 404s the same way as
  // /devices/add when no join-token registry is wired.
  if (path === "/devices/join-tokens" && req.method === "POST") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const name = typeof b.name === "string" ? b.name.trim() : ""
    if (!name) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "name"' })
      return true
    }
    const ttlMs = typeof b.ttlMs === "number" ? b.ttlMs : undefined
    const maxUses = typeof b.maxUses === "number" ? b.maxUses : undefined
    const rendezvousUrl = typeof b.rendezvousUrl === "string" ? b.rendezvousUrl : undefined
    try {
      const created = await joinTokens.create({
        name,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(maxUses !== undefined ? { maxUses } : {}),
        ...(rendezvousUrl ? { rendezvousUrl } : {}),
      })
      json(200, created)
    } catch (err) {
      json(400, { error: "create_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  if (path === "/devices/join-tokens" && req.method === "GET") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    json(200, { tokens: await joinTokens.list() })
    return true
  }

  const joinTokenIdMatch = path.match(/^\/devices\/join-tokens\/([^/]+)$/)
  if (joinTokenIdMatch && req.method === "DELETE") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    const target = decodeURIComponent(joinTokenIdMatch[1] ?? "")
    const revoked = await joinTokens.revoke(target)
    if (!revoked) {
      json(404, { error: "not_found", message: `no join token matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target })
    return true
  }

  // Device sessions (SANDBOX-VISIBILITY-JOIN): a read-only forward of a
  // registered host's own /sessions[/:id/output], over the same
  // forwardHttp() `/devices/:id/exec` already uses. The HTTP twin of the
  // `device_sessions` MCP tool.
  // A `stale`/`capturedAt` forward (SANDBOX-VISIBILITY-JOIN #3 — the host
  // went offline, this is the last-known-good `/sessions*` snapshot, see
  // device-registry.ts's `forwardHttp`) merges those two fields into the
  // JSON body — same shape the `device_sessions` MCP tool already returns —
  // rather than a header, so a plain JSON consumer (the VS Code Devices
  // view included) sees it without inspecting response headers.
  function writeDeviceSessionsResponse(res2: ForwardHttpResponse): void {
    if (!res2.stale) {
      res.writeHead(res2.status, { "content-type": "application/json" })
      res.end(Buffer.from(res2.body))
      return
    }
    let merged: unknown
    try {
      const parsed: unknown = JSON.parse(Buffer.from(res2.body).toString("utf8"))
      merged =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, unknown>), stale: true, capturedAt: res2.capturedAt }
          : { stale: true, capturedAt: res2.capturedAt, value: parsed }
    } catch {
      merged = { stale: true, capturedAt: res2.capturedAt }
    }
    res.writeHead(res2.status, { "content-type": "application/json" })
    res.end(JSON.stringify(merged))
  }

  const deviceSessionsMatch = path.match(/^\/devices\/([^/]+)\/sessions$/)
  if (deviceSessionsMatch && req.method === "GET") {
    const target = decodeURIComponent(deviceSessionsMatch[1] ?? "")
    try {
      const res2 = await devices.forwardHttp(target, { method: "GET", path: "/sessions" })
      writeDeviceSessionsResponse(res2)
    } catch (err) {
      json(502, { error: "forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const deviceSessionOutputMatch = path.match(/^\/devices\/([^/]+)\/sessions\/([^/]+)\/output$/)
  if (deviceSessionOutputMatch && req.method === "GET") {
    const target = decodeURIComponent(deviceSessionOutputMatch[1] ?? "")
    const sessionId = decodeURIComponent(deviceSessionOutputMatch[2] ?? "")
    const reqUrl = req.url ?? ""
    const qs = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?")) : ""
    try {
      const res2 = await devices.forwardHttp(target, { method: "GET", path: `/sessions/${sessionId}/output${qs}` })
      writeDeviceSessionsResponse(res2)
    } catch (err) {
      json(502, { error: "forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // Device session prompt (BOOTSTRAP P4 item 1) — the write counterpart of
  // the two read routes above: POST a turn to a registered host's session,
  // over the same E2E forward. `?wait=true` blocks until the prompted turn
  // drains (see promptHostSession); default fire-and-forget. The host-side
  // gates (host-scoped pairing + deviceSpawnAllow) live on the HOST's
  // /device-prompt route — this controller route only needs a registered
  // host to forward to.
  const deviceSessionPromptMatch = path.match(/^\/devices\/([^/]+)\/sessions\/([^/]+)\/prompt$/)
  if (deviceSessionPromptMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(deviceSessionPromptMatch[1] ?? "")
    const sessionId = decodeURIComponent(deviceSessionPromptMatch[2] ?? "")
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const b = body && typeof body === "object" ? body : {}
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
    try {
      const result = await promptDeviceSession(hostRegistry, devicePromptSessions, target, sessionId, {
        prompt: b["prompt"],
        interrupt: b["interrupt"] === true,
        force: b["force"] === true,
        wait: ["1", "true"].includes(qs.get("wait") ?? ""),
        ...(qs.get("waitPollMs") ? { pollMs: Number(qs.get("waitPollMs")) } : {}),
        ...(qs.get("maxWaitMs") ? { maxWaitMs: Number(qs.get("maxWaitMs")) } : {}),
      })
      json(result.ok ? 200 : result.status ?? 400, result)
    } catch (err) {
      json(502, { error: "prompt_forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const idMatch = path.match(/^\/devices\/([^/]+)$/)
  if (idMatch && req.method === "PATCH") {
    const target = decodeURIComponent(idMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const name = typeof b.name === "string" ? b.name.trim() : ""
    if (!name) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "name"' })
      return true
    }
    const renamed = await devices.rename(target, name)
    if (!renamed) {
      json(404, { error: "not_found", message: `no device matched "${target}"` })
      return true
    }
    json(200, { ok: true, target, name })
    return true
  }

  if (idMatch && req.method === "DELETE") {
    const target = decodeURIComponent(idMatch[1] ?? "")
    const revoked = await devices.revoke(target)
    if (!revoked) {
      json(404, { error: "not_found", message: `no device matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target })
    return true
  }

  if (path === "/devices" || idMatch) {
    json(405, {
      error: "method_not_allowed",
      message: "GET /devices · PATCH /devices/:fingerprint · DELETE /devices/:fingerprint",
    })
    return true
  }
  return false
}

/**
 * /cron routes:
 *   POST   /cron          → create a new cron job
 *   GET    /cron          → list all cron jobs
 *   GET    /cron/runs     → page through run history
 *   PATCH  /cron/:id      → update or pause/resume a cron job
 *   DELETE /cron/:id      → delete a cron job
 *   POST   /cron/:id/run  → manually fire a cron job
 */
async function handleCron(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  scheduler: import("./cron-scheduler.js").CronScheduler,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/cron" && req.method === "GET") {
    json(200, { jobs: scheduler.list() })
    return true
  }

  if (path === "/cron/runs" && req.method === "GET") {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams
    const rawLimit = params.get("limit")
    const limit = rawLimit === null ? undefined : Number(rawLimit)
    try {
      json(200, scheduler.runs({
        jobId: params.get("jobId") ?? undefined,
        limit,
        cursor: params.get("cursor") ?? undefined,
      }))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      json(message.includes("not found") ? 404 : 400, { error: "runs_failed", message })
    }
    return true
  }

  if (path === "/cron" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const schedule = typeof b.schedule === "string" ? b.schedule : ""
    if (!schedule) {
      json(400, { error: "missing_schedule" })
      return true
    }
    const action = b.action
    if (!action || typeof action !== "object") {
      json(400, { error: "missing_action" })
      return true
    }
    if (b.notify !== undefined && b.notify !== "always" && b.notify !== "onFailure") {
      json(400, { error: "invalid_body", message: 'notify must be "always" or "onFailure"' })
      return true
    }
    try {
      const job = await scheduler.create({
        label: typeof b.label === "string" ? b.label : undefined,
        schedule,
        timezone: typeof b.timezone === "string" ? b.timezone : undefined,
        recurring: typeof b.recurring === "boolean" ? b.recurring : true,
        action: action as import("./cron-scheduler.js").CronAction,
        ...(b.notify !== undefined
          ? { notify: b.notify as import("./cron-scheduler.js").CronNotify }
          : {}),
        // This route is gated by the operator token (or an allowlisted
        // Origin) and carries no session identity, so the creator is always
        // the operator. `agentproto cron add` and other operator clients
        // create jobs here.
        createdBy: { kind: "operator" },
      })
      json(201, job)
    } catch (err) {
      json(400, {
        error: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /cron/:id/run — manual fire
  const runMatch = path.match(/^\/cron\/([^/]+)\/run$/)
  if (runMatch && req.method === "POST") {
    const jobId = decodeURIComponent(runMatch[1] ?? "")
    try {
      const result = await scheduler.run(jobId)
      json(200, { jobId, result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("not found") ? 404 : 500
      json(status, { error: "run_failed", message: msg })
    }
    return true
  }

  // /cron/:id
  const idMatch = path.match(/^\/cron\/([^/]+)$/)
  if (!idMatch) return false
  const jobId = decodeURIComponent(idMatch[1] ?? "")

  if (req.method === "GET") {
    const job = scheduler.get(jobId)
    if (!job) {
      json(404, { error: "job_not_found", jobId })
      return true
    }
    json(200, job)
    return true
  }

  if (req.method === "DELETE") {
    try {
      scheduler.delete(jobId)
      json(200, { ok: true, jobId })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(404, { error: "job_not_found", message: msg })
    }
    return true
  }

  if (req.method === "PATCH") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const allowed = new Set(["schedule", "label", "timezone", "recurring", "active", "action", "notify"])
    if (Object.keys(b).some(key => !allowed.has(key)) ||
        (b.schedule !== undefined && (typeof b.schedule !== "string" || !b.schedule)) ||
        (b.label !== undefined && b.label !== null && typeof b.label !== "string") ||
        (b.timezone !== undefined && b.timezone !== null && typeof b.timezone !== "string") ||
        (b.recurring !== undefined && typeof b.recurring !== "boolean") ||
        (b.active !== undefined && typeof b.active !== "boolean") ||
        (b.notify !== undefined && b.notify !== null && b.notify !== "always" && b.notify !== "onFailure") ||
        (b.action !== undefined && (!b.action || typeof b.action !== "object" || Array.isArray(b.action)))) {
      json(400, { error: "invalid_body" })
      return true
    }
    try {
      const job = await scheduler.update(jobId, b as import("./cron-scheduler.js").CronUpdate)
      json(200, job)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      json(message.includes("not found") ? 404 : 400, { error: "update_failed", message })
    }
    return true
  }

  return false
}

/**
 * /routine-defs routes:
 *   POST /routine-defs/:id/trigger → fire an AIP-41 routine's target
 *   immediately, bypassing its schedule (mirrors POST /cron/:id/run).
 *   POST /routine-defs/:ref/enabled {enabled} → turn an installed app's routine on or off
 *   (`routine_set_enabled`; `:ref` is the URL-encoded `<appId>/<id>`).
 *   POST /routine-defs/reconcile → re-scan `.routines/*` and
 *   register/update/remove live cron jobs to match (the boot-time pass,
 *   callable on demand — see `routine_reconcile` in orchestration-tools.ts).
 *
 * Mounted at a different prefix than /routines (the AIP-41 registrar
 * listing) on purpose — see routine-registrar.ts SPEC note.
 */
async function handleRoutineDefs(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registrar: import("./routine-registrar.js").RoutineRegistrar,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/routine-defs/reconcile" && req.method === "POST") {
    try {
      const result = await registrar.reconcile()
      json(200, result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(500, { error: "reconcile_failed", message: msg })
    }
    return true
  }

  const enabledMatch = path.match(/^\/routine-defs\/([^/]+)\/enabled$/)
  if (enabledMatch && req.method === "POST") {
    const ref = decodeURIComponent(enabledMatch[1] ?? "")
    const body = (await readJsonBody(req)) as { enabled?: unknown } | null
    if (typeof body?.enabled !== "boolean") {
      json(400, { error: "invalid_enabled", message: "body must be { enabled: boolean }" })
      return true
    }
    try {
      json(200, { ref, enabled: body.enabled, ...(await registrar.setAppRoutineEnabled(ref, body.enabled)) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      json(msg.includes("not found") ? 404 : 500, { error: "set_enabled_failed", message: msg })
    }
    return true
  }

  const triggerMatch = path.match(/^\/routine-defs\/([^/]+)\/trigger$/)
  if (triggerMatch && req.method === "POST") {
    const routineId = decodeURIComponent(triggerMatch[1] ?? "")
    try {
      const result = await registrar.trigger(routineId)
      json(200, { routineId, ...result })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const status = msg.includes("not found") ? 404 : 500
      json(status, { error: "trigger_failed", message: msg })
    }
    return true
  }

  return false
}


interface InboundTrace {
  deliveryId?: string
}

/** Runs an inbound handler and journals the outcome. The cause is read from the
 *  response's own JSON `error`/`action` code (never the body text); a throw is
 *  answered 500 here and journaled with its message as the cause. */
async function journaledInbound(
  journal: InboundJournal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  run: (trace: InboundTrace) => Promise<void>,
): Promise<void> {
  const trace: InboundTrace = {}
  if (!journal) {
    await run(trace)
    return
  }
  const startedAt = Date.now()
  let cause = "ok"
  const origEnd = res.end.bind(res) as (...a: unknown[]) => ServerResponse
  ;(res as { end: unknown }).end = (...args: unknown[]): ServerResponse => {
    const chunk = args[0]
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
      try {
        const parsed = JSON.parse(chunk.toString()) as { error?: unknown; action?: unknown }
        if (typeof parsed.error === "string") cause = parsed.error
        else if (typeof parsed.action === "string") cause = parsed.action
      } catch {
        // non-JSON body: keep the default cause
      }
    }
    return origEnd(...args)
  }
  let thrown: string | undefined
  try {
    await run(trace)
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err)
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "inbound_handler_failed" }))
    } else if (!res.writableEnded) {
      res.end()
    }
  }
  const status = res.statusCode
  journal.record({
    ts: startedAt,
    route,
    ...(trace.deliveryId ?? deliveryIdFromHeaders(req.headers)
      ? { id: trace.deliveryId ?? deliveryIdFromHeaders(req.headers) }
      : {}),
    status,
    cause: thrown !== undefined ? `handler_exception: ${thrown.slice(0, 200)}` : cause,
    origin: originForStatus(status),
    latencyMs: Date.now() - startedAt,
  })
}

interface InboundHandlerDeps {
  sentinelInbound?: (
    hookKey: string,
    req: { rawBody: string; headers: Record<string, string | string[] | undefined> },
  ) => ReturnType<typeof handleSentinelInbound>
  routeInboundMessage?: RuntimeHttpServerOptions["routeInboundMessage"]
  permissionCallbacks?: RuntimeHttpServerOptions["permissionCallbacks"]
  endpointStore?: InboundEndpointStore
  /** Filled by the handler so the journal line carries the delivery id. */
  trace?: InboundTrace
  checkSessionsToken: (req: IncomingMessage) => "ok" | "missing" | "bad"
  rejectUnauthorizedSession: (req: IncomingMessage, res: ServerResponse, reason: "missing" | "bad") => void
  /** True when the request reached the daemon through the public entry. */
  isPublicRequest: (req: IncomingMessage) => boolean
}

// Provider-agnostic raw-body push ingress. Mirrors `readJsonBody` but preserves
// bytes for HMAC verification. Cap: 1 MB (expand later if large media pre-signed URLs arrive).
async function readRawBody(req: IncomingMessage): Promise<{ ok: true; raw: string } | { ok: false; status: number; error: string }> {
  const MAX_RAW_BODY_BYTES = 1_024 * 1_024
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer)
    total += buf.length
    if (total > MAX_RAW_BODY_BYTES) {
      return { ok: false, status: 413, error: "payload_too_large" }
    }
    chunks.push(buf)
  }
  return { ok: true, raw: Buffer.concat(chunks).toString("utf8") }
}

function isInboundRouteMode(mode: string): mode is InboundRouteMode {
  return mode === "spawn" || mode === "route" || mode === "route-or-spawn"
}

async function handleNativeInbound(
  req: IncomingMessage,
  res: ServerResponse,
  deps: InboundHandlerDeps,
): Promise<void> {
  // Push-ingress counterpart to inbound-watcher.ts's poll loop —
  // same bearer gate as the other mutating routes since this lets
  // a caller inject a user turn into a live session.
  const gate = deps.checkSessionsToken(req)
  if (gate !== "ok") {
    deps.rejectUnauthorizedSession(req, res, gate)
    return
  }
  const body = (await readJsonBody(req)) as {
    alias?: unknown
    source?: unknown
    contact_ref?: unknown
    display_name?: unknown
    surface?: unknown
    text?: unknown
    messages?: unknown
    mode?: unknown
  } | null
  if (!body || typeof body.alias !== "string" || !body.alias) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_alias" }))
    return
  }
  if (typeof body.source !== "string" || !body.source) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_source" }))
    return
  }
  if (typeof body.contact_ref !== "string" || !body.contact_ref) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_contact_ref" }))
    return
  }
  if (typeof body.text !== "string" || !body.text) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_text" }))
    return
  }
  if (body.display_name !== undefined && typeof body.display_name !== "string") {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_display_name" }))
    return
  }
  if (body.surface !== undefined && typeof body.surface !== "string") {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_surface" }))
    return
  }
  let mode: InboundRouteMode = "route-or-spawn"
  if (body.mode !== undefined) {
    if (!isInboundRouteMode(String(body.mode))) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "invalid_mode",
          message: `mode must be one of "spawn", "route", "route-or-spawn", got ${JSON.stringify(body.mode)}.`,
        })
      )
      return
    }
    mode = body.mode as InboundRouteMode
  }
  if (!deps.routeInboundMessage) {
    res.writeHead(501, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "inbound_routing_not_configured",
        message:
          "POST /inbound is not enabled — the daemon was started " +
          "without a routeInboundMessage handler. The host must " +
          "wire `routeInboundMessage` in createGateway.",
      })
    )
    return
  }
  const msg: InboundMessage = {
    alias: body.alias,
    source: body.source,
    contactRef: body.contact_ref,
    text: body.text,
    // Attribution is opt-in — an absent field must not exist on the message
    // at all, or attributeInboundText would prefix every 1:1 turn.
    ...(typeof body.display_name === "string" ? { displayName: body.display_name } : {}),
    ...(typeof body.surface === "string" ? { surface: body.surface } : {}),
    ...(Array.isArray(body.messages)
      ? { messages: body.messages }
      : {}),
  }
  const result = await deps.routeInboundMessage(msg, mode)
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(result))
}

function inboundRequestHeaders(req: IncomingMessage): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    out[k] = v
  }
  return out
}

async function handleProviderInbound(
  req: IncomingMessage,
  res: ServerResponse,
  slug: string,
  deps: InboundHandlerDeps,
): Promise<void> {
  // "sentinel" dialect: `/inbound/sentinel-<hookKey>` is a push-provider hook.
  // Signature-gated by the provider (never the bearer). The `sentinel-` slug
  // prefix is reserved once sentinel ingress is enabled; an unknown key
  // answers the same generic 404 as any unknown endpoint (nothing echoed).
  if (slug.startsWith("sentinel-") && deps.sentinelInbound) {
    const rawResult = await readRawBody(req)
    if (!rawResult.ok) {
      res.writeHead(rawResult.status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: rawResult.error }))
      return
    }
    const result = await deps.sentinelInbound(slug.slice("sentinel-".length), {
      rawBody: rawResult.raw,
      headers: inboundRequestHeaders(req),
    })
    if (result) {
      res.writeHead(result.status, { "content-type": "application/json" })
      res.end(JSON.stringify(result.body))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  if (!deps.endpointStore) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  const endpoint = deps.endpointStore.get(slug)
  if (!endpoint || !endpoint.enabled) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  const rawResult = await readRawBody(req)
  if (!rawResult.ok) {
    res.writeHead(rawResult.status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: rawResult.error }))
    return
  }
  const rawBody = rawResult.raw

  if (endpoint.secret) {
    const verified = verifyInboundSignature(endpoint.provider, {
      rawBody,
      headers: inboundRequestHeaders(req),
      secret: endpoint.secret,
      nowMs: Date.now(),
    })
    if (!verified.ok) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "bad_signature", reason: verified.reason }))
      return
    }
  } else {
    // No secret: the endpoint is unsigned. It is never served on the public
    // entry (a request that crossed a tunnel/proxy), whether it is a legacy
    // endpoint awaiting a secret or an explicit `insecure` one.
    if (deps.isPublicRequest(req)) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "signature_required" }))
      return
    }
    const gate = deps.checkSessionsToken(req)
    if (gate !== "ok") {
      deps.rejectUnauthorizedSession(req, res, gate)
      return
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_json" }))
    return
  }

  if (
    deps.permissionCallbacks &&
    endpoint.provider === "telegram" &&
    endpoint.secret &&
    endpoint.alias === deps.permissionCallbacks.alias
  ) {
    const outcome = await deps.permissionCallbacks.handleUpdate(parsed)
    if (outcome.handled) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ action: "permission_callback" }))
      return
    }
  }

  const normalized = normalizeInbound(endpoint.provider, parsed, {
    alias: endpoint.alias,
    sourceOverride: endpoint.source,
  })

  if (!normalized.ok) {
    switch (normalized.error) {
      case "no_text":
      case "bot_or_self_message":
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ action: "ignored", reason: normalized.error, message: normalized.message }))
        return
      default:
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: normalized.error }))
        return
    }
  }

  if ("challenge" in normalized) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ challenge: normalized.challenge }))
    return
  }

  let mode: InboundRouteMode = endpoint.mode
  const urlStr = req.url ?? ""
  const queryStart = urlStr.indexOf("?")
  const modeParam = queryStart >= 0 ? new URLSearchParams(urlStr.slice(queryStart + 1)).get("mode") : null
  if (modeParam) {
    if (!isInboundRouteMode(modeParam)) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "invalid_mode",
          message: `mode must be one of "spawn", "route", "route-or-spawn", got ${JSON.stringify(modeParam)}.`,
        })
      )
      return
    }
    mode = modeParam
  }

  if (normalized.providerMessageId) {
    if (deps.trace && !deps.trace.deliveryId) deps.trace.deliveryId = normalized.providerMessageId
    if (!deps.endpointStore.markSeen(slug, normalized.providerMessageId)) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ action: "duplicate" }))
      return
    }
  }

  if (!deps.routeInboundMessage) {
    res.writeHead(501, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "inbound_routing_not_configured",
        message:
          "POST /inbound is not enabled — the daemon was started " +
          "without a routeInboundMessage handler. The host must " +
          "wire `routeInboundMessage` in createGateway.",
      })
    )
    return
  }

  const result = await deps.routeInboundMessage(normalized.msg, mode)
  deps.endpointStore.upsert({
    ...endpoint,
    lastSeenTs: Date.now(),
  })
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(result))
}

/** The daemon's own HTTP origin as seen by THIS request — used to re-bake
 *  live-session's `window.__APP_INIT__.httpBaseUrl` for `GET
 *  /apps/:appId/ui` (see `resolveBuiltinPanelUi`, builtin-apps.ts) rather
 *  than trusting its static snapshot's baked-in default port. Same "assume
 *  http, trust the Host header" shape the daemon already uses to build its
 *  own default origin (`http://127.0.0.1:${port}`, index.ts) — BUT the
 *  daemon is commonly reached through a reverse proxy or tunnel (cloudflared,
 *  ngrok, a VS Code port-forward, …) that terminates TLS and forwards
 *  plain HTTP inward, so `req.headers.host` alone would bake in the wrong
 *  scheme. `AGENTPROTO_PUBLIC_HTTP_ORIGIN` lets the host pin the exact
 *  public origin when it's known ahead of time (short-circuits everything
 *  else); otherwise `X-Forwarded-Proto` is sniffed so a proxied `https`
 *  front door doesn't get rewritten as `http` in the served page. */
export function requestHttpBaseUrl(req: IncomingMessage): string {
  return resolveRequestHttpBaseUrl(req.headers)
}

/** `GET /apps/:appId/ui` — an installed app's `ui.path` html, or (when
 *  `appId` doesn't resolve to an installed app) a builtin panel's html via
 *  `resolveBuiltinPanelUi` — builtins are never persisted to `AppRegistry`
 *  (builtin-apps.ts), so this route would otherwise 404 every one of them.
 *  Either way, the standalone REST bridge is injected so
 *  `window.McpApp.connect()` works with no host iframe (callTool POSTs to
 *  `/apps/:appId/tool-call` via a relative URL that preserves the appId
 *  spelling and any tunnel prefix in the document URL).
 *
 *  Default posture is `frame-ancestors 'self' <frameAncestors>` (defaulting
 *  to `vscode-webview:` and `vscode-file:` — see `DEFAULT_FRAME_ANCESTORS`):
 *  standalone means a top-level tab, so embedding is refused by default
 *  EXCEPT from sources that are structurally unforgeable by a hostile web
 *  page. `'self'` covers the daemon framing its own UI; `vscode-webview:`
 *  covers a VS Code webview panel (e.g. the HTTP-iframe app panel) — its
 *  origin is `vscode-webview://<random-uuid>`, a scheme no ordinary web
 *  page can mint; `vscode-file:` covers the VS Code desktop workbench
 *  document that sits ABOVE that webview in the frame-ancestors chain (CSP
 *  checks every ancestor up to the top, not just the immediate parent), a
 *  scheme only the Electron host process can register. That still closes
 *  the drive-by this header exists for: a hostile *web* page iframing the
 *  UI to drive its `tool-call` bridge cannot present any of these sources.
 *  `x-frame-options` has no allowlist syntax beyond
 *  `SAMEORIGIN`/`DENY` — it cannot express "self or this one scheme" — so
 *  it is only emitted (as `SAMEORIGIN`) when `frameAncestors` is empty and
 *  the CSP list collapses to plain `'self'`; once any extra source widens
 *  the CSP, XFO is omitted rather than emitting a stale `DENY`/`SAMEORIGIN`
 *  that would contradict the CSP the same response just granted. `?embed=1`
 *  drops all frame headers for a proven trusted embedder beyond the
 *  defaults above (see `iframeEmbedAllowed` below) — e.g. an app's own
 *  declared `csp.frameDomains` — the deep-link spelling the builtin
 *  `agentproto_session_chat` widget uses for the `@agentik/session-chat`
 *  app. guardBrowserOrigin and authorize() still gate the route exactly as
 *  for a top-level tab, and the tool-call route the embedded page POSTs to
 *  keeps its own gating, so embedding widens who can *display* the UI, not
 *  what it can do. */
async function handleAppUiPage(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  frameAncestors: readonly string[],
): Promise<void> {
  const app = appRegistry.getApp(appId)
  // `?sessionId=` — only consulted by the live-session builtin
  // (`resolveBuiltinPanelUi`'s doc): the review panel's reviewer-session
  // link deep-links here (`liveSessionUrl`, apps/src/review-panel/ui/
  // render.ts) so the widget boots already pinned instead of self-
  // discovering the newest running session. Handed through RAW —
  // `resolveBuiltinPanelUi` (`isValidDeepLinkSessionId`) is the one that
  // validates it; every other builtin's `resolveBuiltinPanelUi` branch
  // ignores this param entirely.
  const sessionIdParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("sessionId") ?? undefined
  const builtin = app?.ui ? undefined : resolveBuiltinPanelUi(appId, requestHttpBaseUrl(req), sessionIdParam)
  if (!app?.ui && !builtin) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: `app "${appId}" is not installed or has no UI.` }))
    return
  }
  // A removed app dir (the install record is stale — see `dirMissing` on
  // `app_list`/`app_status`) is checked before ever touching `ui.path`, both
  // because `stat`ing a path under a gone directory is a redundant ENOENT
  // and because the message this way names the ACTUAL problem (the dir),
  // not the file inside it.
  if (app && !existsSync(app.dir)) {
    const html = renderAppUiErrorHtml({
      appName: app.name ?? appId,
      message: `The app's directory "${app.dir}" no longer exists.`,
      detailPath: app.dir,
      fix: "Reinstall with `app_install <dir>`, or remove the stale install.",
    })
    res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }
  // Build the bundle first when it's missing or stale and the app declares
  // `ui.build` — single-flight per `uiPath`, so N concurrent first requests
  // join the SAME build. Never blocks this request on the full build though
  // (resolveAppUiBuildState only waits a short fast-path window): a build
  // still running gets a self-refreshing "building" page instead of a
  // request that hangs for the build's whole duration. An app with no
  // `ui.build` (or a build that fails) gets a readable HTML error page
  // naming the path/command, never raw JSON in a page body.
  if (app?.ui) {
    const state = await resolveAppUiBuildState({ dir: app.dir, uiPath: app.ui.path, build: app.ui.build })
    if (state.kind === "building") {
      const html = renderAppUiBuildingHtml({
        appName: app.name ?? appId,
        startedAt: state.startedAt,
        logTail: state.logTail,
      })
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
      res.end(html)
      return
    }
    if (state.kind === "error") {
      const html = renderAppUiErrorHtml({
        appName: app.name ?? appId,
        message: state.message,
        detailPath: state.logPath,
        logTail: state.logTail,
      })
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
      res.end(html)
      return
    }
  }
  const baseUrl = requestHttpBaseUrl(req)
  // `?embed=1` — the trusted-embedder opt-out (see doc above + the
  // `iframeEmbedAllowed` contract): the flag alone is attacker-controlled,
  // so the header flip additionally requires proof of a trusted embedder.
  const embedRequested =
    new URL(req.url ?? "/", "http://localhost").searchParams.get("embed") === "1"
  const embedGranted = embedRequested && iframeEmbedAllowed(req, app ?? {})
  // The served bytes are the file PLUS the injected bridge and base URL, so
  // the cache key folds in the base URL and the etag hashes the final body.
  // The frame-header decision rides in the etag's variant suffix: a 304 only
  // revalidates a stored copy whose frame headers were decided the same way.
  const variant = embedGranted ? "embed" : undefined
  const reqPath = (req.url ?? "").split("?")[0] ?? ""
  const bridgeTarget = appUiBridgeTarget(reqPath)
  let rep: EncodedRepresentation
  try {
    if (app?.ui) {
      const uiPath = app.ui.path
      const st = await stat(uiPath)
      // Installable UI: tags depend on the request's path prefix and on the
      // app's icon list, so they ride in the cache key.
      const base = appBasePath(reqPath)
      const { icons, served } = base ? await servedInstallIcons(app) : { icons: [], served: [] }
      rep = await appUiRepresentations.get(
        `page\0${uiPath}\0${baseUrl}\0${variant ?? ""}\0${base ?? ""}\0${bridgeTarget ?? ""}\0${JSON.stringify(app.ui.install ?? null)}\0${JSON.stringify(icons)}\0${served.join()}`,
        `${st.mtimeMs}:${st.size}`,
        async () => {
          const raw = await readFile(uiPath, "utf8")
          const tags = base ? installHeadTags(raw, app, base, appleIconIndex(icons, served)) : ""
          return appUiPageRepresentation(injectIntoHead(raw, tags), baseUrl, variant, bridgeTarget)
        },
      )
    } else {
      const html = builtin!.html
      // `sessionIdParam` folds into the key (not just the `stamp`, which
      // already self-corrects on a mismatch) so concurrent requests for
      // different pinned sessions land in distinct LRU slots instead of
      // repeatedly evicting one shared "builtin\0live_session\0..." entry.
      rep = await appUiRepresentations.get(
        `builtin\0${appId}\0${baseUrl}\0${variant ?? ""}\0${sessionIdParam ?? ""}\0${bridgeTarget ?? ""}`,
        html,
        () =>
          appUiPageRepresentation(html, baseUrl, variant, bridgeTarget),
      )
    }
  } catch (err) {
    const html = renderAppUiErrorHtml({
      appName: app?.name ?? appId,
      message: `Could not read this app's ui html at "${app?.ui?.path}".`,
      detailPath: app?.ui?.path,
      logTail: err instanceof Error ? err.message : String(err),
    })
    res.writeHead(500, { "content-type": "text/html; charset=utf-8" })
    res.end(html)
    return
  }
  // `no-cache` + the strong etag: every open revalidates, an unchanged
  // shell answers 304 instead of re-sending the whole document.
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
  }
  // No builtin covered here declares `csp.frameDomains` (only the
  // session-chat widget does, and it's excluded from `resolveBuiltinPanelUi`
  // — see that function's doc), so `app ?? {}` degrades a builtin to
  // "embeddable only from the daemon's own origin / a proven vscode-webview",
  // same as an installed app with no `csp.frameDomains` declared. MCP-Apps
  // widget contexts (Claude Desktop's sandboxed opaque iframe, …) can pass
  // NO origin check — the per-boot embed token (`?et=`, iframeEmbedAllowed)
  // is their proof, and a refusal now says which gate fired.
  if (!embedGranted) {
    headers["content-security-policy"] = `frame-ancestors 'self' ${frameAncestors.join(" ")}`.trimEnd()
    if (frameAncestors.length === 0) {
      headers["x-frame-options"] = "SAMEORIGIN"
    }
    // A valid token with a non-iframe sec-fetch-dest is the session-chat
    // widget's blob pass-through FETCHING the html to re-mount it as a
    // blob: document (panel.ts mountBlob) — frame headers are moot for a
    // fetched body, so that isn't a refusal worth logging.
    if (embedRequested && !isValidAppEmbedToken(requestEmbedToken(req))) {
      // Observability: a widget embed that still gets refused names the
      // blocking gate right where the operator can see it — missing
      // Origin/Referer (opaque widget context with no/stale token), or a
      // sec-fetch-dest that isn't an iframe at all.
      console.warn(
        `[app-ui] embed refused for "${appId}": ` +
          JSON.stringify({
            secFetchDest: req.headers["sec-fetch-dest"] ?? null,
            origin: req.headers.origin ?? null,
            referer: req.headers.referer ?? null,
            embedToken: requestEmbedToken(req) != null,
          }),
      )
    }
  }
  sendRepresentation(req, res, rep, headers)
}

/** `GET /store`'s redirect target: `/apps/@agentproto/store/ui` (the @ kept
 *  literal, the `/`s kept — the standalone route's `(.+)` appId group accepts
 *  either the literal-slash or the %2F-encoded spelling, and the literal one
 *  is what a browser's location bar shows for appStandaloneUrl links),
 *  preserving this request's query string verbatim. */
export function normalizeStoreRedirectUrl(rawUrl: string, appId: string = STORE_PANEL_APP_ID): string {
  const queryIndex = rawUrl.indexOf("?")
  const query = queryIndex >= 0 ? rawUrl.slice(queryIndex) : ""
  const [scope, name] = appId.split("/")
  return `/apps/${scope}/${name}/ui${query}`
}

/** The first-party App Store app (published in the apps catalog). */
export const INSTALLED_STORE_APP_ID = "@agentproto/app-store"

/** `GET /store` target: the installed `@agentproto/app-store` app when it can
 *  serve a page (record has a `ui`, its dir exists, and its `ui.path` bundle
 *  exists or a `ui.build` can produce it), else the builtin panel. A record
 *  whose bundle is gone with no way to rebuild it would only reach
 *  `handleAppUiPage`'s error page, so the builtin panel serves instead.
 *  The builtin stays the fallback so `/store` works on a fresh daemon, but an
 *  installed storefront wins: otherwise a machine has two App Stores, the
 *  builtin's plain list being the one the short url and the CLI opened. */
export function resolveStoreRedirectUrl(
  rawUrl: string,
  registry: Pick<AppRegistry, "getApp"> | undefined,
): string {
  const installed = registry?.getApp(INSTALLED_STORE_APP_ID)
  if (installed?.ui && existsSync(installed.dir)) {
    const bundle = isAbsolute(installed.ui.path) ? installed.ui.path : join(installed.dir, installed.ui.path)
    if (existsSync(bundle) || installed.ui.build !== undefined) {
      return normalizeStoreRedirectUrl(rawUrl, INSTALLED_STORE_APP_ID)
    }
  }
  return normalizeStoreRedirectUrl(rawUrl)
}
/** `GET /apps/:appId/ui/assets/:file` — `:file` is captured raw and
 *  validated by `isValidAppUiAssetName` (a bad name is a 404, never a path). */
const APP_UI_ASSET_RE = /^\/apps\/(.+?)\/ui\/assets\/([^/]*)$/

/** `GET /apps/:appId/manifest.webmanifest` and `GET /apps/:appId/icons/:n` —
 *  the installable-UI routes (app-ui-install.ts). */
const APP_MANIFEST_RE = /^\/apps\/(.+?)\/manifest\.webmanifest$/
const APP_ICON_RE = /^\/apps\/(.+?)\/icons\/(\d{1,2})$/

async function handleAppManifest(
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  base: string,
): Promise<void> {
  const app = appRegistry.getApp(appId)
  if (!app?.ui) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
    return
  }
  const manifest = await buildAppManifest(app, base)
  res.writeHead(200, {
    "content-type": "application/manifest+json; charset=utf-8",
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
  })
  res.end(JSON.stringify(manifest))
}

async function handleAppIcon(
  res: ServerResponse,
  appId: string,
  index: number,
  appRegistry: AppRegistry,
): Promise<void> {
  const app = appRegistry.getApp(appId)
  const icon = app?.ui ? await readInstallIcon(app, index) : undefined
  if (!icon) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
    return
  }
  res.writeHead(200, {
    "content-type": icon.type,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    // An svg is an image here, never a document: no script can run from it.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  })
  res.end(icon.bytes)
}

/** The app-UI static shell: the page, and its assets with a valid flat file
 *  name. The ONE predicate the tunnel-auth exemption consults
 *  (`tunnelBearerAllowed`) — everything under it (tool-call, external-blob,
 *  a malformed asset path) stays gated. */
function isAppUiShellRequest(method: string, path: string): boolean {
  if (method !== "GET") return false
  if (parseAppUiPagePath(path) !== undefined) return true
  if (APP_MANIFEST_RE.test(path) || APP_ICON_RE.test(path)) return true
  const asset = path.match(APP_UI_ASSET_RE)
  return asset !== null && isValidAppUiAssetName(asset[2]!)
}

/** Encoded page representations and asset bodies, keyed per path (+ base
 *  URL for pages) and stamped by mtime + size — see app-ui-delivery.ts. */
const appUiRepresentations = createRepresentationCache(64)

function appUiPageRepresentation(
  raw: string,
  baseUrl: string,
  variant: string | undefined,
  bridgeTarget?: string,
): EncodedRepresentation {
  let html = injectStandaloneAppBridge(raw, baseUrl)
  // `/ui/` and deeper pages need one or more `../` hops to reach the
  // app's own route. The relative target preserves the browser's mount prefix.
  // `/ui` without a trailing slash uses the bridge's default `./tool-call`.
  if (bridgeTarget !== undefined) {
    const target = JSON.stringify(bridgeTarget)
    html = html.replace('fetch("./tool-call"', () => `fetch(${target}`)
  }
  const body = Buffer.from(html, "utf8")
  return createEncodedRepresentation(body, { compressible: true, etag: strongEtag(body, variant) })
}

/** `GET /apps/:appId/ui/assets/:file` — a flat file from the directory
 *  holding the app's `ui.path` html (`<app>/.agentproto/ui/assets/` for the
 *  conventional layout), for a split Vite build's hashed chunks. Gated
 *  exactly like the page (same guard, same tunnel exemption). `:file` must
 *  pass `isValidAppUiAssetName` and the resolved real path must stay inside
 *  the assets dir (symlink escape); anything else is a 404. Builtin panels
 *  ship single-file html, so they have no assets. */
async function handleAppUiAsset(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  file: string,
  appRegistry: AppRegistry,
): Promise<void> {
  const notFound = (): void => {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
  }
  const app = appRegistry.getApp(appId)
  if (!app?.ui || !isValidAppUiAssetName(file)) return notFound()
  const assetsDir = join(dirname(app.ui.path), "assets")
  let target: string
  let st: Awaited<ReturnType<typeof stat>>
  try {
    const [realDir, realTarget] = await Promise.all([realpath(assetsDir), realpath(join(assetsDir, file))])
    if (!realTarget.startsWith(realDir + sep)) return notFound()
    target = realTarget
    st = await stat(target)
  } catch {
    return notFound()
  }
  if (!st.isFile()) return notFound()
  const contentType = appUiContentType(extname(target))
  const rep = await appUiRepresentations.get(`asset\0${target}`, `${st.mtimeMs}:${st.size}`, async () =>
    createEncodedRepresentation(await readFile(target), {
      compressible: isCompressibleContentType(contentType),
    }),
  )
  // A service worker (`sw.js`) and a web-app manifest are NOT hashed
  // build outputs: they must revalidate, and the worker must be allowed to
  // control the page one level up (`/apps/:appId/ui`), which browsers only
  // permit when the script's response says so.
  const isServiceWorker = file === "sw.js"
  const isManifest = file.endsWith(".webmanifest")
  const rawPath = (req.url ?? "").split("?")[0] ?? ""
  const pageScope = rawPath.endsWith(`/assets/${file}`)
    ? rawPath.slice(0, -`/assets/${file}`.length)
    : undefined
  sendRepresentation(req, res, rep, {
    "content-type": contentType,
    "cache-control": isServiceWorker || isManifest ? "no-cache" : IMMUTABLE_CACHE_CONTROL,
    ...(isServiceWorker && pageScope ? { "service-worker-allowed": pageScope } : {}),
  })
}

/** Trusted-embedder proof for the `?embed=1` header flip on
 *  `GET /apps/:appId/ui`. The query flag is attacker-controlled, so a bare
 *  `?embed=1` never relaxes `frame-ancestors 'none'` — the request must
 *  additionally look like an iframe navigation from an origin a hostile
 *  web page cannot hold:
 *
 *  1. `sec-fetch-dest: iframe` — present and not `iframe` (a top-level
 *     `document` navigation is not an embed; it never needs the flip) ⇒
 *     refuse. Absent header (non-Fetch-Metadata user agents) is tolerated,
 *     but then the Origin/Referer check below is mandatory.
 *  2. Origin/Referer must be present and resolve to an allowlisted
 *     embedding origin (see `iframeEmbedOriginAllowed`). ABSENCE of both
 *     Origin and Referer (no-referrer meta, sandboxed frame) ⇒ refuse; a
 *     cross-origin hostile origin ⇒ refuse.
 *
 *  Purely about who may receive a frame-able response: guardBrowserOrigin
 *  and authorize() keep gating the route exactly as before. */
function iframeEmbedAllowed(
  req: IncomingMessage,
  app: { ui?: { csp?: { frameDomains?: readonly string[] } } },
): boolean {
  const secFetchDest = req.headers["sec-fetch-dest"]
  if (secFetchDest !== undefined && secFetchDest !== "iframe") return false

  // MCP-Apps widget contexts (Claude Desktop's sandboxed opaque iframe, …)
  // can pass NO origin check — the per-boot embed token (embed-tokens.ts),
  // baked into the panel's own resource and appended to the frame URL by the
  // panel bridge, is the third proof alongside the origin checks below.
  if (isValidAppEmbedToken(requestEmbedToken(req))) return true

  const origin = typeof req.headers.origin === "string" && req.headers.origin.length > 0 ? req.headers.origin : null
  const referer = typeof req.headers.referer === "string" && req.headers.referer.length > 0 ? req.headers.referer : null
  if (!origin && !referer) return false

  const candidates = new Set<string>()
  if (origin) candidates.add(origin)
  if (referer) {
    try {
      candidates.add(new URL(referer).origin)
    } catch {
      // Unparseable Referer contributes nothing; Origin alone may still allow.
    }
  }

  const host = req.headers.host
  const daemonOrigins = host ? [`http://${host}`, `https://${host}`] : []
  for (const candidate of candidates) {
    if (candidate.startsWith("vscode-webview://")) return true
    if (daemonOrigins.includes(candidate)) return true
    if ((app.ui?.csp?.frameDomains ?? []).includes(candidate)) return true
  }
  return false
}

/** The `et` embed token carried by a request url, or null. */
function requestEmbedToken(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? "/", "http://localhost").searchParams.get("et")
  } catch {
    return null
  }
}

/** The origin half of `iframeEmbedAllowed`, WITHOUT the `sec-fetch-dest`
 *  / embed-flag requirements — the scoped guardBrowserOrigin pass-through
 *  for the /ui route. A browser drive-by can never present these origins:
 *  a web page's Origin is always http(s) (a hostile page cannot hold
 *  `vscode-webview://<random-id>`), and a `csp.frameDomains` entry is
 *  explicitly declared as a trusted framer by the app's own bundle. The
 *  daemon's own origin needs no bypass — it already matches the localhost
 *  defaults. Everything else keeps taking the guard's 403. */
function iframeEmbedOriginAllowed(
  req: IncomingMessage,
  app: { ui?: { csp?: { frameDomains?: readonly string[] } } },
): boolean {
  const origin = typeof req.headers.origin === "string" && req.headers.origin.length > 0 ? req.headers.origin : null
  const referer = typeof req.headers.referer === "string" && req.headers.referer.length > 0 ? req.headers.referer : null
  if (!origin && !referer) return false
  const candidates = new Set<string>()
  if (origin) candidates.add(origin)
  if (referer) {
    try {
      candidates.add(new URL(referer).origin)
    } catch {
      // Unparseable Referer contributes nothing.
    }
  }
  for (const candidate of candidates) {
    if (candidate.startsWith("vscode-webview://")) return true
    if ((app.ui?.csp?.frameDomains ?? []).includes(candidate)) return true
  }
  return false
}

/** Map a file extension to the `OutboundAttachment["type"]` bucket
 *  `mimeTypeFor` (outbound-adapters.ts) expects, so `/external-blob` can
 *  reuse that lookup instead of hand-rolling a second MIME table. Any
 *  extension not recognized here still resolves through `mimeTypeFor`'s
 *  "document" branch, which falls back to `application/octet-stream`. */
function outboundKindForExt(ext: string): "photo" | "document" | "video" | "audio" {
  const e = ext.toLowerCase()
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(e)) return "photo"
  if ([".mp4", ".mov", ".webm"].includes(e)) return "video"
  if ([".mp3", ".ogg", ".wav", ".m4a"].includes(e)) return "audio"
  return "document"
}

/** `GET /apps/:appId/external-blob?root=<exact-granted-root>&path=<relative>`
 *  — streams a file's raw bytes from one of an installed app's granted
 *  `InstalledApp.externalReadRoots`, the binary-content sibling of the
 *  `app_external_read` MCP tool (app-external.ts), which only serves an
 *  allowlist of text-ish extensions into a tool's JSON response. `root`
 *  must be an exact string match to a granted entry (same boundary as the
 *  MCP tools — no prefix/fuzzy match); `path` is resolved against it with
 *  `resolveExternalPath` + a symlink-escape recheck, the exact same guard
 *  `app_external_list`/`app_external_read` use, not a re-derived one. GET
 *  only, read-only: this route never writes/deletes, and there is no size
 *  cap — PDFs/images are meant to flow through here unlike the text tool. */
async function handleAppExternalBlob(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
): Promise<void> {
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const app = appRegistry.getApp(appId)
  if (!app) {
    reply(404, { error: `app "${appId}" is not installed.` })
    return
  }
  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
  const root = qs.get("root")
  const relPath = qs.get("path") ?? ""
  if (!root) {
    reply(400, { error: "missing_root" })
    return
  }
  if (!isExternalRootGranted(app, root)) {
    reply(403, { error: `root "${root}" is not granted to app "${appId}".` })
    return
  }
  const safeRoot = await realpathExternalRoot(root)
  if (!safeRoot) {
    reply(404, { error: `root "${root}" is not accessible.` })
    return
  }
  let target: string
  try {
    target = resolveExternalPath(safeRoot, relPath)
    await assertExternalPathRealInside(safeRoot, target)
  } catch (err) {
    reply(400, { error: err instanceof Error ? err.message : String(err) })
    return
  }
  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await stat(target)
  } catch {
    reply(404, { error: `"${relPath}" not found under root "${root}".` })
    return
  }
  if (st.isDirectory()) {
    reply(400, { error: `"${relPath}" is a directory, not a file.` })
    return
  }
  const ext = extname(target)
  res.writeHead(200, {
    "content-type": mimeTypeFor(ext, outboundKindForExt(ext)),
    "content-disposition": "inline",
    "cache-control": "no-store",
  })
  const stream = createReadStream(target)
  stream.on("error", () => res.destroy())
  stream.pipe(res)
}

/** `POST /apps/:appId/tool-call` `{ tool, args? }` — the REST twin of the
 *  MCP `app_tool_call` gateway. When `appId` resolves to an installed app,
 *  shares its exact allowlist + dispatch via `performAppToolCall`; when it
 *  doesn't, falls back to `performBuiltinPanelToolCall` gated by that
 *  builtin panel's OWN declared `ui.tools` (`resolveBuiltinPanelUi`,
 *  builtin-apps.ts is the SERVER-side source of that allowlist — nothing
 *  the client sends is trusted for it). Replies 200 with the MCP result
 *  envelope (isError ones included — a postMessage host's `tools/call`
 *  reply RESOLVES with those, so the REST bridge must too); only a
 *  malformed body is a 400.
 *
 *  The bundled UIs address the daemon-level gateway through their bridge
 *  (`callTool("app_tool_call", { appId, tool, args })` — see media-viewer's
 *  `callApp`), so that meta-call is unwrapped here: the inner tool runs
 *  against THIS route's app, and an inner appId naming a different app is
 *  refused rather than silently re-scoped. */
async function handleAppUiToolCall(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  deps: AppToolCallDeps,
  /** Claims from a verified AIP-53 link-SESSION token scoped to THIS
   *  appId (`appLinkToolCallAuth`), when the request carried one. See
   *  `performAppToolCall`'s same parameter. */
  linkClaims?: Readonly<Record<string, string>>,
): Promise<void> {
  const body = (await readJsonBody(req)) as { tool?: unknown; args?: unknown } | null
  const badRequest = (message: string): void => {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "bad_request", message }))
  }
  if (!body || typeof body.tool !== "string") {
    badRequest('body must be `{ "tool": string, "args"?: object }`.')
    return
  }
  let tool = body.tool
  let args =
    body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {}
  if (tool === "app_tool_call") {
    const inner = args as { appId?: unknown; tool?: unknown; args?: unknown }
    if (typeof inner.tool !== "string") {
      badRequest('an "app_tool_call" meta-call needs `args.tool` (string).')
      return
    }
    if (typeof inner.appId === "string" && inner.appId !== appId) {
      badRequest(
        `an "app_tool_call" meta-call must target this route's app ("${appId}"), got "${inner.appId}".`,
      )
      return
    }
    tool = inner.tool
    args =
      inner.args && typeof inner.args === "object" && !Array.isArray(inner.args)
        ? (inner.args as Record<string, unknown>)
        : {}
  }
  const installed = appRegistry.getApp(appId)
  const result = installed?.ui || (installed?.exposes?.tools?.length ?? 0) > 0
    ? await performAppToolCall(
        appRegistry,
        { appId, tool, args },
        { ...deps, exposedToolsMode: await resolveExposedToolsMode() },
        linkClaims,
      )
    : await performBuiltinPanelToolCall(
        resolveBuiltinPanelUi(appId, requestHttpBaseUrl(req))?.tools,
        { appId, tool, args },
        deps,
        linkClaims,
      )
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(result))
}

/** `POST /apps/:appId/link-auth` `{ linkToken, initData }` — exchange an
 *  AIP-53 Telegram-gated link token for a short-lived link-SESSION token,
 *  via `app-link-auth.ts`'s `authorizeAppLink`. The opener has nothing but
 *  the link at this point (no bearer, no prior daemon credential): this
 *  route's own auth IS the link token + the Telegram Mini App `initData`
 *  it carries, verified inside `authorizeAppLink` against the daemon's
 *  stored bot token — never the daemon bearer. Replies 200 with
 *  `{ ok: true, token, exp, appId, sessionId?, claims }` on success (`claims`
 *  is the link's non-reserved claims; `sessionId` only when the link has
 *  one); 400/401/403
 *  with `{ ok: false, error }` otherwise. 501 when no `telegramCreds` store
 *  was wired (mirrors `appToolCallDeps`'s "not enabled" posture). */
async function handleAppLinkAuth(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  telegramCreds: TelegramBotCredsStore | undefined,
  keyPath?: string,
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  if (!telegramCreds) {
    json(501, { ok: false, error: "link-auth is not enabled on this daemon (no Telegram bot credential store wired)." })
    return
  }
  const body = (await readJsonBody(req)) as { linkToken?: unknown; initData?: unknown } | null
  if (!body || typeof body.linkToken !== "string" || typeof body.initData !== "string") {
    json(400, { ok: false, error: 'body must be `{ "linkToken": string, "initData": string }`.' })
    return
  }
  const result = await authorizeAppLink({
    linkToken: body.linkToken,
    initData: body.initData,
    telegramCreds,
    ...(keyPath ? { keyPath } : {}),
    ...(req.socket.remoteAddress ? { ip: req.socket.remoteAddress } : {}),
    ...(typeof req.headers["user-agent"] === "string" ? { userAgent: req.headers["user-agent"] } : {}),
  })
  if (!result.ok) {
    json(result.status, { ok: false, error: result.error })
    return
  }
  // The token the opener now carries forward does NOT need to have come
  // from `appId` (the token itself is appId-scoped) — but a mismatch here
  // would mean the link was minted for a DIFFERENT app than the route it
  // was opened under, which is never a legitimate flow, so it's refused
  // rather than silently honoured.
  if (result.appId !== appId) {
    json(401, { ok: false, error: `this link token is scoped to app "${result.appId}", not "${appId}".` })
    return
  }
  json(200, {
    ok: true,
    token: result.sessionToken,
    exp: result.exp,
    appId: result.appId,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    claims: result.claims,
  })
}

async function handleApps(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  appRegistry: AppRegistry,
  performInstall: (
    dir: string,
    appRegistry: AppRegistry,
    listRegisteredToolIds: () => Promise<string[]>,
    resolveAgentAdapter?: AgentAdapterResolver,
    opts?: { dataDir?: string },
  ) => Promise<{ ok: true; record: any } | { ok: false; error: string }>,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
): Promise<boolean> {
  const method = req.method ?? "GET"

  const applyMatch = path.match(/^\/apps\/([^/]+)\/apply$/)
  if (applyMatch && method === "POST") {
    const appId = decodeURIComponent(applyMatch[1]!)
    const body = (await readJsonBody(req)) as { scopeId?: string; dir?: string; dataDir?: string } | null
    const scopeId = body?.scopeId ?? "root"

    let installed = appRegistry.getApp(appId)
    if (!installed && body?.dir) {
      const installResult = await performInstall(body.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
        ...(body.dataDir !== undefined ? { dataDir: body.dataDir } : {}),
      })
      if (!installResult.ok) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: installResult.error }))
        return true
      }
      installed = installResult.record
    }

    if (!installed) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: `app "${appId}" is not installed. Either call app_install first or provide a 'dir' parameter.`,
        }),
      )
      return true
    }

    if (installed.requires && installed.requires.length > 0) {
      const applied = appRegistry.listApplied(scopeId)
      const appliedIds = new Set(applied.map(m => m.appId))
      const missing = installed.requires.filter(reqId => !appliedIds.has(reqId))
      if (missing.length > 0) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: `app "${appId}" requires the following apps to be applied to scope "${scopeId}" first: ${missing.join(", ")}`,
          }),
        )
        return true
      }
    }

    const mount = appRegistry.applyApp({ scopeId, appId })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        scopeId: mount.scopeId,
        appId: mount.appId,
        appliedAt: mount.appliedAt,
        agents: installed.agents,
        workflows: installed.workflows,
        unvalidatedAgentTools: installed.unvalidatedAgentTools,
      }),
    )
    return true
  }

  if (applyMatch && method === "DELETE") {
    const appId = decodeURIComponent(applyMatch[1]!)
    const body = (await readJsonBody(req)) as { scopeId?: string } | null
    const url = new URL(req.url ?? "", `http://${req.headers.host}`)
    const scopeId = body?.scopeId ?? url.searchParams.get("scopeId") ?? "root"

    const applied = appRegistry.listApplied(scopeId)
    const dependents: string[] = []
    for (const mount of applied) {
      if (mount.appId === appId) continue
      const app = appRegistry.getApp(mount.appId)
      if (app?.requires?.includes(appId)) {
        dependents.push(mount.appId)
      }
    }

    if (dependents.length > 0) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: `cannot unapply app "${appId}" from scope "${scopeId}" — the following apps in this scope require it: ${dependents.join(", ")}`,
        }),
      )
      return true
    }

    const removed = appRegistry.unapplyApp({ scopeId, appId })
    if (!removed) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: `app "${appId}" is not applied to scope "${scopeId}".` }))
      return true
    }

    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ scopeId: removed.scopeId, appId: removed.appId, appliedAt: removed.appliedAt }))
    return true
  }

  const scopesMatch = path.match(/^\/scopes\/([^/]+)\/apps$/)
  if (scopesMatch && method === "GET") {
    const scopeId = decodeURIComponent(scopesMatch[1]!)
    const mounts = appRegistry.listApplied(scopeId)
    const result = mounts.map(mount => {
      const app = appRegistry.getApp(mount.appId)
      return {
        scopeId: mount.scopeId,
        appId: mount.appId,
        appliedAt: mount.appliedAt,
        ...(app
          ? {
              agents: app.agents,
              workflows: app.workflows,
              unvalidatedAgentTools: app.unvalidatedAgentTools,
            }
          : {}),
      }
    })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(result))
    return true
  }

  return false
}

/**
 * Map a `POST /sessions/:id/kill` body's optional `reason` field (the HTTP
 * twin of `agent_kill`'s `reason` MCP arg) onto the `SessionEndReason` the
 * kill should carry. `"completed"` / `"stopped"` map onto
 * `operator-completed` / `operator-stopped`; anything else (missing body,
 * wrong type, unrecognized string) falls back to `operator-stopped` — the
 * kill is still tagged as a deliberate operator action, just without a
 * stated outcome.
 */
function parseOperatorKillReason(body: unknown): "operator-completed" | "operator-stopped" {
  const raw =
    body && typeof body === "object" ? (body as Record<string, unknown>).reason : undefined
  return raw === "completed" ? "operator-completed" : "operator-stopped"
}

/** True when the request's content-type is `application/json` or a `+json`
 *  type (parameters such as `; charset=utf-8` ignored). */
function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers["content-type"]
  if (typeof raw !== "string") return false
  const type = (raw.split(";")[0] ?? "").trim().toLowerCase()
  return type === "application/json" || type.endsWith("+json")
}

async function readBoundedJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(req.headers["content-length"])
  if (Number.isFinite(declared) && declared > limit) throw new Error("body_too_large")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > limit) throw new Error("body_too_large")
    chunks.push(buf)
  }
  if (size === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return null
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return null
  }
}
