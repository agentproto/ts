/**
 * AIP-44 ACP client — drives a subprocess agent via stdio JSON-RPC.
 *
 * Wraps `@agentclientprotocol/sdk`'s `client()` app. Owns the connection
 * lifecycle, runs `initialize` on construction, and exposes
 * a session API where each `prompt()` call returns an
 * `AsyncIterable<StreamEvent>` fed by the SDK's `session/update`
 * notification handler.
 */

import {
  client as createClientApp,
  methods,
  ndJsonStream,
  RequestError,
  type ClientApp,
  type ClientConnection,
  type ClientContext,
  type ClientNotificationParamsByMethod,
  type ClientRequestParamsByMethod,
  type ClientRequestResponsesByMethod,
  type LoadSessionResponse,
  type NewSessionResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
  type SessionConfigSelectOptions,
  type SessionMode,
  type SessionModeState,
  type Stream,
} from "@agentclientprotocol/sdk/unstable"
import type {
  AcpMcpServer,
  AcpPermissionResolution,
  BackgroundTaskInfo,
  StreamEvent,
} from "../types.js"
import { ACP_META_FEEDBACK } from "../types.js"
import {
  elicitationToQuestion,
  resolutionToElicitationResponse,
  type ElicitationResponse,
} from "./elicitation.js"
import {
  newWatchdogTurnState,
  noteWatchdogTurnEvent,
  noteWatchdogTurnUserMessage,
  watchdogTurnEndReason,
  type WatchdogTurnState,
} from "./watchdog-turn.js"

export type { SessionConfigOption, SessionMode }

export type { AcpPermissionResolution }

const PROTOCOL_VERSION_DEFAULT = 1

type RequestHandler<Method extends keyof ClientRequestParamsByMethod, Empty = never> = (
  params: ClientRequestParamsByMethod[Method],
) =>
  | Promise<ClientRequestResponsesByMethod[Method] | Empty>
  | ClientRequestResponsesByMethod[Method]
  | Empty

type NotificationHandler<Method extends keyof ClientNotificationParamsByMethod> = (
  params: ClientNotificationParamsByMethod[Method],
) => Promise<void> | void

/**
 * Handlers for what the agent sends the client, one per ACP v1 method. The
 * SDK dropped its `Client` interface in 2.0; this keeps the same names so
 * `AcpClientOptions.handlers` does not change for hosts.
 */
export interface AcpClientHandlers {
  requestPermission: RequestHandler<"session/request_permission">
  sessionUpdate: NotificationHandler<"session/update">
  writeTextFile?: RequestHandler<"fs/write_text_file", void>
  readTextFile?: RequestHandler<"fs/read_text_file">
  createTerminal?: RequestHandler<"terminal/create">
  terminalOutput?: RequestHandler<"terminal/output">
  releaseTerminal?: RequestHandler<"terminal/release", void>
  waitForTerminalExit?: RequestHandler<"terminal/wait_for_exit">
  killTerminal?: RequestHandler<"terminal/kill", void>
  createElicitation?: RequestHandler<"elicitation/create">
  completeElicitation?: NotificationHandler<"elicitation/complete">
  /** Any request that is not one of the methods above. */
  extMethod?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown
  /** Any notification that is not one of the methods above. */
  extNotification?: (method: string, params: Record<string, unknown>) => Promise<void> | void
}

/**
 * The doubly-nested `RequestPermissionResponse` shape the ACP SDK expects
 * back from a `session/request_permission` handler — see
 * `@agentproto/driver-agent-cli`'s `AcpPermissionOutcome` for the full
 * rationale on why the `outcome` field is nested.
 */
type RequestPermissionResponse =
  | { outcome: { outcome: "selected"; optionId: string; _meta?: Record<string, unknown> } }
  | { outcome: { outcome: "cancelled" } }

/**
 * An agent RPC parked by permission-hold mode: a `session/request_permission`
 * or a form `elicitation/create`. `settle` resolves it from the host's
 * resolution and returns false (leaving it parked) when the resolution does
 * not fit this request, e.g. `answers` for a plain permission.
 */
interface HeldPermission {
  sessionId: string
  settle: (resolution: AcpPermissionResolution) => boolean
}

/**
 * Map our internal `AcpMcpServer` (`{ name, transport, ref, headers, credentialRef, args, env }`)
 * onto the `@agentclientprotocol/sdk` wire shape expected by
 * `session/new.mcpServers` (and `session/load.mcpServers`).
 *
 * The ACP `McpServer` union is transport-tagged and field-named
 * differently from our compact internal form:
 *   - http → `{ type: "http", name, url, headers: [{ name, value }, …] }`
 *   - sse  → `{ type: "sse",  name, url, headers: [{ name, value }, …] }`
 *   - stdio → `{ name, command, args, env: [{ name, value }, …] }` (untagged variant)
 *
 * Without this mapping the raw `{ transport, ref }` entry reaches the
 * agent verbatim and `session/new` rejects with `Invalid params` — the
 * symptom that broke orchestrator spawns (the auto-injected scoped
 * gateway is an `http` entry).
 *
 * Retro-compat: an entry that already carries an ACP-native discriminator
 * (`type`/`url`/`command`) is passed through untouched, so callers that
 * pre-shape their entries keep working.
 */
export function toAcpMcpServers(servers: readonly unknown[]): unknown[] {
  return servers.map(toAcpMcpServer)
}

function toAcpMcpServer(server: unknown): unknown {
  if (!server || typeof server !== "object") return server
  const entry = server as Record<string, unknown>

  // Already ACP-native (has a wire discriminator) → leave as-is.
  if ("type" in entry || "url" in entry || "command" in entry) return entry

  const transport = entry.transport
  // Not our `{ name, transport, ref }` shape → nothing to map.
  if (typeof transport !== "string") return entry

  const name = entry.name
  const ref = entry.ref
  const headers = entry.headers

  switch (transport) {
    case "http":
      return { type: "http", name, url: ref ?? "", headers: toAcpNameValues(headers) }
    case "sse":
      return { type: "sse", name, url: ref ?? "", headers: toAcpNameValues(headers) }
    case "stdio":
      return { name, command: ref ?? "", args: toAcpArgs(entry.args), env: toAcpNameValues(entry.env) }
    default:
      return entry
  }
}

function toAcpArgs(args: unknown): string[] {
  if (!Array.isArray(args)) return []
  return args.map(a => (typeof a === "string" ? a : String(a)))
}

/** `Record<string,string>` → ACP's `[{ name, value }]` (http headers, stdio env). */
function toAcpNameValues(record: unknown): Array<{ name: string; value: string }> {
  if (!record || typeof record !== "object" || Array.isArray(record)) return []
  return Object.entries(record).map(([name, value]) => ({
    name,
    value: typeof value === "string" ? value : String(value),
  }))
}

export interface AcpClientOptions {
  /** Output bytes go here (subprocess stdin). */
  output: WritableStream<Uint8Array>
  /** Input bytes come from here (subprocess stdout). */
  input: ReadableStream<Uint8Array>
  /** Client identity advertised during `initialize`. */
  clientInfo?: {
    name: string
    title?: string
    version?: string
  }
  /** Client capabilities advertised during `initialize`. */
  capabilities?: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean }
    terminal?: boolean
    /**
     * Advertise the AIR `asyncTasks` extension (default true), so an agent
     * that implements it (claude-agent-acp) publishes its background tasks'
     * lifecycle — surfaced as `background-task` StreamEvents. Pass `false`
     * to opt out; an agent that doesn't know the extension ignores it.
     */
    asyncTasks?: boolean
  }
  /** Optional handlers for agent-initiated requests beyond fs / terminal. */
  handlers?: Partial<AcpClientHandlers>
  /**
   * When true, every `session/request_permission` the agent raises is
   * SURFACED (emitted as an `agent-prompt` StreamEvent on the session's
   * stream) and HELD — the RPC does not resolve until the host calls
   * `respondPermission(requestId, ...)`. `handlers.requestPermission` is
   * bypassed while this is set. Undefined/false (the default) is unchanged:
   * requests go straight to `handlers.requestPermission`. Used by the
   * daemon's cross-session permission inbox.
   *
   * Also advertises `clientCapabilities.elicitation.form` and holds every
   * form `elicitation/create` the same way, surfaced as an `agent-prompt`
   * with `request: "question"` and `question.fields`; answer it with
   * `respondPermission(requestId, { answers })`.
   */
  permissionHold?: boolean
  /**
   * Hold by rules: without `permissionHold`, each `session/request_permission` first goes to this
   * look. `true` (a rule speaks about the request) holds it exactly as `permissionHold` does;
   * `false` leaves it to `handlers.requestPermission`, so a request no rule names is answered
   * the way it would be without the look. A look that fails holds the request (an error never
   * approves). Form elicitations are not held and not advertised by this option: only
   * `permissionHold` does that.
   */
  rulesLook?: (params: unknown) => Promise<boolean>
  /** Under `permissionHold`: `true` releases the request to the handler (answered as without the hold); `false` or a throw keeps it held. */
  permissionRelease?: (params: unknown) => Promise<boolean>
  /**
   * Says whether a request that would go to `handlers.requestPermission` is refused at once, without reaching it:
   * answered with the offered `reject_once` option, else `cancelled`. Called with the request and the session's mode as
   * it is when the request comes (`undefined`: not known), so a mode switched mid-session counts. A held request
   * (`permissionHold`, or `rulesLook` saying `true`) is not concerned, nor is one `permissionRelease` frees.
   */
  refusePermission?: (params: unknown, currentModeId: string | undefined) => boolean
  /**
   * The tool's own name for a permission request (a title such as "Write new.txt" is not a name). It rides on the
   * held request's `agent-prompt` event as `resolvedToolName`; `undefined` (or no function): the event carries
   * `toolName` (the title) alone.
   */
  permissionToolName?: (params: unknown) => string | undefined
  /**
   * The name the request itself declares for the tool, when the harness does that (OpenCode's `toolCall.name`). It rides on the
   * `agent-prompt` event as `declaredToolName`, apart from `resolvedToolName`: a declared name is not proved, so a reader that
   * takes `resolvedToolName` as an identity never sees it.
   */
  permissionDeclaredName?: (params: unknown) => string | undefined
  /** Protocol version to negotiate. Defaults to the SDK's current. */
  protocolVersion?: number
  /**
   * Called on ANY JSON-RPC traffic with the child agent process — every
   * incoming `session/update` notification (even ones that
   * `translateSessionUpdate` maps to `null`, e.g. a `tool_call_update`
   * still in progress) and every outbound RPC call this client makes
   * (`newSession`, `loadSession`, `setSessionConfigOption`, `prompt`,
   * `cancel`). Distinct from the `StreamEvent` stream: fires even
   * during gaps where no event is produced, so a host can track
   * liveness independent of what the agent actually says.
   */
  onActivity?: () => void
  /**
   * Turn-idle watchdog: if a `prompt()` call goes this many ms with NO
   * activity signal (see `onActivity` above — incoming `session/update`
   * notifications, outbound RPCs) and the underlying `connection.prompt()`
   * promise still hasn't resolved, synthesize a `turn-end` event so the
   * caller's async iterator completes instead of hanging forever. The reason
   * is `"completed"` when the last work frame was non-empty assistant text
   * with no tool call still open (some agents send their final text and never
   * resolve `session/prompt`), and `"watchdog-timeout"` for a real stall
   * (no text, an open tool call, or a non-text last work frame). The timer
   * resets on every activity signal observed DURING that turn, so a
   * legitimately long tool-call chain (still producing activity, just no
   * user-visible output) never false-positives — this is "N ms of true
   * silence," not "N ms since the turn started."
   *
   * Undefined (the default) disables the watchdog entirely — existing
   * callers see no behavior change. If the real `connection.prompt()`
   * eventually settles after the synthetic turn-end was already emitted,
   * the late result is logged and discarded (no crash, no duplicate
   * turn-end for the same logical turn).
   */
  turnIdleTimeoutMs?: number
  /**
   * Opt-in mid-turn steering for harnesses that do NOT implement the ACP
   * `_session/steering` extension but DO fold a user message that arrives
   * during a running turn into that turn at its next step (opencode's ACP
   * server does: a second `session/prompt` persists a user message and the
   * running loop re-reads messages between steps, so it is picked up before
   * the turn ends).
   *
   * When true, `AcpClientSession.steeringSupported` reports true even when the
   * agent never advertised `_meta.steering.supported`, and `steer()` sends a
   * CONCURRENT `session/prompt` instead of refusing. The server keeps a
   * joined prompt open until the turn ends, so it is not awaited to
   * completion: `steer()` waits only a short ack window, returning
   * `"unsupported"` if the RPC is REJECTED within it (invalid params, a
   * server that refuses a concurrent prompt, a closed connection) so the
   * caller falls back to the queue. A rejection that arrives after the ack
   * window is logged and the steer is lost (the prompt had already left); the
   * injected prompt's session/updates flow into the in-flight turn's iterator
   * already.
   *
   * Residual race: the host-turn gate is checked just before dispatch, so if
   * the in-flight turn ends in the window between that check and the server
   * receiving the prompt, the server starts a new (detached) turn instead of
   * folding it in. Narrow, and the same content is still delivered; document
   * it rather than claim it cannot happen.
   *
   * Off by default: an agent that cannot fold a mid-turn message must keep
   * reporting `"unsupported"` rather than silently dropping the steer. Wired
   * from the harness `capabilities.steeringViaConcurrentPrompt`.
   */
  concurrentPromptSteering?: boolean
  /**
   * Orphaned-prompt recovery (default {@link DEFAULT_ORPHANED_PROMPT_TIMEOUT_MS};
   * `0` disables). A prompt sent while the agent is mid-way through an
   * AUTONOMOUS cycle (Claude Code's task-notification wake) can be folded
   * into that cycle as a queued command: the model answers it, but the
   * cycle's only result carries the autonomous origin, which claude-agent-acp
   * keeps off the user-turn lane — so `session/prompt` never resolves (seen
   * live: a finished session stayed "busy" ~50 min until a manual cancel).
   * When an in-flight prompt sees an autonomous-origin result frame followed
   * by this many ms of silence, the client cancels it — a real active turn
   * on the agent side, so the cancel settles it — and reports the turn
   * `completed`: its work was done inside the cycle.
   */
  orphanedPromptTimeoutMs?: number
  /**
   * Cancel grace (default {@link DEFAULT_CANCEL_GRACE_MS}; `0` disables). After
   * the host cancels an in-flight prompt the agent is expected to answer
   * `session/prompt` (normally `stopReason: "cancelled"`). An agent that never
   * answers leaves the turn open forever, so the session never settles and
   * every later prompt is refused as in-flight. When the prompt is still
   * unanswered this many ms after the cancel, the client ends the turn
   * `cancelled` itself and frees the session; a late answer from the agent is
   * ignored.
   */
  cancelGraceMs?: number
  /**
   * Bounded retry for a connect-time model apply (`session/set_config_option`
   * `configId:"model"`) the server rejects TRANSIENTLY — a 429 / rate limit /
   * "Couldn't confirm model" from the wrapper's validation probe. The probe
   * hits the provider API, so a resume storm after a daemon restart can hit a
   * rate limit and silently leave a resumed session on the adapter's default
   * model; a short retry turns that into the requested model instead of a
   * downgrade. Non-transient rejections (an unknown/gated id) are never
   * retried. Attempts are capped so a burst of eager resumes cannot hang boot.
   *
   * Defaults: 3 attempts total, 1500ms base delay, jittered. Override in
   * tests or for a tighter/looser boot budget.
   */
  modelApplyRetry?: {
    /** Total attempts including the first. Default 3. */
    maxAttempts?: number
    /** First retry delay; doubles per attempt. Default 1500ms. */
    baseDelayMs?: number
    /** Ceiling on any single retry delay. Default 8000ms. */
    maxDelayMs?: number
  }
}

