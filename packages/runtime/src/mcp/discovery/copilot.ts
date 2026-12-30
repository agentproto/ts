import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { copilotHomeDir } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const globalLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcpServers"],
  path: ctx => join(copilotHomeDir(ctx), "mcp-config.json"),
}

export const copilotSource: McpSourceDefinition = {
  id: "copilot",
  displayName: "GitHub Copilot CLI",
  family: "agent program",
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
