/**
 * AIP-45 protocol arm: `protocol: "acp"`.
 *
 * Wraps a subprocess's stdio in an `@agentproto/acp` client and
 * exposes the `AgentCliClient` shape the runner consumes. Each
 * `send()` call delegates to a single AcpClientSession.prompt() and
 * forwards the resulting StreamEvent stream.
 */

import { withNativeSettings } from "./native-settings.js"
import type { ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"
import {
  createAcpClient,
  type AcpClient,
  type AcpClientSession,
  type AcpPermissionResolution,
} from "@agentproto/acp/client"
import type {
  AgentCliClient,
  AgentCliConnectOptions,
  StreamEvent,
} from "../types.js"
import { loadWhenWriterReleased } from "./thread-active-writer.js"
import { opencodeToolNames } from "./opencode-tool-names.js"
import { autoRefusalCause, autoRefusalMessage, logAutoRefusal, permissionReason } from "./auto-refusal.js"
import { createToolCallAnnouncements, resolvePermissionToolName } from "./permission-tool-name.js"

export { resolvePermissionToolName } from "./permission-tool-name.js"

/**
 * Outcome the host returns to the agent on a permission request.
 *
 * Mirrors the upstream ACP `RequestPermissionResponse` shape EXACTLY —
 * note the doubly-nested `outcome` field: the outer is the response
 * envelope, the inner is the discriminator (string literal, not a
 * `{ type: ... }` object). Get this wrong and the agent silently
 * interprets the response as a refusal ("User refused permission to
 * run tool"), so we type it strictly here.
 *
 *   { outcome: { outcome: "selected", optionId: "..." } }
 *   { outcome: { outcome: "cancelled" } }
 */
export type AcpPermissionOutcome =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } }

export interface AcpPermissionRequestParams {
  sessionId?: string
  // `title`/`kind` allow `null` (not just `undefined`) so the upstream ACP
  // `RequestPermissionRequest` — whose `toolCall` is a `ToolCallUpdate` with
  // `title: string | null` / `kind: ToolKind | null` — is structurally
  // assignable to this shape. That lets the arm's handler take the SDK type
  // directly, with no `as` cast at the `createAcpClient` call site.
  toolCall?: {
    toolCallId?: string
    title?: string | null
    kind?: string | null
    rawInput?: unknown
    _meta?: unknown
    /** The tool's own name, for the harnesses that put it here (OpenCode). */
    name?: unknown
  }
  options?: Array<{ optionId: string; name?: string; kind?: string }>
}

export type AcpPermissionHandler = ((
  params: AcpPermissionRequestParams
) => Promise<AcpPermissionOutcome> | AcpPermissionOutcome) & {
  /** Optional: receives every `session/update` notification of the connection
   *  (see `createPlanModePermissionHandler`). */
  observeUpdate?: (params: unknown) => void
}

/**
 * Default handler: pick the first option whose `kind` starts with
 * `allow_` (Claude Code offers `allow_once` and `allow_always`).
 * Falls back to the first option if none match — keeps the agent
 * unblocked rather than throwing on an unfamiliar option set.
 *
 * Mirrors the trust model of in-process Mastra agents: the user
 * approved the operator binding once; subsequent tool calls don't
 * re-prompt by default. Hosts that want explicit per-call gating
 * pass their own `onPermissionRequest`.
 *
 * NOT safe to use as-is for a `mode: "plan"` session — see
 * `planModePermissionHandler` below. A claude-code session in `auto` mode
 * reaches it only for the requests `claudeCodeAutoRefuses` lets through.
 */
export const autoAllowPermissionHandler: AcpPermissionHandler = ({
  options,
}) => {
  if (!options || options.length === 0) {
    // No options offered — return cancelled so the agent gets a
    // deterministic answer instead of hanging on a dropped request.
    return { outcome: { outcome: "cancelled" } }
  }
  const allow =
    options.find(o => typeof o.kind === "string" && o.kind.startsWith("allow_")) ??
    options[0]
  return { outcome: { outcome: "selected", optionId: allow!.optionId } }
}