export const DEFAULT_ORPHANED_PROMPT_TIMEOUT_MS = 60_000
/** How long a cancelled prompt may stay unanswered before the client ends the turn itself. */
export const DEFAULT_CANCEL_GRACE_MS = 10_000

/**
 * How long a concurrent-prompt steer waits for a fast rejection before it
 * reports the steer as delivered. A joined prompt is normally held open until
 * the turn ends, so it cannot be awaited; but a REJECTION (invalid params, a
 * server that refuses a concurrent prompt, a closed connection) settles in a
 * few ms. The short window lets `steer()` fall back to the queue instead of
 * claiming delivery for a steer that never landed. See the
 * `concurrentPromptSteering` option.
 */
const CONCURRENT_STEER_ACK_MS = 200

/** Result origins claude-agent-acp routes to its autonomous lane
 *  (`AUTONOMOUS_RESULT_ORIGINS` in its acp-agent.js). */
const AUTONOMOUS_RESULT_ORIGINS = new Set([
  "task-notification",
  "peer",
  "coordinator",
  "observer",
  "observer-activity",
])

/** The ACP steering extension request (claude-agent-acp, codex-acp):
 *  inject a follow-up into the turn that is currently running. */
export const ACP_STEER_METHOD = "_session/steering"

/** What `AcpClientSession.steer` did:
 *  - `"steered"` — injected into the running turn;
 *  - `"promptRequired"` — no turn in flight (checked here first: we only
 *    steer while OUR `prompt()` is in flight, never during an agent's
 *    autonomous cycle), so nothing was sent — deliver it as a normal prompt;
 *  - `"unsupported"` — the agent doesn't advertise steering, or refused. */
export type SteerOutcome = "steered" | "promptRequired" | "unsupported"

export interface AcpClient {
  /** The SDK connection: `agent` sends requests and notifications to the
   *  agent, `signal` / `closed` report the transport's end. */
  readonly connection: ClientConnection
  /**
   * Whether the underlying JSON-RPC connection is still open. Reads the SDK
   * connection's own abort signal (`ClientConnection.signal`), which is
   * aborted synchronously the moment the transport closes — so this is a
   * FRESH fact at call time, never a cached flag that can go stale.
   *
   * The pull counterpart to {@link AcpClient.onDisconnect}: a sweep (the
   * daemon's crash-detect pass) can ask "is this session's adapter actually
   * reachable?" without waiting for a prompt to fail.
   */
  isConnected(): boolean
  /**
   * Subscribe to transport death. `listener` fires at most once, when the
   * JSON-RPC connection to the agent goes away — the subprocess's stdout
   * ended, the transport errored, or the SDK closed the connection for any
   * other reason — and fires SYNCHRONOUSLY if it's already gone by the time
   * you subscribe (so there is no window where a late subscriber misses it).
   *
   * This is the only push signal for the failure mode a pid probe cannot
   * see: the wrapper process is still alive (`process.kill(pid, 0)`
   * succeeds) but its ACP stream is dead, so every subsequent RPC rejects
   * with "ACP connection closed" while the host still believes the session
   * is running.
   *
   * Also fires for an ORDERLY teardown (the host's own `close()` aborts the
   * same controller), so a consumer that only cares about UNEXPECTED death
   * must gate on its own "did I ask for this?" state — the daemon does that
   * via the session's status (`markCrashed` only acts on a `running` row).
   */
  onDisconnect(listener: (err: Error) => void): void
  /** Negotiated agent capabilities returned from `initialize`. */
  readonly agentCapabilities: Record<string, unknown> | undefined
  /** The TOP-LEVEL `_meta` of the `initialize` response (sibling of
   *  `agentCapabilities`) — where extension capabilities such as
   *  `steering.supported` are advertised. `undefined` when absent. */
  readonly initMeta: Record<string, unknown> | undefined
  /** True when this client can steer a running turn. That is the case when
   *  the agent advertised `_meta.steering.supported` at initialize (it
   *  accepts `_session/steering`), OR when `concurrentPromptSteering` was
   *  opted in and a concurrent `session/prompt` folds into the running turn. */
  readonly steeringSupported: boolean
  newSession(params: {
    cwd: string
    mcpServers?: unknown[]
    /**
     * Model to select via `session/set_config_option` immediately after
     * `newSession`. The claude-agent-acp wrapper supports this as
     * `configId:"model"`. Omit to keep the agent's own default.
     *
     * Best-effort: a value the agent can't resolve (a stale/gated/typo'd id)
     * is warned about and dropped — the session still starts on the agent's
     * default model rather than crashing the spawn. See the reject handler
     * in `newSession` for the reasoning (agentproto#186).
     */
    model?: string
    /**
     * Effort level to select via `session/set_config_option` after
     * `newSession`. Effort is model-dependent — same label ≠ same
     * budget across models; defaults differ too (see AgentCliConnectOptions).
     * Omit to keep the model's own default.
     */
    effort?: string
    /**
     * Mode to select via `session/set_config_option` after `newSession`,
     * for ACP servers that model mode selection as a session config
     * option (`configId:"mode"`) instead of a CLI flag — e.g. opencode.
     * Best-effort, same as `model`/`effort`: a rejection is warned about
     * and dropped rather than failing the spawn. Omit to keep the
     * agent's own default mode.
     */
    mode?: string
    /**
     * Extra `_meta` for the `session/new` request (vendor-extension bag —
     * e.g. claude-agent-acp's `_meta.systemPrompt = { append: text }`).
     * Forwarded verbatim as the request's `_meta`, only when set. Omit to
     * send no `_meta` at all (unchanged).
     */
    meta?: Record<string, unknown>
  }): Promise<AcpClientSession>
  /**
   * Reattach to an existing session by id. Available only when the
   * agent advertised `loadSession: true` in its capabilities (callers
   * should check `agentCapabilities` first; we forward the SDK error
   * verbatim if they don't).
   *
   * Drives the AIP-45 native-resume continuation strategy: the host
   * persists the `sessionId` returned by `newSession`, then on a
   * cold start (process restart, fresh sandbox, different machine)
   * spawns a new subprocess and calls `loadSession` to pick up
   * the conversation from the stored history.
   */
  loadSession(params: {
    sessionId: string
    cwd: string
    mcpServers?: unknown[]
    /**
     * Model to re-assert via `session/set_config_option` immediately after
     * `loadSession`. A native-resume spawns a fresh subprocess whose session
     * config starts from the harness default; some harnesses (opencode)
     * PERSIST and restore the session's own model, so a resumed session that
     * omits this silently runs the harness default — a different provider on a
     * different bill for a derived-from-model adapter. Same best-effort
     * contract as {@link newSession}'s `model` (a rejection is recorded on
     * `modelApplyRejection`, never fatal here). Omit to keep the resumed
     * session's own model.
     */
    model?: string
    /** Effort level to re-assert on the resumed session — same contract as
     *  {@link newSession}'s `effort`. Omit to keep the model's own default. */
    effort?: string
    /** Mode to re-assert on the resumed session via
     *  `session/set_config_option(configId:"mode")` — same contract as
     *  {@link newSession}'s `mode`. Omit to keep the resumed session's own
     *  mode. */
    mode?: string
    /**
     * Extra `_meta` for the `session/load` request — same contract as
     * {@link newSession}'s `meta` (claude-agent-acp re-reads e.g.
     * `_meta.systemPrompt` on load too, so a channel-backed text must be
     * re-sent every cold resume or it is lost after turn 1).
     */
    meta?: Record<string, unknown>
  }): Promise<AcpClientSession>
  /**
   * Resolve a permission request parked by permission-hold mode. `requestId`
   * is the `toolCallId` carried on the `agent-prompt` StreamEvent that
   * surfaced the request. Returns true when a matching parked request was
   * found and resolved, false when the id is unknown or already resolved
   * (idempotent — a duplicate response is a no-op). No-op returning false
   * when `permissionHold` was never enabled.
   *
   * For a held form elicitation, `{ answers }` (or the `submit` option)
   * accepts, the `skip` option declines and `{ cancelled }` cancels.
   * `{ answers }` on a plain permission request returns false and leaves it
   * parked.
   */
  respondPermission(
    requestId: string,
    resolution: AcpPermissionResolution,
  ): boolean
  close(): Promise<void>
}

/**
 * Result of a mid-session `setConfigOption` call — mirrors the best-effort
 * contract `newSession`'s own `model`/`effort`/`mode` params already use
 * (see the reject handler below): a rejected config option is reported
 * structurally, never thrown, so a caller can surface "didn't apply" to a
 * human without the live session (or its in-flight turn) ever being at risk.
 */
export interface SetConfigOptionResult {
  applied: boolean
  /** Present only when `applied` is false — the server's rejection detail
   *  (see `configOptionErrorDetail`), or a client-side reason. */
  reason?: string
}

