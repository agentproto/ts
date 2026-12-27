/**
 * What a host read answers to the owner's key: the answer of the tool, with the fields this caller does not get removed. One small pure function
 * per read (`PROJECTIONS`), each walking the answer whatever its envelope (a list, a page, MCP text blocks holding JSON). The compact shape is
 * served (`full` is dropped before the call); these functions remove what the compact shape still carries that is not an agent's own words.
 */

type Json = unknown

const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s"'\\<>]*)/gi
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
    return eq !== -1 && isSecretParam(name) ? `${pair.slice(0, eq)}=[removed]` : pair
  })
  return `${scheme}${host}${path}?${kept.join("&")}${hash === -1 ? "" : tail.slice(hash)}`
}

/** Every URL in a text, cleaned. Any other text is returned as it is. */
export const scrubUrlsIn = (text: string): string => text.replace(URL_RE, (_m, scheme: string, rest: string) => cleanUrl(scheme, rest))

/** A URL string without its user-info and its query (a source or a catalog URL may carry a credential in either). Any other string is returned as is. */
export function stripUrlSecrets(value: string): string {
  return value.replace(URL_RE, (_m, scheme: string, rest: string) => {
    const cleaned = cleanUrl(scheme, rest)
    const q = cleaned.search(/[?#]/)
    return q === -1 ? cleaned : cleaned.slice(0, q)
  })
}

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
  cron_list: projectScheduled,
  routine_list: projectScheduled,
}

/** The answer of host read `tool` for the owner's key. The text blocks of an MCP result that hold JSON are projected as well; any other text is kept. */
export function projectOwnerResult(tool: string, result: Json): Json {
  const project = PROJECTIONS[tool]
  if (project === undefined) return result
  const once = (v: Json): Json => {
    const projected = project(v)
    if (projected === null || typeof projected !== "object") return projected
    const content = (projected as { content?: unknown }).content
    if (!Array.isArray(content)) return projected
    return { ...(projected as object), content: content.map(block => {
      const text = (block as { text?: unknown } | null)?.text
      if (typeof text !== "string") return block
      try { return { ...(block as object), text: JSON.stringify(once(JSON.parse(text))) } } catch { return block }
    }) }
  }
  return once(result)
}
