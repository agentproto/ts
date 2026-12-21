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

import { resolveInstalledAppId } from "@agentproto/apps"
import { readActionReport, resolveActionGateMode } from "../permissions/action-gate.js"
import { agentprotoHome } from "../agentproto-home.js"
import "../sentinel-platform.js"

import { buildLabeledStatsReport } from "../host/process-stats.js"
import { handleReapOrphansRequest } from "../host/orphan-reap-http.js"
import { handleStopProcessRequest } from "../host/stop-process-http.js"
import { loadConfig } from "../config/config.js"
import { exposedToolGrantsFor } from "../tools/exposed-tools-policy.js"
import { getHostLoadService } from "../host/load.js"
import { defaultBrowserAdapterIds } from "../browser/adapters.js"
import { randomUUID, timingSafeEqual } from "node:crypto"
import { GATEWAY_ADVERTISED_VERSIONS, META_PROTOCOL_VERSION, MODERN_ONLY_METHODS, MODERN_PROTOCOL_VERSION, handleModernRequest, isJsonContentType as isModernJsonContentType, type ModernResponse } from "../mcp-modern/index.js"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createMcpAppSandbox, parseRegistration } from "../sandbox/mcp-app.js"

import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { basename, extname, isAbsolute, join, resolve as resolvePath, sep } from "node:path"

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
import { buildUiToolIndex } from "../mcp/client-pool.js"
import { WebSocketServer } from "ws"
import { ZodError } from "zod"

import { isValidAppEmbedToken } from "../embed-tokens.js"
import { checkSuccessorDeclaration, findLiveLabelHolder, findPermanentPredecessor, reserveOperatorLabel, handoverLineage } from "../orchestration/lineage-handover.js"
import { promptCallerLabel } from "../sessions/owner.js"

import type { RuntimeEvent } from "../events.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/types.js"
import {
  SessionListFilterError,
  collapseLineageChains,
  compileSessionListFilters,
  hasSessionListFilters,
  parseSessionListFilterParams,
  sortNewestActivityFirst,
} from "../sessions/list-filters.js"
import { worktreeGcJobs, worktreeGcBackgroundView, worktreeGcJobView } from "../git/gc-jobs.js"
import type { BackgroundJobProgress } from "../automation/background-jobs.js"
import { resolveCodexThreadClaim } from "../codex-caller-claim.js"
import { SessionNotAliveError, SessionRetiredError, applyBracketedPasteWrap, retiredErrorWire, CALLER_SESSION_ID_HEADER } from "../sessions/sessions.js"
import { callerSessionIdFromMcpPath } from "../spawn/session-spawn/mcp-mounts.js"
import { createSessionScreencastReader, serveSessionScreencast } from "../browser/session-screencast.js"
import { createSessionLiveRelay } from "../sessions/live-relay.js"
import {
  createSessionBrowsersReader,
  parseBrowsersQuery,
  serveSessionBrowserThumbnail,
  serveSessionBrowsers,
} from "../browser/session-browsers.js"
import { classifyAttestation, createAttestationLogGate } from "../claude-session-attest-log.js"
import { retireSession } from "../automation/session-retirement.js"
import { continueInterruptedSessions } from "../lifecycle/continue-interrupted.js"
import { injectProviderKeysIntoEnv } from "../accounts/providers-store.js"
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
} from "../messaging/session-message.js"
import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import { type LedgerLine, type LedgerOutcome, type Level, shadowDeliveryGrant } from "@agentproto/delivery"
import { sendMessageWithDeadRecipientRoute } from "../messaging/message-dead-route.js"
import { resolveMessagingDefaults, type ResolvedMessagingDefaults } from "../config/messaging-defaults.js"
import { buildMessagingPermissionContext } from "../messaging/messaging-context.js"
import { resolveOperatorDelegates } from "../permissions/effective-grants.js"

import type { AllowlistEntry } from "../command-allowlist.js"
import { spawnAdmissionReport } from "../action-hooks/spawn-admission-counters.js"
import {
  ANONYMOUS_SEND_RULE,
  isDesktopConversationRow,
  REPLY_RULE,
  decide,
  type PermissionContext,
  type Principal,
} from "../permissions/permissions.js"
import { createWorkspaceOfCwd, warnPeerUnverified } from "../workspace-binding.js"

import { handleSentinelInbound } from "@agentproto/sentinel"

import { extractDeviceToken } from "../devices/access.js"
import {
  deviceMaySessionRead,
  deviceRoute,
  deviceToolCallAuth,
  handleDeviceRoute,
} from "../devices/access-http.js"
import { createReconnectLogGate } from "../reconnect-log-gate.js"

import {
  appLinkApprovalRequest,
  appLinkSessionReadAuth,
  appLinkToolCallAuth,
  appLinkTunnelBypass,
  SESSION_READ_RE,
  isSameOriginRequest,
  logAppLinkAccess,
  presentsAppLinkSession,
} from "../apps/link-gate.js"

import { handleA2aTaskRequest } from "../messaging/a2a-task-http.js"

import { appBasePath } from "../apps/ui-install.js"
import { parseAppUiPagePath } from "../apps/ui-page-path.js"