export interface AcpClientSession {
  readonly sessionId: string
  /**
   * Set when `newSession`'s connect-time `model` apply was REJECTED by the
   * server — the session is live but running on the agent's own default
   * model, not the requested one. The apply itself stays non-fatal here
   * (agentproto#186: a rejected model must never crash the spawn with an
   * opaque error), but silently-on-the-wrong-model is exactly the failure
   * a caller may need to escalate: for a derived-from-model adapter
   * (opencode & co.) the model IS the route, so "kept the default" means
   * a different provider and a different bill. This field is the
   * structural signal that lets the host decide — warn for free-routing
   * adapters, fail loudly for derived-from-model ones. `undefined` when no
   * model was requested, the apply succeeded, or the session was resumed
   * (`loadSession` applies no model).
   */
  readonly modelApplyRejection?: { requested: string; reason: string }
  /**
   * The wrapper's advertised session configuration options (SDK
   * `SessionConfigOption[]`), captured verbatim from `newSession`'s /
   * `loadSession`'s response at connect time — the per-model value lists
   * (e.g. which model/effort ids the wrapper will actually accept) that
   * today are otherwise discoverable only by calling `setConfigOption`
   * and catching a reject. A read surface so a caller can resolve what's
   * offerable BEFORE attempting to apply it. Empty when the wrapper
   * advertises nothing (`configOptions` absent/`null` on the wire) —
   * never inferred or guessed. Snapshot at connect time; not live-updated
   * by a later `setConfigOption`/`setSessionMode` call.
   */
  readonly availableConfigOptions: SessionConfigOption[]
  /**
   * The wrapper's advertised session modes (SDK `SessionModeState.
   * availableModes`), captured from the same connect-time response.
   * Empty when the wrapper has no native mode registry (`modes`
   * absent/`null` on the wire) — the read-surface signal a caller uses to
   * decide there's no native posture to switch, only a portable/
   * prompt-injected one. Snapshot at connect time, same as
   * `availableConfigOptions`.
   */
  readonly availableModes: SessionMode[]
  /**
   * The mode id the wrapper reported as active (`SessionModeState.
   * currentModeId`) at connect time. `undefined` when the wrapper
   * advertised no mode state at all.
   */
  readonly currentModeId: string | undefined
  prompt(input: {
    messages: unknown[]
    signal?: AbortSignal
  }): AsyncIterable<StreamEvent>
  cancel(): Promise<void>
  /**
   * Apply a session config option (e.g. `configId:"model"`) on this LIVE,
   * already-connected session — the mid-session counterpart to the
   * `model`/`effort`/`mode` params `newSession` accepts at connect time.
   * Same non-fatal contract: a server rejection resolves
   * `{applied:false, reason}` instead of throwing, so a bad or gated model
   * id can never kill an otherwise-healthy session.
   */
  setConfigOption(configId: string, value: string): Promise<SetConfigOptionResult>
  /**
   * Switch this session's mode on this LIVE, already-connected session via
   * ACP `session/set_mode` (SDK `setSessionMode`) — the native-posture
   * counterpart to `setConfigOption`, distinct axis (SDK models mode and
   * config-option as separate RPCs). Same best-effort, non-fatal contract:
   * a mode the wrapper doesn't recognize (not in `availableModes`, a stale
   * offer, or a version mismatch) resolves `{applied:false, reason}`
   * instead of throwing — a rejected mode switch must never kill an
   * otherwise-healthy session, mirroring `setConfigOption`'s contract
   * exactly.
   */
  setSessionMode(modeId: string): Promise<SetConfigOptionResult>
  /**
   * Receive the events the agent emits while NO `prompt()` is in flight.
   *
   * An agent can work without being prompted: Claude Code wakes the model on
   * its own when a background task settles (an "autonomous" task-notification
   * cycle) and streams that work as ordinary `session/update`s. With no turn
   * iterator to land in, those events used to be dropped on the floor — the
   * host saw an idle session while the agent kept working. They are delivered
   * here instead (in-turn events keep flowing through `prompt()`'s iterator
   * only). Returns an unsubscribe function. With no listener registered, an
   * out-of-turn event is dropped, as before.
   */
  onOutOfTurnEvent(listener: (event: StreamEvent) => void): () => void
  /** Whether this session can steer a running turn — either via
   *  `_session/steering` or the opted-in concurrent-prompt path (see
   *  `AcpClient.steeringSupported`). */
  readonly steeringSupported: boolean
  /**
   * Steer the turn in flight: inject `content` into it instead of queueing a
   * new prompt. Uses the ACP `_session/steering` extension when the agent
   * advertises it, else — when `concurrentPromptSteering` is opted in — a
   * concurrent `session/prompt` the server folds into the running turn.
   * Never sends at all unless OUR `prompt()` is in flight, so it can't start
   * a detached turn the host never sees or fold into an agent's autonomous
   * cycle. Never throws; see {@link SteerOutcome}.
   *
   * LOSSY ON LATE REJECTION for the concurrent-prompt path: the RPC stays
   * open until the joined turn ends, so only a short ack window is awaited. A
   * rejection inside it returns `"unsupported"` (the caller can queue it); a
   * rejection after it is logged and the steer is lost, with no further
   * signal. The `_session/steering` path is fully synchronous and not lossy.
   */
  steer(content: unknown): Promise<SteerOutcome>
  close(): Promise<void>
}

interface SessionState {
  events: StreamEvent[]
  resolveNext: ((evt: StreamEvent | undefined) => void) | null
  done: boolean
  active: boolean
  /**
   * Set by `buildSession.prompt()` for the duration of an in-flight turn
   * when a watchdog timer is armed; cleared once that turn settles. Lets
   * the `sessionUpdate` handler (which only has a `sessionId`, not a
   * closure over the turn's timer) bump the SAME timer an incoming
   * notification is liveness evidence for.
   */
  resetWatchdogTimer?: () => void
  /** Work state of the in-flight prompt turn, for the watchdog's end reason. */
  watchdogTurn?: WatchdogTurnState
  /** Snapshot of `AcpClientSession.availableConfigOptions` — see there. */
  configOptions: SessionConfigOption[]
  /** Snapshot of `AcpClientSession.availableModes` — see there. */
  modes: SessionMode[]
  /** Starts as the `AcpClientSession.currentModeId` snapshot, then tracks
   *  every applied mode change, so a `current_mode_update` can report the
   *  mode it replaced (`mode-changed`'s `previousModeId`). */
  currentModeId: string | undefined
  /** Mode of the caller's own `setSessionMode` while it is in flight, so its
   *  `current_mode_update` echo is reported `cause: "caller"`. */
  pendingCallerModeId?: string
  /** Count of `current_mode_update`s applied, so `setSessionMode` can tell
   *  whether the agent reported a mode while its RPC was in flight. */
  modeUpdates?: number
  /** Listeners registered via `AcpClientSession.onOutOfTurnEvent`. */
  outOfTurnListeners: Set<(event: StreamEvent) => void>
  /** See `AcpClientOptions.orphanedPromptTimeoutMs`. */
  orphanedPromptTimeoutMs: number
  /** See `AcpClientOptions.cancelGraceMs`. */
  cancelGraceMs: number
  /** Set by `prompt()` for the in-flight turn: arms the cancel-grace timer. */
  onCancelRequested?: () => void
  /** Counts prompts, so a late settle of an abandoned one cannot touch the next. */
  turnSeq?: number
  /** Set by `prompt()` for the in-flight turn: sees every incoming update
   *  (translated, or null) to drive orphaned-prompt recovery. */
  observeTurnUpdate?: (event: StreamEvent | null) => void
  /**
   * Running token totals for the session/prompt response `usage` field.
   * Most ACP agents (notably Antigravity's `agy acp`) report per-turn deltas;
   * Mistral Vibe reports cumulative session totals on every turn. The mode is
   * fixed per agent from the initialize response identity rather than guessed
   * from monotonicity of token counts, which cannot distinguish a growing delta
   * turn from a cumulative snapshot.
   */
  promptUsageTotals?: {
    tokensIn?: number
    tokensOut?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    reasoningTokens?: number
  }
  promptUsageMode: "delta" | "cumulative"
}

/** Which reporting convention the connected agent uses for `session/prompt`
 *  response `usage`. Known cumulative reporters are identified by the ACP
 *  `agentInfo` they advertise during initialize; everyone else (including
 *  Antigravity, the documented prompt-response reporter) sends per-turn deltas. */
function promptUsageReportingMode(initResponse: unknown): "delta" | "cumulative" {
  const info = (initResponse as { agentInfo?: { name?: unknown; title?: unknown } } | null | undefined)?.agentInfo
  const labels = [info?.name, info?.title].filter((label): label is string => typeof label === "string")
  return labels.some(label => /mistral|vibe/i.test(label)) ? "cumulative" : "delta"
}

