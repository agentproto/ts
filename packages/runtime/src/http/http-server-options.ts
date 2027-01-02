/**
 * `RuntimeHttpServerOptions`, the dependencies a host injects into
 * `startHttpServer`.
 * Moved verbatim out of `http-server.ts`, which re-exports it.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { A2aTaskHttpConfig } from "../messaging/a2a-task-http.js"
import type { ActivityProjector } from "../orchestration/activities.js"
import type { AppRegistry } from "../apps/registry.js"
import type { AppToolCallDeps } from "../apps/tools.js"
import type { BranchGcOperatorApprover, BranchGcRunner, BranchGcVerdictRecorder } from "../git/branch-gc.js"
import type { BrowserAdapterLister, BrowserAdapterResolver } from "../browser/tools.js"
import type { AllowlistEntry } from "../command-allowlist.js"
import type { ConfigToolsDeps } from "../config/config-tools.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { DelegationGateMode } from "../permissions/delegation-gate.js"
import type { EventRing } from "../event-ring.js"
import type { RuntimeEvents } from "../events.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { HostRegistry } from "../host-registry.js"
import type { SessionTokenMode } from "../config/identity-defaults.js"
import type { InboundEndpointStore } from "../messaging/inbound-endpoints.js"
import type { InboundJournal } from "../messaging/inbound-journal.js"
import type { InboundMessage, InboundRouteMode } from "../messaging/inbound-router.js"
import type { ProbeResponder } from "../ingress-guard.js"
import type { JoinTokenRegistry } from "../join-token-registry.js"
import type { LlmEndpointRegistry } from "../llm-endpoint-registry.js"
import type { McpAppSandboxOptions } from "../sandbox/mcp-app.js"
import type { CacheHints, EventsStreamHandler, HumanGate, TaskProjector } from "../mcp-modern/index.js"
import type { McpProxyRegistry } from "../mcp/proxy.js"
import type { McpObservationStore } from "../mcp/session-observer.js"
import type { ResolvedMessagingDefaults } from "../config/messaging-defaults.js"
import type { ModelCooldownEntry } from "../model-cooldowns.js"
import type { OrchestratorMcpServerFactory, OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import type { PairingRegistry } from "../devices/pairing-registry.js"
import type { ReachConnectOrchestrator } from "../reach/connect/orchestrator.js"
import type { ProfileGateMode } from "../accounts/profile-gate.js"
import type { RequireProofAction } from "../permissions/proof-gate.js"
import type { RemoteController } from "../remote-controller.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionFollowDeps } from "../orchestration/session-follow-tools.js"
import type { SessionLiveRelay } from "../sessions/live-relay.js"
import type { SessionScreencastReader } from "../browser/session-screencast.js"
import type { SessionBrowsersReader } from "../browser/session-browsers.js"
import type { SessionPrsReader } from "../review/session-prs.js"
import type { BrowserTabHistory } from "../browser/browser-tab-history.js"
import type { BuildOrchestratorMcp, SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import type { SandboxSessionStats, SessionsRegistry } from "../sessions/types.js"
import type { StdioMountGateMode } from "../permissions/stdio-mount-gate.js"
import type { CompletionPolicySupervisor } from "../orchestration/supervisor.js"
import type { TaskLedger } from "../orchestration/task-ledger.js"
import type { TelegramBotCredsStore } from "../messaging/telegram-bot-creds.js"
import type { TunnelRegistry } from "../tunnels/registry.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import type { WorkspaceBrains } from "../memory/workspace-brains.js"
import type { WorktreeGcRunner } from "../git/gc.js"
import type { WorktreeProvisioner } from "../git/isolation.js"
import type { WorktreeStatusLister } from "../git/status.js"
import type {
  AdapterCapabilitiesLister,
  AgentAdapterInstaller,
  AgentAdapterLister,
  AgentAdapterResolver,
  CatalogModelsLister,
} from "./http-adapter-types.js"
import type { AuthSource } from "./http-auth.js"
import type { SentinelHttpDeps } from "./http-server.js"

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
  /** Names-only comparison of current daemon configuration and process environment. */
  daemonEnvStatus?: () => Promise<{
    applied: string[]
    stale: string[]
    /** The secret-looking variables of the daemon's own environment, by name (never values), and the agent env filter's mode. */
    agentEnv?: { mode: "on" | "observe" | "off"; forced: boolean; count: number; names: string[] }
  }>
  /**
   * Heap diagnostics (E99), behind the operator-only `GET /debug/heap` and
   * `POST /debug/heap-snapshot`. Absent ⇒ both routes 404.
   */
  heapDiagnostics?: {
    report(): import("../heap-diagnostics.js").HeapReport
    snapshot(): import("../heap-diagnostics.js").HeapSnapshotResult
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
   * `allowTools`, when present, is parsed from the request's
   * `?allowTools=a,b` query string (see `handleMcp` below) — an ALLOWLIST
   * for this one request: only the named tools register. The parameter
   * present but EMPTY (`?allowTools=`) admits no tool; absent, no allowlist
   * applies. The authoring tools and `self_inspect` follow it and
   * `denyTools` like any other tool. A workflow agent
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
    /** The app call token header of this request, as sent (`x-agentproto-app-call`). `app_call` uses it, and the permissions tools to tell an app from the operator. */
    appCallToken?: string,
    /** `/tools` only: the caller named a session without proving it, so the grants its manifest carries are withheld. */
    bareClaim?: boolean,
    /** The external entry this server answers. Set, a caller with no session still meets the approval a tool declared `approve` asks for; unset (the daemon's own in-process server), the caller asks it itself. */
    entry?: "mcp" | "rest",
  ) => Promise<McpServer>
  /** The accesses of the app sessions (`apps/door`): told when the tools can be served, and when the server stops. */
  appDoors?: import("../apps/door/doors.js").AppDoors
  /**
   * Optional — when wired, every `/mcp` request carrying a
   * `?callerSessionId=` has its `initialize` / `server/discover` /
   * `tools/list` outcome recorded per session (see `mcp/session-observer.ts`)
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
   *  token. Browsers can't read the daemon's registry entry (mode 0600)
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
   *  (`vscode-webview:`, `vscode-file:`, and the Telegram Web origins) — WHO may EMBED the standalone app host in an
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
  readDeviceSpawnAllow?: () => Promise<boolean>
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
  /** Optional — when wired, exposes `/reach/connect*` and `/reach/connections*`
   *  for the local CLI: pairing progress, connection status and test cards. */
  reachConnect?: ReachConnectOrchestrator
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
  approvals?: import("../approvals/engine.js").ApprovalsEngine
  sudoService?: import("../sudo/service.js").SudoService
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
  approvalsAdapterSurfaces?: readonly import("../approvals/http.js").AdapterDecisionSurface[]
  /** Verified user ids allowed to read and decide one approval through an
   *  approval link (`approvals.humanTelegramIds` in config, digits only).
   *  Empty/absent ⇒ approval links are off: `GET /approvals/:id` and the
   *  link channel's decision route refuse every link token. */
  approvalsHumanTelegramIds?: readonly string[]
  /** The approval page decides (approvals.pageDecides): a link decision must then carry the hash of the act it showed.
   *  Off unless a host sets it, so today's console pages keep deciding as they do. */
  approvalsPageDecides?: boolean
  /** Whether the page decides, read at each decision instead of at boot: a page session already handed out stops deciding the
   *  moment the setting is turned off. Absent ⇒ read from the daemon's own configuration at the decision. */
  approvalsPageDecidesNow?: () => Promise<boolean>
  /** The channel an approval link decides as (`approvals/approval-link`
   *  wiring): the adapter channel id whose link tokens this daemon mints.
   *  Absent ⇒ a link still reads (and reads files) but its decides always
   *  refuse `channel_disabled`. Only read when `approvals` is wired. */
  approvalsLinkChannel?: string
  /** The folder an approval's files are relative to, for
   *  `GET /approvals/:id/attachments[/:name]` (same resolver as the Telegram bridge). */
  approvalsAttachmentDir?: (
    record: import("../approvals/types.js").ApprovalRecord,
  ) => string | undefined | Promise<string | undefined>
  /** Optional — when wired, exposes /cron routes for creating and
   *  managing durable cron jobs. Without it the routes 404. */
  cronScheduler?: import("../automation/cron-scheduler.js").CronScheduler
  /** Optional — when wired, exposes `POST /routine-defs/:id/trigger` — fires
   *  an AIP-41 `.routines/<id>/ROUTINE.md` routine's target immediately,
   *  bypassing its schedule (mirrors `POST /cron/:id/run`) — and
   *  `POST /routine-defs/reconcile`, which re-scans `.routines/*` and
   *  registers/updates/removes live cron jobs to match (the same pass
   *  `index.ts` runs once at boot, callable on demand so a routine dropped
   *  after boot schedules without a daemon restart). Also backs
   *  `GET /routines` (routine DEFINITIONS). Without it `/routine-defs/*`
   *  404s and `GET /routines` 404s. */
  routineRegistrar?: import("../automation/routine-registrar.js").RoutineRegistrar
  /** Optional — when wired, exposes `GET /reactions` with the reaction
   *  runner's health read model and the wiring's current live/refused set.
   *  Without it the route 404s. */
  reactions?: {
    health(): import("../action-hooks/reaction-runner.js").ReactionHealth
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
    /** Create the operator credential file when the server starts (a real daemon start sets it; embedded
     *  servers and tests leave it off, so they never write into the agentproto home). */
    operatorCredential?: boolean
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
  /** Optional — sources scanned by `GET /workflow-definitions[/:ref]`. Default:
   *  installed apps plus the daemon's workspaces file and home. */
  workflowDefinitionSources?: import("../workflows/sources.js").WorkflowSourcesDeps
  /** Optional — when wired, exposes /apps/:appId/apply, DELETE /apps/:appId/apply,
   *  and GET /scopes/:scopeId/apps routes for applying apps to scopes. Same
   *  service the MCP `app_apply/app_unapply/app_list_applied` tools use. */
  appRegistry?: AppRegistry
  /** Apps served on an origin of their own (`apps.isolated`, read strictly by the host) and the built-in ones that must be. Absent: none. */
  appIsolation?: import("./edge.js").IsolationInput
  /** Installed apps whose screen runs in a sandboxed frame (`apps.framed`). Absent: none. */
  appFramed?: import("../apps/framed/settings.js").FramedSetting
  /** Owner opening's durable binding path and optional test overrides for the clock, settings, audit, limits and Telegram key. */
  ownerOpening?: import("./routes/owner-opening.js").OwnerOpeningHost["ownerOpening"]
  /** Device grants of apps served on their own origin (`POST /apps/<id>/device-grant/*`). Absent: those routes answer 503. */
  deviceGrants?: import("../apps/device-grant/service.js").DeviceGrantService
  /** Counts which apps' pages call which app (`apps/cross-app-count.ts`); the gateway's own. Absent: nothing is counted. */
  pageCalls?: import("../apps/cross-app-count.js").PageCallCounter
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
  /** The reader behind `GET /sessions/:id/browsers`, its thumbnail and its
   *  recording.mp4 (session-browsers.ts). Omitted -> the server builds its
   *  own from `appToolCallDeps.callImportedTool`, the shared screencast
   *  reader, the sessions' `browserRecordings` links and the live relay's
   *  kept streams. */
  sessionBrowsers?: SessionBrowsersReader
  /** The reader behind `GET /sessions/:id/prs` (session-prs.ts). Omitted ->
   *  the server builds its own from the sessions' `openedPrs` and the
   *  daemon's labelled `gh` runner. */
  sessionPrs?: SessionPrsReader
  /** Durable, bounded record of the browser tabs a session owned. Omitted ->
   *  the server builds its own at `<agentprotoHome>/browser-tabs.json`. */
  browserTabHistory?: BrowserTabHistory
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
    build?: { sha?: string; builtAt?: string; source?: string; release?: string }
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
    ingressHealth?: () => import("../messaging/delivery-supervision-wiring.js").DeliverySupervisionHealth
    /** AIP-53 app-data backup freshness; kept in sync with `daemon_health`'s `appBackup`. */
    appBackup?: () => import("../apps/backup.js").AppBackupStatus
  }
}
