/**
 * Typed HTTP + MCP client for the agentproto daemon. This is the ONLY
 * module that talks to the daemon over the network — everything else in
 * the extension goes through a DaemonClient instance.
 *
 * Auth (recon §Auth): the daemon's per-boot bearer token is auto-resolved
 * from (in order): an explicit config.tokenPath override → the global
 * `~/.agentproto/daemons/<port>.json` keyed by the daemon's listen port →
 * the active workspace's `<cwd>/.agentproto/runtime.json`, and only when
 * that file's own `port` matches the daemon we're dialling. The workspace
 * file is keyed by workspace, not by port, so a second daemon booted on
 * the same root overwrites it with another process's token — hence the
 * port-keyed registry outranks it. Loopback requests without a token are
 * accepted by the daemon in its default "none" auth mode, so a missing
 * token is non-fatal — methods still work, they just don't send the
 * Authorization header.
 *
 * The token is regenerated on every daemon boot, so a cached one goes
 * stale the moment the daemon restarts. Gated requests therefore go
 * through authedFetch(), which re-resolves and replays ONCE on the
 * daemon's `sessions_unauthorized` 401.
 *
 * Every method throws on a non-2xx response. JSON-RPC 2.0 `tools/call`
 * results (POST /mcp) are unwrapped from the MCP content envelope into a
 * parsed JS value.
 */

import { readFile } from "node:fs/promises"
import { homedir, hostname, networkInterfaces } from "node:os"
import { join, resolve } from "node:path"

import type { WorktreeField } from "@agentproto/runtime"
import { operatorCredentialHeaders } from "@agentproto/runtime/operator-credential"

import { type DaemonConfig, buildAuthHeaders } from "../config.js"
import { renestCatalog } from "./daemonCompat.js"
import type {
  ActivityListFilter,
  ActivityRecord,
  AdapterInfo,
  AdapterModelInfo,
  CapabilitiesInventoryView,
  CapabilityBundle,
  SessionCapabilitiesView,
  AdapterInstallResult,
  AuthProfileSummary,
  CatalogModelsResponse,
  CatalogProviderModelsResponse,
  CreateAuthProfileRequest,
  CreatedAuthProfileResult,
  DaemonHealth,
  Device,
  DeviceSessionOutput,
  DiscoveredCredential,
  HarnessCapabilities,
  ImportCredentialRequest,
  InstalledAppInfo,
  LlmEndpointDescriptorResult,
  LlmEndpointLinksResult,
  LlmEndpointReloadPacksResult,
  LlmEndpointSetLinkResult,
  LlmEndpointStartOptions,
  LlmEndpointStatusResult,
  LlmEndpointUpstreamTestResult,
  PendingPermission,
  ProviderPresetEntry,
  RestartOverridePayload,
  RouteSpec,
  SessionDescriptor,
  SessionEventsPage,
  SessionEventsPollResult,
  SessionSummary,
  TaskListFilter,
  TaskPatchInput,
  TaskPatchResult,
  TaskRecord,
  UserPreset,
  WorkspacesConfig,
  WorktreeGcResult,
  AppCatalogEntry,
  WorkflowRunStart,
} from "./types.js"

export interface SessionEventsOptions {
  /** Return only records with seq > since (cursor for incremental polling). */
  since?: number
  /** Cap the page size (daemon clamps to [1, 2000], default 500). */
  limit?: number
}

/** Raised when a session has no structured events.jsonl (terminal/command
 *  sessions, or one that predates the capture) so callers can fall back to
 *  raw output instead of treating it as a hard error. */
export class NoTranscriptError extends Error {
  constructor(public readonly sessionId: string) {
    super(`no structured transcript for session ${sessionId}`)
    this.name = "NoTranscriptError"
  }
}

/** The MCP server rejected a tool call's ARGUMENTS at the input schema
 *  (JSON-RPC `-32602` — e.g. a daemon older than the additive limit/cursor
 *  pagination params seeing an unknown key). Distinguishes "old daemon"
 *  from any other tool failure so paging clients can fall back once. */
export class McpInvalidParamsError extends Error {
  constructor(toolName: string, detail: string) {
    super(`MCP ${toolName} rejected the arguments: ${detail}`)
    this.name = "McpInvalidParamsError"
  }
}

/** Full `app_list` records per page. A full record runs a few KB (more with
 *  a long app_run history), so 10 stays well under the daemon's 100 KB MCP
 *  result cap; a page that still trips it is halved and retried. */
export const APP_LIST_PAGE_SIZE = 10

/** The daemon replaced a tool result with its over-budget
 *  `{ truncated: true }` marker. A truncated response must never be read
 *  as an empty list — callers surface this as an error. */
export class McpResultTruncatedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "McpResultTruncatedError"
  }
}

/** An older daemon that predates an additive tool/argument rejects the call
 *  either as invalid params (-32602) or as an unknown tool/method. The
 *  wording is deliberately NARROW: tool handlers legitimately fail with
 *  their own "…/"adapter "x" was not found" messages (e.g. an unknown slug
 *  through `adapter_models`), and matching a bare /not found/ would misread
 *  that as "the daemon lacks the tool" and trigger the legacy fallback —
 *  which walks the full listing and comes back empty. */
function isMissingToolOrParam(err: unknown): boolean {
  if (err instanceof McpInvalidParamsError) return true
  const message = err instanceof Error ? err.message : String(err)
  return /unknown tool|method not found/i.test(message)
}

/** Older listers omit the compact-only `installed` flag; derive the coarse
 *  readiness status so callers that sort/install by `status` keep working
 *  with compact rows. A full row — or a modern compact row, which surfaces
 *  the daemon's exact `status` — already carries the truthful status and is
 *  returned untouched. */
export function normalizeCompactAdapter(adapter: AdapterInfo): AdapterInfo {
  if (adapter.installed === undefined || adapter.status !== undefined) return adapter
  return { ...adapter, status: adapter.installed ? "ready" : "supported" }
}

/** Raised by {@link DaemonClient.addWorkspace} on a 404 — the daemon predates
 *  the isomorphic `POST /workspaces` route, not a bad request. */
export class WorkspacesRouteMissingError extends Error {
  constructor() {
    super("POST /workspaces is not available on this daemon — update your agentproto install.")
    this.name = "WorkspacesRouteMissingError"
  }
}

/** Raised by {@link DaemonClient.listActivities} on the daemon's 501
 *  `activities_not_configured` — it was started without an activity
 *  projector wired, not "no activities right now". Callers must not treat
 *  this the same as an empty list. */
export class ActivitiesUnavailableError extends Error {
  constructor() {
    super(
      "GET /activities is not enabled on this daemon — it was started without an activity projector.",
    )
    this.name = "ActivitiesUnavailableError"
  }
}

/** Raised by the task-ledger methods when the daemon was started without a
 *  task ledger wired. Unlike `/activities`, an unwired `/tasks` has no
 *  dedicated 501 — every route under it 404s through the generic dispatcher
 *  fallthrough (`{error:"not_found"}`), which is what this class detects and
 *  re-raises as a typed, recognisable failure instead of a raw 404. */
export class TasksUnavailableError extends Error {
  constructor() {
    super(
      "The task ledger is not enabled on this daemon — it was started without a task ledger wired.",
    )
    this.name = "TasksUnavailableError"
  }
}

export interface SpawnAgentOptions {
  adapter: string
  cwd?: string
  workspaceSlug?: string
  resumeSessionId?: string
  mode?: string
  model?: string
  effort?: string
  /** Explicit routing rail (gateway + optional custom baseUrl). Mirrors the
   *  daemon's `route` body field on POST /sessions/agent (parseRouteField);
   *  set it when a model bills a non-default gateway (openrouter/requesty/…)
   *  so the wallet resolves correctly instead of falling back to the
   *  adapter's native provider. */
  route?: RouteSpec
  /** Named auth-profile binding — the wallet this session bills. Mirrors the
   *  daemon's `access` body field (parseAccessField). Without it a spawn
   *  resolves to the daemon's default wallet, which 500s the serviceability
   *  guard for any model that needs an api-key profile. */
  access?: {
    profileRef?: string
  }
  auth?: {
    mode: "subscription" | "api-key"
    token?: string
    apiKey?: string
  }
  prompt?: string
  label?: string
  role?: string
  promptAppend?: string
  orchestrator?: boolean | object
  mcpServers?: unknown[]
  trace?: boolean
  permissionHold?: boolean
  /** Opt this spawn into a direct in-band `[child-crashed]` notice to its
   *  parent session if it later crashes. Mirrors the daemon's
   *  `notifyParentOnCrash` body field on POST /sessions/agent. Default false. */
  notifyParentOnCrash?: boolean
  /** Source label recorded on the descriptor (this client stamps "vscode"). */
  origin?: string
  /** ID of a saved user preset from ~/.agentproto/presets.json whose axes are expanded server-side. */
  presetId?: string
  /** Isolate this spawn into its own git worktree instead of spawning in
   *  `cwd` directly — the daemon's `worktree` body field on POST
   *  /sessions/agent (`parseWorktreeField`), same `boolean | { slug?, base?,
   *  async? }` shape. `slug` names BOTH the worktree directory and its
   *  branch (`wt/<slug>`), which is how a "start a new session on <branch>"
   *  recovery from a typed restart failure asks for that exact branch.
   *  Honouring it is the daemon's policy's call (`worktrees.isolation`), and
   *  it is ignored entirely for a sandbox spawn (the box already isolates). */
  worktree?: WorktreeField
}

export interface SpawnTerminalOptions {
  argv: string[]
  cwd?: string
  workspaceSlug?: string
  label?: string
  name?: string
  env?: Record<string, string>
}

export interface PromptOptions {
  interrupt?: boolean
  /** wait=true blocks until the turn ends; wait=false is fire-and-forget. */
  wait?: boolean
  /** Append to the daemon's FIFO instead of the mid-turn 409 rejection when
   *  the session is busy — see `SessionsRegistry.enqueuePrompt`'s `queue`
   *  opt. A no-op on an idle session (dispatches immediately either way). */
  queue?: boolean
  /** Only meaningful alongside `queue`: insert at the FRONT of the FIFO
   *  instead of the back. Never touches the live turn — that's `interrupt`. */
  force?: boolean
}

/** One entry in `GET /sessions/:id/queue` — the after-the-fact prompt FIFO
 *  view. Mirrors `@agentproto/runtime` QueuedPromptView. */
export interface QueueViewItem {
  id: string
  /** Human-readable origin ("user", "agent <id>", "child <id>"). */
  origin: string
  /** Short text preview of the queued message. */
  preview: string
  /** Full prompt text, preserving line breaks. */
  text: string
  queuedAt: string
  /** 0 = next to dispatch. */
  position: number
}

/** `POST /sessions/:id/prompt?wait=false`'s response body — `pending` (with
 *  `queueId`/`queuePosition`) is present only when the prompt genuinely
 *  landed in the FIFO rather than dispatching immediately. */
export interface PromptResult {
  ok: boolean
  id: string
  queued: boolean
  pending?: boolean
  queueId?: string
  queuePosition?: number
}

export interface WaitOptions {
  event?: "turn-end" | "awaiting-input" | "exited" | "any"
  since?: number
  timeoutMs?: number
}