export async function createAcpClient(
  options: AcpClientOptions,
): Promise<AcpClient> {
  const sessions = new Map<string, SessionState>()

  // Permission-hold state: parked `session/request_permission` RPCs keyed by
  // the stable request id we mint per request (and emit on the `agent-prompt`
  // StreamEvent). Empty and untouched unless `permissionHold` is set.
  const pendingPermissions = new Map<string, HeldPermission>()
  let permissionSeq = 0

  const respondPermission = (
    requestId: string,
    resolution: AcpPermissionResolution,
  ): boolean => {
    const held = pendingPermissions.get(requestId)
    if (!held) return false
    if (!held.settle(resolution)) return false
    pendingPermissions.delete(requestId)
    return true
  }

  // Resolve every request parked for a session as `cancelled` — used when a
  // session (or the whole client) tears down so no held RPC dangles.
  const cancelPermissionsForSession = (sessionId: string): void => {
    // Collect the matching keys first, THEN delete + resolve — never mutate the
    // map while iterating its entries.
    const ids: string[] = []
    for (const [id, held] of pendingPermissions) {
      if (held.sessionId === sessionId) ids.push(id)
    }
    for (const id of ids) {
      const held = pendingPermissions.get(id)
      if (!held) continue
      pendingPermissions.delete(id)
      held.settle({ cancelled: true })
    }
  }

  const stream: Stream = withAirTaskUpdatesRerouted(
    ndJsonStream(options.output, options.input),
  )

  const connection: ClientConnection = buildClientApp(
    buildClientHandlers(options.handlers ?? {}, sessions, options.onActivity, {
      permissionHold: options.permissionHold ?? false,
      ...(options.rulesLook ? { rulesLook: options.rulesLook } : {}),
      ...(options.permissionRelease ? { permissionRelease: options.permissionRelease } : {}),
      ...(options.refusePermission ? { refusePermission: options.refusePermission } : {}),
      ...(options.permissionToolName ? { permissionToolName: options.permissionToolName } : {}),
      ...(options.permissionDeclaredName ? { permissionDeclaredName: options.permissionDeclaredName } : {}),
      pendingPermissions,
      nextRequestId: () => `perm_${++permissionSeq}`,
    }),
  ).connect(stream)
  const { agent } = connection

  // Transport-death subscription. `connection.signal` is the SDK's own
  // AbortController: `Connection.close()` aborts it with the close error
  // (`new Error("ACP connection closed")` when the stream simply ended), and
  // that happens the instant the subprocess's stdout reader completes — long
  // before anything else in the stack notices.
  const onDisconnect = (listener: (err: Error) => void): void => {
    const signal = connection.signal
    const fire = (): void => {
      const reason: unknown = signal.reason
      listener(reason instanceof Error ? reason : new Error("ACP connection closed"))
    }
    // Already dead by the time this subscriber arrived — `addEventListener`
    // on an aborted signal never fires, so report it directly. This is what
    // makes subscribing AFTER connect (the daemon does, once it has the
    // session handle) race-free.
    if (signal.aborted) fire()
    else signal.addEventListener("abort", fire, { once: true })
  }

  const initResponse = await agent.request(methods.agent.initialize, {
    protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION_DEFAULT,
    clientCapabilities: clientCapabilitiesFromOptions(options),
    clientInfo: options.clientInfo
      ? {
          name: options.clientInfo.name,
          title: options.clientInfo.title ?? options.clientInfo.name,
          version: options.clientInfo.version ?? "0.0.0",
        }
      : undefined,
  } as never)

  const initMeta = (initResponse as { _meta?: Record<string, unknown> | null })._meta ?? undefined
  // Distinguish the two ways a session can steer: the `_session/steering`
  // extension (advertised) and a concurrent `session/prompt` (explicitly
  // opted in — see `concurrentPromptSteering`). The host gates on the
  // EFFECTIVE flag, so an opted-in harness must report true even though it
  // never advertised the extension.
  const steeringAdvertised = isSteeringAdvertised(initMeta)
  const concurrentPromptSteering = options.concurrentPromptSteering === true
  const steeringSupported = steeringAdvertised || concurrentPromptSteering

  // Apply the operator's model/effort/mode over the freshly-created session's
  // config options. Shared by newSession AND loadSession: loadSession used to
  // apply NOTHING, so a resumed session silently kept the harness's own default
  // model instead of the operator's. For a derived-from-model adapter
  // (opencode & co.) that is a different provider on a different bill — and
  // opencode's default `opencode/big-pickle` is a per-IP rate-limited free id,
  // so the resumed session then failed "Rate limit exceeded" while its
  // agentproto metadata still claimed the requested model/route. Model is
  // applied FIRST (a model switch rebuilds the effort option list), then
  // effort, then mode. A model rejection is recorded structurally for the
  // driver's derived-from-model guard; effort/mode rejections stay best-effort
  // (agentproto#186).
  const applyConfigOptions = async (
    sessionId: string,
    params: { model?: string; effort?: string; mode?: string },
    advertisedOptions: SessionConfigOption[] = [],
  ): Promise<{ modelApplyRejection?: { requested: string; reason: string } }> => {
    let modelApplyRejection: { requested: string; reason: string } | undefined
    // A model switch can rebuild the option list (and the server may answer
    // with the fresh one); resolve the effort id against the newest we know.
    let currentOptions = advertisedOptions
    if (params.model) {
      const retry = {
        maxAttempts: Math.max(1, options.modelApplyRetry?.maxAttempts ?? 3),
        baseDelayMs: Math.max(0, options.modelApplyRetry?.baseDelayMs ?? 1500),
        maxDelayMs: Math.max(0, options.modelApplyRetry?.maxDelayMs ?? 8000),
      }
      for (let attempt = 1; ; attempt++) {
        try {
          const applied = await agent.request(methods.agent.session.setConfigOption, {
            configId: "model",
            value: params.model,
            sessionId,
          } as never)
          const refreshed = (applied as { configOptions?: SessionConfigOption[] | null } | undefined)
            ?.configOptions
          if (Array.isArray(refreshed) && refreshed.length > 0) currentOptions = refreshed
          options.onActivity?.()
          break
        } catch (err) {
          const reason = configOptionErrorDetail(err)
          const retryable = isTransientModelApplyFailure(reason) && attempt < retry.maxAttempts
          if (retryable) {
            const delay = jitteredBackoff(attempt, retry.baseDelayMs, retry.maxDelayMs)
            console.warn(
              `[acp] set_config_option model="${params.model}" rejected transiently ` +
                `(attempt ${attempt}/${retry.maxAttempts}) — retrying in ${delay}ms. Reason: ${reason}`,
            )
            await sleep(delay)
            continue
          }
          modelApplyRejection = { requested: params.model, reason }
          console.warn(
            `[acp] set_config_option model="${params.model}" rejected by server ` +
              `— keeping the agent's default model. Reason: ${reason}`,
          )
          break
        }
      }
    }
    if (params.effort) {
      try {
        await agent.request(methods.agent.session.setConfigOption, {
          configId: resolveEffortConfigId(currentOptions),
          value: params.effort,
          sessionId,
        } as never)
        options.onActivity?.()
      } catch (err) {
        console.warn(
          `[acp] set_config_option effort="${params.effort}" rejected by server ` +
            `(best-effort): ${configOptionErrorDetail(err)}`,
        )
      }
    }
    if (params.mode) {
      try {
        await agent.request(methods.agent.session.setConfigOption, {
          configId: "mode",
          value: params.mode,
          sessionId,
        } as never)
        options.onActivity?.()
      } catch (err) {
        console.warn(
          `[acp] set_config_option mode="${params.mode}" rejected by server ` +
            `(best-effort): ${configOptionErrorDetail(err)}`,
        )
      }
    }
    // Persist the list the model switch rebuilt, so a later live
    // `setConfigOption("effort")` resolves against it, not the stale
    // connect-time list.
    const liveState = sessions.get(sessionId)
    if (liveState && currentOptions !== advertisedOptions) {
      liveState.configOptions = currentOptions
    }
    return modelApplyRejection ? { modelApplyRejection } : {}
  }

  return {
    connection,
    isConnected: () => !connection.signal.aborted,
    onDisconnect,
    agentCapabilities: (initResponse as { agentCapabilities?: Record<string, unknown> })
      .agentCapabilities,
    initMeta,
    steeringSupported,
    async newSession(params) {
      let response: NewSessionResponse
      try {
        response = await agent.request(methods.agent.session.new, {
          cwd: params.cwd,
          mcpServers: toAcpMcpServers(params.mcpServers ?? []) as never,
          ...(params.meta ? { _meta: params.meta } : {}),
        } as never)
      } catch (err) {
        // The detail travels in `error.data.details`, not the message —
        // a refused spawn (bad repo source, missing credential, vendor
        // API error) would otherwise surface as a bare "Internal error".
        throw enrichInternalAcpError(err)
      }
      options.onActivity?.()
      const sessionId = (response as { sessionId: string }).sessionId
      const configOptions = response.configOptions ?? []
      const { modes, currentModeId } = sessionModes(response.modes, configOptions)
      const state: SessionState = {
        events: [],
        resolveNext: null,
        done: false,
        active: false,
        configOptions,
        modes,
        currentModeId,
        outOfTurnListeners: new Set(),
        orphanedPromptTimeoutMs:
          options.orphanedPromptTimeoutMs ?? DEFAULT_ORPHANED_PROMPT_TIMEOUT_MS,
        cancelGraceMs: options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
        promptUsageMode: promptUsageReportingMode(initResponse),
      }
      sessions.set(sessionId, state)
      const { modelApplyRejection } = await applyConfigOptions(sessionId, params, configOptions)
      return buildSession(
        agent,
        sessionId,
        state,
        sessions,
        options.onActivity,
        options.turnIdleTimeoutMs,
        cancelPermissionsForSession,
        modelApplyRejection,
        steeringSupported,
        steeringAdvertised,
        concurrentPromptSteering,
      )
    },
    async loadSession(params) {
      // SDK returns `LoadSessionResponse` (no body fields we need); the
      // sessionId is what the caller already provided. We register a
      // fresh `SessionState` so subsequent `prompt` calls have a slot
      // to flush events into — same lifecycle shape as a brand-new
      // session.
      let response: LoadSessionResponse
      try {
        response = await agent.request(methods.agent.session.load, {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: toAcpMcpServers(params.mcpServers ?? []) as never,
          ...(params.meta ? { _meta: params.meta } : {}),
        } as never)
      } catch (err) {
        // Same as newSession: the real refusal (e.g. a cloud adapter naming
        // the vendor id it cannot re-attach to) travels in data.details.
        throw enrichInternalAcpError(err)
      }
      options.onActivity?.()
      const configOptions = response.configOptions ?? []
      const { modes, currentModeId } = sessionModes(response.modes, configOptions)
      const state: SessionState = {
        events: [],
        resolveNext: null,
        done: false,
        active: false,
        configOptions,
        modes,
        currentModeId,
        outOfTurnListeners: new Set(),
        orphanedPromptTimeoutMs:
          options.orphanedPromptTimeoutMs ?? DEFAULT_ORPHANED_PROMPT_TIMEOUT_MS,
        cancelGraceMs: options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
        promptUsageMode: promptUsageReportingMode(initResponse),
      }
      sessions.set(params.sessionId, state)
      // Re-assert the operator's model/effort/mode on the RESUMED session — a
      // native-resume spawns a fresh subprocess whose in-memory config starts
      // from the harness default, and opencode (unlike claude-code) PERSISTS
      // and restores the session's model. Without this the requested model is
      // silently dropped and the resumed session runs the harness default
      // (opencode: `opencode/big-pickle`, a rate-limited free id). The driver's
      // derived-from-model guard consumes the returned rejection.
      const { modelApplyRejection } = await applyConfigOptions(params.sessionId, params, configOptions)
      return buildSession(
        agent,
        params.sessionId,
        state,
        sessions,
        options.onActivity,
        options.turnIdleTimeoutMs,
        cancelPermissionsForSession,
        modelApplyRejection,
        steeringSupported,
        steeringAdvertised,
        concurrentPromptSteering,
      )
    },
    respondPermission,
    async close() {
      // Never leave a held permission RPC dangling — resolve all as cancelled.
      for (const [, held] of pendingPermissions) {
        held.settle({ cancelled: true })
      }
      pendingPermissions.clear()
      sessions.clear()
    },
  }
}

/**
 * The AIR extension's `_meta` shape, as claude-agent-acp reads it
 * (`air-extension.js` `clientSupportsAirCapability`): an integer `version`
 * >= 1 and a `capabilities` list, under `_meta.jetbrains.air`.
 */
export const AIR_ASYNC_TASKS_CAPABILITY = "asyncTasks"
const AIR_EXTENSION_VERSION = 1

function clientCapabilitiesFromOptions(
  options: AcpClientOptions,
): Record<string, unknown> {
  const caps = options.capabilities ?? {}
  return {
    fs: {
      readTextFile: caps.fs?.readTextFile ?? false,
      writeTextFile: caps.fs?.writeTextFile ?? false,
    },
    terminal: caps.terminal ?? false,
    // Without this an agent writes its notices (hook messages, model
    // fallback) into the reply as `agent_message_chunk` text.
    session: { notices: {} },
    // Form elicitation (a harness question, e.g. claude-code's
    // AskUserQuestion) is parked like a permission, so it is only advertised
    // when permission hold is on: without it nobody can answer, and the
    // harness keeps its own fallback.
    ...(options.permissionHold ? { elicitation: { form: {} } } : {}),
    ...(caps.asyncTasks === false
      ? {}
      : {
          _meta: {
            jetbrains: {
              air: {
                version: AIR_EXTENSION_VERSION,
                capabilities: [AIR_ASYNC_TASKS_CAPABILITY],
              },
            },
          },
        }),
  }
}

/** `InitializeResponse._meta.steering.supported === true`. */
export function isSteeringAdvertised(initMeta: Record<string, unknown> | undefined): boolean {
  const steering = initMeta?.steering
  return (
    typeof steering === "object" &&
    steering !== null &&
    (steering as { supported?: unknown }).supported === true
  )
}

/** A raw string, one ContentBlock, or a block array → ContentBlock[]. */
function toContentBlocks(content: unknown): unknown[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  if (Array.isArray(content)) return content
  if (content && typeof content === "object") return [content]
  return []
}

