/**
 * The agent stream-event shape the sessions registry consumes, plus the pure
 * helpers that read it: turn-output detection, sandbox relay-line parsing,
 * agent-prompt option narrowing, permission-option selection, blocked-on
 * classification and abort detection. None of them touch registry state.
 * Extracted from `sessions.ts`, which re-exports the public names.
 */

import type { AgentPromptQuestion } from "@agentproto/acp"
import type { SessionBackgroundTask } from "../automation/background-task-wake.js"

export interface AgentStreamEvent {
  kind: string
  text?: string
  /** "notice": how loud the harness meant it — see @agentproto/acp's `StreamEvent`. */
  severity?: "info" | "warning" | "error"
  /** Correlates a "tool-call" with its later "tool-result" (and an
   *  "agent-prompt" with the permission it's asking about) — see
   *  @agentproto/acp's `StreamEvent`. */
  toolCallId?: string
  toolName?: string
  /** "agent-prompt": the tool's own name, resolved by the harness (`toolName` is then the title shown to a person) — see @agentproto/acp's `StreamEvent`. */
  resolvedToolName?: string
  /** "agent-prompt": the name the request itself declares (OpenCode), NOT proved: a rule may read it, nothing is granted for it — see @agentproto/acp's `StreamEvent`. */
  declaredToolName?: string
  /** Tool-call input, e.g. an ACP `tool_call`'s `arguments` — see @agentproto/acp's `StreamEvent`. */
  arguments?: unknown
  /** True when a "tool-call" event ENRICHES one already announced under the
   *  same `toolCallId` (the agent knew the input only after announcing the
   *  call) rather than announcing a new one — see @agentproto/acp's
   *  `StreamEvent`. Consumers merge by toolCallId; it is not a second call. */
  isUpdate?: boolean
  /** Tool-call output, e.g. an ACP `tool_call_update`'s `result` — see @agentproto/acp's `StreamEvent`. */
  result?: unknown
  isError?: boolean
  reason?: string
  error?: { message: string; code?: number; data?: unknown }
  /** Structured options offered by an "agent-prompt" event (e.g. an ACP
   *  `requestPermission` callback surfaced as a clarifying question rather
   *  than auto-answered). Typed `unknown` — like `@agentproto/acp`'s own
   *  `StreamEvent["options"]` — so this structural type stays assignable
   *  from any driver's runtime session without a hard dependency on its
   *  exact option shape (`{optionId,name,kind}` for ACP, or whatever a
   *  future driver reports); `normalizeAgentPromptOptions` narrows it
   *  defensively at the one place it's consumed. */
  options?: unknown
  /** "agent-prompt" tool-call input, e.g. an ACP `requestPermission`'s
   *  `toolCall.rawInput` (a Bash tool's command string) — see
   *  @agentproto/acp's `StreamEvent`'s `agent-prompt` kind. Harness-shaped
   *  and untyped; don't assume a stable schema across adapters. */
  rawInput?: unknown
  /** "agent-prompt" `_meta` bag, e.g. an ACP `requestPermission`'s
   *  `toolCall._meta` (mastra-agent's `mastra-agent/suspendPayload` carries a
   *  submit_plan's plan text there) — see @agentproto/acp's `StreamEvent`'s
   *  `agent-prompt` kind. Harness-shaped and untyped. */
  _meta?: unknown
  /** "agent-prompt" AIP-45 request kind (absent reads as "tool-permission")
   *  and its typed payload, see @agentproto/acp's `StreamEvent`. Carried
   *  through to the pending-permission inbox unchanged; `unknown` payloads
   *  for the same reason as `options`. */
  request?: string
  question?: unknown
  planApproval?: unknown
  /** "mode-changed" fields (AIP-45), see @agentproto/acp's `StreamEvent`. */
  modeId?: string
  previousModeId?: string
  cause?: string
  /** "plan" event title — see @agentproto/acp's `StreamEvent`'s `plan` kind. */
  title?: string
  /** "plan" event entries — see @agentproto/acp's `StreamEvent`'s `plan` kind. */
  entries?: Array<{ content: string; priority: string; status: string }>
  /** "usage_update" context-window size (tokens). */
  size?: number
  /** "usage_update" tokens currently in context. */
  used?: number
  /** "usage_update" cumulative session cost, when the adapter reports one. */
  cost?: { amount: number; currency: string }
  /** "usage_update" cumulative input/output token counts, when the adapter
   *  reports them (lets the daemon price a session whose adapter gives tokens
   *  but no `cost`). */
  tokensIn?: number
  tokensOut?: number
  /** "usage_update" cumulative prompt-cache read/write tokens, when the
   *  adapter reports them (Antigravity's ACP prompt usage). Kept out of
   *  `tokensIn`; priced at the catalog's cache multipliers. */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** "usage_update" cumulative reasoning/thinking tokens, when the adapter
   *  reports them (Antigravity: `thoughtTokens`). */
  reasoningTokens?: number
  /** "usage_update" model the usage belongs to, when the adapter reports it
   *  (claude-agent-acp's `_meta["_claude/model"]`) — see `context-window.ts`. */
  model?: string
  /** "usage_update" `size` is the adapter's own guess, corrected later by a
   *  cost-bearing frame (claude-agent-acp) — see `context-window.ts`. */
  sizeInferred?: boolean
  /** "usage_update" size as the adapter reported it, recorded only when the
   *  daemon corrected `size` (an inferred window superseded by the catalog or
   *  an earlier authoritative frame) — see `context-window.ts`. */
  reportedSize?: number
  /** "permission-resolved" outcome for the "agent-prompt" it answers (same
   *  `toolCallId`) — mirrors `session:permission-resolved`'s `decision` so
   *  the durable transcript can tell an answered ask from a still-pending
   *  one. Not an ACP `StreamEvent` kind (synthesized by the registry, same
   *  as "notice"/"turn-end" synthetics) — see registerPendingPermission's
   *  docblock for the "agent-prompt" ask this resolves. */
  decision?: "approve" | "deny" | "cancelled"
  /** "permission-resolved" chosen option id, when the driver's offered
   *  options included one (e.g. ACP's `allow_always`). */
  optionId?: string
  /** "available-commands" full command list — see @agentproto/acp's
   *  `StreamEvent`'s `available-commands` kind. REPLACES any previously
   *  reported list wholesale; it is not a delta. */
  commands?: Array<{
    name: string
    description?: string
    input?: { hint?: string } | null
    _meta?: { scope?: string; path?: string; bareName?: string; qualifiedName?: string }
  }>
  /** "background-task" lifecycle edge — see @agentproto/acp's `StreamEvent`'s
   *  `background-task` kind. */
  phase?: "started" | "updated" | "settled"
  /** "background-task" task snapshot — see @agentproto/acp's
   *  `BackgroundTaskInfo`. Only `taskId` is guaranteed. */
  task?: {
    taskId: string
    taskKind?: string
    description?: string
    outputFile?: string
    status?: SessionBackgroundTask["status"]
    summary?: string
    toolCallId?: string
  }
  /** "usage_update" origin of the cycle it closes (claude-agent-acp's
   *  `_meta["_claude/origin"].kind`, e.g. `"task-notification"` for an
   *  autonomous wake) — see @agentproto/acp's `StreamEvent`. */
  origin?: string
}

