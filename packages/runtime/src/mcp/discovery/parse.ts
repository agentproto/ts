/**
 * The shape every discovery source emits, and the classifier shared by
 * discovered config entries and the MCP Apps host's per-session resolution.
 */

export interface DiscoveredMcp {
  /** Stable id within (source, scope, name) — for de-dupe and
   *  cross-call identity (UI treat as React key). */
  id: string
  /** The registry source id that found it. Lets the UI render a source badge. */
  source: string
  /** "global" at the top level of a host's config; "project:<path>" or
   *  "workspace:<slug>" when scoped to a workspace. */
  scope: string
  /** The host's name for the entry (key in the server map). */
  name: string
  /** Wire transport — `stdio` (command + args) or `http` / `sse` (url). */
  type: "stdio" | "http" | "sse" | "unknown"
  /** stdio entries: argv to spawn. */
  command?: string
  args?: string[]
  cwd?: string
  /** stdio entries: env injected into the child. */
  env?: Record<string, string>
  /** http/sse entries: target URL. */
  url?: string
  /** http/sse entries: extra headers (Authorization, etc.). */
  headers?: Record<string, string>
  /** Free-form tags from the source config. */
  tags?: string[]
  /** Reason field when `type === "unknown"` — why the parser could not
   *  classify the entry (e.g. neither command nor url present). */
  parseNote?: string
}

export interface RawMcpEntry {
  cwd?: unknown
  type?: unknown
  command?: unknown
  args?: unknown
  env?: unknown
  environment?: unknown
  url?: unknown
  serverUrl?: unknown
  httpUrl?: unknown
  headers?: unknown
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function declaredType(entry: RawMcpEntry, url: string | undefined, command: string | undefined, strict: boolean): DiscoveredMcp["type"] {
  const declared = typeof entry.type === "string" ? entry.type.toLowerCase() : null
  if (declared === "http" || declared === "sse" || declared === "stdio") return declared
  if (declared !== null) {
    if (declared === "local" || declared === "streamable_http" || declared === "streamablehttp") {
      return strict ? "unknown" : (declared === "local" ? "stdio" : "http")
    }
    if (declared === "remote") return strict ? "unknown" : "http"
    // Unrecognized declared type: fall back to entry shape.
    if (url) return "http"
    if (command) return "stdio"
    return "unknown"
  }
  if (url) return "http"
  if (command) return "stdio"
  return "unknown"
}

/**
 * Classify one server entry (`{ type?, command?, args?, env?, url?,
 * serverUrl?, headers? }`) into a `DiscoveredMcp`. Null when `raw` isn't an
 * object. Shared by every discovery source and by the MCP Apps host's
 * per-session resolution (mcp/app-resolve.ts), so both read a config file
 * identically.
 */
export function parseMcpServerEntry(args: {
  source: string
  scope: string
  name: string
  raw: unknown
}): DiscoveredMcp | null {
  const { name, raw } = args
  if (!isRecord(raw)) return null
  if (raw.disabled === true || raw.enabled === false) return null
  const entry = raw as RawMcpEntry
  const id = `${args.source}:${args.scope}:${name}`
  const strict = args.source === "claude-code" || args.source === "codex"
  const commandValue = entry.command
  const commandArray =
    !strict && Array.isArray(commandValue) && commandValue.every(a => typeof a === "string")
      ? (commandValue as string[])
      : undefined
  const command =
    typeof commandValue === "string"
      ? commandValue
      : commandArray && commandArray.length > 0
        ? commandArray[0]
        : undefined
  const url =
    typeof entry.url === "string"
      ? entry.url
      : !strict && typeof entry.serverUrl === "string"
        ? entry.serverUrl
        : !strict && typeof entry.httpUrl === "string"
          ? entry.httpUrl
          : undefined
  const type = declaredType(entry, url, command, strict)
  const m: DiscoveredMcp = {
    id,
    source: args.source,
    scope: args.scope,
    name,
    type,
  }
  if (command !== undefined) m.command = command
  if (type === "stdio" && typeof entry.cwd === "string" && entry.cwd) m.cwd = entry.cwd
  if (commandArray) {
    m.args = commandArray.slice(1)
  } else if (Array.isArray(entry.args)) {
    m.args = entry.args.filter((a): a is string => typeof a === "string")
  }
  const envRaw = entry.env ?? entry.environment
  if (isRecord(envRaw)) m.env = stringifyValues(envRaw)
  if (url !== undefined) m.url = url
  if (isRecord(entry.headers)) m.headers = stringifyValues(entry.headers)
  if (type === "unknown") {
    m.parseNote = "Entry has neither `command` nor `url` — couldn't classify transport."
  }
  return m
}

export function stringifyValues(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v
    else if (v != null) out[k] = String(v)
  }
  return out
}