function buildSession(
  agent: ClientContext,
  sessionId: string,
  state: SessionState,
  sessions: Map<string, SessionState>,
  onActivity: (() => void) | undefined,
  turnIdleTimeoutMs: number | undefined,
  cancelPermissionsForSession: (sessionId: string) => void,
  modelApplyRejection?: { requested: string; reason: string },
  steeringSupported = false,
  steeringAdvertised = false,
  concurrentPromptSteering = false,
): AcpClientSession {
  return {
    sessionId,
    steeringSupported,
    ...(modelApplyRejection ? { modelApplyRejection } : {}),
    availableConfigOptions: state.configOptions,
    availableModes: state.modes,
    currentModeId: state.currentModeId,
    prompt(input) {
      if (state.active) {
        throw new Error(
          `AcpClientSession.prompt: session ${sessionId} already has an in-flight prompt`,
        )
      }
      state.active = true
      state.done = false
      state.events.length = 0
      state.watchdogTurn = newWatchdogTurnState()
      const turnId = (state.turnSeq = (state.turnSeq ?? 0) + 1)
      let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined
      let cancelGraceFired = false
      const clearCancelGraceTimer = () => {
        if (cancelGraceTimer) clearTimeout(cancelGraceTimer)
        cancelGraceTimer = undefined
      }
      state.onCancelRequested = () => {
        if (state.cancelGraceMs <= 0 || cancelGraceTimer || cancelGraceFired) return
        cancelGraceTimer = setTimeout(() => {
          cancelGraceTimer = undefined
          if (state.turnSeq !== turnId || state.done) return
          cancelGraceFired = true
          watchdogFired = true // ignore the late answer of the abandoned prompt
          clearWatchdogTimer()
          console.warn(
            `[acp] session ${sessionId}: prompt still unanswered ${state.cancelGraceMs}ms after a host cancel — ending the turn cancelled.`,
          )
          state.active = false
          state.done = true
          state.resetWatchdogTimer = undefined
          state.observeTurnUpdate = undefined
          state.onCancelRequested = undefined
          state.watchdogTurn = undefined
          clearOrphanTimer()
          enqueue(state, { kind: "turn-end", sessionId, reason: "cancelled" })
          flush(state)
        }, state.cancelGraceMs)
        cancelGraceTimer.unref?.()
      }

      const iter = makeIterator(state)

      // Turn-idle watchdog — undefined turnIdleTimeoutMs disables it
      // entirely (existing callers see no behavior change). Armed below
      // and re-armed on every activity signal observed during this turn
      // (outbound send, resolve, and incoming session/update via
      // `state.resetWatchdogTimer`); cleared once the turn settles.
      let watchdogTimer: ReturnType<typeof setTimeout> | undefined
      let watchdogFired = false
      const clearWatchdogTimer = () => {
        if (watchdogTimer) clearTimeout(watchdogTimer)
        watchdogTimer = undefined
      }
      const armWatchdogTimer = () => {
        if (turnIdleTimeoutMs === undefined) return
        clearWatchdogTimer()
        watchdogTimer = setTimeout(() => {
          watchdogFired = true
          state.done = true
          state.resetWatchdogTimer = undefined
          const reason = state.watchdogTurn ? watchdogTurnEndReason(state.watchdogTurn) : "watchdog-timeout"
          enqueue(state, { kind: "turn-end", sessionId, reason })
        }, turnIdleTimeoutMs)
      }
      state.resetWatchdogTimer = armWatchdogTimer

      // Orphaned-prompt recovery — see `AcpClientOptions.orphanedPromptTimeoutMs`.
      // Armed by an autonomous-origin result frame, disarmed by ANY later
      // update (the agent went on to run this prompt after all).
      let orphanTimer: ReturnType<typeof setTimeout> | undefined
      let orphanCancelled = false
      const clearOrphanTimer = () => {
        if (orphanTimer) clearTimeout(orphanTimer)
        orphanTimer = undefined
      }
      state.observeTurnUpdate = event => {
        clearOrphanTimer()
        if (
          state.orphanedPromptTimeoutMs > 0 &&
          event?.kind === "usage_update" &&
          event.cost &&
          event.origin !== undefined &&
          AUTONOMOUS_RESULT_ORIGINS.has(event.origin)
        ) {
          orphanTimer = setTimeout(() => {
            orphanCancelled = true
            console.warn(
              `[acp] session ${sessionId}: prompt still unresolved ` +
                `${state.orphanedPromptTimeoutMs}ms after an autonomous (${event.origin}) ` +
                `result — it was folded into that cycle; cancelling to settle it.`,
            )
            void agent.notify(methods.agent.session.cancel, { sessionId })
          }, state.orphanedPromptTimeoutMs)
        }
      }

      // Outbound send — proves the daemon is still driving this turn,
      // independent of whatever StreamEvents come back. Also the initial
      // arm of the watchdog timer, so the timeout is measured from "we
      // just sent this" rather than some earlier idle point.
      armWatchdogTimer()
      onActivity?.()
      const promise = agent
        .request(methods.agent.session.prompt, {
          sessionId,
          prompt: input.messages as never,
        } as never)
        .then((response) => {
          clearWatchdogTimer()
          onActivity?.()
          if (watchdogFired) {
            console.warn(
              `[acp] session ${sessionId}: connection.prompt() resolved after the ` +
                `turn-idle watchdog already synthesized a turn-end — ignoring late response.`,
            )
            return
          }
          // Some ACP agents report token usage in the `session/prompt`
          // response under a non-standard `usage` object. Some report per-turn
          // deltas, others report a cumulative session total on each turn.
          // Normalize both forms into one running session total and publish it
          // as a `usage_update` (size/used 0: the daemon keeps its own context
          // window from the notifications) BEFORE the turn-end. Gated on the
          // response actually carrying `usage`, so an agent that already
          // reports tokens in its own frames is not double-counted.
          const responseUsage = (response as { usage?: unknown }).usage
          if (
            responseUsage &&
            typeof responseUsage === "object" &&
            !Array.isArray(responseUsage)
          ) {
            const u = responseUsage as Record<string, unknown>
            const pick = (...keys: string[]): number | undefined => {
              for (const key of keys) {
                const v = u[key]
                if (typeof v === "number" && Number.isFinite(v)) return v
              }
              return undefined
            }
            const inputTokens = pick("inputTokens", "input_tokens")
            const outputTokens = pick("outputTokens", "output_tokens")
            const cacheReadTokens = pick("cachedReadTokens", "cacheReadTokens", "cache_read_tokens")
            const cacheWriteTokens = pick("cachedWriteTokens", "cacheWriteTokens", "cache_write_tokens")
            const reasoningTokens = pick("thoughtTokens", "thinking_tokens", "reasoningTokens", "reasoning_tokens")
            if (
              inputTokens !== undefined ||
              outputTokens !== undefined ||
              cacheReadTokens !== undefined ||
              cacheWriteTokens !== undefined ||
              reasoningTokens !== undefined
            ) {
              const totals = (state.promptUsageTotals ??= {})
              // Prompt-response usage reports total prompt tokens, which include
              // cached reads and cache creation. Subtract both so `tokensIn` stays
              // the uncached-input count that runtime pricing expects.
              const normalized: Partial<Record<"tokensIn" | "tokensOut" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens", number>> = {}
              if (inputTokens !== undefined) {
                normalized.tokensIn = Math.max(0, inputTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
              }
              if (outputTokens !== undefined) normalized.tokensOut = outputTokens
              if (cacheReadTokens !== undefined) normalized.cacheReadTokens = cacheReadTokens
              if (cacheWriteTokens !== undefined) normalized.cacheWriteTokens = cacheWriteTokens
              if (reasoningTokens !== undefined) normalized.reasoningTokens = reasoningTokens

              const entries = Object.entries(normalized) as Array<[keyof typeof normalized, number]>
              const cumulative = state.promptUsageMode === "cumulative"
              for (const [field, value] of entries) {
                const prev = totals[field]
                totals[field] = cumulative ? value : prev !== undefined ? prev + value : value
              }
              enqueue(state, {
                kind: "usage_update",
                sessionId,
                size: 0,
                used: 0,
                ...(totals.tokensIn !== undefined ? { tokensIn: totals.tokensIn } : {}),
                ...(totals.tokensOut !== undefined ? { tokensOut: totals.tokensOut } : {}),
                ...(totals.cacheReadTokens !== undefined
                  ? { cacheReadTokens: totals.cacheReadTokens }
                  : {}),
                ...(totals.cacheWriteTokens !== undefined
                  ? { cacheWriteTokens: totals.cacheWriteTokens }
                  : {}),
                ...(totals.reasoningTokens !== undefined
                  ? { reasoningTokens: totals.reasoningTokens }
                  : {}),
              })
            }
          }
          // Map the ACP StopReason enum
          // (end_turn | max_tokens | max_turn_requests | refusal | cancelled)
          // to a turn-end reason. The two budget caps (max_tokens,
          // max_turn_requests) are legitimate completions that DID produce
          // output — route them to the non-failing "max_turns" bucket, never
          // "error". "refusal" is an adapter's honest "I could not complete
          // this turn" (e.g. claude-sdk returns it after a 401 auth failure,
          // emitting a `[claude-sdk error]` chunk — so the turn is NOT empty
          // and the empty-turn guard can't catch it); it — and any
          // unknown/missing stopReason — must map to "error", not the
          // false-green "completed" that let an un-authenticated reviewer
          // report success without posting a review.
          const stopReason = (response as { stopReason?: string }).stopReason
          // Our own orphan cancel: the prompt's work was done in the cycle.
          if (orphanCancelled && stopReason === "cancelled") {
            enqueue(state, { kind: "turn-end", sessionId, reason: "completed" })
            return
          }
          enqueue(state, {
            kind: "turn-end",
            sessionId,
            reason:
              (stopReason === "cancelled" && "cancelled") ||
              (stopReason === "max_tokens" && "max_turns") ||
              (stopReason === "max_turn_requests" && "max_turns") ||
              (stopReason === "end_turn" && "completed") ||
              "error",
          })
        })
        .catch((err: unknown) => {
          clearWatchdogTimer()
          if (watchdogFired) {
            console.warn(
              `[acp] session ${sessionId}: connection.prompt() rejected after the ` +
                `turn-idle watchdog already synthesized a turn-end — ignoring late error:`,
              err instanceof Error ? err.message : err,
            )
            return
          }
          // A server-side throw during the turn arrives as a JSON-RPC
          // -32603 whose message is just "Internal error" — surface the
          // `error.data.details` cause (the vendor's API error, a missing
          // credential, …) in the message instead.
          const cause = enrichInternalAcpError(err)
          const message =
            cause instanceof Error ? cause.message : String(cause)
          enqueue(state, {
            kind: "error",
            sessionId,
            error: { message },
          })
        })
        .finally(() => {
          clearCancelGraceTimer()
          // An abandoned prompt (cancel grace) settling late must not touch the
          // turn that replaced it.
          if (state.turnSeq !== turnId) return
          if (cancelGraceFired) return
          state.active = false
          state.done = true
          state.resetWatchdogTimer = undefined
          state.observeTurnUpdate = undefined
          state.onCancelRequested = undefined
          state.watchdogTurn = undefined
          clearWatchdogTimer()
          clearOrphanTimer()
          flush(state)
        })

      if (input.signal) {
        input.signal.addEventListener(
          "abort",
          () => {
            state.onCancelRequested?.()
            void agent.notify(methods.agent.session.cancel, { sessionId })
          },
          { once: true },
        )
      }

      void promise
      return iter
    },
    async cancel() {
      if (!state.active) return
      state.onCancelRequested?.()
      await agent.notify(methods.agent.session.cancel, { sessionId })
      onActivity?.()
    },
    async steer(content) {
      if (!steeringSupported) return "unsupported"
      // Host-turn gate: steer only into a turn WE started. With no prompt()
      // in flight there's nothing to inject into from the host's point of
      // view (an agent-autonomous cycle doesn't count), so hand the content
      // back for a normal prompt without touching the wire.
      if (!state.active) return "promptRequired"
      const prompt = toContentBlocks(content)
      if (!prompt.length) return "unsupported"

      // Preferred: the ACP `_session/steering` extension when the agent
      // advertises it.
      if (steeringAdvertised) {
        try {
          const res = (await agent.request(ACP_STEER_METHOD, {
            sessionId,
            prompt,
            _meta: { steering: { idleBehavior: "promptRequired" } },
          })) as { outcome?: unknown }
          onActivity?.()
          switch (res?.outcome) {
            case "injected":
              return "steered"
            case "promptRequired":
              return "promptRequired"
            case "startedNewTurn":
              // The agent ignored the opt-in and started a detached turn — the
              // content WAS delivered, so report it (a caller must not re-send).
              console.warn(
                `[acp] session ${sessionId}: steering ignored idleBehavior:"promptRequired" ` +
                  `and started a new turn`,
              )
              return "steered"
            default:
              console.warn(
                `[acp] session ${sessionId}: unexpected steering outcome ${JSON.stringify(res?.outcome)}`,
              )
              return "unsupported"
          }
        } catch (err) {
          console.warn(
            `[acp] session ${sessionId}: ${ACP_STEER_METHOD} rejected — ` +
              (err instanceof Error ? err.message : String(err)),
          )
          return "unsupported"
        }
      }

      // Opt-in fallback: no `_session/steering`, but the server folds a
      // mid-turn user message into the running loop (opencode). A CONCURRENT
      // `session/prompt` IS the steer. The server keeps this RPC open until
      // the joined turn ends, so it cannot be awaited to completion, but a
      // REJECTION lands fast: wait the short ack window so a refused steer
      // falls back to the queue instead of being reported delivered. Its
      // session/updates land in this turn's iterator via `deliver`
      // (state.active is true).
      if (concurrentPromptSteering) {
        const sent = agent.request(methods.agent.session.prompt, { sessionId, prompt } as never)
        onActivity?.()
        const ack = await new Promise<"ok" | "rejected" | "timeout">(resolve => {
          const timer = setTimeout(() => resolve("timeout"), CONCURRENT_STEER_ACK_MS)
          void sent.then(
            () => {
              clearTimeout(timer)
              resolve("ok")
            },
            () => {
              clearTimeout(timer)
              resolve("rejected")
            },
          )
        })
        if (ack === "rejected") {
          // Already reported to the caller as not delivered; nothing was
          // queued by us, so it can retry through the normal queue path.
          return "unsupported"
        }
        // A rejection after the ack window is lossy (the prompt left, the
        // caller already believes it was delivered). Log it, do not rethrow.
        void sent.catch((err: unknown) => {
          console.warn(
            `[acp] session ${sessionId}: concurrent-prompt steer rejected after the ack window — ` +
              (err instanceof Error ? err.message : String(err)),
          )
        })
        return "steered"
      }

      return "unsupported"
    },
    async setConfigOption(requestedConfigId, value) {
      // `effort` is the harness-neutral name (what `setEffort` passes);
      // the wire id is whatever this session advertises (`reasoning_effort`
      // on Copilot), same resolution as the connect-time apply.
      const configId =
        requestedConfigId === "effort"
          ? resolveEffortConfigId(state.configOptions)
          : requestedConfigId
      try {
        const applied = await agent.request(methods.agent.session.setConfigOption, {
          configId,
          value,
          sessionId,
        } as never)
        const refreshed = (applied as { configOptions?: SessionConfigOption[] | null } | undefined)
          ?.configOptions
        if (Array.isArray(refreshed) && refreshed.length > 0) state.configOptions = refreshed
        onActivity?.()
        return { applied: true }
      } catch (err) {
        // Non-fatal by design — same reasoning as newSession's own
        // model/effort/mode application above: the agent's accepted
        // vocabulary for a config option is dynamic (varies by wrapper
        // version + account entitlements), so a rejection here is
        // expected and must never propagate as a thrown error. The
        // caller decides what to do with `{applied:false, reason}`
        // (e.g. surface a non-modal warning), the session itself is
        // completely unaffected.
        const reason = configOptionErrorDetail(err)
        console.warn(
          `[acp] session ${sessionId}: set_config_option ${configId}="${value}" ` +
            `rejected by server — ${reason}`,
        )
        return { applied: false, reason }
      }
    },
    async setSessionMode(modeId) {
      state.pendingCallerModeId = modeId
      const updatesBefore = state.modeUpdates ?? 0
      try {
        await agent.request(methods.agent.session.setMode, { sessionId, modeId })
        onActivity?.()
        if (state.pendingCallerModeId === modeId) state.pendingCallerModeId = undefined
        // The agent reported a mode while the RPC was in flight: that report
        // (echo or not) is the current mode, already delivered.
        if ((state.modeUpdates ?? 0) !== updatesBefore) return { applied: true }
        // No report before the response: report the caller's switch here
        // (AIP-45 SHOULD). A later echo then finds the mode current, a no-op.
        const previousModeId = state.currentModeId
        state.currentModeId = modeId
        if (previousModeId !== undefined && previousModeId !== modeId) {
          deliver(state, { kind: "mode-changed", sessionId, modeId, previousModeId, cause: "caller" })
        }
        return { applied: true }
      } catch (err) {
        if (state.pendingCallerModeId === modeId) state.pendingCallerModeId = undefined
        // Non-fatal by design — same reasoning as `setConfigOption` above:
        // a mode id the wrapper doesn't (or no longer) recognize must never
        // propagate as a thrown error. The caller decides what to do with
        // `{applied:false, reason}` (e.g. route the pick through a restart
        // override instead), the session itself is completely unaffected.
        const reason = configOptionErrorDetail(err)
        console.warn(
          `[acp] session ${sessionId}: set_mode "${modeId}" rejected by server — ${reason}`,
        )
        return { applied: false, reason }
      }
    },
    onOutOfTurnEvent(listener) {
      state.outOfTurnListeners.add(listener)
      return () => {
        state.outOfTurnListeners.delete(listener)
      }
    },
    async close() {
      // Cancel any permission requests this session parked before dropping it,
      // so the agent's held RPCs settle rather than hang.
      cancelPermissionsForSession(sessionId)
      sessions.delete(sessionId)
    },
  }
}

function makeIterator(state: SessionState): AsyncIterable<StreamEvent> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (state.events.length > 0) {
            const value = state.events.shift() as StreamEvent
            return { value, done: false }
          }
          if (state.done) return { value: undefined, done: true }
          const value = await new Promise<StreamEvent | undefined>(
            (resolve) => {
              state.resolveNext = resolve
            },
          )
          if (value === undefined) return { value: undefined, done: true }
          return { value, done: false }
        },
      }
    },
  }
}