/**
 * Defensively narrow a tool-call's `arguments` (typed `unknown` — see
 * `AgentStreamEvent.arguments`) to answer ONE question: did this call start
 * a background task? True only when arguments is a plain object carrying
 * `run_in_background: true` — how Claude Code's Bash announces a
 * `run_in_background` invocation. Matched generically on the property, not
 * the tool name, so any adapter/tool that adopts the same convention is
 * counted. Anything else (non-object, missing the key, a non-`true` value)
 * is an ordinary foreground call.
 */
export function isBackgroundToolCallArguments(args: unknown): boolean {
  return (
    typeof args === "object" &&
    args !== null &&
    (args as Record<string, unknown>).run_in_background === true
  )
}

/**
 * Turn error attached when a turn has produced NO output and NO usage since
 * its prompt and then goes silent past the stall threshold — the provider is
 * almost certainly retrying internally (opencode's silent 429 loop) and the
 * daemon would otherwise only report `stalledSinceMs` with no reason. Set by
 * `markStalled`; cleared at the next turn-end like every other turn error.
 */
export const NO_OUTPUT_STALL_TURN_ERROR =
  "no output since prompt — provider retrying?"

/**
 * True when a stream event proves the turn's provider produced real output
 * or usage — the signal that distinguishes "slow" from "silently retrying".
 * Gates the stall watchdog's provider-retry turn error (see `markStalled`):
 * a turn with NO such event since its prompt, silent for `turnStallAfterMs`,
 * is treated as a stuck provider rather than a slow one.
 *
 * Control-plane events (`available-commands`) are deliberately excluded;
 * task/permission edges ARE included, since a long background task or a
 * pending permission legitimately goes quiet without being a dead stream.
 */
export function isTurnOutputEvent(evt: AgentStreamEvent): boolean {
  switch (evt.kind) {
    case "text-delta":
      return !!evt.text?.trim()
    case "thought":
    case "tool-call":
    case "tool-result":
    case "plan":
    case "usage_update":
    case "background-task":
    case "agent-prompt":
      return true
    default:
      return false
  }
}

