import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { homePath } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const mcpJsonLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcpServers"],
  path: ctx => homePath(ctx, ".cursor", "mcp.json"),
}

export const cursorSource: McpSourceDefinition = {
  id: "cursor",
  displayName: "Cursor",
  family: "editor",
  locations: {
    macos: [mcpJsonLocation],
    linux: [mcpJsonLocation],
    windows: [mcpJsonLocation],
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