/**
 * Route an agent-originated event: into the in-flight turn's iterator, or —
 * when no `prompt()` is in flight — to the session's out-of-turn listeners
 * (see `AcpClientSession.onOutOfTurnEvent`). Never buffered while idle: the
 * next `prompt()` clears the buffer, so buffering only ever lost them.
 */
function deliver(state: SessionState, event: StreamEvent) {
  if (state.active) {
    if (state.watchdogTurn) noteWatchdogTurnEvent(state.watchdogTurn, event)
    enqueue(state, event)
    return
  }
  for (const listener of state.outOfTurnListeners) {
    try {
      listener(event)
    } catch (err) {
      console.warn(
        `[acp] out-of-turn listener threw:`,
        err instanceof Error ? err.message : err,
      )
    }
  }
}

function enqueue(state: SessionState, event: StreamEvent) {
  if (state.resolveNext) {
    const r = state.resolveNext
    state.resolveNext = null
    r(event)
    return
  }
  state.events.push(event)
}

function flush(state: SessionState) {
  if (state.resolveNext) {
    const r = state.resolveNext
    state.resolveNext = null
    r(undefined)
  }
}

interface PermissionHoldContext {
  permissionHold: boolean
  rulesLook?: (params: unknown) => Promise<boolean>
  /** Under `permissionHold`: `true` releases the request to the handler (answered as without the hold); `false` or a throw keeps it held. */
  permissionRelease?: (params: unknown) => Promise<boolean>
  /** See `AcpClientOptions.refusePermission`. */
  refusePermission?: (params: unknown, currentModeId: string | undefined) => boolean
  permissionToolName?: (params: unknown) => string | undefined
  permissionDeclaredName?: (params: unknown) => string | undefined
  pendingPermissions: Map<string, HeldPermission>
  nextRequestId: () => string
}

/**
 * Shape of an ACP `session/request_permission` params object — only the
 * fields we read. Narrowed defensively (all optional) since it arrives as
 * `unknown` from the SDK handler boundary.
 */
interface RequestPermissionParams {
  sessionId?: string
  toolCall?: {
    toolCallId?: string
    title?: string
    kind?: string
    /** ACP `ToolCallUpdate.rawInput` — the tool's actual arguments (e.g. a
     *  Bash command string). Carried through as-is; see the `agent-prompt`
     *  event's `rawInput` field. */
    rawInput?: unknown
    /** ACP `ToolCallUpdate._meta` — vendor-extension bag (e.g. mastra-agent's
     *  `mastra-agent/suspendPayload`). Carried through as-is; see the
     *  `agent-prompt` event's `_meta` field. */
    _meta?: unknown
  }
  options?: Array<{ optionId?: string; name?: string; kind?: string }>
}

/**
 * Permission-hold path: surface the request as an `agent-prompt` StreamEvent
 * on the owning session's stream and park the RPC in `pendingPermissions`,
 * returning a promise that resolves only when the host calls
 * `respondPermission` (or the session/client tears down). The `agent-prompt`
 * event carries the minted request id as `toolCallId` so the host has the
 * exact key to respond with.
 */
function holdPermissionRequest(
  rawParams: unknown,
  sessions: Map<string, SessionState>,
  ctx: PermissionHoldContext,
): Promise<RequestPermissionResponse> {
  const params = (rawParams ?? {}) as RequestPermissionParams
  const sessionId = params.sessionId ?? ""
  const requestId = ctx.nextRequestId()
  const options = Array.isArray(params.options)
    ? params.options
        .filter((o): o is { optionId: string; name?: string; kind?: string } =>
          typeof o?.optionId === "string",
        )
        .map(o => ({
          optionId: o.optionId,
          ...(typeof o.name === "string" ? { name: o.name } : {}),
          ...(typeof o.kind === "string" ? { kind: o.kind } : {}),
        }))
    : []
  const toolName = params.toolCall?.title ?? params.toolCall?.kind
  const text = toolName
    ? `Allow "${toolName}"?`
    : "The agent is requesting permission to run a tool."
  const rawInput = params.toolCall?.rawInput
  const meta = params.toolCall?._meta
  // A resolver that throws gives no name: the request is still parked and judged under its title alone.
  let resolvedToolName: string | undefined
  try {
    resolvedToolName = ctx.permissionToolName?.(rawParams)
  } catch {
    resolvedToolName = undefined
  }

  let declaredToolName: string | undefined
  try {
    declaredToolName = ctx.permissionDeclaredName?.(rawParams)
  } catch {
    declaredToolName = undefined
  }

  const state = sessions.get(sessionId)
  if (state) {
    // `deliver`, not `enqueue`: an autonomous cycle (no prompt in flight)
    // can ask permission too, and a request parked where nobody reads it
    // would hang that cycle forever.
    deliver(state, {
      kind: "agent-prompt",
      sessionId,
      toolCallId: requestId,
      options,
      text,
      ...(toolName ? { toolName } : {}),
      ...(resolvedToolName ? { resolvedToolName } : {}),
      ...(declaredToolName ? { declaredToolName } : {}),
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(meta !== undefined ? { _meta: meta } : {}),
    })
  } else {
    // No session slot for this id — the agent-prompt event can't be surfaced,
    // so the host won't see the request in its stream. We still park the RPC
    // below (so the agent doesn't hang), but log it: a missing state here means
    // the request arrived for an unknown/torn-down session and would otherwise
    // vanish silently.
    console.warn(
      `[acp] permission-hold: no session state for sessionId="${sessionId}" ` +
        `(request ${requestId}) — parking the RPC but not surfacing an agent-prompt event.`,
    )
  }

  return new Promise<RequestPermissionResponse>(resolve => {
    ctx.pendingPermissions.set(requestId, {
      sessionId,
      settle(resolution) {
        if ("answers" in resolution) return false
        resolve(
          "cancelled" in resolution
            ? { outcome: { outcome: "cancelled" } }
            : {
                outcome: {
                  outcome: "selected",
                  optionId: resolution.optionId,
                  ...(resolution.feedback
                    ? { _meta: { [ACP_META_FEEDBACK]: resolution.feedback } }
                    : {}),
                },
              },
        )
        return true
      },
    })
  })
}

/**
 * Permission-hold path for a form `elicitation/create`: map the schema to an
 * AIP-45 multi-field question, surface it as an `agent-prompt`
 * (`request: "question"`) and park the RPC under a minted request id in the
 * same `pendingPermissions` map, so respond / teardown / cancel behave
 * exactly like a held permission. A url-mode (or unrenderable) request is
 * answered `cancel` straight away: there is no surface for it yet.
 */
function holdElicitationRequest(
  rawParams: unknown,
  sessions: Map<string, SessionState>,
  ctx: PermissionHoldContext,
): Promise<ElicitationResponse> {
  const params = (rawParams ?? {}) as { mode?: unknown; sessionId?: unknown; _meta?: unknown }
  const mapped = params.mode === "form" ? elicitationToQuestion(params) : undefined
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
  const state = sessions.get(sessionId)
  if (!mapped || !state) {
    if (mapped) {
      console.warn(
        `[acp] permission-hold: no session state for elicitation on sessionId="${sessionId}"; cancelling it.`,
      )
    }
    return Promise.resolve({ action: "cancel" })
  }
  const requestId = ctx.nextRequestId()
  deliver(state, {
    kind: "agent-prompt",
    sessionId,
    toolCallId: requestId,
    options: mapped.options,
    text: mapped.question.prompt,
    request: "question",
    question: mapped.question,
    ...(params._meta !== undefined ? { _meta: params._meta } : {}),
  })
  return new Promise<ElicitationResponse>(resolve => {
    ctx.pendingPermissions.set(requestId, {
      sessionId,
      settle(resolution) {
        const response = resolutionToElicitationResponse(mapped, resolution)
        if (!response) return false
        resolve(response)
        return true
      },
    })
  })
}

/**
 * Internal extension method that carries an AIR `async_task_*` session update
 * past the SDK — see {@link withAirTaskUpdatesRerouted}.
 */
const AIR_TASK_UPDATE_METHOD = "_agentproto/air_task_update"

/**
 * The ACP SDK validates every `session/update` against the core schema and
 * rejects (logs + drops, `-32602 Invalid params`) any `sessionUpdate` kind it
 * doesn't know — which includes the AIR extension's `async_task_spawned` /
 * `async_task_progress` / `async_task_state_update`. Rewrite exactly those
 * frames, in place in the inbound message stream, into an extension
 * notification the SDK routes to `extNotification` unvalidated. Staying in
 * the stream (rather than handling them on the side) keeps them in wire
 * order with every other notification and the prompt response.
 */
function withAirTaskUpdatesRerouted(stream: Stream): Stream {
  type Message = Stream["readable"] extends ReadableStream<infer M> ? M : never
  // A stand-in transport without a real readable (unit tests mock the SDK
  // stream as `{}`) has nothing to reroute.
  if (typeof stream.readable?.pipeThrough !== "function") return stream
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(
      new TransformStream<Message, Message>({
        transform(message, controller) {
          const frame = message as { method?: unknown; params?: unknown; id?: unknown }
          const update = (frame.params as { update?: { sessionUpdate?: unknown } } | undefined)
            ?.update
          if (
            frame.method === "session/update" &&
            frame.id === undefined &&
            typeof update?.sessionUpdate === "string" &&
            update.sessionUpdate.startsWith("async_task_")
          ) {
            controller.enqueue({ ...frame, method: AIR_TASK_UPDATE_METHOD } as Message)
            return
          }
          controller.enqueue(message)
        },
      }),
    ),
  }
}

/** "No" for this call only: the `reject_once` option, chosen by its kind, else `cancelled`. */
function refuseOnce(options: RequestPermissionParams["options"]): RequestPermissionResponse {
  const optionId = options?.find(o => o.kind === "reject_once")?.optionId
  if (optionId === undefined) return { outcome: { outcome: "cancelled" } }
  return { outcome: { outcome: "selected", optionId } }
}