/**
 * `toolCall.kind` Claude Code's ACP wrapper attaches to the "ready to
 * code?" permission request it raises when the agent wants to leave
 * plan mode (its internal `ExitPlanMode` tool, mapped by
 * `@agentclientprotocol/claude-agent-acp`'s `toolInfoFromToolUse`).
 * This is the ONLY reliable discriminator for that request — its
 * `options[].kind` values (`allow_always` / `allow_once` / `reject_once`)
 * are the same vocabulary an ordinary tool-permission request uses, so
 * `option.kind` alone can't tell the two apart.
 */
const PLAN_MODE_EXIT_TOOL_CALL_KIND = "switch_mode"

/** ACP `ToolKind`s with no side effect: the only requests a plan-mode session
 *  may have approved. */
const PLAN_MODE_READ_ONLY_KINDS: ReadonlySet<string> = new Set(["read", "search", "fetch", "think"])

/**
 * Permission handler for a session in plan mode: spawned with the legacy
 * `mode: "plan"` or with a canonical `posture` of `plan` / `read-only` on
 * claude-code.
 *
 * Plan means no side effects, and Claude Code does not enforce that on its
 * own: it still raises a permission request for a Write, Edit or Bash call,
 * and only the plan-mode prompt tells the model not to. So this handler:
 *   - approves a request of a read-only kind (read, search, fetch, think)
 *     exactly like `autoAllowPermissionHandler`;
 *   - rejects every other request (edit, delete, move, execute, other) and
 *     the plan-exit request (`switch_mode`, "ready to code?"), by selecting
 *     the offered `reject_once` (else `reject_always`) option so the wrapper
 *     denies the call with a structured outcome and the agent stays in plan;
 *   - returns `cancelled` when no reject option is offered or no options at
 *     all, since guessing an allow would defeat the mode.
 *
 * Auto-approving the plan-exit request is how a `plan` session used to write
 * a file (see #143, which made the plan mode take effect, and #3084, which
 * found the write and exit gaps). This is a deliberate one-way gate: a
 * session driven by this handler can never leave plan or mutate anything. A
 * caller that wants a human or a policy engine to approve those requests must
 * supply its own `onPermissionRequest`; this handler is only the default.
 */
export const planModePermissionHandler: AcpPermissionHandler = params => {
  const { options, toolCall } = params
  if (!options || options.length === 0) {
    return { outcome: { outcome: "cancelled" } }
  }
  const kind = toolCall?.kind
  // Plan means no side effects. Claude Code still asks for permission on a
  // Write/Edit/Bash in plan mode (the plan-mode prompt tells the model not to,
  // it does not deny the tool), so auto-approving those requests is what let a
  // `plan` session write a file (#3084). Only requests for read-only kinds are
  // approved; the plan-exit request (`switch_mode`) and every mutating or
  // unknown kind is rejected so the agent stays in plan.
  if (typeof kind === "string" && PLAN_MODE_READ_ONLY_KINDS.has(kind)) {
    return autoAllowPermissionHandler(params)
  }
  const reject = options.find(o => o.kind === "reject_once") ?? options.find(o => o.kind === "reject_always")
  return reject
    ? { outcome: { outcome: "selected", optionId: reject.optionId } }
    : { outcome: { outcome: "cancelled" } }
}

/**
 * Plan-mode handler that also approves the MCP tools an operator granted by
 * name. `allow` is the session's Claude Code allow rules
 * (`defaults.permissionGrants`); only exact `mcp__<server>__<tool>` rules and
 * `mcp__<server>` server-wide rules count. Everything else behaves exactly
 * like {@link planModePermissionHandler}: a request is never approved because
 * of a Bash/Write/Edit rule, so plan still means no file or command side
 * effect. Without this, an MCP tool (ACP kind `other`) was always rejected in
 * plan, even one the operator had explicitly granted.
 */
