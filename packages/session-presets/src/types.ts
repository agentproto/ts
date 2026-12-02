/**
 * @agentproto/session-presets — shared types.
 *
 * The harness wraps the daemon's session tools (`agent_start`,
 * `agent_prompt`, `agent_output`, `agent_kill`,
 * `session_monitor`) exposed over the `/mcp` endpoint. These types describe the
 * client-side contract; the wire shapes mirror the tool schemas in
 * `@agentproto/runtime` (`session-tools.ts`, `orchestration-tools.ts`).
 */

/** Lifecycle event a turn can settle on. */
export type TurnEvent = "turn-end" | "awaiting-input" | "exited" | "any"

/**
 * Result of `AgentHandle.waitForTurn` / `session_monitor`. On a real match,
 * `event` is one of `"turn-end"|"awaiting-input"|"exited"` and `timedOut` is
 * absent/falsy. On a clean timeout, the daemon returns `{ timedOut: true,
 * sessionIds }` with no `event` field at all — there is no `"timeout"`
 * literal on the wire.
 */
export interface TurnResult {
  sessionId?: string
  event?: TurnEvent
  status?: string
  awaitingInput?: boolean
  timedOut?: boolean
  sessionIds?: string[]
}

/**
 * MCP-server mount forwarded verbatim to `agent_start.mcpServers`
 * (→ `session/new.mcpServers` on the ACP arm).
 */
export interface McpServerMount {
  name: string
  transport: "stdio" | "http" | "sse"
  ref?: string
  [k: string]: unknown
}

/**
 * Scoped-orchestrator request — forwarded to `agent_start.orchestrator`.
 * `true` = the default curated subset; the object form narrows it.
 */
export type OrchestratorOption =
  | boolean
  | {
      tools?: string[]
      maxDepth?: number
      maxChildren?: number
    }

/**
 * Args handed to `agent_start`. 1:1 with the tool schema
 * (`session-tools.ts:241-374`).
 */
export interface StartAgentArgs {
  adapter: string
  cwd?: string
  workspaceSlug?: string
  /** CONTROLLER-side marker (issue #1647): set by the device-sandbox proxy
   *  (`agent_start({ sandbox: "device:<fp>" })`) when forwarding an
   *  EXPLICIT caller-supplied `workspaceSlug` over the `/device-spawn`
   *  bridge. Marks the receive-side `agent_start` so an unresolvable slug
   *  on the TARGET daemon's registry fails loudly
   *  (`device_bridge_workspace_unknown`) instead of silently falling back
   *  to the target's active workspace. Never set on a local spawn. */
  deviceBridge?: boolean
  /** Initial prompt. A plain string is composed with the target daemon's
   *  role/AGENTS.md disposition preamble (spawn + `agent_prompt` combined);
   *  a content block or block array is sent to the adapter verbatim. The
   *  device-sandbox bridge carries the CONTROLLER-composed prompt as a
   *  content block so the target daemon does not recompose it — the
   *  single-dial device spawn (F2) delivers spawn + first turn in ONE
   *  `agent_start` call instead of a second `agent_prompt` dial. */
  prompt?: string | Record<string, unknown> | unknown[]
  label?: string
  model?: string
  /** Canonical provider route for a routed model.  This must travel with a
   * sandbox handoff: a fresh daemon cannot infer that (for example) a Kimi
   * model is meant to bill Moonshot rather than the adapter's native rail. */
  route?: {
    gateway: string
    baseUrl?: string
  }
  effort?: string
  /** Canonical posture (`plan`/`bypass`/`accept-edits`/`read-only`/`default`)
   *  or a raw harness mode id, forwarded to `agent_start.posture`. A sandbox
   *  handoff carries it so the BOX's own daemon applies it — native mode,
   *  isolated spawn config (claude-code/opencode), or the advisory preamble. */
  posture?: string | { harnessModeId: string }
  /** Reattach to a prior adapter conversation instead of starting blank —
   *  the box re-attach path (`session_restart` on a live box) passes the
   *  prior in-box session id; a daemon also accepts a raw adapter
   *  conversation id. Omitted for a fresh spawn. The answer rides the
   *  returned descriptor's `resumeVia`. */
  resumeSessionId?: string
  /** `false` opts this `agent_start` out of the daemon's implicit
   *  dedup-by-`label` (a repeat label + prompt within ~2 min returns the
   *  EARLIER session). The box re-attach path sets it: a restart is a new
   *  session by definition and must never be answered with the killed row
   *  it replaces. */
  dedupe?: boolean
  mcpServers?: McpServerMount[]
  orchestrator?: OrchestratorOption
  notifyUrl?: string
  /** Deterministic billing-auth mode + explicit credential, forwarded to
   *  `agent_start.auth`. Needed when the target daemon has no credential of
   *  its own (e.g. a fresh sandbox box, whose adapters never inherit the
   *  parent shell env for claude-code subscription auth). */
  auth?: {
    mode?: "subscription" | "api-key"
    token?: string
    apiKey?: string
  }
}

