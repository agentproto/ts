/**
 * Why an owner's page call failed, as a shape for the audit line and for the page — never the tool's own text: it can name a host path, a
 * driver's stderr or a stack.
 *
 * A daemon tool that refuses a call answers `isError` with a sentence or a JSON body. Only the shape of that answer is kept: the code the
 * answer gives (`auth_profile_denied`, `-32602`), a `<tool>: <what>` sentence read as `<tool>:refused/<thing>` when what follows the refusal's
 * first word is lower-case and free of paths, addresses, quotes and secret-looking runs of characters, or `tool_error`. Everything readable is
 * qualified by the tool it came from, so a sentence that names another tool is never read as this tool's reason.
 *
 * The same shape tells the page what the person can act on (`refusalWhere`): one of the four surfaces below, chosen from fixed words only. A
 * reason of fixed words (`refused/auth_profile`, `auth_profile_denied`) is read through GROUNDS, first match in a fixed order; `tool_error`
 * gets none, so an unreadable answer is never turned into advice.
 */

/**
 * A surface a person can act on: the one closed set. The page bridge renders each one in its two languages (the sentences of
 * `bridge-script.ts`), the answer of a failed call says it, and nothing else is ever sent.
 */
export type OwnerRefusalSurface = "sign_in" | "daemon_package" | "choose_account" | "choose_model"
export const OWNER_REFUSAL_SURFACES: readonly OwnerRefusalSurface[] = ["sign_in", "daemon_package", "choose_account", "choose_model"]

/** Grounds (whole words of a reason) and the surface each one asks for. One pair per line: the order below is the order tried. */
const GROUNDS: ReadonlyArray<readonly [string, OwnerRefusalSurface]> = [
  // An answer that names the engine's own login, or a code for it.
  ["login", "sign_in"],
  ["signin", "sign_in"],
  ["credential", "sign_in"],
  ["credentials", "sign_in"],
  ["auth_source", "sign_in"],
  ["unauthorized", "sign_in"],
  // The engine's own package, as a session of a bound app is told when the installed one is missing or stale.
  ["not_installed", "daemon_package"],
  ["outdated", "daemon_package"],
  // The account, then the model: an account that does not bill the model, or a wallet the host does not know.
  ["profile", "choose_account"],
  ["wallet", "choose_account"],
  ["account", "choose_account"],
  ["eligible", "choose_account"],
  ["ineligible", "choose_account"],
  ["model", "choose_model"],
  ["route", "choose_model"],
]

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

/** The first text block of an answer, as a JSON object, or undefined when it carries none. */
function jsonOf(result: unknown): Record<string, unknown> | undefined {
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

/** A dispatcher's own envelope around another tool's answer (`isError: true` with `content`). */
function isEnvelope(json: Record<string, unknown>): boolean {
  return json.isError === true && json.content !== undefined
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
  const json = jsonOf(result)
  if (json !== undefined) {
    // A dispatcher's own envelope around another tool's answer: the inner one says why.
    if (isEnvelope(json)) {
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
 * What the page can tell the person to act on, from the shape of the reason only: one of its whole words (`agent_start:refused/opencode_login`
 * → `login`, `auth_profile_denied` → `profile`), the first ground in a fixed order. Undefined when nothing may be said — an unreadable answer,
 * or a reason with no known ground — so the page shows its generic sentence and invents nothing.
 */
export function refusalWhere(reason: string | undefined): OwnerRefusalSurface | undefined {
  if (reason === undefined) return undefined
  // The answer could not be read as a code or a `refused/<thing>` form: nothing is claimed.
  const colon = reason.lastIndexOf(":")
  const shape = colon >= 0 ? reason.slice(colon + 1) : reason
  if (shape === "tool_error") return undefined
  // Whole words only, so `rerouted` never reads as `route`: each ground is looked for between two non-word characters (or the end).
  const lower = reason.toLowerCase()
  for (let i = 0; i < GROUNDS.length; i++) {
    const ground = GROUNDS[i]![0]
    let at = lower.indexOf(ground)
    while (at >= 0) {
      const before = at === 0 ? "" : lower.charAt(at - 1)
      const end = at + ground.length
      const after = end >= lower.length ? "" : lower.charAt(end)
      if (!isWordChar(before) && !isWordChar(after)) return GROUNDS[i]![1]
      at = lower.indexOf(ground, end)
    }
  }
  return undefined
}

/** A letter or a digit, the characters that make a word of a ground. */
function isWordChar(char: string): boolean {
  return char !== "" && "0123456789abcdefghijklmnopqrstuvwxyz".indexOf(char) >= 0
}
