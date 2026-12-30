import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { homePath } from "./paths.js"
import { isRecord } from "./parse.js"
import { entriesFromServerMap, readJsonObject } from "./read.js"

const claudeJsonLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcpServers"],
  path: ctx => homePath(ctx, ".claude.json"),
}

export const claudeCodeSource: McpSourceDefinition = {
  id: "claude-code",
  displayName: "Claude Code",
  family: "agent program",
  countsAsLaunchApproval: true,
  locations: {
    macos: [claudeJsonLocation],
    linux: [claudeJsonLocation],
    windows: [claudeJsonLocation],
  },
  read: async ({ source, location, path, warn }) => {
    const root = await readJsonObject(path, source.id, warn)
    if (!root) return []
    const out = entriesFromServerMap({
      source: source.id,
      scope: location.scope ?? "global",
      map: root.mcpServers,
      strict: source.countsAsLaunchApproval === true,
    })
    if (isRecord(root.projects)) {
      for (const [projectPath, project] of Object.entries(root.projects)) {
        if (!isRecord(project)) continue
        out.push(
          ...entriesFromServerMap({
            source: source.id,
            scope: `project:${projectPath}`,
            map: project.mcpServers,
            strict: source.countsAsLaunchApproval === true,
          }),
        )
      }
    }
    return out
  },
}
