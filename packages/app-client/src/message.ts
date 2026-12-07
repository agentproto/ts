/**
 * `ui/message` (MCP Apps spec `2026-01-26`) from the page: drop a user turn
 * into the conversation, or — on a host that supports it — into the composer
 * as a draft the user reviews before sending.
 *
 * What hosts do (measured, not specified):
 * - A host may advertise `openai/message.draft` (and
 *   `openai/messageDraft.targets`) in its capabilities. Then
 *   `_meta["openai/message"] = { send: false }` on the request puts the text
 *   in the composer WITHOUT sending it.
 * - Every other host ignores that `_meta` and sends the message, with or
 *   without asking the user first. Nothing is ever drafted there.
 * - One host caps a message at 8 000 characters and requires a user gesture.
 *
 * So `sendMessage` reports the mode it really used, and `canDraftMessage`
 * lets the page word its button ("Prepare" vs "Send") before the click.
 */

/** What actually happened to the text. */
export type MessageMode = "draft" | "send"

export interface SendMessageOptions {
  /** Draft instead of send when the host can. Default `false`. On a host
   *  that cannot draft the message is sent regardless — check
   *  `canDraftMessage()` first if that matters, and read the returned mode. */
  preferDraft?: boolean
}

/** Default limit on the message text, in UTF-16 code units. */
export const DEFAULT_MAX_MESSAGE_LENGTH = 8000

/** Thrown before anything is sent: the text is empty or over the limit. */
export class McpMessageError extends Error {
  readonly reason: "too-long" | "empty" | "unsupported"
  readonly length: number
  readonly limit: number

  constructor(reason: McpMessageError["reason"], length: number, limit: number, detail?: string) {
    super(
      detail ??
        (reason === "too-long"
          ? `message is ${length} characters, over the ${limit}-character limit`
          : "message is empty"),
    )
    this.name = "McpMessageError"
    this.reason = reason
    this.length = length
    this.limit = limit
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** Read `namespace.field` from host capabilities, whether the host sends it
 *  flat (`"openai/message.draft"`) or nested (`{"openai/message":{draft}}`). */
function readCapability(caps: unknown, namespace: string, field: string): unknown {
  if (!isRecord(caps)) return undefined
  const flat = caps[`${namespace}.${field}`]
  if (flat !== undefined) return flat
  const nested = caps[namespace]
  return isRecord(nested) ? nested[field] : undefined
}

/** True when the host advertises the draft capability: `openai/message.draft`
 *  truthy and `openai/messageDraft.targets` not an explicit empty list. */
export function hostCanDraft(caps: unknown): boolean {
  const draft = readCapability(caps, "openai/message", "draft")
  if (!draft) return false
  const targets = readCapability(caps, "openai/messageDraft", "targets")
  return !(Array.isArray(targets) && targets.length === 0)
}

/** Validate the text and build the `ui/message` params. `draft` adds
 *  `_meta["openai/message"].send = false`. */
export function buildMessageParams(
  text: string,
  draft: boolean,
  maxLength: number,
): { content: Array<{ type: "text"; text: string }>; _meta?: Record<string, unknown> } {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new McpMessageError("empty", typeof text === "string" ? text.length : 0, maxLength)
  }
  if (text.length > maxLength) throw new McpMessageError("too-long", text.length, maxLength)
  const content: Array<{ type: "text"; text: string }> = [{ type: "text", text }]
  return draft ? { content, _meta: { "openai/message": { send: false } } } : { content }
}