/**
 * What one line of a sandbox relay's FLATTENED output means for the
 * descriptor's live tool-call state. A box session whose daemon predates
 * (or cannot serve) the structured `/events/stream` route reaches this
 * daemon only as `text-delta` lines copied from the box's `agent_output`
 * ring buffer: the same `\x1b[36m[tool] …\x1b[0m` / `\x1b[2m[tool-result]
 * …\x1b[0m` lines a LOCAL session's projector would have written. Those
 * lines are the only evidence the host gets that a tool is in flight, so
 * they feed the same `activeToolCalls` phase state a structured
 * `tool-call` event does (see `applyRelayedBoxLine`). Anything else that
 * means "the model has the floor again" (a `[thought]` line, or plain
 * assistant text) closes the open calls, exactly like the structured
 * text-delta/thought handlers do.
 *
 * The ANSI prefix is load-bearing: it distinguishes the ring buffer's own
 * projector output from assistant text that merely starts with `[tool]`.
 */
const RELAYED_TOOL_LINE_RE = /^\x1b\[36m\[tool\] ([^\x1b]*?)\x1b\[0m/
const RELAYED_TOOL_RESULT_RE = /^\x1b\[(?:2m\[tool-result\]|31m\[tool-error\])/
const RELAYED_THOUGHT_LINE_RE = /^\x1b\[2m\[thought\]/

/** Update a remote session's live tool-call state from one flattened relay
 *  line. Mirrors `trackToolCall`/`resolveToolCall` for the text channel: an
 *  unmatched `[tool] …` stays in `activeToolCalls` (so `currentPhase` reads
 *  `tool-call:<name>` and the stall watchdog never treats the expected
 *  silence of a long build as a dead stream) until its `[tool-result]`
 *  arrives or the model takes the floor again. */
export function applyRelayedBoxLine(
  rt: { activeToolCalls?: Map<string, string>; relayToolSeq?: number },
  line: string,
): void {
  const tool = RELAYED_TOOL_LINE_RE.exec(line)
  if (tool) {
    if (!rt.activeToolCalls) rt.activeToolCalls = new Map()
    rt.relayToolSeq = (rt.relayToolSeq ?? 0) + 1
    const name = (tool[1] ?? "").trim().split(/\s/)[0] || "unknown"
    rt.activeToolCalls.set(`relay:${rt.relayToolSeq}`, name)
    return
  }
  if (RELAYED_TOOL_RESULT_RE.test(line)) {
    if (!rt.activeToolCalls) return
    const latestRelay = Array.from(rt.activeToolCalls.keys())
      .filter(key => key.startsWith("relay:"))
      .at(-1)
    if (latestRelay) rt.activeToolCalls.delete(latestRelay)
    return
  }
  if (
    RELAYED_THOUGHT_LINE_RE.test(line) ||
    (!line.startsWith("\x1b[") && !line.trimStart().startsWith("["))
  ) {
    rt.activeToolCalls?.clear()
  }
}

/**
 * Defensively narrow an "agent-prompt" event's `options` (typed `unknown`
 * — see `AgentStreamEvent.options`) into a flat label list. Accepts plain
 * strings, or objects exposing `label`/`name`/`id`/`optionId` (covers both
 * a hypothetical `{id,label}` shape and ACP's actual `{optionId,name,kind}`
 * `requestPermission` options) without assuming either driver-specific
 * shape at the type level.
 */
export function normalizeAgentPromptOptions(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const labels = raw
    .map(o => {
      if (typeof o === "string") return o
      if (o && typeof o === "object") {
        const r = o as Record<string, unknown>
        const label = r.label ?? r.name ?? r.id ?? r.optionId
        if (typeof label === "string") return label
      }
      return undefined
    })
    .filter((s): s is string => typeof s === "string")
  return labels.length > 0 ? labels : undefined
}

/**
 * Narrow an `agent-prompt` event's `options` (typed `unknown`) into the ACP
 * `{ optionId, name?, kind? }` permission-option shape for the pending inbox.
 * Drops entries without a string `optionId` — those can't be responded to.
 */
export function normalizePermissionOptions(
  raw: unknown,
): Array<{ optionId: string; name?: string; kind?: string }> {
  if (!Array.isArray(raw)) return []
  const out: Array<{ optionId: string; name?: string; kind?: string }> = []
  for (const o of raw) {
    if (!o || typeof o !== "object") continue
    const r = o as Record<string, unknown>
    if (typeof r.optionId !== "string") continue
    out.push({
      optionId: r.optionId,
      ...(typeof r.name === "string" ? { name: r.name } : {}),
      ...(typeof r.kind === "string" ? { kind: r.kind } : {}),
    })
  }
  return out
}

/**
 * Classify an "agent-prompt" for `SessionAwaitingQuestion.kind` on its real
 * fields, never its text: an AIP-45 `request: "question"` is the harness
 * asking; otherwise a tool name, an explicit `tool-permission` /
 * `plan-approval` request, or ACP permission options (`kind: allow_*` /
 * `reject_*`) make it a permission. Anything else is a plain harness prompt.
 */
export function agentPromptQuestionKind(evt: AgentStreamEvent): "permission" | "harness" {
  if (evt.request === "question") return "harness"
  if (evt.toolName || evt.request === "tool-permission" || evt.request === "plan-approval") {
    return "permission"
  }
  const permissionShaped = normalizePermissionOptions(evt.options).some(o =>
    /^(allow|reject)_/.test(o.kind ?? ""),
  )
  return permissionShaped ? "permission" : "harness"
}

/**
 * Narrow an `agent-prompt` event's `question` (typed `unknown`) to an AIP-45
 * `AgentPromptQuestion`: an object with a string `prompt`. Its members are
 * driver-built and carried as-is; `fields` is kept only when it is an array.
 */
export function asAgentPromptQuestion(raw: unknown): AgentPromptQuestion | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const q = raw as AgentPromptQuestion
  if (typeof q.prompt !== "string") return undefined
  if (q.fields !== undefined && !Array.isArray(q.fields)) {
    const { fields: _drop, ...rest } = q
    return rest
  }
  return q
}

/**
 * Map an inbox decision onto one of the offered permission options.
 *   - explicit `optionId` wins (must be one of the offered options)
 *   - approve → an `allow_*` option (allow-always when `scope: "always"` and
 *     one is offered, otherwise allow-once, otherwise any allow-flavored)
 *   - deny → a `reject_*` option (undefined when none is offered → the caller
 *     resolves the request as `cancelled`)
 * Returns `null` only for an approve with no allow-flavored option — a hard
 * error (the request can't be granted through any offered option).
 */
export function selectPermissionOptionId(
  options: ReadonlyArray<{ optionId: string; kind?: string }>,
  input: { decision: "approve" | "deny"; optionId?: string; scope?: "once" | "always" },
): { optionId: string } | { cancelled: true } | null {
  if (input.optionId) {
    return options.some(o => o.optionId === input.optionId)
      ? { optionId: input.optionId }
      : null
  }
  const kindStarts = (prefix: string) =>
    options.find(o => typeof o.kind === "string" && o.kind.startsWith(prefix))
  if (input.decision === "approve") {
    const chosen =
      (input.scope === "always"
        ? options.find(o => o.kind === "allow_always")
        : options.find(o => o.kind === "allow_once")) ??
      kindStarts("allow") ??
      // Some agents label the grant "proceed"/"yes" without an `allow_` kind —
      // fall back to the first non-reject option before giving up.
      options.find(o => !(typeof o.kind === "string" && o.kind.startsWith("reject")))
    return chosen ? { optionId: chosen.optionId } : null
  }
  // deny — prefer an explicit reject option; else cancel the request outright.
  const reject = options.find(o => o.kind === "reject_once") ?? kindStarts("reject") ?? kindStarts("deny")
  return reject ? { optionId: reject.optionId } : { cancelled: true }
}

/**
 * Classify what a tool call blocks the turn on, from its tool name alone.
 * Powers `SessionDescriptor.blockedOn`: "subagent" for an `agent_start`
 * (the turn is waiting on a spawned child agent), "command" for shell /
 * terminal execution tools. Anything else — including fast local tools —
 * returns undefined and leaves the descriptor untouched. Matching is
 * intentionally loose on the command side (bash/terminal/command
 * substrings) so adapter-native tool names (e.g. claude-code's "Bash")
 * classify without a per-adapter table.
 */
export function classifyBlockedOn(toolName?: string): "subagent" | "command" | "inbox" | undefined {
  if (!toolName) return undefined
  const n = toolName.toLowerCase()
  if (n === "agent_start") return "subagent"
  // A supervisor parked in `inbox_wait` is legitimately waiting on its
  // children's messages (MCP-prefixed names like `mcp__agentproto__inbox_wait`
  // included), not stalled.
  if (/(^|_)inbox_wait$/.test(n)) return "inbox"
  if (/^(command_execute|terminal_start)$|bash|terminal|command/.test(n)) return "command"
  return undefined
}

/**
 * True when a thrown value represents a turn ABORT rather than a genuine
 * error — a cancelled/killed turn surfaces as a DOMException-style
 * `AbortError` (`name`) or Node's `ABORT_ERR` (`code`). Lets the turn
 * finalizer synthesize a `turn-end` tagged `"aborted"` instead of
 * mislabelling a deliberate cancel as a turn error. Kill-driven aborts are
 * additionally caught by inspecting the descriptor status at the call site.
 */
export function isAbortError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false
  const name = "name" in err ? err.name : undefined
  const code = "code" in err ? err.code : undefined
  return name === "AbortError" || code === "ABORT_ERR"
}
