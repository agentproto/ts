import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { homePath } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const globalLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcpServers"],
  path: ctx => homePath(ctx, ".gemini", "config", "mcp_config.json"),
}

export const antigravitySource: McpSourceDefinition = {
  id: "antigravity",
  displayName: "Google Antigravity",
  family: "editor",
  locations: {
    macos: [globalLocation],
    linux: [globalLocation],
    windows: [globalLocation],
  },
  read: ({ source, location, path, warn }) =>
    readJsonServerMap({
      source: source.id,
      path,
      keyPath: location.keyPath,
      warn,
      scope: location.scope,
    }),
}
