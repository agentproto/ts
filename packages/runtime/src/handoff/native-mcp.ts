/**
 * MCP servers a harness reads from its OWN user-level config (not mounted by
 * the daemon), so a handoff can mount them on the successor's harness. This
 * is the harness's global config, not a session's isolated config dir.
 *
 * - codex: `[mcp_servers.<name>]` tables of `$CODEX_HOME/config.toml`
 * - claude-code: `mcpServers` of `~/.claude.json` (user level and the
 *   project entry for the session's cwd)
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AcpMcpServer } from "@agentproto/acp"

/** Harnesses whose spawn takes extra `mcpServers` entries. */
export const NATIVE_MCP_TARGETS: ReadonlySet<string> = new Set(["claude-code", "codex"])

export type McpTransport = AcpMcpServer["transport"]

/**
 * Filter MCP servers the target harness cannot carry, by transport.
 * When `supportedTransports` is undefined, no restriction is declared and
 * all servers are kept (existing behavior preserved). When `strict` is
 * true and any server would be dropped, the result carries a refusal
 * instead of a silent drop.
 */
export function filterMcpServersForTarget(opts: {
  servers: readonly AcpMcpServer[]
  toHarness: string
  supportedTransports: readonly McpTransport[] | undefined
  strict?: boolean
  source: "mounted" | "native"
}): { kept: AcpMcpServer[]; dropped: AcpMcpServer[]; warnings: string[]; refused?: string } {
  const supported = opts.supportedTransports
  if (!supported) return { kept: [...opts.servers], dropped: [], warnings: [] }
  const allowed = new Set<McpTransport>(supported)
  const kept: AcpMcpServer[] = []
  const dropped: AcpMcpServer[] = []
  for (const s of opts.servers) {
    if (allowed.has(s.transport)) kept.push(s)
    else dropped.push(s)
  }
  if (dropped.length === 0) return { kept, dropped, warnings: [] }
  const names = dropped.map(s => `${s.name} (${s.transport})`).join(", ")
  const msg =
    `${opts.source} MCP server(s) NOT carried to ${opts.toHarness} because the target does not support their transport: ${names}.`
  if (opts.strict) {
    return { kept, dropped, warnings: [], refused: msg + " Re-run without strict MCP transport filtering to drop them with a warning." }
  }
  return { kept, dropped, warnings: [msg] }
}

export interface NativeMcpRead {
  servers: AcpMcpServer[]
}

export type NativeMcpReader = (harness: string, cwd: string | undefined) => Promise<NativeMcpRead>

