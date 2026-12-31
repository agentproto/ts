/**
 * Why an owner's page call failed, as a shape for the audit line and for the page — never the tool's own text: it can name a host path, a
 * driver's stderr or a stack.
 *
 * A daemon tool that refuses a call answers `isError` with a sentence or a JSON body. Only the shape of that answer is kept: the code the
 * answer gives (`auth_profile_denied`, `-32602`), a `<tool>: <what>` sentence read as `<tool>:refused/<thing>` when what follows the refusal's
 * first word is lower-case and free of paths, addresses, quotes and secret-looking runs of characters, or `tool_error`. Everything readable is
 * qualified by the tool it came from, so a sentence that names another tool is never read as this tool's reason.
 *
 * The same shape tells the page what to say (`refusalWhere`): the surface the person can act on, chosen from fixed words only. A reason that
 * is only fixed words (`refused/credentials`, `denied`…) also gets a small set of ground words (`opencode_login`, `model_not_allowed`,
 * `auth_profile`), the first match in a fixed order; `tool_error` gets none, so an unreadable answer is never turned into advice.
 */

/** A surface a person can act on: the map the bridge script renders (`REFUSAL_NOTES`) names each one in its two languages. */
export type OwnerRefusalSurface = "sign_in" | "daemon_package" | "choose_account" | "choose_model" | "menu" | "paired" | "retry" | "reauth"

/** Ground words that turn a fixed-word refusal into a surface, in the order they are looked for: the code whole, or a word of `refused/<thing>`. */
const GROUNDS: ReadonlyArray<readonly [string, OwnerRefusalSurface]> = [
  // An answer that names the engine's own login, or a code for it.
  ["credential", "sign_in"], ["credentials", "sign_in"], ["login", "sign_in"], ["signin", "sign_in"],
  ["auth_source_unresolved", "sign_in"], ["unsupported_auth_source", "sign_in"], ["auth_source", "sign_in"], ["unauthorized", "sign_in"],
  // The engine's own package: the sentence a session of a bound app gets when the installed one is missing.
  ["not_installed", "daemon_package"], ["outdated", "daemon_package"], ["not_installed_on_this_machine", "daemon_package"],
  // The account, then the model: an account that does not bill the model, or a wallet the host does not know.
  ["profile", "choose_account"], ["wallet", "choose_account"], ["account", "choose_account"], ["eligible", "choose_account"], ["ineligible", "choose_account"],
  ["auth_profile_denied", "choose_account"],
  ["model", "choose_model"], ["route", "choose_model"],
  // The key itself.
  ["withdrawn", "reauth"], ["expired", "reauth"],
]
/** `where` values the host itself sets on a refusal, and what they mean for the page. */
const PLACES: Record<string, OwnerRefusalSurface> = {
  "paired-browser": "paired",
  "approval-card": "paired",
  reopen: "menu",
  "sign-in": "sign_in",
  "hardware-key": "daemon_package",
}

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

/** Every JSON object this answer wraps, outermost first, without following the text recursively. */
function bodyOf(result: unknown): Record<string, unknown> | undefined {
  if (result === null || typeof result !== "object") return undefined
  const message = result as { content?: Array<{ text?: unknown }> }
  const first = Array.isArray(message.content) ? message.content.find(block => typeof block?.text === "string")?.text : undefined
  if (typeof first !== "string") return undefined
  try {
    const json = JSON.parse(first) as unknown
    return json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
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
  const json = bodyOf(result)
  if (json !== undefined) {
    // A dispatcher's own envelope around another tool's answer: the inner one says why.
    if (json.isError === true && json.content !== undefined) {
      const inner = ownerFailureReason(json, depth + 1)
      if (inner !== undefined) return inner
    }
    return bodyCode(json) ?? "tool_error"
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

/**
 * What the page can tell the person to do, from the same shape: the `where` a refusal named, else the first ground word it carries, in a
 * fixed order. Undefined when nothing may be said — an unreadable answer, or a reason of fixed words alone.
 */
export function refusalWhere(result: unknown, reason: string | undefined): OwnerRefusalSurface | undefined {
  if (reason === undefined || reason.endsWith(":tool_error")) return undefined
  const json = bodyOf(result)
  if (json !== undefined) {
    const place = json.where
    if (typeof place === "string" && PLACES[place] !== undefined) return PLACES[place]
  }
  // Every word of the reason, split on every separator: `agent_start:refused/auth_profile` carries `auth`, `profile`.
  const words = reason.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join("_")
  const found = GROUNDS.find(([ground]) => words.includes(ground))
  return found?.[1]
}
