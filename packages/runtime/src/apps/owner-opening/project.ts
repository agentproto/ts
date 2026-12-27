/**
 * What a host read answers to the owner's key: the answer of the tool, with the fields this caller does not get removed. One small pure function
 * per read (`PROJECTIONS`), each walking the answer whatever its envelope (a list, a page, MCP text blocks holding JSON). The compact shape is
 * served (`full` is dropped before the call); these functions remove what the compact shape still carries that is not an agent's own words.
 */

type Json = unknown

/** A URL string without its user-info and its query (a source or a catalog URL may carry a credential in either). Any other string is returned as is. */
export function stripUrlSecrets(value: string): string {
  return value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^/\s"'\\@]*@)?([^\s"'\\?#]*)(?:[?#][^\s"'\\]*)?/gi, "$1$2")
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