export interface RespondPermissionInput {
  decision: "approve" | "deny"
  optionId?: string
  scope?: "once" | "always"
  /** Free-text answer to a question, or the reason for rejecting a plan. */
  feedback?: string
  /** Answers to a multi-field question (AIP-45 `question.fields`), keyed by field id. */
  answers?: Record<string, { selected?: string[]; text?: string; value?: boolean | number }>
}

/** One `GET /brain/query` hit — the lean shape the daemon route maps
 *  provider hits to (http-server.ts). `workspace` is always present
 *  (which brain the hit came from); `sessionId`/`title` are absent for
 *  a knowledge-file source that isn't a conversation. */
export interface BrainQueryHit {
  readonly sourceId: string
  readonly workspace: string
  readonly sessionId?: string
  readonly title?: string
  readonly score: number
  readonly snippet: string
}

export interface BrainQueryResult {
  readonly workspace: string
  readonly hits: readonly BrainQueryHit[]
  /** Slugs skipped in federated mode after their provider threw. */
  readonly workspacesErrored?: readonly string[]
}

export class DaemonClient {
  private readonly config: DaemonConfig
  private readonly fetchImpl: typeof fetch
  private readonly homeDir: string
  private readonly machine: MachineAddresses
  private tokenPromise: Promise<string | undefined> | undefined

  constructor(
    config: DaemonConfig,
    fetchImpl: typeof fetch = fetch,
    homeDir: string = homedir(),
    machine: MachineAddresses = realMachine(),
  ) {
    this.machine = machine
    this.config = config
    this.fetchImpl = fetchImpl
    this.homeDir = homeDir
  }

  /** Explicit auth headers from configuration, if any. */
  get authHeaders(): Record<string, string> | undefined {
    return this.config.authHeaders
  }

  /** Base daemon URL, trailing slash stripped. */
  get url(): string {
    return this.config.daemonUrl.replace(/\/+$/, "")
  }

  // ── Health & sessions ───────────────────────────────────────────────

  async health(): Promise<DaemonHealth> {
    return this.getJson<DaemonHealth>("/health")
  }

  /**
   * GET /sessions. `includeArchived` opts into rows `session_archive`
   * hides by default — the daemon's own `list()` default (recon
   * §Session archive).
   */
  async listSessions(opts?: { includeArchived?: boolean }): Promise<SessionDescriptor[]> {
    const query = opts?.includeArchived ? "?includeArchived=true" : ""
    const body = await this.getJson<{ sessions: SessionDescriptor[] }>(`/sessions${query}`)
    return body.sessions ?? []
  }

  /**
   * GET /sessions/summaries — lightweight, paginated panel projection of
   * `listSessions()`. Returns {@link SessionSummary} rows that exclude large
   * resume/transcript/policy context, plus the total count for progressive
   * loading UIs. `limit`/`offset` are passed through; the daemon clamps them.
   */
  async listSessionSummaries(opts?: {
    includeArchived?: boolean
    lane?: "agents" | "auto"
    limit?: number
    offset?: number
  }): Promise<{ summaries: SessionSummary[]; total: number }> {
    const params = new URLSearchParams()
    if (opts?.includeArchived) params.set("includeArchived", "true")
    if (opts?.lane) params.set("lane", opts.lane)
    if (typeof opts?.limit === "number") params.set("limit", String(opts.limit))
    if (typeof opts?.offset === "number") params.set("offset", String(opts.offset))
    const qs = params.toString()
    return this.getJson<{ summaries: SessionSummary[]; total: number }>(`/sessions/summaries${qs ? `?${qs}` : ""}`)
  }

  async getSession(id: string): Promise<SessionDescriptor> {
    return this.getJson<SessionDescriptor>(`/sessions/${encodeURIComponent(id)}`)
  }

  // ── Devices ──────────────────────────────────────────────────────────

  /** GET /devices — every paired device (client/host) this daemon's registry
   *  knows about. Unauthenticated GET (loopback); rename/revoke below need
   *  the bearer, same as every other mutating verb this client sends. */
  async listDevices(): Promise<Device[]> {
    const body = await this.getJson<{ devices: Device[] }>("/devices")
    return body.devices ?? []
  }

  /**
   * GET /devices/:id/sessions — a HOST device's own `GET /sessions`,
   * forwarded over its E2E channel. Same {@link SessionDescriptor} shape
   * `listSessions()` returns for local sessions. Rejects (502) for a
   * client-role device — only a registered host answers a forwarded HTTP
   * request.
   *
   * `stale`/`capturedAt` are set when the host is offline and this is the
   * daemon's last-known-good snapshot instead of a live forward (see
   * `HostRegistry.getSessionsSnapshot`) — absent on a live response.
   */
  async getDeviceSessions(
    id: string,
  ): Promise<{ sessions: SessionDescriptor[]; stale?: boolean; capturedAt?: string }> {
    const body = await this.getJson<{ sessions: SessionDescriptor[]; stale?: boolean; capturedAt?: string }>(
      `/devices/${encodeURIComponent(id)}/sessions`,
    )
    return { sessions: body.sessions ?? [], ...(body.stale ? { stale: true, capturedAt: body.capturedAt } : {}) }
  }

  /** GET /devices/:id/sessions/:sessionId/output — a tail of that session's
   *  ring buffer, forwarded from the host. Read-only. */
  async getDeviceSessionOutput(id: string, sessionId: string): Promise<DeviceSessionOutput> {
    return this.getJson<DeviceSessionOutput>(
      `/devices/${encodeURIComponent(id)}/sessions/${encodeURIComponent(sessionId)}/output`,
    )
  }

  /** PATCH /devices/:fingerprint — rename a device (client or host). */
  async renameDevice(fingerprint: string, name: string): Promise<{ ok: boolean; target: string; name: string }> {
    return this.patchJson(`/devices/${encodeURIComponent(fingerprint)}`, { name })
  }

  /** DELETE /devices/:fingerprint — revoke a device (client or host); same
   *  effect as `pair revoke` / `devices revoke` on the CLI. */
  async revokeDevice(fingerprint: string): Promise<{ ok: boolean; revoked: string }> {
    return this.deleteJson(`/devices/${encodeURIComponent(fingerprint)}`)
  }

  /**
   * GET /brain/query — fuzzy (BM25) search over ingested session
   * transcripts. The daemon splits its corpus across multiple
   * per-workspace brains, so `workspace` is left unset here on purpose:
   * the route's own default (`workspace=all`) federates every registered
   * brain and tags each hit with the workspace it came from — exactly
   * what "search all session transcripts" (the command this backs) means.
   */
  async searchTranscripts(
    q: string,
    opts?: { topK?: number; workspace?: string },
  ): Promise<BrainQueryResult> {
    const params = new URLSearchParams()
    params.set("q", q)
    if (typeof opts?.topK === "number") params.set("topK", String(opts.topK))
    if (opts?.workspace) params.set("workspace", opts.workspace)
    return this.getJson<BrainQueryResult>(`/brain/query?${params.toString()}`)
  }

  /**
   * `session_archive` is MCP-only (there is no HTTP route) — same shape as
   * `session_restart`. The daemon guards this server-side (refuses a
   * still-alive session), so a failed archive throws with that message.
   */
  async archiveSession(idOrName: string): Promise<SessionDescriptor> {
    return this.mcpCall<SessionDescriptor>("session_archive", { idOrName })
  }

  /** `session_unarchive` — the inverse, no status guard. MCP-only. */
  async unarchiveSession(idOrName: string): Promise<SessionDescriptor> {
    return this.mcpCall<SessionDescriptor>("session_unarchive", { idOrName })
  }

  /**
   * `POST /sessions/gc` — bulk-retire ENDED sessions (the `session_gc` verb).
   * Default (no `forget`) ARCHIVES them: they stay readable and can be
   * unarchived. `forget: true` drops them permanently. `olderThanDays` limits
   * to sessions idle at least that long. Only terminal sessions are eligible —
   * a live one is never touched. Returns what it did.
   */
  async gcSessions(opts?: {
    olderThanDays?: number
    forget?: boolean
  }): Promise<{ mode: "archived" | "forgotten"; ids: string[]; count: number }> {
    return this.postJson("/sessions/gc", {
      ...(opts?.olderThanDays !== undefined ? { olderThanDays: opts.olderThanDays } : {}),
      ...(opts?.forget ? { forget: true } : {}),
    })
  }

  /**
   * `POST /worktrees/gc` — plan (and, with `apply`, execute) a worktree sweep
   * for ONE repo. DEFAULTS TO A DRY RUN: without `apply` it returns the plan
   * (`mode:"plan"`) and mutates nothing. Target the repo by `repoRoot` (the
   * daemon resolves it to the git root) or `workspaceSlug`. Engine safety is
   * server-side: only merged, clean, no-open-PR, no-live-session worktrees are
   * `reclaim`; dirty ones are `salvage` (removed only with `salvageDirty`); an
    * open PR or a live session is `hold` (kept). Throws when the daemon has no
    * gc runner wired (`501 worktree_gc_not_configured`).
    */
  async gcWorktrees(opts: {
    repoRoot?: string
    workspaceSlug?: string
    apply?: boolean
    salvageDirty?: boolean
    includeDetached?: boolean
    /** Recency window in minutes for the recent-activity guard; 0 disables it. */
    activeMinutes?: number
  }): Promise<WorktreeGcResult> {
    return this.postJson("/worktrees/gc", {
      ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
      ...(opts.workspaceSlug ? { workspaceSlug: opts.workspaceSlug } : {}),
      apply: opts.apply === true,
      salvageDirty: opts.salvageDirty === true,
      includeDetached: opts.includeDetached === true,
      ...(opts.activeMinutes !== undefined ? { activeMinutes: opts.activeMinutes } : {}),
    })
  }

  /**
   * `PATCH /sessions/:id` — set or clear a session's user-facing name (SPEC-3
   * FIX B). Each of `title`/`label`: a string sets it, `null`/`""` clears it,
   * an omitted key leaves it untouched. Returns the updated descriptor. A user
   * rename writes `label` (the winning display field) so the edit always
   * shows; the derived `title` stays the auto fallback (fork-1).
   */
  async renameSession(
    id: string,
    patch: { title?: string | null; label?: string | null },
  ): Promise<SessionDescriptor> {
    return this.request<SessionDescriptor>(
      "PATCH",
      `/sessions/${encodeURIComponent(id)}`,
      patch,
    )
  }

  async spawnAgent(opts: SpawnAgentOptions): Promise<SessionDescriptor> {
    return this.postJson<SessionDescriptor>("/sessions/agent", opts)
  }

  async spawnTerminal(opts: SpawnTerminalOptions): Promise<SessionDescriptor> {
    return this.postJson<SessionDescriptor>("/sessions/terminal", opts)
  }