import { appUiContentType, ifNoneMatchHits, strongEtag } from "../apps/ui-delivery.js"

import { handleA2aCardRoute, matchA2aCardRoute } from "../messaging/a2a-card-http.js"

import {
  loadWorkspacesConfig,
  saveWorkspacesConfig,
  addWorkspace,
  removeWorkspace,
  setActiveWorkspace,
  findWorkspace,
  findWorkspaceByPath,
  getActiveWorkspace,
} from "../config/workspaces-config.js"
import { configGet, configSet } from "../config/config-tools.js"
import type { ConfigKeySection } from "../config/config-schema.js"
import { discoverMcps } from "../mcp/discovery.js"

import { computeCapabilitiesInventory } from "../capabilities-inventory.js"

import { INGRESS_PROBE_PATH } from "../ingress-guard.js"

import {
  setLiveBrowserInstance,
  getLiveBrowserInstance,
  forgetLiveBrowserInstance,
  type BrowserAdapterResolver,
  type BrowserAdapterLister,
} from "../browser/tools.js"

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
} from "../mcp/imports.js"
import { getMcpCredentialDeps } from "../mcp/credential-deps.js"
import { exportAgentSession } from "../transcripts/transcript-export.js"
import { parseWindow, rollupUsage } from "../accounts/usage-rollup.js"
import { buildSessionReportFromRegistry } from "../sessions/report-service.js"
import { projectSessionUsage } from "../accounts/usage.js"
import { rollupSessionSubtree } from "../accounts/usage-subtree.js"
import { buildSessionCapabilities } from "../sessions/capabilities.js"
import type { McpObservationStore } from "../mcp/session-observer.js"
import {
  collectSessionSnapshots,
  enrichRollupWithAccountCredits,
  enrichRollupWithProviderQuota,
} from "../accounts/usage-rollup-service.js"
import { readConversation, resolveRestartTarget } from "../conversations/conversation-read.js"
import { listSessionHistory } from "../sessions/cold-list.js"
import { mimeTypeForExtension, sessionAttachmentsDir, sessionEventsPath } from "../transcripts/transcript-writer.js"
import { listSessionArtifacts, resolveArtifactPath, resolveSiteFile } from "../sessions/artifacts.js"

import { openEventRecords } from "../transcripts/events-jsonl-reader.js"
import { sendEventsTail } from "./session-events-tail.js"

import { createTranscriptToUiMapper } from "../chat-stream.js"
import { monitorSessionWait, type SessionWaitEvent } from "../orchestration/orchestration-tools.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { EventRing } from "../event-ring.js"

import {
  activityCounts,
  parseActivityKind,
  parseActivitySource,
  parseActivityState,
  type ActivityListFilter,
} from "../orchestration/activity-projection.js"

import { handleApprovals } from "../approvals/http.js"

import {
  HANDOFF_DRY_RUN_NOTE,
  buildContextCheckpoint,
  persistCheckpoint,
  renderCheckpointPrompt,
} from "../lifecycle/context-checkpoint.js"
import { buildOccurrenceKey } from "../action-hooks/occurrence-key.js"
import { computeContextPct, layerContextSettings, withContextPolicy } from "../lifecycle/context-continuity.js"
import { ContinueFreshSpawnError, validateHandoffSpawnEligibility } from "../lifecycle/continue-fresh.js"
import { HandoffError, performSessionHandoff } from "../orchestration/session-handoff.js"
import { handoffUnsupportedReason } from "../handoff/spawn-request.js"
import { SessionMigrateError, migrateSandboxSession, summarizeMigration } from "../lifecycle/migrate.js"
import { resolveTerminalAccess } from "../terminal-access.js"
import { spawnAgentSession, resolveAccessProfileAuth, cleanAgentLines, type BuildOrchestratorMcp, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { deliverParentRelayMessage, resolveParentRelayGrant, PARENT_RELAY_PATH, PARENT_RELAY_TOKEN_HEADER } from "../orchestration/parent-relay.js"
import { CREDENTIAL_RELAY_PATH, grantRelayedCredential, parseCredentialRelayRequest } from "../accounts/credential-relay.js"
import { CLOUD_ADAPTER_PLACEHOLDER } from "@agentproto/cloud-agent"
import { stripAnsi } from "../agent-tools.js"
import {
  restartAgentSession,
  RestartOverrideError,
  sessionRestartErrorBody,
  sessionRestartErrorStatus,
  type RestartOverrides,
} from "../lifecycle/restart-core.js"
import { parsePostureInput } from "../canonical-posture.js"
import { mcpServerMountsOverrideSchema } from "../spawn/agent-start-schema.js"
import { ADAPTER_FIELD_DEPRECATION, adapterDeprecation } from "../harness-alias.js"
import {
  deleteUserPreset,
  deriveRecentSpawnConfigs,
  getUserPreset,
  listUserPresets,
  saveUserPreset,
  type UserPreset,
} from "../user-presets.js"
import {
  loadBundles,
  createBundle,
  updateBundle,
  deleteBundle,
  danglingImports,
  effectiveBundles,
  BundleValidationError,
  type Bundle,
} from "../bundles.js"
import { matchesAnyToolPattern } from "../tools/tool-name-pattern.js"
import type { WorktreeProvisioner } from "../git/isolation.js"

import { contextContinuityInputSchema } from "../spawn/field-schemas.js"

import { resolveWorktreeQueryRoot, sessionWorktreeScope } from "../git/status.js"
import { livingSessionCwds, parseExpectedPlan } from "../git/gc.js"
import { withBranchGcApplySummary, type BranchGcKind } from "../git/branch-gc.js"

import { defaultProfileProvisionDeps } from "../accounts/profile-tools.js"
import { readRegisteredSlugs, DEFAULT_BUCKET } from "../workspace-buckets.js"
import { writeSseHead } from "../sse-headers.js"
import { parseStopOutcome } from "../lifecycle/outcome.js"
import { SESSION_TOKEN_HEADER, verifySessionToken } from "../sessions/credentials.js"
import {
  SESSION_TOKEN_ADAPTERS,
  type SessionTokenMode,
} from "../config/identity-defaults.js"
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
} from "../identity-observations.js"
import { claimClassOf, spawnProofReport } from "../permissions/proof-gate.js"
import {
  createAuthProfile,
  deleteAuthProfile,
  listAuthProfiles,
  updateAuthProfile,
  AuthProfileValidationError,
  type CostBudget,
} from "@agentproto/auth"
import { pageSessionRows } from "./session-list-page.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"