const stripQuotes = (s: string): string => s.trim().replace(/^["']|["']$/g, "")

// Bounded guarantee: scalars and single-line arrays of double-quoted strings.
// Single-quoted literals containing `"` and multi-line arrays are not handled.
function parseTomlValue(raw: string): unknown {
  const v = raw.trim()
  if (v.startsWith("[")) {
    try {
      return JSON.parse(v.replace(/'/g, '"'))
    } catch {
      return undefined
    }
  }
  if (v === "true") return true
  if (v === "false") return false
  return stripQuotes(v)
}

/** Minimal reader for the `mcp_servers` tables of a codex config. */
export function parseCodexMcpServers(toml: string): AcpMcpServer[] {
  const tables = new Map<string, { fields: Record<string, unknown>; env: Record<string, string> }>()
  let current: { fields: Record<string, unknown>; env: Record<string, string> } | undefined
  let inEnv = false
  for (const line of toml.split("\n")) {
    const t = line.trim()
    if (!t || t.startsWith("#")) continue
    const header = /^\[([^\]]+)\]$/.exec(t)
    if (header) {
      const parts = header[1]!.split(".").map(stripQuotes)
      if (parts[0] === "mcp_servers" && parts[1] && (parts.length === 2 || (parts.length === 3 && parts[2] === "env"))) {
        let entry = tables.get(parts[1])
        if (!entry) tables.set(parts[1], (entry = { fields: {}, env: {} }))
        current = entry
        inEnv = parts.length === 3
      } else current = undefined
      continue
    }
    if (!current) continue
    const eq = t.indexOf("=")
    if (eq < 0) continue
    const key = stripQuotes(t.slice(0, eq))
    const value = parseTomlValue(t.slice(eq + 1))
    if (inEnv) {
      if (typeof value === "string") current.env[key] = value
    } else current.fields[key] = value
  }
  const out: AcpMcpServer[] = []
  for (const [name, { fields, env }] of tables) {
    if (fields.enabled === false) continue
    if (typeof fields.url === "string") out.push({ name, transport: "http", ref: fields.url })
    else if (typeof fields.command === "string") {
      out.push({
        name,
        transport: "stdio",
        ref: fields.command,
        ...(Array.isArray(fields.args) ? { args: fields.args.map(String) } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      })
    }
  }
  return out
}

function claudeEntries(map: unknown): AcpMcpServer[] {
  if (!map || typeof map !== "object") return []
  const out: AcpMcpServer[] = []
  for (const [name, raw] of Object.entries(map as Record<string, Record<string, unknown>>)) {
    if (!raw || typeof raw !== "object") continue
    if (typeof raw.url === "string") {
      out.push({
        name,
        transport: raw.type === "sse" ? "sse" : "http",
        ref: raw.url,
        ...(raw.headers && typeof raw.headers === "object" ? { headers: raw.headers as Record<string, string> } : {}),
      })
    } else if (typeof raw.command === "string") {
      out.push({
        name,
        transport: "stdio",
        ref: raw.command,
        ...(Array.isArray(raw.args) ? { args: raw.args.map(String) } : {}),
        ...(raw.env && typeof raw.env === "object" ? { env: raw.env as Record<string, string> } : {}),
      })
    }
  }
  return out
}

export const readNativeMcpServers: NativeMcpReader = async (harness, cwd) => {
  try {
    if (harness === "codex") {
      const home = process.env.CODEX_HOME || join(homedir(), ".codex")
      return { servers: parseCodexMcpServers(await readFile(join(home, "config.toml"), "utf8")) }
    }
    if (harness === "claude-code") {
      const cfg = JSON.parse(await readFile(join(homedir(), ".claude.json"), "utf8")) as {
        mcpServers?: unknown
        projects?: Record<string, { mcpServers?: unknown } | undefined>
      }
      const project = cwd ? cfg.projects?.[cwd]?.mcpServers : undefined
      return { servers: [...claudeEntries(cfg.mcpServers), ...claudeEntries(project)] }
    }
  } catch {
    // no readable config: nothing native to carry
  }
  return { servers: [] }
}

/** Decide what of the source harness's native servers goes to the target. */
export async function carryNativeMcp(opts: {
  fromHarness: string
  toHarness: string
  cwd: string | undefined
  existing: readonly AcpMcpServer[] | undefined
  read?: NativeMcpReader
  /** Target harness's declared MCP transport support; undefined = no restriction. */
  supportedTransports?: readonly McpTransport[]
  /** When true, refuse instead of dropping incompatible servers. */
  strictMcp?: boolean
}): Promise<{ mounts: AcpMcpServer[]; warnings: string[]; refused?: string }> {
  if (opts.fromHarness === opts.toHarness) return { mounts: [], warnings: [] }
  const taken = new Set((opts.existing ?? []).map(s => s.name))
  const native = (await (opts.read ?? readNativeMcpServers)(opts.fromHarness, opts.cwd)).servers.filter(
    s => !taken.has(s.name),
  )
  if (native.length === 0) return { mounts: [], warnings: [] }
  if (!NATIVE_MCP_TARGETS.has(opts.toHarness)) {
    return {
      mounts: [],
      warnings: [
        `${opts.fromHarness} native MCP servers NOT carried to ${opts.toHarness} (it takes no extra MCP mounts): ` +
          `${native.map(s => s.name).join(", ")}.`,
      ],
    }
  }
  const filtered = filterMcpServersForTarget({
    servers: native,
    toHarness: opts.toHarness,
    supportedTransports: opts.supportedTransports,
    strict: opts.strictMcp,
    source: "native",
  })
  if (filtered.refused) return { mounts: [], warnings: [], refused: filtered.refused }
  if (filtered.kept.length === 0) {
    return { mounts: [], warnings: filtered.warnings }
  }
  const warnings = [...filtered.warnings]
  warnings.push(`carried ${filtered.kept.length} ${opts.fromHarness} native MCP server(s) to ${opts.toHarness}: ${filtered.kept.map(s => s.name).join(", ")}.`)
  return { mounts: filtered.kept, warnings }
}