  async prompt(
    id: string,
    prompt: string,
    opts: PromptOptions = {},
  ): Promise<PromptResult> {
    const wait = opts.wait ?? true
    const url = `/sessions/${encodeURIComponent(id)}/prompt?wait=${wait ? "true" : "false"}`
    return this.postJson<PromptResult>(
      url,
      {
        prompt,
        ...(opts.interrupt ? { interrupt: true } : {}),
        ...(opts.queue ? { queue: true } : {}),
        ...(opts.force ? { force: true } : {}),
      },
      // The prompt route AWAITS registry.enqueuePrompt even in wait=false
      // (fire-and-forget) mode, because admission includes the lazy resume
      // attempt (maybeResumeAgent respawns a dead/reaped adapter) plus the
      // admission checks. A resume — or a slow adapter — can blow well past
      // the blanket 30s, so the client aborted with a TimeoutError while the
      // daemon finished the work anyway (which is why the instant retry
      // "worked"). Give the prompt POST enough room for a cold resume; every
      // other route keeps the 30s default. The extension is the operator's
      // local UI: present the operator proof (loopback only) so `/compact`
      // and structured-question answers still pass where the operator is
      // required.
      { timeoutMs: 120_000, asOperator: true },
    )
  }

  /** Cancel one not-yet-dispatched item from a session's prompt FIFO —
   *  `DELETE /sessions/:id/queue/:queueId`. Idempotent: an already-gone id
   *  (dispatched, already removed) still resolves `{removed: false}`. */
  async removeQueuedPrompt(
    id: string,
    queueId: string,
  ): Promise<{ ok: boolean; id: string; queueId: string; removed: boolean }> {
    return this.deleteJson(`/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}`)
  }

  /** One entry in `GET /sessions/:id/queue` — the after-the-fact view of a
   *  session's prompt FIFO (origin, preview, text, queuedAt, position; position 0
   *  = next to dispatch). Mirrors the runtime `QueuedPromptView`. */
  async getSessionQueue(
    id: string,
  ): Promise<{ ok: boolean; id: string; queue: QueueViewItem[] }> {
    return this.getJson(`/sessions/${encodeURIComponent(id)}/queue`)
  }

