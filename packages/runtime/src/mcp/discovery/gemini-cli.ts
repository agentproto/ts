import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { homePath } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const settingsLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["mcpServers"],
  path: ctx => homePath(ctx, ".gemini", "settings.json"),
}

export const geminiCliSource: McpSourceDefinition = {
  id: "gemini-cli",
  displayName: "Gemini CLI",
  family: "agent program",
  locations: {
    macos: [settingsLocation],
    linux: [settingsLocation],
    windows: [settingsLocation],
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