export function createPlanModePermissionHandler(allow: readonly string[] | undefined): AcpPermissionHandler {
  const mcpRules = (allow ?? []).filter(r => r.startsWith("mcp__") && !r.includes("("))
  if (mcpRules.length === 0) return planModePermissionHandler
  const announcements = createToolCallAnnouncements()
  const handler: AcpPermissionHandler = params => {
    const name = resolvePermissionToolName(params, announcements)
    if (
      name?.startsWith("mcp__") &&
      params.options?.length &&
      mcpRules.some(r => r === name || name.startsWith(`${r}__`))
    ) {
      return autoAllowPermissionHandler(params)
    }
    return planModePermissionHandler(params)
  }
  // The arm feeds every `session/update` here: the name of a tool call is
  // known from its announcement even when the request omits it.
  return Object.assign(handler, { observeUpdate: announcements.observeUpdate })
}

/** Claude Code's modes whose permission requests are all answered by the handler. */
const CLAUDE_CODE_ANSWERED_MODES: ReadonlySet<string> = new Set(["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"])

/** Whether a line of `tools` (`*`, a name, a `prefix*`) reaches this tool. */
function reachesTool(tools: readonly string[], tool: string): boolean {
  return tools.some(t => t === tool || (t.endsWith("*") && tool.startsWith(t.slice(0, -1))))
}

/**
 * Claude Code in `auto` mode asks when its classifier hands a call over (three
 * blocked in a row, or it cannot check), or for an `ask` rule: a yes from the
 * daemon would undo the first and answer for the user in the second, so both are
 * refused at once, with a text saying so (see `auto-refusal.ts`). An unknown or absent mode counts as `auto`, which is what
 * Claude Code starts in when no mode is configured.
 *
 * One exception: `widened` holds the daemon's own `ask` lines on a whole tool,
 * written where a rule could not be spelled more narrowly. A request such a line
 * raises for a call no rule speaks about keeps its answer, only when it carries no
 * reason: one with a reason, whatever it says, is refused. A request does not say
 * which `ask` rule matched, so the user's own `ask` on such a tool cannot be told
 * apart.
 */
function claudeCodeAutoRefuses(
  params: unknown,
  currentModeId: string | undefined,
  widened: readonly string[],
  tool: () => string | undefined,
): boolean {
  if (currentModeId !== undefined && CLAUDE_CODE_ANSWERED_MODES.has(currentModeId)) return false
  if (permissionReason(params) !== undefined) return true
  const name = tool()
  return name === undefined || !reachesTool(widened, name)
}

/** Picks the safe default permission handler for a requested AIP-45
 *  mode when the caller didn't supply their own `onPermissionRequest`.
 *  Only `"plan"` gets special handling today — other modes (accept-edits,
 *  bypass-permissions) are already at-or-above the auto-allow handler's
 *  trust level, so there's no escalation for it to guard against. */
function defaultPermissionHandlerForMode(
  requestedMode: string | undefined,
): AcpPermissionHandler {
  return requestedMode === "plan"
    ? planModePermissionHandler
    : autoAllowPermissionHandler
}

/**
 * Asks the handler once for a request a rule speaks about. Its refusal (or cancellation, or a throw, which is not an approval)
 * is returned to be used as the answer; an approval returns undefined: the request is held and the rules judge it.
 */
