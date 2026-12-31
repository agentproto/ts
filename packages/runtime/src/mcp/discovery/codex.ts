import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { readCodexMcpServers } from "../../config/codex-config.js"
import { homePath } from "./paths.js"
import { entriesFromServerMap } from "./read.js"

const configLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcp_servers"],
  path: ctx => homePath(ctx, ".codex", "config.toml"),
}

export const codexSource: McpSourceDefinition = {
  id: "codex",
  displayName: "Codex",
  family: "agent program",
  countsAsLaunchApproval: true,
  locations: {
    macos: [configLocation],
    linux: [configLocation],
    windows: [configLocation],
  },
  read: async ({ source, location, path, warn }) => {
    let map: Record<string, unknown>
    try {
      map = await readCodexMcpServers(path)
    } catch (err) {
      warn(`${source.id}: read ${path} — ${(err as Error).message}`)
      return []
    }
    return entriesFromServerMap({
      source: source.id,
      scope: location.scope ?? "global",
      map,
      strict: source.countsAsLaunchApproval === true,
    })
  },
}
