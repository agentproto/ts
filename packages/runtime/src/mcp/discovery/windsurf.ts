import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"

// Docs (2026-12-30): https://docs.devin.ai/windsurf/plugins/cascade/mcp
// Cortex-managed: ~/.config/devin/mcp_config.json (or $XDG_CONFIG_HOME/devin/mcp_config.json), Windows %AppData%/devin/mcp_config.json
// Editor discovery: ~/.codeium/windsurf/mcp_config.json (stable) and ~/.codeium/windsurf-next/mcp_config.json (Next); key mcpServers
import { appDataDir, configDir, homePath } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const cortexLocation = (platform: "macos" | "linux" | "windows"): McpConfigLocation => ({
  id: "cortex",
  keyPath: ["mcpServers"],
  path: ctx =>
    platform === "windows"
      ? join(appDataDir(ctx), "devin", "mcp_config.json")
      : join(configDir(ctx), "devin", "mcp_config.json"),
})

const codeiumLocation = (id: "stable" | "next", dir: string): McpConfigLocation => ({
  id,
  keyPath: ["mcpServers"],
  path: ctx => homePath(ctx, ".codeium", dir, "mcp_config.json"),
})

const stable = (): McpConfigLocation => codeiumLocation("stable", "windsurf")
const next = (): McpConfigLocation => codeiumLocation("next", "windsurf-next")

export const windsurfSource: McpSourceDefinition = {
  id: "windsurf",
  displayName: "Devin Desktop (formerly Windsurf)",
  family: "editor",
  locations: {
    macos: [cortexLocation("macos"), stable(), next()],
    linux: [cortexLocation("linux"), stable(), next()],
    windows: [cortexLocation("windows"), stable(), next()],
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