async function consultedOnce(handler: AcpPermissionHandler, params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome | undefined> {
  const refused: AcpPermissionOutcome = { outcome: { outcome: "cancelled" } }
  try {
    const answer = await handler(params)
    if (answer.outcome.outcome !== "selected") return answer
    const chosen = answer.outcome.optionId
    const allows = (params.options ?? []).some(o => o.optionId === chosen && typeof o.kind === "string" && o.kind.startsWith("allow"))
    return allows ? undefined : answer
  } catch {
    return refused
  }
}

/** What a rules look is told about a permission request: the tool's own name (never a title) when it could be resolved. */
export interface RulesLookRequest {
  toolName: string | undefined
  /** The name the request itself declares (OpenCode), apart from the proved one: declared, not proved. A look may read rules with it, never grant anything for it. */
  declaredToolName?: string | undefined
  toolCallId: string | undefined
  rawInput: unknown
  options: ReadonlyArray<{ optionId: string; kind?: string }>
}
/** Says only whether a rule speaks about the request: never a verdict. */
export type RulesLook = (request: RulesLookRequest) => Promise<boolean>

export interface AcpProtocolOptions {
  child: ChildProcess
  cwd: string
  clientInfo?: { name: string; title?: string; version?: string }
  /** Called when the agent asks for permission to run a tool (Write,
   *  Bash, ...). Most requests of a claude-code session in `auto` (or an unknown)
   *  mode are refused before this handler. Defaults to `autoAllowPermissionHandler`, or
   *  `planModePermissionHandler` when `requestedMode === "plan"`. Pass a
   *  custom handler to plumb requests through a UI / governance
   *  policy. Throwing or returning a rejected promise bubbles to the
   *  agent as an internal error, except when `rulesLook` is set and a rule
   *  speaks about the request: the handler is then consulted once and a throw
   *  there is a cancellation of the request, not an error for the agent. */
  onPermissionRequest?: AcpPermissionHandler
  /**
   * AIP-45 mode requested at spawn (`opts.config.mode` in
   * `define-agent-cli.ts`'s `start()`), if any. Used to pick the default
   * permission handler when `onPermissionRequest` is omitted — see
   * `defaultPermissionHandlerForMode`.
   */
  requestedMode?: string
  /**
   * When true, permission requests are surfaced as `agent-prompt` StreamEvents
   * and HELD in the daemon's permission inbox rather than auto-answered —
   * forwarded verbatim to `createAcpClient({ permissionHold })`. The
   * `onPermissionRequest` / `requestedMode` handler is bypassed while this is
   * set. Default false (unchanged: requests are auto-answered in-arm).
   */
  permissionHold?: boolean
  /**
   * Hold by rules: without `permissionHold`, each permission request first goes to this look; `true` holds it
   * (a rule speaks about it), `false` leaves it to the handler above. Forwarded to `createAcpClient({ rulesLook })`.
   * Contract of the handler (`onPermissionRequest`, or the one of the requested mode): it is called AT MOST ONCE per
   * request. When no rule speaks, the request goes to it, once, as without this option. When a rule speaks (or the look
   * fails), it is consulted once: a refusal is its answer and is used as it is, so a rule never makes a session more
   * permissive than it is (plan mode still refuses a write, a command and the plan exit); an approval leaves the place
   * to the hold, and the rules judge. A handler therefore needs no extra care about being called twice.
   */
  rulesLook?: RulesLook
  /**
   * Release, under `permissionHold`: a request this look says `true` for is not held but goes to the handler above, once, as
   * without the hold. For a question that only a native line of the daemon raised and that no rule speaks about. A look that
   * throws, or says `false`, leaves the request held. Never a verdict. Forwarded to `createAcpClient({ permissionRelease })`.
   */
  holdRelease?: RulesLook
  /**
   * Opt into mid-turn steering via a concurrent `session/prompt` for a
   * harness that does not advertise the ACP `_session/steering` extension
   * but folds a mid-turn user message into its running turn (opencode).
   * Forwarded to `createAcpClient({ concurrentPromptSteering })`; wired from
   * the manifest `capabilities.steeringViaConcurrentPrompt`. Default false.
   */
  concurrentPromptSteering?: boolean
  /** The daemon's id of this session, named in the log line of a request refused without asking. */
  daemonSessionId?: string
}

export function createAcpProtocolArm(
  options: AcpProtocolOptions,
): AgentCliClient {
  const { child, cwd } = options

  if (!child.stdin || !child.stdout) {
    throw new Error(
      "AcpProtocolArm: subprocess must be spawned with piped stdin + stdout",
    )
  }

  const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>

  let client: AcpClient | null = null
  let session: AcpClientSession | null = null
  const pendingByTurn = new Map<string, AsyncIterable<StreamEvent>>()
  // Disconnect subscribers registered BEFORE `connect()` created the client.
  // Drained (and then unused) in `connect`; a later subscriber attaches
  // straight to the live client instead.
  const earlyDisconnectListeners: Array<(err: Error) => void> = []

  return {
    get sessionId(): string | undefined {
      return session?.sessionId
    },
    get availableConfigOptions() {
      return session?.availableConfigOptions ?? []
    },
    get modelApplyRejection() {
      return session?.modelApplyRejection
    },
    get availableModes() {
      return session?.availableModes ?? []
    },
    get currentModeId(): string | undefined {
      return session?.currentModeId
    },
    isConnected(): boolean {
      // Pre-connect (`client === null`) reports true: nothing has died yet,
      // and a host that reads `false` here would tear down a session that was
      // merely still starting. Post-connect this defers to the SDK
      // connection's own abort signal — a live read, never a cached flag.
      return client?.isConnected() ?? true
    },
    onDisconnect(listener) {
      if (client) client.onDisconnect(listener)
      else earlyDisconnectListeners.push(listener)
    },
    async connect(opts: AgentCliConnectOptions) {
      const permissionHandler =
        options.onPermissionRequest ??
        defaultPermissionHandlerForMode(options.requestedMode)
      // The tool's own name for each permission request, from the `tool_call` announcements of this connection.
      // OpenCode names its tools in `name`, not in `_meta`: only it reads that way; every other harness is read as before.
      const announced = createToolCallAnnouncements(
        undefined,
        options.clientInfo?.name === "opencode" ? opencodeToolNames({ namesComplete: false }) : undefined,
      )
      // The refusals the handler gave while the look was consulted, by request: handed back, not asked again.
      const refusals = new WeakMap<object, AcpPermissionOutcome>()
      const isClaudeCode = options.clientInfo?.name === "claude-code"
      // The `ask` lines sent to the session that name a whole tool (no command pattern); set once they are applied.
      let widenedLines: string[] = []
      client = await createAcpClient({
        output,
        input,
        clientInfo: options.clientInfo,
        capabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
        onActivity: opts.onActivity,
        turnIdleTimeoutMs: opts.turnIdleTimeoutMs,
        // Permission-hold mode: surface + park requests for the daemon inbox
        // instead of auto-answering them in-arm (see AcpProtocolOptions).
        ...(options.permissionHold ? { permissionHold: true } : {}),
        // Applies to the requests nothing holds; `rulesLook` above it keeps the ones a rule speaks about.
        ...(isClaudeCode
          ? {
              refusePermission: (params: unknown, mode: string | undefined) => {
                const tool = () => resolvePermissionToolName(params as AcpPermissionRequestParams, announced)
                if (!claudeCodeAutoRefuses(params, mode, widenedLines, tool)) return undefined
                const cause = autoRefusalCause(params)
                logAutoRefusal({
                  cause,
                  tool: tool(),
                  daemonSessionId: options.daemonSessionId,
                  acpSessionId: (params as { sessionId?: unknown }).sessionId,
                  mode,
                })
                return autoRefusalMessage(cause)
              },
            }
          : {}),
        ...(options.permissionHold && options.holdRelease
          ? {
              permissionRelease: async (params: unknown) => {
                const p = params as AcpPermissionRequestParams
                return options.holdRelease!({
                  toolName: resolvePermissionToolName(p, announced),
                  ...(announced.dialect ? { declaredToolName: announced.dialect.fromRequest(p.toolCall) } : {}),
                  toolCallId: p.toolCall?.toolCallId,
                  rawInput: p.toolCall?.rawInput,
                  options: (p.options ?? []).filter((o): o is { optionId: string; kind?: string } => typeof o?.optionId === "string"),
                })
              },
            }
          : {}),
        ...(options.rulesLook
          ? {
              rulesLook: async (params: unknown) => {
                const p = params as AcpPermissionRequestParams
                // The rules are read first. When none speaks, nothing is consulted here: the request goes to the handler it always
                // went to, which is then called once. When one speaks (or the look fails), the handler is consulted ONCE, and a
                // refusal is its answer and is used as it is (plan mode refuses a write, a command and the plan exit): a rule never
                // makes a session more permissive than it is. An approval leaves the place to the hold: the rules judge.
                let speaks: boolean
                try {
                  speaks = await options.rulesLook!({
                    toolName: resolvePermissionToolName(p, announced),
                    ...(announced.dialect ? { declaredToolName: announced.dialect.fromRequest(p.toolCall) } : {}),
                    toolCallId: p.toolCall?.toolCallId,
                    rawInput: p.toolCall?.rawInput,
                    options: (p.options ?? []).filter((o): o is { optionId: string; kind?: string } => typeof o?.optionId === "string"),
                  })
                } catch {
                  speaks = true
                }
                if (!speaks) return false
                const answer = await consultedOnce(permissionHandler, p)
                if (answer === undefined) return true
                refusals.set(p, answer)
                return false
              },
            }
          : {}),
        // The hold carries the resolved name next to the title (`agent-prompt.resolvedToolName`).
        ...(options.permissionHold || options.rulesLook ? { permissionToolName: (params: unknown) => resolvePermissionToolName(params as AcpPermissionRequestParams, announced) } : {}),
        // A harness that declares the tool's name in the request (OpenCode) hands it over apart from the proved one.
        ...(announced.dialect && (options.permissionHold || options.rulesLook) ? { permissionDeclaredName: (params: unknown) => announced.dialect!.fromRequest((params as AcpPermissionRequestParams).toolCall) } : {}),
        // Opt-in mid-turn steering via a concurrent prompt (see
        // AcpProtocolOptions); off unless the manifest declares it.
        ...(options.concurrentPromptSteering ? { concurrentPromptSteering: true } : {}),
        // Wire the permission handler so the agent's `session/request_permission`
        // callbacks get a real answer instead of bubbling up as
        // "AcpClient.requestPermission: no handler configured" → which
        // surfaces in the chat as an opaque "Internal error" when the
        // agent tries to Write / Bash anything gated.
        // `params` is contextually typed as the SDK's `RequestPermissionRequest`
        // (via `AcpClientOptions.handlers`), which is assignable to
        // `AcpPermissionRequestParams` — so no cast is needed on either side.
        handlers: {
          // A refusal the look already got from the handler is the answer: the handler is not asked a second time.
          requestPermission: async (params: AcpPermissionRequestParams) => {
            const given = refusals.get(params)
            if (given !== undefined) { refusals.delete(params); return given }
            return permissionHandler(params)
          },
          ...(permissionHandler.observeUpdate || options.permissionHold || options.rulesLook || isClaudeCode
            ? { sessionUpdate: async (params: unknown) => { announced.observeUpdate(params); permissionHandler.observeUpdate?.(params) } }
            : {}),
        },
      })
      // Attach any disconnect subscriber that arrived before the client
      // existed, BEFORE the first RPC below: `loadSession`/`newSession` are
      // exactly where a wrapper that dies on startup takes the connection
      // down with it, and a subscriber attached afterwards would still be
      // told (the client reports an already-aborted signal synchronously) —
      // attaching here just means it's told at the right moment.
      for (const listener of earlyDisconnectListeners.splice(0)) {
        client.onDisconnect(listener)
      }
      // When the host hands us a `resumeSessionId`, reattach to the
      // agent's existing session via `loadSession` so the conversation
      // (model context, tool history, working files) carries over a
      // cold start. We trust the host to only send ids it persisted
      // from a prior turn; if the agent's `loadSession: true` capability
      // wasn't advertised the SDK call surfaces the per-protocol error.
      //
      // No silent fallback to `newSession` on resume failure — that
      // would create a new session quietly and lose continuity, which
      // is the bug we're trying to prevent. Let the error propagate.
      // `_meta` of `session/new` and `session/load`: the system prompt and, only when the daemon computed lines for this
      // session, `claudeCode.options.settings`. No line: the same `_meta` as before, byte for byte.
      const { meta: linesMeta, applied: linesApplied } = withNativeSettings(
        opts.appendSystemPrompt ? { systemPrompt: { append: opts.appendSystemPrompt } } : undefined,
        opts.nativeSettings,
      )
      const sessionMeta = opts.sessionMeta ? opts.sessionMeta(linesMeta) : linesMeta
      if (linesApplied) widenedLines = (opts.nativeSettings?.permissions.ask ?? []).filter(line => !line.includes("("))
      if (!linesApplied) console.warn("[acp] the native permission lines were not applied: the session already carries its own `settings` in another shape")
      if (opts.resumeSessionId) {
        const connected = client
        const loadParams: Parameters<AcpClient["loadSession"]>[0] = {
          sessionId: opts.resumeSessionId,
          cwd,
          mcpServers: opts.mcpServers,
          // Re-assert the requested model/effort/mode on the RESUMED session:
          // a cold-resume spawns a fresh subprocess whose in-memory config
          // starts from the harness default, and opencode persists+restores its
          // own session model. Omitting these let a restarted opencode session
          // drift to its default `opencode/big-pickle` (a rate-limited free id)
          // while agentproto still reported the requested model/route.
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(opts.mode ? { mode: opts.mode } : {}),
          // claude-agent-acp re-reads `_meta.systemPrompt` on loadSession too
          // (native-resume cold-spawns every turn) — sent on BOTH calls or
          // the text is lost after turn 1.
          ...(sessionMeta ? { meta: sessionMeta } : {}),
        }
        // A thread whose previous process was just stopped can be refused for
        // a few seconds; wait for it instead of failing the resume.
        session = await loadWhenWriterReleased(() => connected.loadSession(loadParams), {
          sessionId: opts.resumeSessionId,
          signal: opts.abortSignal,
          isConnected: () => connected.isConnected(),
        })
      } else {
        session = await client.newSession({
          cwd,
          mcpServers: opts.mcpServers,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(opts.mode ? { mode: opts.mode } : {}),
          ...(sessionMeta ? { meta: sessionMeta } : {}),
        })
      }
    },
    async send(turnId, message) {
      if (!session) throw new Error("AcpProtocolArm.send: not connected")
      // ACP's `prompt` field is `ContentBlock[]` — multiple blocks
      // together form the user's turn (text + image + resource_link
      // + ...). Callers MAY pass either:
      //   - a single block (`{type:"text",text:"..."}`) — wrapped
      //     into a one-element array for the wire
      //   - an array of blocks — forwarded verbatim, supporting
      //     multimodal turns without callers re-shaping per-arm
      const messages = Array.isArray(message) ? message : [message]
      const stream = session.prompt({ messages })
      pendingByTurn.set(turnId, stream)
    },
    async *events(): AsyncIterable<StreamEvent> {
      const last = Array.from(pendingByTurn.values()).at(-1)
      if (!last) return
      for await (const evt of last) yield evt
    },
    async cancel(_turnId) {
      if (!session) return
      await session.cancel()
    },
    async setConfigOption(configId, value) {
      // No connected session yet — nothing to apply against. Distinct from
      // `not-supported` (a protocol-level absence): this arm DOES support
      // it, there's just no live connection right now.
      if (!session) return { applied: false, reason: "not-connected" }
      return session.setConfigOption(configId, value)
    },
    async setSessionMode(modeId) {
      // Same not-connected/not-supported split as setConfigOption above.
      if (!session) return { applied: false, reason: "not-connected" }
      return session.setSessionMode(modeId)
    },
    onOutOfTurnEvent(listener) {
      // Subscribed after `connect()` resolved (the runtime binds it to the
      // session it just started) — before that there is nothing to hear.
      if (!session) return () => {}
      return session.onOutOfTurnEvent(listener)
    },
    get steeringSupported() {
      return session?.steeringSupported ?? false
    },
    async steer(content) {
      // Nothing to steer before connect — same not-connected shape as the
      // other session controls, reported as "promptRequired" (no turn).
      if (!session) return "promptRequired"
      return session.steer(content)
    },
    respondPermission(
      requestId: string,
      resolution: AcpPermissionResolution,
    ): boolean {
      // Resolve a permission request parked by permission-hold mode. Routed
      // through the client (its pending map is keyed globally by request id).
      return client?.respondPermission(requestId, resolution) ?? false
    },
    async close() {
      if (session) await session.close()
      if (client) await client.close()
    },
  }
}
