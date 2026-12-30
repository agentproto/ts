import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { appDataDir, configDir, macAppSupportDir } from "./paths.js"
import { readJsonServerMap } from "./read.js"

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
    macos: [macProfile],
    linux: [linuxProfile],
    windows: [winProfile],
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
