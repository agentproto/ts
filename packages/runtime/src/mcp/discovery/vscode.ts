import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { appDataDir, configDir, copilotHomeDir, macAppSupportDir } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const copilotLocation: McpConfigLocation = {
  id: "copilot",
  keyPath: ["mcpServers"],
  path: ctx => join(copilotHomeDir(ctx), "mcp-config.json"),
}

const profileLocation = (id: string, path: McpConfigLocation["path"]): McpConfigLocation => ({
  id,
  keyPath: ["servers"],
  path,
})

const macProfile = profileLocation("profile", ctx => join(macAppSupportDir(ctx), "Code", "User", "mcp.json"))
const linuxProfile = profileLocation("profile", ctx => join(configDir(ctx), "Code", "User", "mcp.json"))
const winProfile = profileLocation("profile", ctx => join(appDataDir(ctx), "Code", "User", "mcp.json"))

export const vscodeSource: McpSourceDefinition = {
  id: "vscode",
  displayName: "VS Code",
  family: "editor",
  locations: {
    macos: [copilotLocation, macProfile],
    linux: [copilotLocation, linuxProfile],
    windows: [copilotLocation, winProfile],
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