import {
  buildSpawnSessionHttpArgs,
  httpHarnessOf,
  invalidSpawnHttpField,
  parseSkillsField,
  spawnFailureStatus,
  withHttpCaller,
} from "./http-spawn-args.js"

export { buildSpawnSessionHttpArgs }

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
 * The one deliberate exception is Telegram Web (`web`, `webk`, `webz`
 * `.telegram.org`): an ordinary web origin, but the only place a Telegram
 * Mini App button (approval and session links) can render the page in a
 * browser. Residual risk, accepted: a compromise of Telegram Web itself could
 * frame (clickjack) these pages, which the scheme-only default did not allow;
 * actions still need a link token or the bearer. The list is additive-only,
 * so an install that never uses Telegram Web cannot narrow it back.
 * Extra sources are additive via `RuntimeHttpServerOptions.frameAncestors`.
 */
const DEFAULT_FRAME_ANCESTORS: readonly string[] = [
  "vscode-webview:",
  "vscode-file:",
  // Telegram Web (K and A clients) mounts a Mini App in an iframe of its own
  // origin; without these a `web_app` button (approval / session links)
  // opened there shows "refused to connect". The origins are Telegram's
  // own — a hostile page cannot present them — and the page they embed is
  // the static shell: every action still needs a link token or the bearer.
  "https://web.telegram.org",
  "https://webk.telegram.org",
  "https://webz.telegram.org",
]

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

import type {
  AdapterCapabilitiesLister,
  AdapterInstallResult,
  AdapterListEntry,
  AdapterListMode,
  AdapterModelRow,
  AgentAdapterInstaller,
  AgentAdapterLister,
  AgentAdapterResolver,
  CatalogModelsLister,
} from "./http-adapter-types.js"
export type {
  AdapterCapabilitiesLister,
  AdapterInstallResult,
  AdapterListEntry,
  AdapterListMode,
  AdapterModelRow,
  AgentAdapterInstaller,
  AgentAdapterLister,
  AgentAdapterResolver,
  CatalogModelsLister,
} from "./http-adapter-types.js"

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

import { bearerFromHeader, bearerTokenMatches, type AuthOptions, type AuthSource } from "./http-auth.js"
export { bearerFromHeader, bearerTokenMatches, type AuthOptions, type AuthSource } from "./http-auth.js"

