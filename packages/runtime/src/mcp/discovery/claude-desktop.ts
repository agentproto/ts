import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { appDataDir, configDir, macAppSupportDir } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const location = (id: string, path: McpConfigLocation["path"]): McpConfigLocation => ({
  id,
  keyPath: ["mcpServers"],
  path,
})

const macos = location("global", ctx => join(macAppSupportDir(ctx), "Claude", "claude_desktop_config.json"))
const linux = location("global", ctx => join(configDir(ctx), "Claude", "claude_desktop_config.json"))
const windows = location("global", ctx => join(appDataDir(ctx), "Claude", "claude_desktop_config.json"))

export const claudeDesktopSource: McpSourceDefinition = {
  id: "claude-desktop",
  displayName: "Claude Desktop",
  family: "agent program",
  locations: { macos: [macos], linux: [linux], windows: [windows] },
  read: ({ source, location: slot, path, warn }) =>
    readJsonServerMap({
      source: source.id,
      path,
      keyPath: slot.keyPath,
      warn,
      scope: slot.scope,
    }),
}
