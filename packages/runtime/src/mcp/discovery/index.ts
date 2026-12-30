/**
 * Discover MCP servers already configured in the user's local agent tooling
 * and editors, through a registry of source definitions. Each source owns its
 * per-OS config locations and reader; one missing, unreadable or malformed
 * file only hides that source's entries.
 */

import { homedir } from "node:os"
import { resolve as resolvePath } from "node:path"
import {
  loadWorkspacesConfig,
  type WorkspaceEntry,
} from "../../config/workspaces-config.js"
import type { McpPlatform, McpSourceContext } from "./contract.js"
import type { DiscoveredMcp } from "./parse.js"
import { parseMcpServerEntry } from "./parse.js"
import { mcpPlatform } from "./paths.js"
import { entriesFromServerMap, readJsonObject } from "./read.js"
import { MCP_SOURCES } from "./registry.js"

export type {
  McpConfigLocation,
  McpPlatform,
  McpSourceContext,
  McpSourceDefinition,
  McpSourceFamily,
  McpSourceReadInput,
} from "./contract.js"
export type { DiscoveredMcp } from "./parse.js"
export { parseMcpServerEntry } from "./parse.js"
export { MCP_SOURCES, MCP_SOURCE_IDS, getMcpSource, isMcpSourceId, isEditorSource, mcpSourcePaths } from "./registry.js"
export { redactArgs, redactDiscoveredMcp, redactDiscoveredMcps, redactUrl } from "./redact.js"
export { parseSimpleYaml } from "./yaml.js"

export interface DiscoverMcpsOptions {
  /** Override the home dir — handy for tests that pin a tmpdir. */
  home?: string
  /** `false`: leave the editors' own configuration files unread. */
  editors?: boolean
  /** `true`: read only sources that count as harness launch approval (claude-code, codex). */
  launchApprovalOnly?: boolean
  /** Override the OS layout (defaults to the current platform). */
  platform?: McpPlatform
  /** Override environment lookups for config dirs. When `home` is given and
   *  this is omitted, `{}` is used so tests never consult real user env vars. */
  env?: Readonly<Record<string, string | undefined>>
}

export async function discoverMcps(
  opts: DiscoverMcpsOptions = {}
): Promise<DiscoveredMcp[]> {
  const explicitHome = opts.home !== undefined
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? mcpPlatform()
  const env = opts.env ?? (explicitHome ? {} : process.env)
  const ctx: McpSourceContext = { home, platform, env }
  const errors: string[] = []
  const warn = (message: string): void => {
    errors.push(message)
  }

  const batches: Array<Promise<DiscoveredMcp[]>> = []
  for (const source of MCP_SOURCES) {
    if (opts.editors === false && source.family === "editor") continue
    if (opts.launchApprovalOnly && !source.countsAsLaunchApproval) continue
    for (const location of source.locations[platform]) {
      const path = location.path(ctx)
      batches.push(
        source
          .read({ source, location, path, ctx, warn })
          .catch(err => {
            warn(`${source.id}: read ${path} — ${err instanceof Error ? err.message : String(err)}`)
            return []
          }),
      )
    }
  }
  if (!opts.launchApprovalOnly) batches.push(scanRegisteredWorkspaces(ctx, warn, explicitHome))

  const out: DiscoveredMcp[] = []
  for (const rows of await Promise.all(batches)) out.push(...rows)

  // De-dupe identical entries that show up in multiple locations/scopes
  // (e.g. user copied a project entry to global) — keep the first occurrence.
  const seen = new Set<string>()
  const dedup: DiscoveredMcp[] = []
  for (const m of out) {
    const key = `${m.source}:${m.scope}:${m.name}`
    if (seen.has(key)) continue
    seen.add(key)
    dedup.push(m)
  }
  if (errors.length > 0) {
    for (const error of errors) console.warn(`[mcp-discovery] ${error}`)
  }
  return dedup.sort((a, b) => {
    if (a.source !== b.source) return a.source.localeCompare(b.source)
    if (a.scope !== b.scope) return a.scope.localeCompare(b.scope)
    return a.name.localeCompare(b.name)
  })
}

/**
 * Per-workspace scan — for each registered workspace, look at the common
 * per-project MCP locations (.mcp.json, .cursor/mcp.json, .vscode/mcp.json).
 */
async function scanRegisteredWorkspaces(
  ctx: McpSourceContext,
  warn: (message: string) => void,
  explicitHome: boolean,
): Promise<DiscoveredMcp[]> {
  let workspaces: WorkspaceEntry[] = []
  try {
    const cfg = await loadWorkspacesConfig(
      explicitHome ? resolvePath(ctx.home, ".agentproto", "workspaces.json") : undefined,
    )
    workspaces = cfg.workspaces
  } catch (err) {
    warn(`workspaces: load failed — ${(err as Error).message}`)
    return []
  }
  const results = await Promise.all(
    workspaces.map(async ws => {
      const out: DiscoveredMcp[] = []
      const candidates: Array<{ path: string; map: (root: Record<string, unknown>) => unknown }> = [
        { path: resolvePath(ws.path, ".mcp.json"), map: root => root.mcpServers },
        { path: resolvePath(ws.path, ".cursor", "mcp.json"), map: root => root.mcpServers },
        // VS Code's workspace file uses `servers`; accept the portable
        // `mcpServers` spelling too for hand-written files.
        { path: resolvePath(ws.path, ".vscode", "mcp.json"), map: root => root.servers ?? root.mcpServers },
      ]
      for (const candidate of candidates) {
        const root = await readJsonObject(candidate.path, `workspace ${ws.slug}`, warn)
        if (!root) continue
        out.push(
          ...entriesFromServerMap({
            source: "workspace",
            scope: `workspace:${ws.slug}`,
            map: candidate.map(root),
          }),
        )
      }
      return out
    }),
  )
  return results.flat()
}

