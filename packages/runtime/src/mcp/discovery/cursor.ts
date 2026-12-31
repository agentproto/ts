import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"

// Docs (2026-12-30): https://cursor.com/docs/mcp
// Global config: ~/.cursor/mcp.json (key: mcpServers)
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