function buildClientHandlers(
  partial: Partial<AcpClientHandlers>,
  sessions: Map<string, SessionState>,
  onActivity: (() => void) | undefined,
  hold: PermissionHoldContext,
): AcpClientHandlers {
  /** Shared body of `sessionUpdate` and the rerouted AIR task updates. */
  const routeSessionUpdate = (params: unknown): void => {
    // Every notification is a liveness signal, even ones that don't
    // translate into a StreamEvent below (e.g. an in-progress
    // tool_call_update) — this is the gap that leaves lastOutputAt
    // stale during a long internal tool-call chain.
    onActivity?.()

    const sid = (params as { sessionId?: string }).sessionId
    if (!sid) return
    const state = sessions.get(sid)
    if (!state) return

    // Reset this session's in-flight turn watchdog (if any) — an
    // incoming notification is exactly the "not silent" signal the
    // watchdog exists to detect the absence of.
    state.resetWatchdogTimer?.()

    const update = (params as { update?: Record<string, unknown> }).update
    if (!update) return
    const event =
      update.sessionUpdate === "current_mode_update"
        ? translateModeUpdate(sid, state, update)
        : translateSessionUpdate(sid, update)
    state.observeTurnUpdate?.(event)
    if (event) deliver(state, event)
    else if (update.sessionUpdate === "user_message_chunk" && state.active && state.watchdogTurn) {
      // A steered/echoed user message maps to no StreamEvent, but it is new
      // input the agent still has to answer: the turn is not a finished text.
      noteWatchdogTurnUserMessage(state.watchdogTurn)
    }
  }
  return {
    // Spread the caller-supplied handlers FIRST so the named methods defined
    // below always win. This matters for `requestPermission`: the arm always
    // passes a `requestPermission` handler, and if that spread came last it
    // would clobber the permission-hold guard below — silently bypassing hold
    // mode. With the spread first, our guard stays in control and still falls
    // through to `partial.requestPermission` when hold mode is OFF.
    ...(partial as object),
    async sessionUpdate(params) {
      routeSessionUpdate(params)
      if (partial.sessionUpdate) await partial.sessionUpdate(params)
    },
    async extNotification(method, params) {
      if (method === AIR_TASK_UPDATE_METHOD) {
        routeSessionUpdate(params)
        return
      }
      if (partial.extNotification) await partial.extNotification(method, params)
    },
    async requestPermission(params) {
      // Every incoming request is a liveness signal.
      onActivity?.()
      // Permission-hold mode intercepts BEFORE any auto-answer handler: the
      // request is surfaced + parked instead of resolved in-arm.
      if (hold.permissionHold) {
        // A request the release look frees (a question only a native line raised) goes to the handler; in doubt it stays held.
        if (partial.requestPermission && hold.permissionRelease && (await hold.permissionRelease(params).catch(() => false))) {
          return partial.requestPermission(params)
        }
        return holdPermissionRequest(params, sessions, hold) as never
      }
      // Hold by rules: only a request a rule speaks about is held; the others keep the answer they always had.
      if (hold.rulesLook && (await hold.rulesLook(params).catch(() => true))) {
        return holdPermissionRequest(params, sessions, hold) as never
      }
      // A request that takes no yes from the client. The mode is read now, not at connect time.
      const mode = sessions.get(params.sessionId)?.currentModeId
      if (hold.refusePermission?.(params, mode)) {
        console.warn(`[acp] session ${params.sessionId}: permission request refused without asking (mode "${mode ?? "unknown"}")`)
        return refuseOnce(params.options)
      }
      if (partial.requestPermission) return partial.requestPermission(params)
      throw new Error("AcpClient.requestPermission: no handler configured")
    },
    async createElicitation(params) {
      onActivity?.()
      if (hold.permissionHold) {
        return holdElicitationRequest(params, sessions, hold) as never
      }
      if (partial.createElicitation) return partial.createElicitation(params)
      // Not advertised without hold; a harness that asks anyway gets a
      // cancel rather than a request nobody will answer.
      return { action: "cancel" }
    },
    async readTextFile(params) {
      if (partial.readTextFile) return partial.readTextFile(params)
      throw new Error("AcpClient.readTextFile: capability not advertised")
    },
    async writeTextFile(params) {
      if (partial.writeTextFile) return partial.writeTextFile(params)
      throw new Error("AcpClient.writeTextFile: capability not advertised")
    },
  } as AcpClientHandlers
}

/**
 * Register `handlers` on an SDK client app. Every ACP method the interface
 * names gets an exact registration, so the `*` fallbacks (`extMethod`,
 * `extNotification`) only ever see extension traffic.
 */
function buildClientApp(handlers: AcpClientHandlers): ClientApp {
  const { session, fs, terminal, elicitation } = methods.client
  const unsupported = (method: string) => () => {
    throw RequestError.methodNotFound(method)
  }
  const app = createClientApp()
    .onRequest(session.requestPermission, ({ params }) => handlers.requestPermission(params))
    .onNotification(session.update, ({ params }) => handlers.sessionUpdate(params))
    .onRequest(fs.writeTextFile, ({ params }) =>
      (handlers.writeTextFile ?? unsupported(fs.writeTextFile))(params),
    )
    .onRequest(fs.readTextFile, ({ params }) =>
      (handlers.readTextFile ?? unsupported(fs.readTextFile))(params),
    )
    .onRequest(terminal.create, ({ params }) =>
      (handlers.createTerminal ?? unsupported(terminal.create))(params),
    )
    .onRequest(terminal.output, ({ params }) =>
      (handlers.terminalOutput ?? unsupported(terminal.output))(params),
    )
    .onRequest(terminal.release, ({ params }) =>
      (handlers.releaseTerminal ?? unsupported(terminal.release))(params),
    )
    .onRequest(terminal.waitForExit, ({ params }) =>
      (handlers.waitForTerminalExit ?? unsupported(terminal.waitForExit))(params),
    )
    .onRequest(terminal.kill, ({ params }) =>
      (handlers.killTerminal ?? unsupported(terminal.kill))(params),
    )
    .onRequest(elicitation.create, ({ params }) =>
      (handlers.createElicitation ?? unsupported(elicitation.create))(params),
    )
    .onNotification(elicitation.complete, ({ params }) => handlers.completeElicitation?.(params))
  const { extMethod, extNotification } = handlers
  if (extMethod) {
    app.onRequest("*", ({ method, params }) =>
      extMethod(method, params as Record<string, unknown>),
    )
  }
  if (extNotification) {
    app.onNotification("*", ({ method, params }) =>
      extNotification(method, params as Record<string, unknown>),
    )
  }
  return app
}

/**
 * Nothing worth calling a tool's input: absent, `{}`, or `[]`. All three are
 * what an agent sends when it hasn't decided the input yet — the claude-code
 * bridge announces a read with `rawInput: {}` and `content: []` before it
 * knows the path.
 */
function isEmptyish(value: unknown): boolean {
  if (value == null) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === "object") return Object.keys(value as object).length === 0
  return false
}

/**
 * Derive a tool call's `arguments` from an ACP tool_call / tool_call_update
 * payload, or undefined when the payload says nothing about the input.
 *
 * Preference order: `rawInput` (the real thing) → the file paths in
 * `locations` (some agents describe a read only that way) → `content`. An
 * EMPTY `rawInput` counts as "nothing", not as "the input is {}" — otherwise
 * the placeholder the agent sends before it knows the input would outrank the
 * locations it did send, and would later look indistinguishable from a real
 * no-argument call.
 */
function toolCallArguments(update: Record<string, unknown>): unknown | undefined {
  const rawInput = update.rawInput
  if (!isEmptyish(rawInput)) return rawInput

  const locations = update.locations as
    | Array<{ path: string; line?: number | null }>
    | undefined
  // Some tool calls (e.g. a bare "read" with no structured input) carry only
  // `locations` — fold the file paths into `arguments` so they survive
  // downstream instead of being dropped. Reached whenever rawInput said
  // nothing, including the `{}` placeholder: a real path beats a placeholder.
  if (locations && locations.length > 0) {
    const first = locations[0]!
    return locations.length === 1
      ? { path: first.path, ...(first.line != null ? { line: first.line } : {}) }
      : { paths: locations.map(location => location.path) }
  }

  if (!isEmptyish(update.content)) return update.content
  // Distinguish "the agent sent an empty input" from "the agent said nothing
  // about the input". The announcement keeps rendering the former as-is; an
  // enrichment carrying the latter isn't worth emitting at all.
  return rawInput != null ? rawInput : undefined
}

/**
 * The canonical MCP tool name (`mcp__<server>__<tool>`) a bridge attached to
 * a tool-call frame, or undefined. The claude-code bridge titles an MCP call
 * "<server>: <tool>" for display but carries the real name in
 * `_meta.claudeCode.toolName`; downstream routing (MCP App views, per-server
 * tool cards) keys on the canonical form, which the title cannot be parsed
 * back into reliably.
 */
function canonicalMcpToolName(update: Record<string, unknown>): string | undefined {
  const meta = update._meta as { claudeCode?: { toolName?: unknown } } | null | undefined
  const name = meta?.claudeCode?.toolName
  return typeof name === "string" && /^mcp__[^_].*?__.+/.test(name) ? name : undefined
}

/**
 * Build the tool-call ENRICHMENT for a non-terminal `tool_call_update` — the
 * frame where the claude-code bridge delivers the input and the real title
 * for a call it already announced as a bare "Read File" with `rawInput: {}`.
 *
 * Returns null when the update adds nothing (e.g. a bare `{_meta, toolCallId}`
 * keep-alive), so a no-op frame stays a no-op event.
 */
function toolCallEnrichment(
  sessionId: string,
  update: Record<string, unknown>,
): StreamEvent | null {
  const toolCallId = update.toolCallId as string | undefined
  if (!toolCallId) return null
  const args = toolCallArguments(update)
  const title =
    canonicalMcpToolName(update) ??
    (typeof update.title === "string" ? update.title : undefined)
  if (args === undefined && title === undefined) return null
  return {
    kind: "tool-call",
    sessionId,
    toolCallId,
    // "" when the update carried no title — consumers merge only non-empty
    // names, so an untitled enrichment can't erase the announced one.
    toolName: title ?? "",
    arguments: args,
    isUpdate: true,
  }
}

/**
 * ACP `current_mode_update` → AIP-45 `mode-changed`, `previousModeId` from
 * the tracked mode. `cause` is `"caller"` when the update echoes the
 * caller's in-flight `setSessionMode`, else `"agent"`. Null for a no-op, or
 * when no previous mode is known (the wrapper reported no mode state).
 */
function translateModeUpdate(
  sessionId: string,
  state: SessionState,
  update: Record<string, unknown>,
): StreamEvent | null {
  const modeId = update.currentModeId
  if (typeof modeId !== "string" || modeId === "") return null
  const previousModeId = state.currentModeId
  state.currentModeId = modeId
  state.modeUpdates = (state.modeUpdates ?? 0) + 1
  const byCaller = state.pendingCallerModeId === modeId
  if (byCaller) state.pendingCallerModeId = undefined
  if (previousModeId === undefined || previousModeId === modeId) return null
  return {
    kind: "mode-changed",
    sessionId,
    modeId,
    previousModeId,
    cause: byCaller ? "caller" : "agent",
    ...(update._meta !== undefined ? { _meta: update._meta } : {}),
  }
}