import type { RuntimeHttpServerOptions } from "./http-server-options.js"
export type { RuntimeHttpServerOptions } from "./http-server-options.js"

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
   * `/live/:streamId/replay.mp4`, `/browsers`,
   * `/browsers/:browserId/thumbnail.jpg`,
   * `/browsers/:browserId/recording.mp4`), and for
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

  // The browser list and the recorded pixels it points at (one cache per
  // server, see session-browsers.ts). Open-tab thumbnails reuse the shared
  // screencast frame cache; kept live videos come from the shared relay.
  const sessionBrowsers =
    opts.sessionBrowsers ??
    createSessionBrowsersReader({
      callImportedTool: opts.appToolCallDeps?.callImportedTool,
      screencast: sessionScreencast,
      getRecordingsUrl: id => opts.sessions?.get(id)?.browserRecordings?.url,
      listKept: id => sessionLiveRelay.listKept(id),
    })

  const sendBrowsersJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  /** The screencast spellings, the live relay pair and the browser list +
   *  its recorded pixels: the `/sessions/:id` reads that carry the pixels of
   *  a browser tab, so gated like a mutating route whatever the method. */
  function isScreencastSessionsRoute(path: string): boolean {
    return /^\/sessions\/[^/]+\/(?:screencast(?:\.(?:jpg|mjpg))?|live\.mjpeg|live\/[^/]+\/replay\.mp4|browsers(?:\/[^/]+\/(?:thumbnail\.jpg|recording\.mp4))?)$/.test(
      path,
    )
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

  /** Caller session id: trusted query/path claim, else identity header (same trust rules). */
  function resolveCallerSessionId(req: IncomingMessage): string | undefined {
    const fromQuery = parseCallerSessionIdQuery(req.url ?? "") ?? callerSessionIdFromMcpPath(req.url ?? "")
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
      const claim = parseCallerSessionIdQuery(req.url ?? "") ?? callerSessionIdFromMcpPath(req.url ?? "") ?? parseCallerSessionIdHeader(req)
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
          query: parseCallerSessionIdQuery(req.url ?? "") ?? callerSessionIdFromMcpPath(req.url ?? ""),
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
   * (the registry's own connect path already bounds it — see mcp/proxy.ts).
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
        if (path === "/mcp" || path.startsWith("/mcp/caller/")) {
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
              ...(body.kind ? { kind: body.kind as import("../sessions/artifacts.js").ArtifactKind } : {}),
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
        // or anything outside every session; see host/stop-process-http.ts).
        const stopMatch = /^\/host\/processes\/(\d+)\/stop$/.exec(path)
        if (opts.sessions && stopMatch && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const registry = opts.sessions
          const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>
          const outcome = await handleStopProcessRequest({
            pid: Number(stopMatch[1]),
            body,
            ...(resolveCallerSessionId(req) ? { callerSessionId: resolveCallerSessionId(req) } : {}),
            listSessions: () => registry.list({ includeArchived: false }),
            sendMessage: (message, sendOpts) => registry.sendMessage(message, sendOpts),
            ...(opts.hostStopProcessLogPath ? { logPath: opts.hostStopProcessLogPath } : {}),
          })
          res.writeHead(outcome.status, { "content-type": "application/json" })
          res.end(JSON.stringify(outcome.body))
          return
        }

        // POST /host/orphans/reap {apply?, roots?, reason?, graceMs?} - the safe,
        // operator-only path to stop agentproto orphans (never a blind kill;
        // see host/orphan-reap-http.ts). A session caller is refused.
        if (opts.sessions && path === "/host/orphans/reap" && req.method === "POST") {
          const gate = checkSessionsToken(req)
          if (gate !== "ok") {
            rejectUnauthorizedSession(req, res, gate)
            return
          }
          const registry = opts.sessions
          const body = ((await readJsonBody(req).catch(() => null)) ?? {}) as Record<string, unknown>
          const outcome = await handleReapOrphansRequest({
            body,
            ...(resolveCallerSessionId(req) ? { callerSessionId: resolveCallerSessionId(req) } : {}),
            listSessions: () => registry.list({ includeArchived: false }),
          })
          res.writeHead(outcome.status, { "content-type": "application/json" })
          res.end(JSON.stringify(outcome.body))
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
            // (revoked at box end, expired in between) is an AUTHENTICATION
            // failure: 401, as the pre-check above. A full parent inbox is a
            // capacity refusal, not a bad request: 503, so it can be retried.
            const status = result.code === "relay_token_unknown" ? 401 : result.code === "relay_inbox_full" ? 503 : 400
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
          const browserList =
            req.method === "GET" ? /^\/sessions\/([^/]+)\/browsers$/.exec(path) : null
          if (browserList) {
            const id = browserList[1] as string
            if (!opts.sessions.get(id)) {
              sendBrowsersJson(res, 404, {
                error: "session_not_found",
                message: "No session with that id.",
              })
              return
            }
            const search = new URL(req.url ?? "/", "http://localhost").searchParams
            const query = parseBrowsersQuery(search.get("limit"), search.get("cursor"))
            if (!query.ok) {
              sendBrowsersJson(res, 400, {
                error: query.error,
                message: `Invalid ${query.error === "invalid_limit" ? "limit" : "cursor"}.`,
              })
              return
            }
            await serveSessionBrowsers(res, sessionBrowsers, id, query)
            return
          }
          const browserThumbnail =
            req.method === "GET"
              ? /^\/sessions\/([^/]+)\/browsers\/([^/]+)\/thumbnail\.jpg$/.exec(path)
              : null
          if (browserThumbnail) {
            const id = browserThumbnail[1] as string
            if (!opts.sessions.get(id)) {
              sendBrowsersJson(res, 404, {
                error: "session_not_found",
                message: "No session with that id.",
              })
              return
            }
            await serveSessionBrowserThumbnail(res, sessionBrowsers, id, browserThumbnail[2] as string)
            return
          }
          const browserRecording =
            req.method === "GET" || req.method === "HEAD"
              ? /^\/sessions\/([^/]+)\/browsers\/([^/]+)\/recording\.mp4$/.exec(path)
              : null
          if (browserRecording) {
            const id = browserRecording[1] as string
            if (!opts.sessions.get(id)) {
              sendBrowsersJson(res, 404, {
                error: "session_not_found",
                message: "No session with that id.",
              })
              return
            }
            await sessionBrowsers.serveRecording(
              req,
              res,
              id,
              browserRecording[2] as string,
            )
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

        const worktreeGcJobMatch = path.match(/^\/worktrees\/gc\/jobs\/([^/]+)$/)
        if (worktreeGcJobMatch && req.method === "GET") {
          const view = await worktreeGcJobView(decodeURIComponent(worktreeGcJobMatch[1]!))
          if (!view) {
            res.writeHead(404, { "content-type": "application/json" })
            res.end(JSON.stringify({ error: "worktree_gc_job_not_found" }))
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(view))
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
            const runGc = (report?: (progress: BackgroundJobProgress) => void) => opts.runWorktreeGc!({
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
              ...(report ? { onProgress: (done: number, total: number, path: string) => report({ done, total, current: path }) } : {}),
            })
            // `wait: false` ⇒ return a jobId at once (202) and let the caller
            // poll GET /worktrees/gc/jobs/:id — a caller with a hard request
            // deadline (cron curl) can no longer lose a big repo's run.
            if ("wait" in obj && (obj.wait === false || obj.wait === "false")) {
              const { job } = worktreeGcJobs.start(runGc)
              res.writeHead(202, { "content-type": "application/json" })
              res.end(JSON.stringify({ ...worktreeGcBackgroundView(job), poll: { method: "GET", path: `/worktrees/gc/jobs/${job.id}` } }))
              return
            }
            const result = await runGc()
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

        if (opts.sudoService && await handleSudoHttp(path, req, res, opts.sudoService, opts.token)) return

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

        // Read-only report of the action gate's journal (`would_deny` / `deny`).
        if (path === "/action-decisions" && (req.method ?? "GET") === "GET") {
          const qs = new URLSearchParams((req.url ?? "").split("?")[1] ?? "")
          const asked = Number(qs.get("windowMs") ?? 24 * 3600 * 1000)
          const windowMs = Number.isFinite(asked) && asked > 0 ? asked : 24 * 3600 * 1000
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ mode: resolveActionGateMode(), ...(await readActionReport(windowMs)) }))
          return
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
          // Renamed apps (`RENAMED_APPS`): a request naming either the old or
          // the new id is served by the app as installed, whichever id that
          // is. An id with no installed match is left as-is (builtin panels,
          // 404s). The client keeps its own `#token=` / `#link=` fragment: the
          // route never redirects, so nothing can drop it.
          const servedAppId = (appId: string): string =>
            resolveInstalledAppId(opts.appRegistry!, appId) ?? appId
          const appUiShellBlocked = (appId: string): boolean =>
            !appUiOriginTrusted(req, opts.appRegistry!.getApp(appId) ?? {}) &&
            !isValidAppEmbedToken(requestEmbedToken(req)) && !appUiShellSameOrigin(req) &&
            guardAppUiShell(req, res, appId, guardBrowserOrigin)
          // Checked before the page route: its greedy appId group would
          // otherwise swallow `…/ui/assets` as part of an appId.
          const assetMatch = path.match(APP_UI_ASSET_RE)
          if (assetMatch && req.method === "GET") {
            const assetAppId = servedAppId(decodeURIComponent(assetMatch[1]!))
            if (appUiShellBlocked(assetAppId)) return
            await handleAppUiAsset(req, res, assetAppId, assetMatch[2]!, opts.appRegistry)
            return
          }
          // Installable UI (AIP-53): the derived web app manifest and its
          // icons. Same gate as the page they describe.
          const manifestMatch = path.match(APP_MANIFEST_RE)
          const iconMatch = manifestMatch ? null : path.match(APP_ICON_RE)
          if ((manifestMatch || iconMatch) && req.method === "GET") {
            const installAppId = servedAppId(decodeURIComponent((manifestMatch ?? iconMatch)![1]!))
            if (appUiShellBlocked(installAppId)) return
            const installBase = appBasePath(path)
            if (installBase === undefined) {
              res.writeHead(404, { "content-type": "application/json" })
              res.end(JSON.stringify({ error: "not_found" }))
              return
            }
            if (manifestMatch) await handleAppManifest(req, res, installAppId, opts.appRegistry, installBase)
            else await handleAppIcon(res, installAppId, Number(iconMatch![2]), opts.appRegistry)
            return
          }
          const uiMatch = parseAppUiPagePath(path)
          if (uiMatch && req.method === "GET") {
            const uiAppId = servedAppId(decodeURIComponent(uiMatch.rawAppId))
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
            const requestedAppId = decodeURIComponent(toolCallMatch[1]!)
            const routeAppId = servedAppId(requestedAppId)
            // AIP-53 link-token scoping: a valid Telegram-authorized
            // link-SESSION token for THIS appId (app-link-gate.ts) bypasses
            // the browser-origin + bearer gates below — it's the whole
            // point of a link opened from outside this daemon's normal
            // trust boundary. `dispatchAllowlistedAppTool`'s scoped mode
            // (app-tools.ts) is the actual enforcement; a bypass here only
            // decides whether the request reaches it at all.
            const linkAuth = appLinkToolCallAuth(req, requestedAppId, opts.appLinkKeyPath)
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

import {
  PTY_WS_BACKPRESSURE_BYTES,
  handlePtyWebSocket,
  ptyClientAnswersQueries,
  rejectUpgrade,
  shouldDropPtyFrame,
} from "./http-pty-websocket.js"
export { PTY_WS_BACKPRESSURE_BYTES, ptyClientAnswersQueries, shouldDropPtyFrame }
import {
  clampInt,
  currentTranscriptSeq,
  deliverRecordsExactlyOnce,
  sendJsonNegotiated,
  startAiUiMessageStream,
  transcriptDiskRecords,
} from "./http-session-streams.js"
export { deliverRecordsExactlyOnce }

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
  cronScheduler?: import("../automation/cron-scheduler.js").CronScheduler,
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
    let rows = params.get("includeCold") === "true"
      ? listSessionHistory(registry).filter(row => includeArchived || !row.archived)
      : registry.list({ includeArchived })
    rows = narrow(rows.filter(matchesFilter))
    if (narrowed || params.get("includeCold") === "true") rows = sortNewestActivityFirst(rows)
    if (collapseLineage) rows = collapseLineageChains(rows)
    const total = rows.length
    let nextCursor: string | undefined
    if (limit !== undefined && sinceParam === null) ({ rows, nextCursor } = pageSessionRows(rows, limit, params.get("cursor")))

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
      // never bumped it, or by `waitStateChangedAt` for a row whose
      // `waitingOn` / `childrenBusy` / `watchers` moved while it sat idle)
      // — the client keeps everything else from its held list. `removed` covers the one way a row leaves the default
      // (`includeArchived=false`) view post-creation: `session_archive`.
      // Rows carry archivedAt (set by archiveSession); only those archived at/after since are reported. Rows archived before the field existed have no timestamp and are always reported.
      const changed = rows.filter(s => {
        const ts = Date.parse(s.lastActivityAt ?? s.startedAt)
        if (Number.isNaN(ts) || ts >= sinceMs) return true
        const waitTs = s.waitStateChangedAt ? Date.parse(s.waitStateChangedAt) : Number.NaN
        return !Number.isNaN(waitTs) && waitTs >= sinceMs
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
        ...(nextCursor ? { nextCursor } : {}),
      }
    }

    // Strong etag over the exact serialized body (app-ui-delivery.ts conventions):
    // it changes with any listed session's status, busy, awaitingInput or
    // lastActivityAt, and a 304 lets an unchanged poller skip the body.
    const serialized = JSON.stringify(body)
    const etag = strongEtag(serialized)
    if (ifNoneMatchHits(req.headers["if-none-match"], etag)) {
      res.writeHead(304, { etag, "content-type": "application/json", vary: "accept-encoding" })
      res.end()
      return true
    }
    await sendJsonNegotiated(req, res, 200, body, { serialized, headers: { etag } })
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
      { ...(profileRef ? { profileRef } : {}), sinceMs: Date.now() - parsed.ms },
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
    const exclusiveLabelBody = b.exclusiveLabel === true || b.exclusiveLabel === "true"
    const exclusiveLabelValue = typeof b.label === "string" ? b.label.trim() : ""
    const operatorRoot = !resolveCallerSessionIdFor?.(req) && !(typeof b.parentSessionId === "string" && b.parentSessionId.length > 0)
    const spawnArgs = buildSpawnSessionHttpArgs(b, adapter, preset, sessionPresets)
    const implicitPredecessor = !succeedsId && operatorRoot && !spawnArgs.attach && spawnArgs.keepAlive && exclusiveLabelValue
      ? findPermanentPredecessor(registry, exclusiveLabelValue)
      : undefined
    succeedsFrom ??= implicitPredecessor
    const exclusiveRoot = Boolean((exclusiveLabelBody || implicitPredecessor) && exclusiveLabelValue && operatorRoot)
    if (exclusiveRoot) {
      const holder = findLiveLabelHolder(registry, exclusiveLabelValue, succeedsFrom?.id)
      if (holder) {
        json(409, {
          error: "label_in_use",
          holderSessionId: holder.id,
          message:
            `live session "${holder.id}" already carries the operatorLabel "${exclusiveLabelValue}". ` +
            "Pass `succeeds` naming it to take the label over, or pick another label.",
        })
        return true
      }
    }
    // The session a valid session token on THIS request was minted for (header only, never the body).
    const callerCredentialSessionId = resolveCredentialSessionIdFor?.(req)
    const releaseLabel = exclusiveRoot ? reserveOperatorLabel(registry, exclusiveLabelValue) : undefined
    if (exclusiveRoot && !releaseLabel) {
      json(409, { error: "label_in_use", message: "An exclusive spawn with this label is already starting." })
      return true
    }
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
      ).finally(() => releaseLabel?.())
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
    const allowPromptFrom = b.allowPromptFrom === undefined ? succeedsFrom?.allowPromptFrom : parseSkillsField(b.allowPromptFrom)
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
          to: result.descriptor.id, includeDead: implicitPredecessor !== undefined,
          reason: "succeeds",
          actor: promptCallerLabel(resolveCallerSessionIdFor?.(req)),
        })
      } catch (err) {
        lineageHandoverWarning = `lineage handover failed: ${err instanceof Error ? err.message : String(err)}`
      }
      if (exclusiveRoot && exclusiveLabelValue && succeedsFrom.operatorLabel === exclusiveLabelValue) {
        try {
          registry.setOperatorLabel(succeedsFrom.id, undefined)
        } catch {
          // best-effort
        }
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
  //   - dedupeKey             → retry-safe admission key (1-200 chars,
  //                             `?wait=false` arm): a second POST with the
  //                             same key inside 24 h is answered 202 with
  //                             `delivery: "duplicate"` and nothing is
  //                             delivered or queued, so a client that lost
  //                             the first reply can resend without running
  //                             the prompt twice.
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
    const rawDedupeKey = (body as { dedupeKey?: unknown } | null)?.dedupeKey
    const dedupeKey = typeof rawDedupeKey === "string" ? rawDedupeKey.trim() : undefined
    if (rawDedupeKey !== undefined && (dedupeKey === undefined || dedupeKey.length < 1 || dedupeKey.length > 200)) {
      json(400, {
        error: "invalid_dedupe_key",
        message: "Body `dedupeKey` must be a string of 1 to 200 characters.",
      })
      return true
    }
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
          ...(dedupeKey !== undefined ? { dedupeKey } : {}),
          ...(forceResume ? { forceResume: true } : {}),
          ...(queue && !force ? { steer: true } : {}),
        })
        // A duplicate resolves to the item still waiting under that key (the
        // registry echoes its id): report where it sits, so a client whose
        // reply was lost learns it, instead of the id minted for this POST.
        const echoedQueueId = enq.queueId ?? queueId
        const promptQueue = echoedQueueId ? registry.get(id)?.promptQueue : undefined
        const queuePosition = promptQueue?.findIndex(p => p.id === echoedQueueId) ?? -1
        json(202, {
          ok: true,
          id,
          // Legacy field, always true on this arm — except for a duplicate,
          // where nothing was queued by this request.
          queued: enq.duplicate !== true,
          pending: enq.pending ?? enq.queued,
          delivery: enq.delivery ?? (enq.queued ? "queued-mid-turn" : "delivered"),
          ...(enq.deliveredAt ? { deliveredAt: enq.deliveredAt } : {}),
          // Present only when this prompt actually landed in the FIFO
          // (busy + `queue: true`, or held for compaction) —
          // an idle session's `queueId` never appears in `promptQueue`,
          // so `queuePosition` stays -1 and this is omitted.
          ...(queuePosition >= 0
            ? { queueId: echoedQueueId, queuePosition: queuePosition + 1 }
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
  // POST /sessions/:id/touch and POST /sessions/:id/opened-prs — the
  // external-session routes (register/refresh an `external` row, record a
  // PR it opened so the sentinel auto-link arms). Handler body lives in
  // src/http/external-session-routes.ts (http-server.ts is freeze-frozen at
  // its baseline line count).
  if (
    (path.match(/^\/sessions\/([^/]+)\/touch$/) || path.match(/^\/sessions\/([^/]+)\/opened-prs$/)) &&
    req.method === "POST"
  ) {
    return await handleExternalSessionRoutes({
      req,
      path,
      registry,
      json,
      readJsonBody,
      decodePathId,
      externalClaimTrustedFor,
    })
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
      const pct = computeContextPct(desc.contextSize, desc.contextUsed, desc.model) ?? policy.continueFreshAtPct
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
  // another harness/model/access profile (`performSessionHandoff`, the same
  // path as `session_handoff`). Body `{ to, model?, access?, notes?,
  // keepSource?, dryRun? }`; :id is stopped once the successor runs, unless
  // `keepSource`. `dryRun` persists and spawns nothing.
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
    for (const flag of ["dryRun", "keepSource"] as const) {
      if (b[flag] !== undefined && typeof b[flag] !== "boolean") {
        json(400, { error: flag === "dryRun" ? "invalid_dry_run" : "invalid_keep_source", message: `${flag} must be a boolean` })
        return true
      }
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
      // Fail early with the refusals the real handoff gives (read-only).
      const unsupported = handoffUnsupportedReason(prev); if (unsupported) { json(409, { error: "session_needs_migrate", message: `session_handoff: ${unsupported}` }); return true }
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
        const pct = computeContextPct(prev.contextSize, prev.contextUsed, prev.model) ?? policy.continueFreshAtPct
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
      json(501, { error: "handoff_not_enabled", message: "POST /sessions/:id/handoff needs the host to inject `resolveAgentAdapter`." })
      return true
    }
    try {
      const result = await performSessionHandoff(
        {
          spawn: {
            registry, resolveAgentAdapter, buildOrchestratorMcp, daemonMcpUrl,
            ...(provisionWorktree ? { provisionWorktree } : {}),
            ...(listCatalogModels ? { listCatalogModels } : {}),
            ...(resolveSandboxProvider ? { resolveSandboxProvider } : {}),
            ...(webhookNotifier ? { webhookNotifier } : {}),
            ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
            ...(listAgentAdapters ? { listAgentAdapters } : {}),
          },
          ...(cronScheduler ? { rearmCrons: (from, to) => cronScheduler.rearmSessionTarget(from, to) } : {}),
        },
        withContextPolicy(prev).source,
        {
          harness: to,
          allowNoChange: true,
          closeSource: b.keepSource !== true,
          ...(typeof b.model === "string" ? { model: b.model } : {}),
          ...(access ? { access: { profileRef: access.profileRef as string } } : {}),
          ...(notes ? { notes } : {}),
        },
      )
      const session = registry.get(result.to)
      json(201, {
        ok: true, continuedFrom: result.from, continuedTo: result.to, checkpointId: result.checkpointId,
        path: result.checkpointPath, handoff: session?.handoff, sourceClosed: result.sourceClosed,
        ...(result.rearmedCrons ? { rearmedCrons: result.rearmedCrons } : {}),
        warnings: result.warnings,
        ...(session ? { session: sessionDescriptorForHttp(session) } : {}),
      })
    } catch (err) {
      if (err instanceof HandoffError) {
        const spawnCode = typeof err.details?.spawnCode === "string" ? err.details.spawnCode : undefined
        json(spawnCode ? spawnFailureStatus(spawnCode) : 409, { error: spawnCode ?? err.code, message: err.message, ...(err.details ?? {}) })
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
    // A session the in-memory registry no longer holds (older than its
    // history window, or reaped) still has its sidecar and conversation link
    // on disk: restart from those, and say what the disk could not give back.
    const target = await resolveRestartTarget(registry, id)
    if (target.kind === "not-resumable") {
      json(409, {
        error: "cold_session_not_resumable",
        message: `session "${id}" is on disk but cannot be resumed: ${target.reason}.`,
      })
      return true
    }
    if (target.kind === "none") {
      json(404, { error: "no_session", message: `no session "${id}" found` })
      return true
    }
    const prev = target.prev
    const coldRestore = target.kind === "disk" ? { from: "disk" as const, notRestored: target.notRestored } : undefined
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
        ...(coldRestore ? { coldRestore } : {}),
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
    const resolved = registry.findByIdOrName(rawIdOrName) ?? registry.get(rawIdOrName)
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
    ?? registry.get(rawIdOrName)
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
    // Raw structured events.jsonl records (what /export's daemon-events
    // strategy reads) for rich panels. Read-only GET, no auth gate, like /export.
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
    const tailRaw = qs.get("tail")
    if (tailRaw !== null) {
      await sendEventsTail(req, res, id, tailRaw)
      return true
    }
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

    // events.jsonl is keyed by the agentproto session id (`id` above, or the
    // raw path segment when the registry doesn't know it). The read seeks via
    // the cached seq→offset index and stops one record past `limit`
    // (events-jsonl-reader.ts), so it never scans the file.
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
  // reason?: "completed"|"stopped" }`. With `successor`, the succession is
  // also declared (`succeededBy`/`succeeds`) and the live AND dead-resumable
  // non-archived children are re-parented to the successor (archived ones
  // stay). Without `successor`, children keep their `parentSessionId` (their
  // `message_parent` reports to a superseded parent are refused with
  // `reason: "superseded"` + `continuedTo`).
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

import { handleNativeInbound, handleProviderInbound, journaledInbound } from "../messaging/http-inbound.js"

import { APP_ICON_RE, APP_MANIFEST_RE, APP_UI_ASSET_RE, INSTALLED_STORE_APP_ID, appUiShellSameOrigin, guardAppUiShell, handleAppExternalBlob, handleAppIcon, handleAppManifest, handleAppUiAsset, handleAppUiPage, appUiOriginTrusted, isAppUiShellRequest, normalizeStoreRedirectUrl, requestEmbedToken, requestHttpBaseUrl, resolveStoreRedirectUrl } from "./http-app-ui.js"
export { INSTALLED_STORE_APP_ID, normalizeStoreRedirectUrl, requestHttpBaseUrl, resolveStoreRedirectUrl } from "./http-app-ui.js"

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

import { readBoundedJson, readJsonBody } from "./http-request-body.js"
import { isJsonContentType } from "./content-type.js"
import { handleSudoHttp } from "../sudo/http.js"
import { handleSandboxes } from "./routes/sandboxes.js"
import { handlePresets } from "./routes/presets.js"
import { handleTunnels } from "./routes/tunnels.js"
import { handleSentinels } from "./routes/sentinels.js"
import { handleFollows } from "./routes/follows.js"
import { handleLlmEndpoint } from "./routes/llm-endpoint.js"
import { handleDeviceInference } from "./routes/device-inference.js"
import { handleDeviceSpawn } from "./routes/device-spawn.js"
import { handleDevicePrompt } from "./routes/device-prompt.js"
import { handleRemoteControl } from "./routes/remote-control.js"
import { handleRoutinesListing, handleRoutineDefs } from "./routes/routines.js"
import { handleReactionsHealth } from "./routes/reactions-health.js"
import { handleWorkflows } from "./routes/workflows.js"
import { handlePolicies } from "./routes/policies.js"
import { handleTasks } from "./routes/tasks.js"
import { handlePermissions, resolveDelegationGateMode, resolveProfileGateMode, resolveStdioMountGateMode } from "./routes/permissions.js"
import { handlePairings } from "./routes/pairings.js"
import { handleDevices } from "./routes/devices.js"
import { handleCron } from "./routes/cron.js"
import { handleAppUiToolCall, handleAppLinkAuth, handleApps } from "./routes/apps.js"
import {  } from "./routes/shared.js"
export { HOST_SCOPE_HEADER } from "./routes/shared.js"
export type { SentinelHttpDeps } from "./routes/shared.js"
import { handleExternalSessionRoutes } from "./external-session-routes.js"
