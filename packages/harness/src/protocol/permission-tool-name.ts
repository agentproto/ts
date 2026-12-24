/**
 * Which tool does a `session/request_permission` request ask about?
 *
 * ONE place answers it, so the plan-mode grants today and the agent x tool
 * rules later read the same name.
 *
 * claude-agent-acp fills `toolCall._meta.claudeCode.toolName` in a permission
 * request only when the MCP server is known or the call comes from a
 * sub-agent. The `tool_call` announcement sent just before, with the same
 * `toolCallId`, always carries the name. So the name comes from the request's
 * `_meta` when it has one, otherwise from the announcement of that same
 * `toolCallId` on that same session and connection.
 *
 * Never a fallback to the title or to any displayed text: a title is not an
 * identity. A request is unresolved (`undefined`, so refused by the callers)
 * when
 *   - the request carries no name and no announcement was seen for its id;
 *   - the request names a tool and the announcement names another;
 *   - one `toolCallId` was announced under two different names.
 *
 * The memory is bounded: an entry is dropped when its call ends
 * (`tool_call_update` with a final status), and the oldest entries go when
 * the cap is reached.
 */

import type { AcpPermissionRequestParams } from "./acp-client.js"

/** Most announcements kept at once, per tracker (one tracker = one connection). */
export const MAX_ANNOUNCED_TOOL_CALLS = 512

const AMBIGUOUS = Symbol("ambiguous-tool-name")

const FINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed"])

/**
 * How a harness other than Claude Code carries the tool name. Without a dialect, the name is read from `_meta.claudeCode.toolName`
 * exactly as before. With one, the name comes from where the dialect says, and is returned only when both the request and the
 * announcement of the call carry it, they are equal, and `proves` accepts it; anything else is unresolved.
 */
export interface ToolNameDialect {
  requiresBoth: true
  fromAnnouncement(update: unknown): string | undefined
  fromRequest(toolCall: unknown): string | undefined
  proves(name: string): boolean
}

/** The tool name a `_meta` blob carries (`_meta.claudeCode.toolName`), if any. */
function metaToolName(meta: unknown): string | undefined {
  const name = (meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode?.toolName
  return typeof name === "string" && name.length > 0 ? name : undefined
}

export type Announcement =
  | { readonly kind: "none" }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "ambiguous" }

const NONE: Announcement = { kind: "none" }
const AMBIGUOUS_ANNOUNCEMENT: Announcement = { kind: "ambiguous" }

export interface ToolCallAnnouncements {
  /** Feed every `session/update` notification of the connection. */
  observeUpdate(params: unknown): void
  /** What was announced for this call on this session. */
  lookup(sessionId: string | undefined, toolCallId: string | undefined): Announcement
  /** The dialect this tracker reads names with, when it is not Claude Code's. */
  readonly dialect?: ToolNameDialect
  /** Number of calls currently remembered (tests, diagnostics). */
  size(): number
}

const keyOf = (sessionId: string, toolCallId: string): string => `${sessionId}\u0000${toolCallId}`

export function createToolCallAnnouncements(capacity: number = MAX_ANNOUNCED_TOOL_CALLS, dialect?: ToolNameDialect): ToolCallAnnouncements {
  // A cap that is not a positive integer (negative, zero, NaN, infinite) would
  // loop forever or never evict: fall back to the default.
  const cap = Number.isInteger(capacity) && capacity > 0 ? capacity : MAX_ANNOUNCED_TOOL_CALLS
  const names = new Map<string, string | typeof AMBIGUOUS>()
  return {
    ...(dialect ? { dialect } : {}),
    observeUpdate(params) {
      const p = params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined
      const update = p?.update
      if (typeof p?.sessionId !== "string" || !update) return
      const toolCallId = update.toolCallId
      if (typeof toolCallId !== "string" || toolCallId.length === 0) return
      const key = keyOf(p.sessionId, toolCallId)
      if (update.sessionUpdate === "tool_call") {
        const name = dialect ? dialect.fromAnnouncement(update) : metaToolName(update._meta)
        if (name === undefined) return
        const known = names.get(key)
        if (known === undefined) {
          names.set(key, name)
          while (names.size > cap) names.delete(names.keys().next().value as string)
        } else if (known !== name) {
          names.set(key, AMBIGUOUS)
        }
      } else if (
        update.sessionUpdate === "tool_call_update" &&
        typeof update.status === "string" &&
        FINAL_STATUSES.has(update.status)
      ) {
        names.delete(key)
      }
    },
    lookup(sessionId, toolCallId) {
      if (!sessionId || !toolCallId) return NONE
      const known = names.get(keyOf(sessionId, toolCallId))
      if (known === undefined) return NONE
      return known === AMBIGUOUS ? AMBIGUOUS_ANNOUNCEMENT : { kind: "name", name: known }
    },
    size: () => names.size,
  }
}

/**
 * The tool a permission request is about, or `undefined` when it cannot be
 * established (callers refuse). See the module doc for the rules.
 */
export function resolvePermissionToolName(
  params: AcpPermissionRequestParams,
  announcements?: ToolCallAnnouncements,
): string | undefined {
  const dialect = announcements?.dialect
  if (dialect) {
    const announcedName = announcements!.lookup(params.sessionId, params.toolCall?.toolCallId)
    const requested = dialect.fromRequest(params.toolCall)
    if (announcedName.kind !== "name" || requested === undefined || requested !== announcedName.name) return undefined
    return dialect.proves(requested) ? requested : undefined
  }
  const fromRequest = metaToolName(params.toolCall?._meta)
  const announced = announcements?.lookup(params.sessionId, params.toolCall?.toolCallId) ?? NONE
  if (announced.kind === "ambiguous") return undefined
  if (announced.kind === "name") {
    if (fromRequest !== undefined && fromRequest !== announced.name) return undefined
    return announced.name
  }
  return fromRequest
}
