import {
  type BrowserProxy,
  type BrowserToolProfile,
  type BrowserTransportHandle,
  type McpClient,
  browserProfile,
  createBrowserTransport,
  createMcpClient,
} from "@agentproto/collect/node"
import { UsageError, type Io, err } from "./io"

/** Options of the commands that can use a browser. */
export const BROWSER_OPTIONS = {
  "browser-mcp": { type: "string" },
  "browser-profile": { type: "string" },
  "browser-proxy-tool": { type: "string" },
  "browser-alias": { type: "string" },
  "browser-instance": { type: "string" },
  "browser-header": { type: "string", multiple: true },
  "browser-pace": { type: "string" },
} as const

interface BrowserValues {
  "browser-mcp"?: string
  "browser-profile"?: string
  "browser-proxy-tool"?: string
  "browser-alias"?: string
  "browser-instance"?: string
  "browser-header"?: string[]
  "browser-pace"?: string
}

export interface BrowserConfig {
  endpoint: string
  profile: BrowserToolProfile
  proxy?: BrowserProxy
  instance?: string
  headers: Record<string, string>
  /** Wait between two page actions, in ms; unset means the transport default (slow). */
  pace?: { minMs: number; maxMs: number }
}

/** Header lines from the environment: one `Name: value` per line. */
function envHeaders(env: Record<string, string | undefined>): string[] {
  return (env.COLLECT_BROWSER_HEADER ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
}

export function parseHeader(line: string): [string, string] {
  const i = line.indexOf(":")
  const name = line.slice(0, i).trim()
  // The message never repeats the value.
  if (i <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new UsageError("--browser-header must look like 'Name: value'")
  return [name, line.slice(i + 1).trim()]
}

/**
 * Browser settings from the flags, then the environment (COLLECT_BROWSER_MCP,
 * COLLECT_BROWSER_PROFILE, COLLECT_BROWSER_PROXY_TOOL, COLLECT_BROWSER_ALIAS,
 * COLLECT_BROWSER_INSTANCE, COLLECT_BROWSER_HEADER). `undefined` when no
 * browser endpoint is given.
 */
export function browserConfig(values: BrowserValues, env: Record<string, string | undefined>): BrowserConfig | undefined {
  const endpoint = values["browser-mcp"] ?? (env.COLLECT_BROWSER_MCP || undefined)
  const profileName = values["browser-profile"] ?? (env.COLLECT_BROWSER_PROFILE || undefined)
  const proxyTool = values["browser-proxy-tool"] ?? (env.COLLECT_BROWSER_PROXY_TOOL || undefined)
  const alias = values["browser-alias"] ?? (env.COLLECT_BROWSER_ALIAS || undefined)
  const instance = values["browser-instance"] ?? (env.COLLECT_BROWSER_INSTANCE || undefined)
  const paceText = values["browser-pace"] ?? (env.COLLECT_BROWSER_PACE || undefined)
  const headerLines = [...envHeaders(env), ...(values["browser-header"] ?? [])]
  if (!endpoint) {
    // Only explicit flags are an error: a variable left in the environment must not break runs that use no browser.
    const orphan = ["browser-profile", "browser-proxy-tool", "browser-alias", "browser-instance", "browser-header", "browser-pace"].find((k) => values[k as keyof BrowserValues] !== undefined)
    if (orphan) throw new UsageError(`--${orphan} needs --browser-mcp <url>`)
    return undefined
  }
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new UsageError("--browser-mcp must be an http(s) URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new UsageError("--browser-mcp must be an http(s) URL")
  if (Boolean(proxyTool) !== Boolean(alias)) throw new UsageError("--browser-proxy-tool and --browser-alias go together")
  let profile: BrowserToolProfile
  try {
    profile = browserProfile(profileName ?? "chrome-devtools")
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e))
  }
  const headers: Record<string, string> = {}
  for (const line of headerLines) {
    const [k, v] = parseHeader(line)
    headers[k] = v
  }
  let pace: BrowserConfig["pace"]
  if (paceText !== undefined) {
    const m = /^(\d+)-(\d+)$/.exec(paceText)
    if (!m || Number(m[1]) > Number(m[2])) throw new UsageError("--browser-pace must look like 2000-6000 (min-max milliseconds)")
    pace = { minMs: Number(m[1]), maxMs: Number(m[2]) }
  }
  return { endpoint, profile, ...(pace ? { pace } : {}), ...(proxyTool && alias ? { proxy: { tool: proxyTool, alias } } : {}), ...(instance ? { instance } : {}), headers }
}

/** The endpoint without credentials or query, safe to print. */
export function displayEndpoint(endpoint: string): string {
  const u = new URL(endpoint)
  return `${u.protocol}//${u.host}${u.pathname}`
}

/** Scrub header values and anything secret in the endpoint from everything the command prints. */
export function redactBrowser(io: Io, config: BrowserConfig): void {
  const values = [...Object.values(config.headers)]
  const u = new URL(config.endpoint)
  if (u.password) values.push(u.password)
  if (u.username) values.push(u.username)
  for (const v of u.searchParams.values()) values.push(v)
  const secrets = values.filter((v) => v.length >= 4).sort((x, y) => y.length - x.length)
  if (secrets.length === 0) return
  io.addRedactor?.((text) => secrets.reduce((t, v) => t.split(v).join("[redacted]"), text))
}

export interface Browser {
  client: McpClient
  transport: BrowserTransportHandle
  /** Close tabs still open, then the MCP session. */
  dispose(): Promise<void>
}

export function createBrowser(config: BrowserConfig, io: Io, defaultPace?: { minMs: number; maxMs: number }): Browser {
  const pace = config.pace ?? defaultPace
  const client = createMcpClient({
    endpoint: config.endpoint,
    headers: config.headers,
    signal: io.signal,
    clientInfo: { name: "collect", version: "0" },
  })
  const transport = createBrowserTransport({
    client,
    profile: config.profile,
    ...(config.proxy ? { proxy: config.proxy } : {}),
    ...(config.instance ? { instance: config.instance } : {}),
    ...(pace ? { pace } : {}),
    // Stops paced waits when the run is cancelled; the cleanup calls do not depend on it.
    signal: io.signal,
  })
  return {
    client,
    transport,
    async dispose() {
      await transport.closeAll()
      // A tab that index-based cleanup could not close safely is still open in the browser: say so.
      const left = transport.leftOpen()
      if (left.length > 0) err(io, `collect: ${left.length} browser tab${left.length === 1 ? "" : "s"} could not be closed safely and ${left.length === 1 ? "was" : "were"} left open`)
      await client.close()
    },
  }
}
