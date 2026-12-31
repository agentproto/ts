/**
 * What a host read answers to the owner's key: the answer of the tool, with the fields this caller does not get removed. One small pure function
 * per read (`PROJECTIONS`), each walking the answer whatever its envelope (a list, a page, MCP text blocks holding JSON). The compact shape is
 * served (`full` is dropped before the call); these functions remove what the compact shape still carries that is not an agent's own words.
 */

import { OWNER_PAGE_SESSION_ARGS } from "./closed-set.js"

type Json = unknown

const SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\//gi
const STOP_RE = /[\s"'\\<>]/g
/** Names of query parameters that carry a credential: they contain one of these words, or are one of these names (`-` and `_` alike, any case). */
const SECRET_WORDS = /token|secret|signature|password|passwd|credential/i
const SECRET_NAMES = /^(?:x-amz-)?(?:key|sig|auth|api[-_]?key)$/i
const isSecretParam = (name: string): boolean => SECRET_WORDS.test(name) || SECRET_NAMES.test(name)

/** One URL without its user-info (everything before the last `@` of the authority, up to the first `/`, `?` or `#`) and with the value of each credential parameter replaced. */
function cleanUrl(scheme: string, rest: string): string {
  const end = rest.search(/[/?#]/)
  const authority = end === -1 ? rest : rest.slice(0, end)
  const tail = end === -1 ? "" : rest.slice(end)
  const at = authority.lastIndexOf("@")
  const host = at === -1 ? authority : authority.slice(at + 1)
  const q = tail.indexOf("?")
  if (q === -1) return `${scheme}${host}${tail}`
  const hash = tail.indexOf("#", q)
  const path = tail.slice(0, q)
  const query = hash === -1 ? tail.slice(q + 1) : tail.slice(q + 1, hash)
  const kept = query.split("&").map(pair => {
    const eq = pair.indexOf("=")
    let name = eq === -1 ? pair : pair.slice(0, eq)
    try { name = decodeURIComponent(name) } catch { /* keep the raw name */ }
    if (eq === -1) return pair
    if (isSecretParam(name)) return `${pair.slice(0, eq)}=[removed]`
    // A URL carried percent-encoded in a value (`?next=https%3A%2F%2Fu%3Ap%40h%2Fy`) is decoded, cleaned like any URL and encoded again.
    try {
      const value = decodeURIComponent(pair.slice(eq + 1))
      if (/[a-z][a-z0-9+.-]*:\/\//i.test(value) && value !== pair.slice(eq + 1)) return `${pair.slice(0, eq)}=${encodeURIComponent(scrubUrlsIn(value))}`
    } catch { /* not encoded text: kept as it is */ }
    return pair
  })
  return `${scheme}${host}${path}?${kept.join("&")}${hash === -1 ? "" : tail.slice(hash)}`
}

/**
 * Every URL in a text, each cleaned on its own: the text is cut at every `scheme://` start, whatever separates two URLs (a comma, a semicolon, a
 * pipe, nothing at all). A scheme start inside the query of the URL before it is a URL carried in a value: it is cleaned too (`dropQuery` removes it with the query).
 */
function scrubAll(text: string, dropQuery: boolean): string {
  const starts = [...text.matchAll(SCHEME_RE)]
  let out = ""
  let pos = 0
  for (let i = 0; i < starts.length; i++) {
    const m = starts[i]!
    const begin = m.index ?? 0
    if (begin < pos) continue
    const bodyStart = begin + m[0].length
    STOP_RE.lastIndex = bodyStart
    const terminator = STOP_RE.exec(text)?.index ?? text.length
    let end = terminator
    const next = starts[i + 1] // the matches never overlap: the next one starts at or after the end of this scheme
    if (next !== undefined && (next.index ?? 0) < terminator) {
      const inQuery = text.slice(bodyStart, next.index ?? 0).search(/[?#]/) !== -1
      if (!(dropQuery && inQuery)) end = next.index ?? 0
    }
    const cleaned = cleanUrl(m[0], text.slice(bodyStart, end))
    const cut = dropQuery ? cleaned.search(/[?#]/) : -1
    out += text.slice(pos, begin) + (cut === -1 ? cleaned : cleaned.slice(0, cut))
    pos = end
  }
  return out + text.slice(pos)
}

/** Every URL in a text, cleaned. Any other text is returned as it is. */
export const scrubUrlsIn = (text: string): string => scrubAll(text, false)

/** A URL string without its user-info and its query (a source or a catalog URL may carry a credential in either). Any other string is returned as is. */
export const stripUrlSecrets = (value: string): string => scrubAll(value, true)

function walk(value: Json, onString: ((s: string) => string) | undefined, dropKeys: ReadonlySet<string>): Json {
  if (typeof value === "string") return onString ? onString(value) : value
  if (Array.isArray(value)) return value.map(v => walk(v, onString, dropKeys))
  if (value !== null && typeof value === "object") {
    const out: Record<string, Json> = {}
    for (const [k, v] of Object.entries(value as Record<string, Json>)) if (!dropKeys.has(k)) out[k] = walk(v, onString, dropKeys)
    return out
  }
  return value
}

const dropping = (...keys: string[]) => (value: Json): Json => walk(value, undefined, new Set(keys))

/** app_list, app_catalog: a source or catalog URL loses its user-info and its query. */
export const projectAppUrls = (value: Json): Json => walk(value, stripUrlSecrets, new Set())
/** session_list: a row never carries the command line or the argument vector of the process behind it. */
export const projectSessionRows = dropping("command", "argv", "ptyResumeEnv", "env")
/** cron_list, routine_list: no command, args or tool args of what a job runs. */
export const projectScheduled = dropping("command", "args", "argv", "action", "toolArgs", "env")

export const PROJECTIONS: Readonly<Record<string, (value: Json) => Json>> = {
  app_list: projectAppUrls,
  app_catalog: projectAppUrls,
  session_list: projectSessionRows,
  // `full` carries each session's whole descriptor.
  app_status: projectSessionRows,
  cron_list: projectScheduled,
  routine_list: projectScheduled,
}

/** The answer of host read `tool` for the owner's key. The text blocks of an MCP result that hold JSON are projected as well; any other text is kept. */
export function projectOwnerResult(tool: string, result: Json): Json {
  const project = PROJECTIONS[tool]
  if (project === undefined) return result
  return projectMcpResult(result, project)
}

/** Preserve the page result's shape while removing credential fields, including in the native tool envelope. */
const PAGE_CREDENTIAL_KEY = /^(?:authorization|password|passwd|cookie|secret|api[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token|bearer[-_]?token|private[-_]?key|ptyResumeEnv)$/i

function maskPageCredentials(value: Json): Json {
  if (Array.isArray(value)) return value.map(maskPageCredentials)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, PAGE_CREDENTIAL_KEY.test(key) ? "[removed]" : maskPageCredentials(child)]))
}

/**
 * On the page path these host tools lose the command line, arguments and environment of what they list (a job, a session, a process): they can hold a
 * secret. Only these tools: transcripts and tool call lists need their `args`. A job's `action` stays, with its kind, tool name, prompt and schedule.
 */
const PAGE_DROPPED_KEYS: ReadonlySet<string> = new Set(["command", "args", "argv", "inputs", "toolArgs", "env", "ptyResumeEnv"])
/** And every host tool that takes a session and may answer with its descriptor. */
const PAGE_ROW_TOOLS: ReadonlySet<string> = new Set(["cron_get", "cron_list", "routine_list", "session_list", "app_status", ...OWNER_PAGE_SESSION_ARGS.keys()])
const PAGE_URL_TOOLS: ReadonlySet<string> = new Set(["app_list", "app_catalog"])

export function projectOwnerPageResult(result: Json, tool?: string): Json {
  const extra = tool !== undefined && PAGE_ROW_TOOLS.has(tool) ? (v: Json) => walk(v, undefined, PAGE_DROPPED_KEYS)
    : tool !== undefined && PAGE_URL_TOOLS.has(tool) ? projectAppUrls : undefined
  return projectMcpResult(result, extra === undefined ? maskPageCredentials : v => maskPageCredentials(extra(v)), true)
}

function projectMcpResult(result: Json, project: (value: Json) => Json, preserveText = false): Json {
  const once = (v: Json): Json => {
    const projected = project(v)
    if (projected === null || typeof projected !== "object") return projected
    const content = (projected as { content?: unknown }).content
    if (!Array.isArray(content)) return projected
    return { ...(projected as object), content: content.map(block => {
      const text = (block as { text?: unknown } | null)?.text
      if (typeof text !== "string") return block
      try {
        const parsed = JSON.parse(text) as Json
        const clean = JSON.stringify(once(parsed))
        return preserveText && clean === JSON.stringify(parsed) ? block : { ...(block as object), text: clean }
      } catch { return block }
    }) }
  }
  return once(result)
}