  /** Reorder-only force: jump an already-queued item to the FRONT without
   *  touching the in-flight turn — `POST /:id/queue/:queueId/promote`.
   *  The after-the-fact counterpart of the enqueue-time `force` opt. */
  async promoteQueuedPrompt(
    id: string,
    queueId: string,
  ): Promise<{ ok: boolean; id: string; queueId: string; position: number }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}/promote`, {})
  }

  /** Deliver-now (interrupt): cancel whatever's running and dispatch THIS
   *  queued item as the new turn — `POST /:id/queue/:queueId/deliver`. The
   *  "I need this NOW" op; distinct from promote. */
  async deliverQueuedPrompt(
    id: string,
    queueId: string,
  ): Promise<{ ok: boolean; id: string; queueId: string; interrupted: boolean }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}/deliver`, {})
  }

  /**
   * POST /files/upload — copy raw bytes to `{cwd}/.agentproto-attachments/{name}`
   * and return the absolute path the agent's Read tool can pick up. This is the
   * transport half for a pasted screenshot: the webview can't write disk, so the
   * host hands the bytes to the daemon and gets back a path to drop into the
   * prompt.
   *
   * The body is sent RAW (not JSON) — the route reads the request stream
   * verbatim — so this bypasses `request()` and its JSON serialization. `cwd`
   * and `name` ride in the query string; both are re-validated + sanitized by
   * the route, and the route caps the body at 32 MiB (413 past that).
   */
  async uploadFile(
    cwd: string,
    name: string,
    bytes: ArrayBuffer | ArrayBufferView,
    mime: string,
  ): Promise<{ path: string; bytes: number }> {
    const body =
      bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const path = `/files/upload?cwd=${encodeURIComponent(cwd)}&name=${encodeURIComponent(name)}`
    const res = await this.authedFetch(path, {
      method: "POST",
      headers: {
        // The route ignores the content-type (it reads the raw stream) but a
        // truthful one keeps proxies/logs honest. Default when the paste has no
        // mime rather than sending an empty header.
        "content-type": mime || "application/octet-stream",
      },
      body,
      // Binary, and up to the route's 32 MiB cap — give it more headroom than
      // the 30s JSON default even though loopback makes it near-instant.
      timeoutMs: 60_000,
    })
    if (!res.ok) {
      throw new Error(`POST /files/upload failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    return (await res.json()) as { path: string; bytes: number }
  }

  /**
   * POST /sessions/:id/terminal/input — write text into a live PTY/terminal
   * session's stdin, mirroring the MCP `terminal_input` verb. `enter` (default
   * true) writes a lone carriage return in a SECOND write after the text so a
   * paste-detecting TUI (Claude Code) submits it as the Enter key. This is the
   * terminal-view reply path: a `kind: "terminal"` session has no agent
   * `prompt` route (that 400s for a PTY), so the composer routes here instead.
   */
  async writeTerminalInput(
    id: string,
    text: string,
    opts: { enter?: boolean } = {},
  ): Promise<{ ok: boolean }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/terminal/input`, {
      text,
      ...(opts.enter === false ? { enter: false } : {}),
    })
  }

  async kill(id: string): Promise<{ ok: boolean; sessionId: string }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/kill`, {})
  }

  /**
   * Set or clear a session's list-visibility pin — `POST /sessions/:id/pin`,
   * the HTTP twin of the `session_set_pinned` MCP verb. Pure sort/display
   * state: never touches keepAlive, the idle-reaper, or emits any
   * notification. See `SessionDescriptor.pinned`.
   */
  async setPinned(id: string, pinned: boolean): Promise<{ ok: boolean; sessionId: string; pinned: boolean }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/pin`, { pinned })
  }

  /**
   * Persist a new left-to-right order for the pinned sessions —
   * `POST /sessions/pinned/order`. `ids` is the FULL desired order of pinned
   * session ids (not a delta); the daemon appends any newly pinned session to
   * the end. Same quiet sort/display contract as {@link setPinned}: never
   * touches keepAlive, the idle-reaper, or emits any notification.
   */
  async reorderPinned(ids: string[]): Promise<{ ok: boolean; ids: string[] }> {
    return this.postJson(`/sessions/pinned/order`, { ids })
  }

  /** Cancel the in-flight turn on a live agent session and leave the
   *  session itself alive and idle — unlike `kill()`, which ends it. */
  async interrupt(id: string): Promise<{ ok: boolean; id: string; wasBusy: boolean }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/interrupt`, {})
  }

  /**
   * Switch the model on a LIVE agent-cli session without restarting it —
   * `POST /sessions/:id/model`. Mirrors the daemon's non-fatal contract:
   * a rejected or unsupported switch resolves `{applied:false, reason}`
   * rather than throwing — only a genuinely bad request (unknown session,
   * missing model) throws. Callers check `applied`, they don't catch for it.
   */
  async setSessionModel(
    id: string,
    model: string,
  ): Promise<{ ok: boolean; id: string; applied: boolean; model?: string; reason?: string }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/model`, { model })
  }

  /**
   * Switch the reasoning/compute budget (effort) on a LIVE agent-cli session —
   * `POST /sessions/:id/effort`, the effort-axis sibling of {@link setSessionModel}.
   * Same non-fatal contract: an effort the current model rejects resolves
   * `{applied:false, reason}` rather than throwing.
   */
  async setSessionEffort(
    id: string,
    effort: string,
  ): Promise<{ ok: boolean; id: string; applied: boolean; effort?: string; reason?: string }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/effort`, { effort })
  }

  /**
   * Switch the posture on a LIVE agent-cli session — `POST /sessions/:id/posture`.
   * A posture that maps to a native advertised harness mode switches live; one
   * with no native mode resolves `{applied:false, reason:"requires-restart"}`,
   * telling the caller to route it through {@link restartSessionWithOverride}.
   * `posture` is a canonical value ("plan"/"bypass"/…) or a raw harness mode id.
   */
  async setSessionPosture(
    id: string,
    posture: string,
  ): Promise<{ ok: boolean; id: string; applied: boolean; posture?: string; reason?: string }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/posture`, { posture })
  }

  /**
   * Restart an agent-cli session with axis overrides, carrying the conversation
   * over — `POST /sessions/:id/restart`. The single path for the restart-only
   * axes (wallet via `access.profileRef`, route via `route.gateway`, plus
   * model/effort/posture/contextProfile/mode). Returns the NEW descriptor (a
   * fresh id) with `resumeVia` ("resumed via ACP" / "…summary") and
   * `resumeFallback` describing what carried over. An unknown/ineligible
   * override is a real error (thrown), NEVER a silent blank session.
   */
  async restartSessionWithOverride(
    id: string,
    overrides: RestartOverridePayload,
  ): Promise<SessionDescriptor & { resumedFrom?: string; resumeVia?: string; resumeFallback?: boolean }> {
    return this.postJson(`/sessions/${encodeURIComponent(id)}/restart`, overrides)
  }

  async deleteSession(id: string): Promise<{ ok: boolean; id: string }> {
    return this.deleteJson(`/sessions/${encodeURIComponent(id)}`)
  }

  async exportSession(
    id: string,
    format: "markdown" | "json" = "markdown",
  ): Promise<{ content: string; format: string; adapter?: string }> {
    const url = `/sessions/${encodeURIComponent(id)}/export?format=${format}`
    return this.getJson(url)
  }

  async preview(
    id: string,
    lines = 10,
  ): Promise<{ id: string; lines: string[]; bytes: string | null }> {
    const url = `/sessions/${encodeURIComponent(id)}/preview?lines=${lines}`
    return this.getJson(url)
  }

  async wait(id: string, opts: WaitOptions = {}): Promise<unknown> {
    const params = new URLSearchParams()
    if (opts.event) params.set("event", opts.event)
    if (typeof opts.since === "number") params.set("since", String(opts.since))
    if (typeof opts.timeoutMs === "number") params.set("timeoutMs", String(opts.timeoutMs))
    const qs = params.toString()
    const url = `/sessions/${encodeURIComponent(id)}/wait${qs ? `?${qs}` : ""}`
    return this.getJson(url)
  }

  /**
   * GET /sessions/:id/events — a page of the daemon's durable, normalized
   * structured events (events.jsonl). This is the semantic source the
   * transcript panel hydrates and live-polls from (NOT the flattened
   * /stream lines, and NOT the global /events runtime stream).
   *
   * Throws {@link NoTranscriptError} on a 404 no_transcript so terminal-only
   * sessions can fall back to raw output; any other non-2xx throws normally.
   */
  async getSessionEvents(
    id: string,
    opts: SessionEventsOptions = {},
  ): Promise<SessionEventsPage> {
    const params = new URLSearchParams()
    if (typeof opts.since === "number") params.set("since", String(opts.since))
    if (typeof opts.limit === "number") params.set("limit", String(opts.limit))
    const qs = params.toString()
    const path = `/sessions/${encodeURIComponent(id)}/events${qs ? `?${qs}` : ""}`
    const res = await this.authedFetch(path, {
      method: "GET",
      headers: { "content-type": "application/json" },
      timeoutMs: 30_000,
    })
    if (res.status === 404) {
      // Distinguish "no structured transcript" from other 404s so callers
      // can degrade to raw output rather than surfacing an error.
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (body.error === "no_transcript") throw new NoTranscriptError(id)
    }
    if (!res.ok) {
      throw new Error(`GET ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    return (await res.json()) as SessionEventsPage
  }

  // ── Permissions ────────────────────────────────────────────────────

  async listPermissions(
    sessionId?: string,
  ): Promise<PendingPermission[]> {
    const url = sessionId
      ? `/permissions?sessionId=${encodeURIComponent(sessionId)}`
      : "/permissions"
    const body = await this.getJson<{ permissions: PendingPermission[] }>(url)
    return body.permissions ?? []
  }

  async respondPermission(
    id: string,
    input: RespondPermissionInput,
  ): Promise<{ ok: true; id: string; sessionId: string; decision: string; optionId?: string }> {
    // The daemon takes an answer from its owner only: this one carries the operator proof (loopback daemon only).
    return this.postJson(`/permissions/${encodeURIComponent(id)}`, input, { asOperator: true })
  }

  // ── Tunnels ────────────────────────────────────────────────────────

  async listTunnels(): Promise<unknown[]> {
    const body = await this.getJson<{ tunnels: unknown[] }>("/tunnels")
    return body.tunnels ?? []
  }

  // ── MCP surface (/mcp JSON-RPC 2.0) ────────────────────────────────

  /**
   * Invoke an MCP tool over the stateless /mcp endpoint (JSON-RPC 2.0
   * `tools/call`). Returns the parsed tool result — the MCP content
   * envelope is unwrapped, and a JSON text payload is JSON-parsed. Used
   * for MCP-only surfaces like adapter_list and session_events_poll.
   */
  async mcpCall<T = unknown>(toolName: string, args: Record<string, unknown> = {}): Promise<T> {
    const token = await this.resolveToken()
    // Announce this client's source label so a spawn made through it (agent_start)
    // is stamped origin=vscode instead of landing as a bare root
    // (#session-visibility — the daemon reads `?origin=` in handleMcp).
    const url = `${this.url}/mcp?origin=vscode`
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    })
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Streamable-HTTP MCP servers 406 unless the client accepts BOTH.
        accept: "application/json, text/event-stream",
        ...buildAuthHeaders(this.config.authHeaders, token),
        // The extension is the operator's local UI: present the operator proof
        // (loopback only) so session_compact and other operator-required acts
        // are not anonymous.
        ...operatorCredentialHeaders({ url, method: "POST", body, path: join(agentprotoRoot(this.homeDir), "operator-credential") }),
      },
      body,
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      throw new Error(`MCP ${toolName} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const envelope = await parseMcpBody(res)
    if (envelope.error) {
      if (envelope.error.code === -32602) {
        throw new McpInvalidParamsError(toolName, JSON.stringify(envelope.error.message ?? envelope.error))
      }
      throw new Error(`MCP ${toolName} error: ${JSON.stringify(envelope.error)}`)
    }
    return unwrapMcpResult<T>(envelope.result, toolName)
  }

  /**
   * Read an MCP resource over the same stateless /mcp endpoint (JSON-RPC
   * `resources/read`). Returns the first contents entry's text — the shape
   * every `ui://` panel resource serves (mcp-apps-adapter.ts registers one
   * text/html content item per read).
   */
  async readResource(uri: string): Promise<string> {
    const token = await this.resolveToken()
    const res = await this.fetchImpl(`${this.url}/mcp?origin=vscode`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Streamable-HTTP MCP servers 406 unless the client accepts BOTH.
        accept: "application/json, text/event-stream",
        ...buildAuthHeaders(this.config.authHeaders, token),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri },
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      throw new Error(`MCP resources/read failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const envelope = await parseMcpBody<{ contents?: Array<{ text?: string }> }>(res)
    if (envelope.error) {
      throw new Error(`MCP resources/read error: ${JSON.stringify(envelope.error)}`)
    }
    const text = envelope.result?.contents?.[0]?.text
    if (typeof text !== "string") {
      throw new Error(`MCP resource ${uri} returned no text content`)
    }
    return text
  }

  /**
   * adapter_list is an MCP-only tool — fetch the daemon's installed
   * adapter registry via mcpCall("adapter_list"). The COMPACT rows
   * (slug/name/version/protocol/installed/modelCount) are paged with
   * limit/cursor: shipping every model id is what pushed the old call past
   * the daemon's MCP result budget and came back as a `{ truncated: true }`
   * stub every caller misread as "nothing installed". A truncated stub
   * THROWS here, never resolves to an empty list. Older daemons that predate
   * limit/cursor pagination fall back to the single unpaged call.
   */
  async listAdapters(): Promise<AdapterInfo[]> {
    // Page-walk with limit/cursor (daemon 0.20+ additive pagination). The
    // typed McpInvalidParamsError distinguishes "daemon predates the
    // limit/cursor params" (fall back to the single unpaged call) from any
    // other failure — notably a truncation error, which must NOT re-enter
    // the unpaged fallback (it would just truncate again).
    try {
      return (await this.pageAdapterList({ limit: 50 })).map(normalizeCompactAdapter)
    } catch (err) {
      if (err instanceof McpInvalidParamsError) {
        return (await this.pageAdapterList({})).map(normalizeCompactAdapter)
      }
      throw err
    }
  }

  /**
   * Fetch the FULL detail of ONE adapter (models/modelDetails/modes/
   * routeSelection/provider/…). The listing is scoped with adapter_list's
   * `adapter` filter, so a single row is requested instead of every adapter.
   * If even that row trips the result cap, its metadata is fetched alone and
   * its models are paged through {@link listAdapterModels}. Older daemons
   * without the filter/method fall back to a full-list page-walk.
   */
  async getAdapter(slug: string): Promise<AdapterInfo | undefined> {
    try {
      const rows = await this.pageAdapterList({ adapter: slug, full: true, limit: 25 })
      return rows.find(a => a.slug === slug)
    } catch (err) {
      if (err instanceof McpResultTruncatedError) return this.getAdapterPaged(slug)
      if (err instanceof McpInvalidParamsError) return this.getAdapterFromFullListing(slug)
      throw err
    }
  }

  /**
   * Page ONE adapter's declared models. Prefers the dedicated
   * `adapter_models` tool so a runaway list (opencode is ~700 ids) can never
   * blow the result cap; falls back to the adapter's full detail on daemons
   * that predate the tool.
   */
  async listAdapterModels(slug: string): Promise<AdapterModelInfo[]> {
    try {
      const models: AdapterModelInfo[] = []
      let cursor: string | undefined
      do {
        const result = await this.mcpCall<
          | AdapterModelInfo[]
          | { models?: AdapterModelInfo[] }
          | { items?: AdapterModelInfo[]; nextCursor?: string }
        >("adapter_models", { adapter: slug, limit: 100, ...(cursor ? { cursor } : {}) })
        if (Array.isArray(result)) {
          models.push(...result)
          break
        }
        const items = (result as { items?: AdapterModelInfo[] }).items
        if (!items) {
          models.push(...((result as { models?: AdapterModelInfo[] }).models ?? []))
          break
        }
        models.push(...items)
        cursor = (result as { nextCursor?: string }).nextCursor
      } while (cursor)
      return models
    } catch (err) {
      if (isMissingToolOrParam(err)) {
        const adapter = await this.getAdapterFromFullListing(slug)
        return adapter?.modelDetails ?? (adapter?.models ?? []).map(id => ({ id }))
      }
      throw err
    }
  }

  /** Page-walk adapter_list, THROWING on the daemon's truncation stub. */
  private async pageAdapterList(args: Record<string, unknown>): Promise<AdapterInfo[]> {
    const adapters: AdapterInfo[] = []
    let cursor: string | undefined
    do {
      const result = await this.mcpCall<
        | AdapterInfo[]
        | { adapters?: AdapterInfo[] }
        | { items?: AdapterInfo[]; nextCursor?: string }
      >("adapter_list", { ...args, ...(cursor ? { cursor } : {}) })
      // The daemon's over-budget marker never reaches here: mcpCall throws
      // McpResultTruncatedError for it (unwrapMcpResult).
      if (Array.isArray(result)) {
        adapters.push(...result)
        break
      }
      const items = (result as { items?: AdapterInfo[] }).items
      if (!items) {
        // An unpaged envelope despite the limit — a daemon older than the
        // pagination params echoing the legacy { adapters } shape.
        adapters.push(...((result as { adapters?: AdapterInfo[] }).adapters ?? []))
        break
      }
      adapters.push(...items)
      cursor = (result as { nextCursor?: string }).nextCursor
    } while (cursor)
    return adapters
  }

  /** Metadata-only detail + paged models, for a single row over the cap. */
  private async getAdapterPaged(slug: string): Promise<AdapterInfo | undefined> {
    const metaFields = [
      "slug",
      "name",
      "version",
      "protocol",
      "modes",
      "spawnEnforcedPostures",
      "status",
      "hint",
      "source",
      "modelApply",
      "routeSelection",
      "provider",
    ]
    const rows = await this.pageAdapterList({ adapter: slug, full: true, fields: metaFields, limit: 25 })
    const row = rows.find(a => a.slug === slug)
    if (!row) return undefined
    const models = await this.listAdapterModels(slug)
    return {
      ...row,
      models: models.map(m => m.id),
      modelDetails: models,
      modelCount: models.length,
    }
  }

  /** Page-walk catalog_models, THROWING on the daemon's truncation stub.
   *  Returns a payload downstream code can renest: the aggregated flat rows
   *  under `{ routes: [...] }`, or the RAW legacy payload (its flat
   *  `{ routes: [...] }` wrapper or nested `{ vendors: [...] }` tree).
   *  Paged full rows keep the wallet/harness fields the pickers read even on
   *  a daemon whose compact projection predates them. */
  private async pageCatalogPayload(args: Record<string, unknown>): Promise<unknown> {
    const rows: unknown[] = []
    let cursor: string | undefined
    do {
      const result = await this.mcpCall<
        unknown[] | { routes?: unknown[]; vendors?: unknown } | {
          items?: unknown[]
          nextCursor?: string
        }
      >("catalog_models", { ...args, ...(cursor ? { cursor } : {}) })
      if (Array.isArray(result)) {
        rows.push(...result)
        break
      }
      const items = (result as { items?: unknown[] }).items
      if (items) {
        rows.push(...items)
        cursor = (result as { nextCursor?: string }).nextCursor
        continue
      }
      // Legacy unpaged envelope despite the paging args — a daemon echoing
      // either the flat { routes: [...] } or the nested { vendors: [...] }.
      const routes = (result as { routes?: unknown[] }).routes
      if (routes && routes.length > 0) {
        rows.push(...routes)
        break
      }
      return result
    } while (cursor)
    return rows
  }

  /** Legacy path: page the full listing and pick one slug. A daemon that
   *  predates the pagination params gets one unpaged full call. */
  private async getAdapterFromFullListing(slug: string): Promise<AdapterInfo | undefined> {
    try {
      const rows = await this.pageAdapterList({ full: true, limit: 25 })
      return rows.find(a => a.slug === slug)
    } catch (err) {
      if (err instanceof McpInvalidParamsError) {
        const rows = await this.pageAdapterList({ full: true })
        return rows.find(a => a.slug === slug)
      }
      throw err
    }
  }

  /**
   * {@link listAdapters} for callers that degrade gracefully — the failure
   * reason rides along instead of being swallowed, so a truncated/failed
   * listing can be surfaced to the user rather than rendered as "no
   * adapters installed".
   */
  async listAdaptersWithStatus(): Promise<{ adapters: AdapterInfo[]; error?: string }> {
    try {
      return { adapters: await this.listAdapters() }
    } catch (err) {
      return { adapters: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * Install an adapter (harness) by slug via the `adapter_install` MCP tool.
   * Returns the daemon's structured outcome — `ok` reflects the install
   * command's success, `status` the adapter's re-read readiness. An ordinary
   * install failure comes back as `{ ok:false }` (not a thrown error); only a
   * transport/protocol fault throws.
   */
  async installAdapter(slug: string): Promise<AdapterInstallResult> {
    return this.mcpCall<AdapterInstallResult>("adapter_install", { slug })
  }

  /**
   * `app_list` is an MCP-only tool. Fetch the daemon's installed-app
   * registry (each record carries the `ui` block when the app ships a
   * panel).
   *
   * The FULL records are paged with limit/cursor: one unpaged call grows
   * with every installed app (and every app_run kept in its history) until
   * it passes the daemon's MCP result budget, where the daemon replaces the
   * whole payload with a `{ truncated: true }` stub. That stub used to be
   * read as "no apps installed". A page that still trips the cap is retried
   * with a smaller limit; a single record over the cap THROWS, it never
   * resolves to an empty list. Daemons that predate limit/cursor fall back
   * to the single unpaged call.
   */
  async listApps(): Promise<InstalledAppInfo[]> {
    // `full: true`: compact app_list flattens agents/workflows to bare id
    // strings and drops `ui`, leaving the Apps tree without manifest paths.
    try {
      return await this.pageAppList(APP_LIST_PAGE_SIZE)
    } catch (err) {
      if (err instanceof McpInvalidParamsError) return this.pageAppList(undefined)
      throw err
    }
  }

  /**
   * Page-walk `app_list { full: true }`. `limit` undefined is the legacy
   * unpaged call. A truncated page is re-requested from the same cursor
   * with half the limit, down to one record.
   */
  private async pageAppList(limit: number | undefined): Promise<InstalledAppInfo[]> {
    const apps: InstalledAppInfo[] = []
    let cursor: string | undefined
    let pageSize = limit
    for (;;) {
      let result: InstalledAppInfo[] | { items?: InstalledAppInfo[]; nextCursor?: string }
      try {
        result = await this.mcpCall<InstalledAppInfo[] | { items?: InstalledAppInfo[]; nextCursor?: string }>(
          "app_list",
          {
            full: true,
            ...(pageSize !== undefined ? { limit: pageSize } : {}),
            ...(cursor ? { cursor } : {}),
          },
        )
      } catch (err) {
        if (!(err instanceof McpResultTruncatedError)) throw err
        if (pageSize !== undefined && pageSize > 1) {
          pageSize = Math.ceil(pageSize / 2)
          continue
        }
        throw new McpResultTruncatedError(
          `${err.message}${pageSize === undefined ? " (this daemon cannot page app_list)" : " (even for a single app)"}`,
        )
      }
      if (Array.isArray(result)) {
        // Unpaged body: the legacy call, or a daemon that ignores `limit`.
        apps.push(...result)
        return apps
      }
      if (!result || !Array.isArray(result.items)) {
        throw new Error(`app_list returned an unexpected response: ${JSON.stringify(result)?.slice(0, 200)}`)
      }
      apps.push(...result.items)
      cursor = result.nextCursor
      if (!cursor) return apps
    }
  }

  /**
   * `app_catalog` — the curated catalog file merged with installed status.
   * The Apps view reads it only for each app's `category`; a daemon without
   * the verb makes this throw, which callers tolerate (ungrouped fallback).
   */
  async appCatalog(): Promise<AppCatalogEntry[]> {
    const result = await this.mcpCall<AppCatalogEntry[]>("app_catalog")
    return Array.isArray(result) ? result : []
  }

  /**
   * `workflow_run_file` — start one of an installed app's workflows from
   * its emitted WORKFLOW.md (the path `app_list` reports under
   * `workflows[].path`). `cwd` should be the app's install dir so spawned
   * steps resolve the app's agents. Throws with the daemon's message when
   * the run is refused (the tool answers `isError`).
   */
  async runWorkflowFile(args: {
    path: string
    cwd?: string
    input?: Record<string, unknown>
  }): Promise<WorkflowRunStart> {
    return this.mcpCall<WorkflowRunStart>("workflow_run_file", {
      path: args.path,
      ...(args.cwd ? { cwd: args.cwd } : {}),
      ...(args.input ? { input: args.input } : {}),
    })
  }

  /**
   * `app_tool_call` — call one of an installed app's UI-exposed tools
   * (the `ui.tools` allowlist the daemon enforces). Returns the dispatched
   * tool's own result, unwrapped from the MCP content envelope.
   */
  async appToolCall(
    appId: string,
    tool: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.mcpCall("app_tool_call", { appId, tool, ...(args ? { args } : {}) })
  }

  /**
   * `harness_capabilities` — introspect what an installed adapter/harness can
   * actually do on this host: auth stores, providers, model defaults, and
   * application options. Non-secret; never carries credentials.
   */
  async harnessCapabilities(adapter?: string): Promise<HarnessCapabilities[]> {
    const result = await this.mcpCall<{ capabilities?: HarnessCapabilities[] } | HarnessCapabilities[]>(
      "harness_capabilities",
      adapter ? { adapter } : {},
    )
    if (Array.isArray(result)) return result
    return result.capabilities ?? []
  }

  /** `capabilities_inventory` — imported/discovered MCPs and installed skills per harness. Read-only. */
  async capabilitiesInventory(): Promise<CapabilitiesInventoryView> {
    return this.mcpCall<CapabilitiesInventoryView>("capabilities_inventory")
  }

  /** `bundle_list` — capability bundles, each with its computed `dangling` import ids. */
  async listBundles(): Promise<CapabilityBundle[]> {
    return this.pageList<CapabilityBundle>("bundle_list", {}, "bundles")
  }

  /**
   * Every row of a paged list tool (`{ items, nextCursor?, total }` under
   * limit/cursor). The unpaged call grows until the daemon's MCP result cap
   * replaces it with a `{ truncated: true }` marker, which `result.x ?? []`
   * read as an empty list. A page over the cap is re-requested with half the
   * limit; a single row over it, or an unreadable page, THROWS. A daemon
   * that predates limit/cursor gets the unpaged call, read through
   * `legacyKey`.
   */
  private async pageList<T>(tool: string, args: Record<string, unknown>, legacyKey: string): Promise<T[]> {
    const rows: T[] = []
    let cursor: string | undefined
    let pageSize: number | undefined = 50
    for (;;) {
      let result: unknown
      let marker: { totalBytes: number } | undefined
      try {
        result = await this.mcpCall<unknown>(tool, {
          ...args,
          ...(pageSize !== undefined ? { limit: pageSize } : {}),
          ...(cursor ? { cursor } : {}),
        })
        marker = capMarkerOf(result)
      } catch (err) {
        if (err instanceof McpInvalidParamsError && pageSize !== undefined && cursor === undefined) {
          pageSize = undefined
          continue
        }
        marker = err instanceof Error ? capMarkerOf(err.message) : undefined
        if (!marker && err instanceof McpResultTruncatedError) marker = { totalBytes: 0 }
        if (!marker) throw err
      }
      if (marker) {
        if (pageSize !== undefined && pageSize > 1) {
          pageSize = Math.ceil(pageSize / 2)
          continue
        }
        throw new McpResultTruncatedError(
          `${tool} response was truncated by the daemon's MCP result cap (${marker.totalBytes} bytes)` +
            (pageSize === undefined ? "; this daemon cannot page it" : " even for a single row"),
        )
      }
      if (Array.isArray(result)) return rows.concat(result as T[])
      const page = (result ?? {}) as { items?: unknown; nextCursor?: unknown; [key: string]: unknown }
      if (Array.isArray(page.items)) {
        rows.push(...(page.items as T[]))
        if (typeof page.nextCursor !== "string" || !page.nextCursor) return rows
        cursor = page.nextCursor
        continue
      }
      if (Array.isArray(page[legacyKey])) return rows.concat(page[legacyKey] as T[])
      throw new Error(`${tool} returned an unexpected response: ${JSON.stringify(result)?.slice(0, 200)}`)
    }
  }

  /** `session_capabilities` — the MCP servers and skills one session actually received. */
  async sessionCapabilities(sessionId: string): Promise<SessionCapabilitiesView> {
    return this.mcpCall<SessionCapabilitiesView>("session_capabilities", { sessionId })
  }

  /**
   * `catalog_models` is an MCP-only tool — fetch the daemon's read-only
   * vendor/product/route model catalog.
   */
  async catalogModels(adapter?: string): Promise<CatalogModelsResponse> {
    // Page the FULL rows with limit/cursor instead of one unpaged `full: true`
    // call: the complete catalog comfortably exceeds the daemon's MCP result
    // cap, and the resulting `{ truncated: true }` stub silently renested to
    // an EMPTY catalog — the spawn wizard then fell back to the manifest
    // picker (no route → no wallet picker, only the daemon's default wallet
    // ever attached) and the change-wallet access chip offered only "+ add
    // profile". Compact rows degrade the same way, so full is requested on
    // every page. OPTIONALLY scope to one adapter: the unfiltered routes
    // union the auth methods of EVERY adapter curating them, so eligibleProfiles
    // can name wallets a specific adapter's spawn then refuses
    // (`access_profile_ineligible` — the daemon grounds the same list per
    // adapter); adapter-scoped consumers (the spawn wizard, the session
    // pickers) must ask with their adapter slug. A daemon without the
    // `limit`/`cursor` params is detected via the typed McpInvalidParamsError
    // and answered with the legacy single unpaged full call.
    const scope = adapter ? { adapter } : {}
    try {
      const rows = await this.pageCatalogPayload({ full: true, limit: 50, ...scope })
      return renestCatalog(rows) ?? { vendors: [] }
    } catch (err) {
      if (err instanceof McpInvalidParamsError) {
        const result = await this.mcpCall<unknown>("catalog_models", { full: true, ...scope })
        return renestCatalog(result) ?? { vendors: [] }
      }
      throw err
    }
  }

  /**
   * `catalog_provider_models` is an MCP-only tool — fetch the EXHAUSTIVE
   * model list a single provider can serve (the full surface the launch-menu
   * "+" picker browses, separate from the lean spawn `catalog_models`). An
   * unknown/empty provider comes back as `{ provider, models: [] }`, never an
   * error; large providers (openrouter) return whole, so paginate client-side.
   */
  async getCatalogProviderModels(
    provider: string,
  ): Promise<CatalogProviderModelsResponse> {
    const result = await this.mcpCall<CatalogProviderModelsResponse>(
      "catalog_provider_models",
      provider ? { endpoint: provider } : {},
    )
    return result ?? { provider, models: [] }
  }

  /**
   * `llm_endpoint_status` — the daemon-supervised `@agentproto/inference-endpoint`
   * proxy sidecar's lifecycle state {running, pid, port, baseUrl, healthy,
   * startedAt, status}. `healthy` reflects a live `GET /v1/models` probe. An
   * endpoint never started this boot resolves `status: "never-started"`.
   */
  async llmEndpointStatus(): Promise<LlmEndpointStatusResult> {
    return this.mcpCall<LlmEndpointStatusResult>("llm_endpoint_status")
  }

  /**
   * `llm_endpoint_start` — spawn (or reuse) the proxy child, injecting the
   * stored provider keys + port into its env. Idempotent: an already
   * running+healthy endpoint returns its existing descriptor (with
   * `wasAlreadyRunning: true`) rather than spawning a second process.
   */
  async llmEndpointStart(
    opts: LlmEndpointStartOptions = {},
  ): Promise<LlmEndpointDescriptorResult> {
    return this.mcpCall<LlmEndpointDescriptorResult>("llm_endpoint_start", {
      ...(opts.port != null ? { port: opts.port } : {}),
      ...(opts.accessTokens != null ? { accessTokens: opts.accessTokens } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.binPath ? { binPath: opts.binPath } : {}),
    })
  }

  /**
   * `llm_endpoint_stop` — SIGTERM the proxy child and mark it stopped.
   * Idempotent on an already-stopped (or never-started) endpoint.
   */
  async llmEndpointStop(): Promise<{ ok: boolean }> {
    return this.mcpCall<{ ok: boolean }>("llm_endpoint_stop")
  }

  /**
   * Hot-reload the proxy's local packs via its `POST /v1/packs/reload` route.
   * The proxy's HTTP surface is NOT exposed through the daemon MCP verbs, so —
   * exactly like the panel's `/v1/models` discovery — this reaches the child
   * DIRECTLY over loopback using the baseUrl the daemon reports in
   * `llm_endpoint_status` (not `mcpCall`). Throws when the router isn't running
   * (no base URL) or the reload is rejected (a 400 with the validation errors
   * from an invalid packs.local.json). Returns the reloaded pack ids + count.
   */
  async llmEndpointReloadPacks(): Promise<LlmEndpointReloadPacksResult> {
    const status = await this.llmEndpointStatus()
    const baseUrl =
      status.baseUrl ?? (status.port != null ? `http://localhost:${status.port}` : null)
    if (!baseUrl) {
      throw new Error("Local Router is not running — start it before reloading packs.")
    }
    const res = await this.fetchImpl(`${baseUrl.replace(/\/+$/, "")}/v1/packs/reload`, {
      method: "POST",
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) {
      // The proxy returns `{ error: { message, errors } }` on a 400; surface the
      // field-scoped errors so a bad packs.local.json edit is legible.
      const detail = await reloadErrorDetail(res)
      throw new Error(`Pack reload failed: HTTP ${res.status}${detail ? ` — ${detail}` : ""}`)
    }
    return (await res.json()) as LlmEndpointReloadPacksResult
  }

  /**
   * Run the proxy's per-upstream live test via its `POST
   * /v1/upstreams/:provider/test` route. Reaches the child DIRECTLY over
   * loopback using the baseUrl from `llm_endpoint_status` (the HTTP surface
   * isn't exposed through the daemon MCP verbs) — exactly the transport
   * `llmEndpointReloadPacks` uses. Throws when the router isn't running.
   * Returns the {ok, status, detail} verdict (or {ok:null, reason:"no-probe"}),
   * never a secret.
   */
  async llmEndpointTestUpstream(provider: string): Promise<LlmEndpointUpstreamTestResult> {
    const status = await this.llmEndpointStatus()
    const baseUrl =
      status.baseUrl ?? (status.port != null ? `http://localhost:${status.port}` : null)
    if (!baseUrl) {
      throw new Error("Local Router is not running — start it before testing an upstream.")
    }
    const res = await this.fetchImpl(
      `${baseUrl.replace(/\/+$/, "")}/v1/upstreams/${encodeURIComponent(provider)}/test`,
      { method: "POST", signal: AbortSignal.timeout(10_000) },
    )
    if (!res.ok) {
      const detail = await reloadErrorDetail(res)
      throw new Error(`Upstream test failed: HTTP ${res.status}${detail ? ` — ${detail}` : ""}`)
    }
    return (await res.json()) as LlmEndpointUpstreamTestResult
  }

  /**
   * `llm_endpoint_list_links` — the persisted upstream→auth-profile link map
   * plus, per upstream, the profiles ELIGIBLE to be linked (matching endpoint,
   * compatible method, not disabled). MCP verb (not loopback) — the links live
   * under `~/.agentproto`, read by the daemon. Never carries a secret.
   */
  async llmEndpointListLinks(): Promise<LlmEndpointLinksResult> {
    return this.mcpCall<LlmEndpointLinksResult>("llm_endpoint_list_links")
  }

  /**
   * `llm_endpoint_set_upstream_link` — persist (or clear, with `profileId:
   * null`) the link from an upstream to a named auth-profile. The daemon injects
   * it at the proxy's next spawn; a RUNNING proxy must be restarted to apply it
   * (`restartRequired` in the result). Never restarts the proxy itself.
   */
  async llmEndpointSetUpstreamLink(
    provider: string,
    profileId: string | null,
  ): Promise<LlmEndpointSetLinkResult> {
    return this.mcpCall<LlmEndpointSetLinkResult>("llm_endpoint_set_upstream_link", {
      provider,
      profileId,
    })
  }

  /**
   * `list_provider_presets` is an MCP-only tool — fetch the daemon's gateway
   * provider presets and their key-env availability status.
   */
  async listProviderPresets(): Promise<ProviderPresetEntry[]> {
    const result = await this.mcpCall<{ presets?: ProviderPresetEntry[] } | ProviderPresetEntry[]>(
      "list_provider_presets",
    )
    if (Array.isArray(result)) return result
    return result.presets ?? []
  }

  /**
   * `auth_profile_list` — the named auth profiles configured on this host
   * (non-secret metadata only; never the credential). Optionally filtered to
   * one billing endpoint.
   */
  async listAuthProfiles(endpoint?: string): Promise<AuthProfileSummary[]> {
    return this.pageList<AuthProfileSummary>("auth_profile_list", endpoint ? { endpoint } : {}, "profiles")
  }

  /**
   * `auth_profile_create` — provision a named auth profile. The daemon writes
   * `req.credential` to the OS keychain and records the metadata; the
   * credential is INPUT-only and never returned. Response is non-secret
   * metadata plus a one-way fingerprint of the stored credential.
   */
  async createAuthProfile(
    req: CreateAuthProfileRequest,
  ): Promise<CreatedAuthProfileResult> {
    const result = await this.mcpCall<{ profile?: CreatedAuthProfileResult }>(
      "auth_profile_create",
      { ...req },
    )
    const profile = result.profile
    if (!profile) throw new Error("auth_profile_create returned no profile")
    return profile
  }

  /**
   * `auth_profile_delete` — remove a named profile and its keychain
   * credential. Idempotent: a missing id resolves `{ deleted: false }`.
   */
  async deleteAuthProfile(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.mcpCall<{ deleted: boolean; id: string }>("auth_profile_delete", { id })
  }

  /**
   * `auth_profile_set_enabled` (WS2) — enable/disable a whole profile. A
   * disabled profile is skipped by the eligibility predicate, so its models
   * drop to non-runnable. Metadata-only (the keychain credential is
   * untouched). Returns the updated non-secret profile.
   */
  async setAuthProfileEnabled(id: string, enabled: boolean): Promise<AuthProfileSummary> {
    const result = await this.mcpCall<{ profile?: AuthProfileSummary }>(
      "auth_profile_set_enabled",
      { id, enabled },
    )
    const profile = result.profile
    if (!profile) throw new Error("auth_profile_set_enabled returned no profile")
    return profile
  }

  /**
   * `auth_profile_set_models` (WS3) — set a profile's per-model curation
   * allowlist. `mode: "all"` services every eligible model (and clears any
   * stored allowlist); `mode: "allow"` narrows the profile to `ids` (each a
   * catalog `vendor/product` or route-qualified `ref`). Metadata-only.
   * Returns the updated non-secret profile.
   */
  async setAuthProfileModels(
    id: string,
    mode: "all" | "allow",
    ids: string[] = [],
  ): Promise<AuthProfileSummary> {
    const result = await this.mcpCall<{ profile?: AuthProfileSummary }>(
      "auth_profile_set_models",
      { id, mode, ids },
    )
    const profile = result.profile
    if (!profile) throw new Error("auth_profile_set_models returned no profile")
    return profile
  }

  /**
   * `auth_discover_credentials` — read-only scan of the known local credential
   * locations (Claude Code Keychain/OAuth file, Codex login,
   * `~/.hermes/config.yaml`, provider env keys). Returns found-but-not-imported
   * credentials with provenance and a non-secret `hint` locator only — NEVER a
   * credential value.
   */
  async discoverCredentials(): Promise<DiscoveredCredential[]> {
    const result = await this.mcpCall<
      { credentials?: DiscoveredCredential[] } | DiscoveredCredential[]
    >("auth_discover_credentials")
    if (Array.isArray(result)) return result
    return result.credentials ?? []
  }

  /**
   * `auth_profile_import` — materialize a credential DISCOVERED by
   * `discoverCredentials()` into a named auth profile (WS6). Source-backed
   * where possible, else the daemon COPIES the located api-key into the
   * keychain. No secret crosses the wire — the daemon reads it locally. The
   * result is non-secret metadata + a one-way fingerprint + the stamped
   * `origin`, never the credential.
   */
  async importCredential(req: ImportCredentialRequest): Promise<CreatedAuthProfileResult> {
    const result = await this.mcpCall<{ profile?: CreatedAuthProfileResult }>(
      "auth_profile_import",
      { ...req },
    )
    const profile = result.profile
    if (!profile) throw new Error("auth_profile_import returned no profile")
    return profile
  }

  /**
   * GET /workspaces — the daemon's registered workspace list
   * (~/.agentproto/workspaces.json). Read-only; see addWorkspace /
   * removeWorkspace / setActiveWorkspace below for mutation (also
   * available via the CLI's `agentproto workspace add/remove/use`).
   *
   * A session descriptor only carries `workspaceSlug`, so this is the join
   * table for rendering a human workspace name and for resolving a cwd back
   * to the workspace it belongs to. See services/workspaces.logic.ts.
   */
  async listWorkspaces(): Promise<WorkspacesConfig> {
    const body = await this.getJson<WorkspacesConfig>("/workspaces")
    return { ...body, version: 1, workspaces: body.workspaces ?? [] }
  }

  /**
   * GET /user-presets — the user's saved spawn presets
   * (~/.agentproto/presets.json on the daemon host). Plain REST, not MCP
   * (unlike listProviderPresets) — see http-server.ts:1930. Throws on a
   * daemon without the route, same as listWorkspaces; callers that want to
   * degrade gracefully wrap the call in try/catch (see spawn.ts's existing
   * catalogModels()/listWorkspaces() try/catch blocks) — do NOT swallow the
   * error inside this method itself.
   */
  async listUserPresets(): Promise<UserPreset[]> {
    const body = await this.getJson<{ presets?: UserPreset[] }>("/user-presets")
    return body.presets ?? []
  }

  /**
   * POST /user-presets — create or update a saved favorite (upsert by id),
   * the isomorphic counterpart to the CLI's `agentproto preset save`. Backs
   * the sessions tree's "Save as favorite…" action. Throws on a daemon
   * without the write route (a 404 there means "old daemon", surfaced as the
   * generic HTTP error) or on an invalid body (400 with the daemon's Zod
   * parse message). Returns the saved preset the daemon echoes back.
   */
  async saveUserPreset(preset: UserPreset): Promise<UserPreset> {
    const body = await this.postJson<{ preset?: UserPreset }>("/user-presets", preset)
    return body.preset ?? preset
  }

  /**
   * DELETE /user-presets/:id — remove a saved favorite. Resolves `false`
   * when the id was already absent (the daemon's 404), `true` on a delete.
   */
  async deleteUserPreset(id: string): Promise<boolean> {
    const res = await this.authedFetch(`/user-presets/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      timeoutMs: 30_000,
    })
    if (res.status === 404) return false
    if (!res.ok) {
      throw new Error(`DELETE /user-presets failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const body = (await res.json()) as { deleted?: boolean }
    return body.deleted ?? true
  }

  /**
   * POST /workspaces — register a folder as an agentproto workspace, the
   * isomorphic counterpart to the CLI's `agentproto workspace add` (body
   * `{ path, slug?, label? }`, response is the updated WorkspacesConfig).
   * Backs the sessions tree's "Create workspace here" CTA.
   *
   * The route ships in the daemon as of #463, but a user's *running* daemon
   * may predate it — a 404 there means "old daemon", not "bad request", so
   * it's raised as {@link WorkspacesRouteMissingError} rather than a generic
   * failure, and the caller can degrade to a clear "update your daemon"
   * message instead of an opaque HTTP error.
   */
  async addWorkspace(
    path: string,
    opts: { slug?: string; label?: string } = {},
  ): Promise<WorkspacesConfig> {
    const res = await this.authedFetch("/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, ...opts }),
      timeoutMs: 30_000,
    })
    if (res.status === 404) throw new WorkspacesRouteMissingError()
    if (!res.ok) {
      throw new Error(`POST /workspaces failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const body = (await res.json()) as WorkspacesConfig
    return { ...body, version: 1, workspaces: body.workspaces ?? [] }
  }

  /**
   * DELETE /workspaces/:slug — drop a registered workspace. If it was
   * active, the daemon reassigns active to whatever's first (or clears it
   * when none remain) — see `removeWorkspace` in workspaces-config.ts.
   */
  async removeWorkspace(slug: string): Promise<WorkspacesConfig> {
    return this.deleteJson<WorkspacesConfig>(`/workspaces/${encodeURIComponent(slug)}`)
  }

  /**
   * PUT /workspaces/active — set the daemon's active workspace. 404s
   * (surfaced as a thrown Error) when `slug` isn't registered.
   */
  async setActiveWorkspace(slug: string): Promise<WorkspacesConfig> {
    return this.putJson<WorkspacesConfig>("/workspaces/active", { slug })
  }

  /**
   * session_events_poll — the daemon's cursor-based session lifecycle
   * stream. See SessionStore for the resilient poll loop that drives this.
   */
  async sessionEventsPoll(
    since = 0,
    types?: string[],
  ): Promise<SessionEventsPollResult> {
    return this.mcpCall<SessionEventsPollResult>("session_events_poll", {
      since,
      ...(types ? { types } : {}),
    })
  }

  // ── Activity projection & Task ledger ───────────────────────────────

  /**
   * GET /activities — the daemon's unified Activity projection (completion
   * policies, session turns, workflow steps, opened PRs; a read-only
   * projection recomputed on every call, never stored). Mirrors the MCP
   * `activities_list` tool's filter and shape.
   *
   * Throws {@link ActivitiesUnavailableError} on the daemon's 501
   * `activities_not_configured` (started without an activity projector
   * wired) instead of returning a silent empty array — "no activities right
   * now" and "this daemon can't do that" are different answers.
   */
  async listActivities(filter?: ActivityListFilter): Promise<ActivityRecord[]> {
    const params = new URLSearchParams()
    if (filter?.sessionId) params.set("sessionId", filter.sessionId)
    if (filter?.state) params.set("state", filter.state)
    if (filter?.kind) params.set("kind", filter.kind)
    if (filter?.source) params.set("source", filter.source)
    if (filter?.includeTerminal) params.set("includeTerminal", "true")
    const qs = params.toString()
    const path = `/activities${qs ? `?${qs}` : ""}`
    const res = await this.authedFetch(path, {
      method: "GET",
      headers: { "content-type": "application/json" },
      timeoutMs: 30_000,
    })
    if (res.status === 501) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string }
      if (body.error === "activities_not_configured") throw new ActivitiesUnavailableError()
      throw new Error(`GET ${path} failed: HTTP 501 ${body.message ?? body.error ?? "HTTP 501"}`)
    }
    if (!res.ok) {
      throw new Error(`GET ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const body = (await res.json()) as { activities: ActivityRecord[] }
    return body.activities ?? []
  }

  /**
   * GET /tasks — the caller's task board (operator context over HTTP:
   * `ws:<activeWorkspaceSlug>` by default; pass `boardId` to read another,
   * e.g. a session tree's `tree:<rootSessionId>` board). Mirrors the MCP
   * `task_list` tool's filter and shape.
   *
   * Throws {@link TasksUnavailableError} on the daemon's generic 404
   * fallthrough (started without a task ledger wired — this whole route
   * family 404s, there is no dedicated 501 the way `/activities` has)
   * instead of returning a silent empty array.
   */
  async listTasks(opts?: TaskListFilter): Promise<TaskRecord[]> {
    const params = new URLSearchParams()
    if (opts?.boardId) params.set("boardId", opts.boardId)
    if (opts?.status) params.set("status", opts.status)
    if (opts?.includeClosed) params.set("includeClosed", "true")
    const qs = params.toString()
    const path = `/tasks${qs ? `?${qs}` : ""}`
    const res = await this.authedFetch(path, {
      method: "GET",
      headers: { "content-type": "application/json" },
      timeoutMs: 30_000,
    })
    if (res.status === 404) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (body.error === "not_found") throw new TasksUnavailableError()
      throw new Error(`GET ${path} failed: HTTP 404 ${body.error ?? "HTTP 404"}`)
    }
    if (!res.ok) {
      throw new Error(`GET ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    const body = (await res.json()) as { boardId: string; tasks: TaskRecord[] }
    return body.tasks ?? []
  }

  /**
   * GET /tasks/:id. A daemon with no task ledger wired and a task that was
   * simply never created both 404 — distinguished by the `error` field: the
   * ledger's own per-task miss carries `task_not_found` (surfaced as a
   * plain thrown Error, same as {@link getSession} on a missing session),
   * while the route-absent fallthrough carries the generic dispatcher's
   * `not_found`, raised as {@link TasksUnavailableError} so callers can tell
   * "no board here at all" from "that task got deleted".
   */
  async getTask(taskId: string): Promise<TaskRecord> {
    const path = `/tasks/${encodeURIComponent(taskId)}`
    const res = await this.authedFetch(path, {
      method: "GET",
      headers: { "content-type": "application/json" },
      timeoutMs: 30_000,
    })
    if (res.status === 404) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (body.error === "not_found") throw new TasksUnavailableError()
      throw new Error(`GET ${path} failed: HTTP 404 ${body.error ?? "task_not_found"}`)
    }
    if (!res.ok) {
      throw new Error(`GET ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    return (await res.json()) as TaskRecord
  }

  /**
   * PATCH /tasks/:id — the Task ledger's rev-CAS write path (status, owner
   * reassign/release, title/description/blockedBy edits, a free-text note,
   * or the `evidence` shortcut for an already-passed verify gate).
   *
   * Returns the {@link TaskPatchResult} union UNFLATTENED: a 200 can carry
   * `verifying: true` (accepted, but a background Tier-1 verify gate hasn't
   * settled the status yet — watch for `task:changed` or re-fetch), a 409
   * is a rev-CAS conflict to rebase off `current`, and a 400 is a clean
   * refusal (bad status transition, wrong owner, …). None of those three
   * throw — they are legitimate answers the caller must branch on, exactly
   * like the daemon's own `task_update` tool. Only a disabled route (404,
   * generic `not_found` → {@link TasksUnavailableError}) or a transport
   * failure throws.
   */
  async patchTask(taskId: string, patch: TaskPatchInput): Promise<TaskPatchResult> {
    const path = `/tasks/${encodeURIComponent(taskId)}`
    const res = await this.authedFetch(path, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
      timeoutMs: 30_000,
    })
    if (res.status === 404) {
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (body.error === "not_found") throw new TasksUnavailableError()
      throw new Error(`PATCH ${path} failed: HTTP 404 ${body.error ?? "task_not_found"}`)
    }
    if (res.status === 200 || res.status === 409 || res.status === 400) {
      return (await res.json()) as TaskPatchResult
    }
    throw new Error(`PATCH ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
  }

  // ── Token resolution (recon §Auth) ─────────────────────────────────

  /**
   * Resolve the daemon bearer token. Cached per-instance until
   * invalidateToken(). Resolution order: config.tokenPath override →
   * ~/.agentproto/daemons/<port>.json → workspace runtime.json (only if
   * it names our port). Returns undefined when no token can be found
   * (loopback daemons accept that).
   */
  resolveToken(): Promise<string | undefined> {
    if (!this.tokenPromise) {
      this.tokenPromise = this.doResolveToken().catch(() => undefined)
    }
    return this.tokenPromise
  }

  /** Force re-resolution on the next call (after a config change, or a
   *  401 that says the daemon rebooted behind our cached token). */
  invalidateToken(): void {
    this.tokenPromise = undefined
  }

  private async doResolveToken(): Promise<string | undefined> {
    const { tokenPath } = this.config
    if (tokenPath) {
      const t = await readTokenFile(tokenPath)
      if (t) return t
    }
    const port = daemonPort(this.url)
    // The per-port registry is the only file attributable to the daemon we
    // are actually dialling, so it outranks the workspace file.
    const fromRegistry = await readPortRegistryToken(this.url, port, this.homeDir, this.machine)
    if (fromRegistry) return fromRegistry
    return this.readWorkspaceToken(port)
  }

  private async readWorkspaceToken(port: string | undefined): Promise<string | undefined> {
    if (!port) return undefined
    // Before anything is asked of the server: it names the file to read, so it must be this machine's.
    if (!isLocalAddress(hostOf(this.url), "0.0.0.0", this.machine)) return undefined
    try {
      // /health is a public liveness probe (no auth), so fetch it DIRECTLY
      // rather than through this.health() → request() → resolveToken(), which
      // would cycle.
      const res = await this.fetchImpl(`${this.url}/health`, {
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return undefined
      const health = (await res.json()) as { workspace?: unknown }
      if (typeof health.workspace !== "string" || !health.workspace) return undefined
      const meta = await readTokenMeta(join(health.workspace, ".agentproto", "runtime.json"))
      // This file is keyed by workspace, not port: a different daemon on the
      // same root may have written it. Only trust it when it names our port.
      if (metaPort(meta) !== Number(port)) return undefined
      if (!isLocalAddress(hostOf(this.url), (meta as { bind?: unknown } | undefined)?.bind, this.machine)) return undefined
      if (typeof meta?.pid === "number" && !isPidAlive(meta.pid)) return undefined
      return metaToken(meta)
    } catch {
      return undefined
    }
  }

  // ── HTTP primitives ─────────────────────────────────────────────────

  private async getJson<T>(path: string): Promise<T> {
    return this.request<T>("GET", path)
  }

  private async postJson<T>(path: string, body: unknown, opts: { timeoutMs?: number; asOperator?: boolean } = {}): Promise<T> {
    return this.request<T>("POST", path, body, opts)
  }

  private async deleteJson<T>(path: string): Promise<T> {
    return this.request<T>("DELETE", path)
  }

  private async putJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PUT", path, body)
  }

  private async patchJson<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("PATCH", path, body)
  }

  /**
   * Send a request with the resolved bearer, replaying it ONCE against a
   * freshly re-resolved token when the daemon answers `sessions_unauthorized`
   * — that 401 means it rebooted and minted a new token behind our cached
   * one. A second 401 is returned as-is for the caller to surface; never
   * loops. `body` is required to be already materialized so the replay can
   * re-send the same bytes without double-consuming a stream.
   */
  private async authedFetch(
    path: string,
    init: {
      method: string
      headers: Record<string, string>
      body?: string | Uint8Array
      timeoutMs: number
      asOperator?: boolean
    },
  ): Promise<Response> {
    const send = async (token: string | undefined): Promise<Response> =>
      this.fetchImpl(`${this.url}${path}`, {
        method: init.method,
        headers: {
          ...init.headers,
          ...buildAuthHeaders(this.config.authHeaders, token),
          // Signed per send: the proof is bound to this one request.
          ...(init.asOperator ? operatorCredentialHeaders({ url: `${this.url}${path}`, method: init.method, body: init.body, path: join(agentprotoRoot(this.homeDir), "operator-credential") }) : {}),
        },
        body: init.body as BodyInit | undefined,
        signal: AbortSignal.timeout(init.timeoutMs),
      })
    const res = await send(await this.resolveToken())
    if (!(await isStaleTokenResponse(res))) return res
    this.invalidateToken()
    return send(await this.resolveToken())
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; asOperator?: boolean } = {},
  ): Promise<T> {
    const res = await this.authedFetch(path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs: opts.timeoutMs ?? 30_000,
      asOperator: opts.asOperator,
    })
    if (!res.ok) {
      throw new Error(`${method} ${path} failed: HTTP ${res.status} ${await describeError(res)}`)
    }
    if (res.status === 204) return undefined as unknown as T
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as unknown as T
  }
}

// ── Token file helpers (no @agentproto/relay dep — hand-rolled, ~30 lines) ──

/** The directory the daemon writes to: `$AGENTPROTO_HOME`, else `<home>/.agentproto`. */
function agentprotoRoot(homeDir: string): string {
  const own = process.env["AGENTPROTO_HOME"]
  return own !== undefined && own.trim() !== "" ? resolve(own) : join(homeDir, ".agentproto")
}

/** The fields this client reads out of @agentproto/runtime's RuntimeMeta —
 *  the one shape behind BOTH `<workspace>/.agentproto/runtime.json` and
 *  `~/.agentproto/daemons/<port>.json`. */
interface TokenFileMeta {
  token?: unknown
  pid?: unknown
  port?: unknown
}

async function readTokenMeta(path: string): Promise<TokenFileMeta | undefined> {
  try {
    const raw = await readFile(path, "utf8")
    const meta = JSON.parse(raw) as TokenFileMeta | null
    return meta ?? undefined
  } catch {
    return undefined
  }
}

function metaToken(meta: TokenFileMeta | undefined): string | undefined {
  if (!meta) return undefined
  return typeof meta.token === "string" && meta.token ? meta.token : undefined
}

function metaPort(meta: TokenFileMeta | undefined): number | undefined {
  if (!meta) return undefined
  return typeof meta.port === "number" ? meta.port : undefined
}

async function readTokenFile(path: string): Promise<string | undefined> {
  return metaToken(await readTokenMeta(path))
}

function daemonPort(daemonUrl: string): string | undefined {
  try {
    return new URL(daemonUrl).port || undefined
  } catch {
    return undefined
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM = the pid exists but is owned by another user — still alive.
    return err instanceof Error && "code" in err && err.code === "EPERM"
  }
}

async function readPortRegistryToken(
  daemonUrl: string,
  port: string | undefined,
  homeDir: string,
  machine: MachineAddresses,
): Promise<string | undefined> {
  if (!port) return undefined
  const root = agentprotoRoot(homeDir)
  const meta = await readTokenMeta(join(root, "daemons", `${port}.json`))
  // An entry that names another port, or describes a daemon at another address, is not this daemon's.
  if (typeof meta?.port === "number" && String(meta.port) !== port) return undefined
  if (!isLocalAddress(hostOf(daemonUrl), (meta as { bind?: unknown } | undefined)?.bind, machine)) return undefined
  // A registry entry outlives a daemon that died without cleaning up; a dead
  // pid means its token is stale. A meta with no pid stays trusted.
  if (typeof meta?.pid === "number" && !isPidAlive(meta.pid)) return undefined
  return metaToken(meta)
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

/** The addresses and the name of this machine. Injected by tests. */
export interface MachineAddresses {
  addresses: readonly string[]
  hostname: string
}

function realMachine(): MachineAddresses {
  const addresses: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) addresses.push(i.address)
  return { addresses, hostname: hostname() }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])
const WILDCARD_BINDS = new Set(["0.0.0.0", "::", ""])
const bareHost = (h: string): string => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "")

/**
 * The host is this machine's, as far as a daemon bound to `bind` (read as 127.0.0.1 when the entry records none) can be reached there:
 * - a loopback bind is reached by a loopback host only;
 * - a bind to every interface (`0.0.0.0`, `::`) is reached by a loopback host, by the wildcard host itself (the URL of a discovered daemon is built
 *   from its bind), by an address of this machine and by its name (with or without `.local`);
 * - any other bind is reached by that address only, never by loopback.
 */
export function isLocalAddress(rawHost: string, bind: unknown, machine: MachineAddresses): boolean {
  const host = bareHost(rawHost)
  if (host === "") return false
  const b = typeof bind === "string" ? bareHost(bind) : "127.0.0.1"
  if (WILDCARD_BINDS.has(b)) {
    if (LOOPBACK_HOSTS.has(host) || (host !== "" && WILDCARD_BINDS.has(host))) return true
    if (machine.addresses.some(a => bareHost(a) === host)) return true
    const name = machine.hostname.toLowerCase().replace(/\.local$/, "")
    return host === name || host === `${name}.local`
  }
  if (LOOPBACK_HOSTS.has(b)) return LOOPBACK_HOSTS.has(host)
  return host === b
}

/**
 * True only for the daemon's stale/missing-bearer 401 — the one a token
 * re-resolve can fix. Read through a clone so the caller's describeError()
 * can still consume the original body.
 */
async function isStaleTokenResponse(res: Response): Promise<boolean> {
  if (res.status !== 401) return false
  try {
    const body = (await res.clone().json()) as { error?: unknown }
    return body.error === "sessions_unauthorized"
  } catch {
    return false
  }
}

// ── MCP response unwrapping ──────────────────────────────────────────

interface McpContentItem {
  type: string
  text?: string
}

interface McpResult {
  content?: McpContentItem[]
  isError?: boolean
}

interface McpResponse<R = McpResult> {
  jsonrpc: "2.0"
  id: number
  result?: R
  error?: { code: number; message: string; data?: unknown }
}

/**
 * A streamable-HTTP MCP server may answer either plain JSON or an SSE body
 * (content-type text/event-stream) even for a single request/response —
 * in the SSE case the JSON-RPC envelope is the first `data:` frame.
 */
async function parseMcpBody<R = McpResult>(res: Response): Promise<McpResponse<R>> {
  const contentType = res.headers.get("content-type") ?? ""
  if (!contentType.includes("text/event-stream")) {
    return (await res.json()) as McpResponse<R>
  }
  const text = await res.text()
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload) continue
    const parsed = JSON.parse(payload) as McpResponse<R>
    if (parsed.result !== undefined || parsed.error !== undefined) return parsed
  }
  throw new Error("MCP SSE response contained no JSON-RPC envelope")
}

function unwrapMcpResult<T>(result: McpResult | undefined, toolName: string): T {
  if (!result) return undefined as unknown as T
  if (result.isError) {
    const text = result.content?.[0]?.text ?? "MCP tool returned an error"
    const marker = truncatedMarkerOf(text)
    if (marker) throw truncatedError(toolName, marker)
    throw new Error(text)
  }
  const text = result.content?.[0]?.text
  if (typeof text !== "string") return undefined as unknown as T
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text as unknown as T
  }
  // Older daemons sent the marker as a SUCCESS; the payload is still gone.
  const marker = truncatedMarkerOf(parsed)
  if (marker) throw truncatedError(toolName, marker)
  return parsed as T
}

/** The daemon's over-budget marker (`capResult`,
 *  packages/mcp-server/src/to-mcp-tool.ts) in a parsed body or raw text. */
function truncatedMarkerOf(value: unknown): { totalBytes: number; hint: string } | undefined {
  let v = value
  if (typeof v === "string") {
    try {
      v = JSON.parse(v)
    } catch {
      return undefined
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as Record<string, unknown>
  if (o.truncated !== true || typeof o.totalBytes !== "number") return undefined
  return { totalBytes: o.totalBytes, hint: typeof o.hint === "string" ? o.hint : "" }
}

function truncatedError(toolName: string, marker: { totalBytes: number; hint: string }): McpResultTruncatedError {
  return new McpResultTruncatedError(
    `${toolName} response was truncated by the daemon's MCP result cap (${marker.totalBytes} bytes)` +
      (marker.hint ? `; ${marker.hint}` : ""),
  )
}

/** The daemon's result-cap marker (`capResult`,
 *  packages/mcp-server/src/to-mcp-tool.ts) in a parsed body or an error text. */
function capMarkerOf(value: unknown): { totalBytes: number } | undefined {
  let v = value
  if (typeof v === "string") {
    const json = /\{"truncated":true[^{}]*\}/.exec(v)?.[0]
    if (!json) return undefined
    try {
      v = JSON.parse(json)
    } catch {
      return undefined
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined
  const o = v as { truncated?: unknown; totalBytes?: unknown }
  return o.truncated === true && typeof o.totalBytes === "number" ? { totalBytes: o.totalBytes } : undefined
}

async function describeError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown }
    if (typeof body.message === "string") return body.message
    if (typeof body.error === "string") return body.error
    return JSON.stringify(body)
  } catch {
    return `HTTP ${res.status}`
  }
}

/**
 * Extract a human-readable detail from the proxy's `POST /v1/packs/reload`
 * error body — shape `{ error: { message, errors: string[] } }`. Joins the
 * field-scoped validation errors when present so a bad packs.local.json edit
 * reads legibly in the toast; falls back to the message, then the status.
 */
async function reloadErrorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown; errors?: unknown } }
    const err = body.error
    if (err && Array.isArray(err.errors) && err.errors.length > 0) {
      return err.errors.filter((e): e is string => typeof e === "string").join("; ")
    }
    if (err && typeof err.message === "string") return err.message
    return ""
  } catch {
    return ""
  }
}

/**
 * Convenience constructor used by extension.ts — builds a DaemonClient
 * from the current workspace configuration.
 */
export function createDaemonClient(config: DaemonConfig): DaemonClient {
  return new DaemonClient(config)
}
