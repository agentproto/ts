/**
 * Why an owner's page call failed, as a shape for the audit line — never the tool's own text: it can name a host path, a driver's stderr or a
 * stack.
 *
 * A daemon tool that refuses a call answers `isError` with a sentence or a JSON body. Only the shape of that answer is kept: the code the
 * answer gives (`auth_profile_denied`, `-32602`), or a `<tool>: <what>` sentence read as `refused/<thing>` when what follows the refusal's
 * first word is lower-case and free of paths, addresses, quotes and secret-looking runs of characters. Everything readable is qualified by the
 * tool it came from, so a sentence that names another tool is never read as this tool's reason.
 */

/** `code` values printed as they are: an MCP JSON-RPC code (`-32602`) or a fixed tool code (`auth_profile_denied`). */
const CODE = /^(?:-?\d{1,6}|[a-z][a-z0-9]*(?:_[a-z0-9]+){0,5})$/
/** A tail is printed only as its own words, lowercased and joined by `_`, up to three, each already free of punctuation. */
const TAIL_WORDS = /^[a-z0-9]+(?:_[a-z0-9]+){0,2}$/
const SECRETISH = /(?:[A-Fa-f0-9]{16,}|[A-Za-z0-9_-]{32,}|key|token|secret|password|passwd|bearer)/i
/** `<tool>: <what>` (any `snake_case` name), or the same behind an MCP client's prefix. */
const SENTENCE = /^(?:MCP error -?\d+:\s*)?([a-z][a-z0-9]*(?:_[a-z0-9]+){0,5})\s*:\s*(.*)$/s
/** The daemon's own tool families: `agent_start: ...` names the tool that refused, not a code a refusal opened with. */
const TOOL_PREFIXES = ["agent_", "app_", "session_", "workflow_", "mcp_", "model_", "cron_", "approval_"] as const
const NO_THING = /^(?:no|not|none|unknown|missing|unavailable|unsupported|cannot|can't|could|refused|denied)\s+(.*)$/s

/** The code a JSON refusal body carries (`error`, `errorCode`, `code`), when it is one that may be printed as it is. */
function bodyCode(json: Record<string, unknown>): string | undefined {
  for (const key of ["error", "errorCode", "code"]) {
    const value = json[key]
    if (typeof value === "string" && CODE.test(value)) return value
  }
  return undefined
}

/** The words of a tail, when every one of them may be printed. */
function tailOf(text: string): string | undefined {
  const words = text.trim().toLowerCase().replace(/[.:;!?,]+$/, "").split(/\s+/).slice(0, 3)
  if (words.length === 0 || words.some(word => !TAIL_WORDS.test(word) || SECRETISH.test(word))) return undefined
  return words.join("_")
}

/**
 * The audit word for a failed owner page call: `<code>`, `<tool>:<code>`, `<tool>:refused/<thing>` or `<tool>:tool_error`. Undefined when the
 * answer carries no text at all: the caller then records `tool_error`.
 */
export function ownerFailureReason(result: unknown, depth = 0): string | undefined {
  if (depth > 3 || result === null || typeof result !== "object") return undefined
  const message = result as { isError?: boolean; content?: Array<{ text?: unknown }> }
  if (!Array.isArray(message.content)) return undefined
  const first = message.content.find(block => typeof block?.text === "string")?.text
  if (typeof first !== "string" || first.trim() === "") return undefined
  let json: unknown
  try {
    json = JSON.parse(first)
  } catch {
    json = undefined
  }
  if (json !== null && typeof json === "object" && !Array.isArray(json)) {
    const record = json as Record<string, unknown>
    // A dispatcher's own envelope around another tool's answer: the inner one says why.
    if (record.isError === true && record.content !== undefined) {
      const inner = ownerFailureReason(record, depth + 1)
      if (inner !== undefined) return inner
    }
    return bodyCode(record) ?? "tool_error"
  }
  const matched = SENTENCE.exec(first.trim())
  if (matched === null) return "tool_error"
  const opening = matched[1]!
  const rest = matched[2] ?? ""
  // The sentence opens on a code (`auth_profile_denied: ...`): the code is the reason, not a tool that failed.
  if (CODE.test(opening) && !TOOL_PREFIXES.some(prefix => opening.startsWith(prefix))) return opening
  const named = opening
  const noThing = NO_THING.exec(rest)
  if (noThing !== null) {
    // `no auth profile "X" is configured`: the tail is the thing named, not what follows it.
    const tail = tailOf((noThing[1] ?? "").replace(/\s*["'“”].*$/s, ""))
    return tail === undefined ? `${named}:refused` : `${named}:refused/${tail}`
  }
  return `${named}:tool_error`
}