/** Session descriptor as returned by `agent_start` (subset). */
export interface SessionDescriptor {
  id: string
  label?: string
  status: string
  adapterSlug?: string
  cwd?: string
  parentSessionId?: string
  depth?: number
  startedAt: string
  /** Which resume path `agent_start` used — `"resumed via ACP"` when the
   *  spawn's `resumeSessionId` rehydrated the prior conversation; absent on
   *  a fresh spawn (or a resume the adapter rejected, which fell back). */
  resumeVia?: string
  /** Canonical postures the session's adapter enforces through its isolated
   *  spawn config (claude-code / opencode) — absent when none, or from an
   *  older daemon that predates the field. */
  spawnEnforcedPostures?: string[]
}

/** Connection options for the shared MCP transport. */
export interface ConnectHarnessOptions {
  /** Daemon MCP endpoint. Default `http://127.0.0.1:18790/mcp`
   *  (or `AGENTPROTO_MCP_URL`). */
  url?: string
  /** Extra HTTP headers for every MCP request. Used to present a sandbox
   *  daemon's auth (e.g. InstaBox's `Authorization: Bearer <token>` or Box's
   *  `Cookie: _port_auth=<token>`) when the box is reached over a PUBLIC edge
   *  that has no provider-side authentication of its own. Absent for a local
   *  or otherwise ungated daemon. */
  headers?: Record<string, string>
}

/**
 * The uniform contract every harness resolves to. A typed wrapper over a
 * single live daemon session.
 */
export interface AgentHandle {
  readonly sessionId: string
  readonly adapter: string
  readonly model?: string
  /** Send a follow-up turn (fire-and-forget at the daemon). */
  send(prompt: string): Promise<void>
  /** Block until this session ends its current turn (`session_monitor`). */
  waitForTurn(opts?: { timeoutMs?: number }): Promise<TurnResult>
  /** Convenience: `send` + `waitForTurn` + return the new output tail. */
  ask(prompt: string, opts?: { timeoutMs?: number }): Promise<string>
  /** Tail the ring buffer (`agent_output`). */
  output(opts?: { lastN?: number }): Promise<string>
  /** SIGTERM the session (`agent_kill`). */
  kill(): Promise<void>
}

/** Coding context injected by the coder harness into its spawn prompt. */
export interface CoderContext {
  /** Short stack description, e.g. "TypeScript monorepo, pnpm, tsup" */
  stack?: string
  /** Coding conventions, e.g. "ESM-only, no default exports except React" */
  conventions?: string
  /** Gate commands that must stay green before declaring done. */
  gateCmds?: string[]
  /** Extra context injected verbatim. */
  extra?: string
}

/** Alias for the spec-facing name. */
export type StartArgs = StartAgentArgs

/**
 * `session_usage` answer: model, cumulative USD cost, token counts, context
 * window. `source` says where `costUsd` came from — `adapter` (the adapter's
 * own reader or a usage_update cost block), `computed` (tokens × in-repo
 * catalog price), `no-pricing` (tokens but no price for the model — cost
 * deliberately omitted), `none` (nothing measured). Absent fields are
 * omitted, never zeroed.
 */
export interface SessionUsageSnapshot {
  sessionId?: string
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  contextSize?: number
  contextUsed?: number
  source?: "adapter" | "computed" | "no-pricing" | "none"
}