function translateSessionUpdate(
  sessionId: string,
  update: Record<string, unknown>,
): StreamEvent | null {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return {
        kind: "text-delta",
        sessionId,
        text: extractText(update.content),
      }
    case "notice": {
      const text = [update.title, update.description].filter(Boolean).join(": ")
      const severity = update.severity === "warning" || update.severity === "error" ? update.severity : "info"
      return text ? { kind: "notice", sessionId, text, severity } : null
    }
    case "agent_thought_chunk":
      return {
        kind: "thought",
        sessionId,
        text: extractText(update.content),
      }
    case "tool_call": {
      const toolCallId = (update.toolCallId as string) ?? ""
      // `title` is the descriptive label an agent gives a tool call
      // ("Reading src/foo.ts") — prefer it over the coarse `kind`
      // bucket (read/edit/search/execute/…) so rendered lines are
      // informative instead of generic.
      const toolName =
        canonicalMcpToolName(update) ??
        (update.title as string) ??
        (update.kind as string) ??
        "tool"
      return {
        kind: "tool-call",
        sessionId,
        toolCallId,
        toolName,
        arguments: toolCallArguments(update) ?? {},
      }
    }
    case "tool_call_update": {
      const status = update.status as string | undefined
      if (status === "completed" || status === "failed") {
        return {
          kind: "tool-result",
          sessionId,
          toolCallId: (update.toolCallId as string) ?? "",
          result: update.rawOutput ?? update.content ?? null,
          isError: status === "failed",
        }
      }
      // A non-terminal update is where several agents actually DELIVER the
      // call's input. Captured off the wire from the claude-code bridge:
      //
      //   tool_call        title="Read File"  rawInput={}   locations=[]
      //   tool_call_update title="Read /tmp/probe.txt"
      //                    rawInput={"file_path":"/tmp/probe.txt"}
      //                    locations=[{path:"/tmp/probe.txt",line:1}]
      //   tool_call_update status=completed   rawOutput=…
      //
      // The middle frame has no `status`, so returning null here discarded the
      // arguments AND the real title of ~95% of that adapter's tool calls —
      // which is why they rendered as "Read File" with an empty input while
      // adapters that inline their input on the initial call looked fine.
      return toolCallEnrichment(sessionId, update)
    }
    case "plan": {
      const entries = (update.entries as Array<Record<string, unknown>>) ?? []
      const title = typeof update.title === "string" ? update.title : undefined
      return {
        kind: "plan",
        sessionId,
        ...(title ? { title } : {}),
        entries: entries.map((entry) => ({
          content: (entry.content as string) ?? "",
          priority: (entry.priority as "high" | "medium" | "low") ?? "medium",
          status:
            (entry.status as "pending" | "in_progress" | "completed") ??
            "pending",
        })),
      }
    }
    case "usage_update": {
      const cost = update.cost as { amount: number; currency: string } | null | undefined
      // Accept both camelCase and snake_case token fields — agents differ on
      // the convention and this update kind is non-standard ACP.
      const numeric = (...keys: string[]): number | undefined => {
        for (const key of keys) {
          const v = update[key]
          if (typeof v === "number") return v
        }
        return undefined
      }
      const rawTokensIn = numeric("tokensIn", "input_tokens", "inputTokens")
      const tokensOut = numeric("tokensOut", "output_tokens", "outputTokens")
      const cacheReadTokens = numeric("cacheReadTokens", "cachedReadTokens", "cache_read_tokens", "cached_read_input_tokens", "cached_read_tokens", "cacheReadInputTokens")
      const cacheWriteTokens = numeric("cacheWriteTokens", "cachedWriteTokens", "cache_write_tokens", "cache_creation_input_tokens", "cache_creation_input_tokens_count")
      const reasoningTokens = numeric("reasoningTokens", "thoughtTokens", "thinking_tokens", "reasoning_tokens")
      // ACP usage fields report `input_tokens` as the total prompt size, which
      // includes cached prompt tokens and cache-creation tokens. Those are priced
      // separately, and the runtime treats `tokensIn` as uncached input only, so
      // subtract cached reads and cache writes to avoid double counting.
      const tokensIn =
        rawTokensIn !== undefined
          ? Math.max(0, rawTokensIn - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
          : undefined
      // ACP's usage_update has no model field; claude-agent-acp carries the
      // model the usage belongs to in `_meta["_claude/model"]`. That wrapper
      // also documents its cost-less frames' `size` as a best-effort seed
      // (a text heuristic over the model id, 200k unless the id says "1m")
      // that only its cost-bearing `result` frame makes authoritative — so
      // flag those as inferred for the daemon to weigh against the catalog.
      const meta = update._meta as Record<string, unknown> | undefined
      const model = typeof meta?.["_claude/model"] === "string" ? meta["_claude/model"] : undefined
      const sizeInferred = model !== undefined && !cost
      const originMeta = meta?.["_claude/origin"]
      const origin =
        originMeta && typeof originMeta === "object" &&
        typeof (originMeta as { kind?: unknown }).kind === "string"
          ? (originMeta as { kind: string }).kind
          : undefined
      return {
        kind: "usage_update",
        sessionId,
        size: (update.size as number) ?? 0,
        used: (update.used as number) ?? 0,
        ...(cost ? { cost } : {}),
        ...(model ? { model } : {}),
        ...(sizeInferred ? { sizeInferred } : {}),
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        ...(tokensOut !== undefined ? { tokensOut } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(origin ? { origin } : {}),
      }
    }
    case "available_commands_update": {
      const commands = (update.availableCommands as Array<Record<string, unknown>>) ?? []
      return {
        kind: "available-commands",
        sessionId,
        commands: commands.map((cmd) => ({
          name: (cmd.name as string) ?? "",
          ...(typeof cmd.description === "string" ? { description: cmd.description } : {}),
          ...(cmd.input !== undefined
            ? { input: cmd.input as { hint?: string } | null }
            : {}),
          ...(cmd._meta !== undefined
            ? {
                _meta: cmd._meta as {
                  scope?: string
                  path?: string
                  bareName?: string
                  qualifiedName?: string
                },
              }
            : {}),
        })),
      }
    }
    case "async_task_spawned":
    case "async_task_progress":
    case "async_task_state_update":
      return translateAsyncTaskUpdate(sessionId, update)
    case "user_message_chunk":
      return null
    default:
      return null
  }
}

const BACKGROUND_TASK_STATUSES = new Set([
  "running",
  "paused",
  "completed",
  "failed",
  "stopped",
])

/**
 * AIR `asyncTasks` lifecycle → `background-task` StreamEvent. Wire shapes
 * (claude-agent-acp `async-tasks.js`):
 *   async_task_spawned      {asyncTaskId, name, taskType, description, outputFilePath?, toolCallId?}
 *   async_task_progress     {asyncTaskId, description?, summary?, outputFilePath?, ...}
 *   async_task_state_update {asyncTaskId, state, summary?, outputFilePath?, toolCallId?}
 * A `state_update` to running/paused is a mid-life update, not a settle.
 */
function translateAsyncTaskUpdate(
  sessionId: string,
  update: Record<string, unknown>,
): StreamEvent | null {
  const str = (key: string): string | undefined => {
    const value = update[key]
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
  }
  const taskId = str("asyncTaskId")
  if (!taskId) return null
  const state = str("state")
  const status =
    state && BACKGROUND_TASK_STATUSES.has(state)
      ? (state as BackgroundTaskInfo["status"])
      : undefined
  const phase =
    update.sessionUpdate === "async_task_spawned"
      ? "started"
      : status === "completed" || status === "failed" || status === "stopped"
        ? "settled"
        : "updated"
  const description = str("description") ?? str("name")
  const task: BackgroundTaskInfo = {
    taskId,
    ...(str("taskType") ? { taskKind: str("taskType") } : {}),
    ...(description ? { description } : {}),
    ...(str("outputFilePath") ? { outputFile: str("outputFilePath") } : {}),
    ...(phase === "started" ? { status: "running" as const } : status ? { status } : {}),
    ...(str("summary") ? { summary: str("summary") } : {}),
    ...(str("toolCallId") ? { toolCallId: str("toolCallId") } : {}),
  }
  return { kind: "background-task", sessionId, phase, task }
}

/**
 * The ACP SDK maps a server-side thrown error to a JSON-RPC `-32603` whose
 * `message` is JUST "Internal error" — `RequestError.internalError` never
 * embeds the cause in the message; the useful text travels in
 * `error.data.details` (e.g. a managed cloud adapter naming the credential
 * that is missing, or the vendor's API error). Surface that detail in the
 * message AND carry `code`/`data`/`name` through, so a host that reads only
 * `error.message` shows the real cause instead of a bare "Internal error",
 * and a host that inspects `error.code` still sees -32603. Returns the
 * original error untouched when it isn't such an opaque re-wrapping.
 */
export function enrichInternalAcpError<T>(err: T): T | Error {
  if (
    typeof err !== "object" ||
    err === null ||
    !("message" in err) ||
    (err as { message?: unknown }).message !== "Internal error"
  ) {
    return err
  }
  const data = (err as unknown as { data?: unknown }).data
  const details =
    typeof data === "object" && data !== null ? (data as { details?: unknown }).details : undefined
  if (typeof details !== "string" || details.trim().length === 0) return err
  const wrapped = err as unknown as { name?: unknown; code?: unknown; stack?: unknown }
  const enriched = new Error(`Internal error: ${details}`)
  Object.assign(enriched, {
    ...(typeof wrapped.name === "string" ? { name: wrapped.name } : {}),
    ...(typeof wrapped.code === "number" ? { code: wrapped.code } : {}),
    data,
  })
  if (typeof wrapped.stack === "string") enriched.stack = wrapped.stack
  return enriched
}

/**
 * A model-apply rejection worth retrying: the wrapper's `setModel` validation
 * probe hits the provider API, so a resume storm can trip a 429 / rate limit
 * (or its own "Couldn't confirm model" translation of one). Anything else —
 * an unknown id, a gated value — is permanent and must not be retried.
 */
function isTransientModelApplyFailure(reason: string): boolean {
  return (
    /\b429\b|rate[\s_-]?limit|too many requests|couldn'?t confirm model|temporarily unavailable/i.test(
      reason,
    )
  )
}

/** Exponential backoff with +/-25% jitter, capped. */
function jitteredBackoff(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  if (baseDelayMs === 0) return 0
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
  return Math.round(exponential * (0.75 + Math.random() * 0.5))
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Best human-readable reason from a failed `session/set_config_option`.
 *
 * The ACP SDK surfaces a server-side rejection as a JSON-RPC `RequestError`
 * whose generic `message` is just "Internal error" (code -32603) — the useful
 * text lives in `error.data.details` (e.g. claude-agent-acp's
 * "Invalid value for config option model: claude-sonnet-4-6"). Prefer that
 * detail, falling back to the error's own message, then a stringified form.
 * Narrows `unknown` with `in`/`typeof` guards — no casts.
 */
function configOptionErrorDetail(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    if ("data" in err && typeof err.data === "object" && err.data !== null) {
      const data = err.data
      if (
        "details" in data &&
        typeof data.details === "string" &&
        data.details.length > 0
      ) {
        return data.details
      }
    }
    if (
      "message" in err &&
      typeof err.message === "string" &&
      err.message.length > 0
    ) {
      return err.message
    }
  }
  return String(err)
}

/**
 * Flatten a config option's selectable values. ACP allows a select option to
 * carry either a flat `SessionConfigSelectOption[]` or grouped
 * `SessionConfigSelectGroup[]` (each group holding its own options); callers
 * only care about the leaf values either way.
 */
function selectOptionValues(
  options: SessionConfigSelectOptions,
): SessionConfigSelectOption[] {
  return (
    options as Array<SessionConfigSelectOption | SessionConfigSelectGroup>
  ).flatMap(entry => ("options" in entry ? entry.options : [entry]))
}

/**
 * The `configId` to use for the reasoning-effort `session/set_config_option`.
 *
 * Servers disagree on the id: Claude/Codex/OpenCode advertise `effort`,
 * GitHub Copilot CLI advertises `reasoning_effort`. Resolve it from what the
 * session actually advertised: `effort`, then `reasoning_effort`, then any
 * select option with `category:"thought_level"` (the ACP category for it).
 * When nothing matches (server advertises no options) keep the historical
 * `"effort"` so existing harnesses behave exactly as before.
 */
export function resolveEffortConfigId(configOptions: SessionConfigOption[]): string {
  const ids = (configOptions ?? []).map(option => option.id)
  if (ids.includes("effort")) return "effort"
  if (ids.includes("reasoning_effort")) return "reasoning_effort"
  const byCategory = (configOptions ?? []).find(
    option => option.category === "thought_level" && option.type === "select",
  )
  return byCategory?.id ?? "effort"
}

/**
 * The session's advertised modes, normalized to the SDK's `SessionModeState`
 * shape regardless of which ACP channel carried them.
 *
 * Most ACP servers publish their mode registry as the `modes` field of the
 * `session/new` / `session/load` response. OpenCode (1.19+) does not: it leaves
 * `modes` undefined and advertises the SAME registry as a `category:"mode"`
 * entry in `configOptions` (`{id:"mode", options:[build, plan]}`), switched
 * over the wire by `session/set_mode` or
 * `session/set_config_option(configId:"mode")`. Without folding that entry in,
 * `availableModes` is empty for every opencode session, so NO canonical posture
 * (`plan`, `bypass`, …) ever resolves to a native mode — they all degrade to a
 * prompt-injection preamble, and a live `set_posture` reports
 * `requires-restart` instead of switching the harness's real `plan` mode.
 */
function sessionModes(
  native: SessionModeState | null | undefined,
  configOptions: SessionConfigOption[],
): { modes: SessionMode[]; currentModeId: string | undefined } {
  if (native?.availableModes?.length) {
    return { modes: native.availableModes, currentModeId: native.currentModeId }
  }
  const modeOption = configOptions.find(
    option => option.category === "mode" && option.type === "select",
  )
  if (modeOption && modeOption.type === "select") {
    return {
      modes: selectOptionValues(modeOption.options).map(option => ({
        id: option.value,
        name: option.name,
        ...(option.description ? { description: option.description } : {}),
      })),
      currentModeId: modeOption.currentValue,
    }
  }
  return {
    modes: native?.availableModes ?? [],
    currentModeId: native?.currentModeId,
  }
}

function extractText(content: unknown): string {
  if (!content) return ""
  if (typeof content === "string") return content
  if (typeof content === "object" && content !== null) {
    const c = content as { type?: string; text?: string }
    if (c.type === "text" && typeof c.text === "string") return c.text
  }
  return ""
}
