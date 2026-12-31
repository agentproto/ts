import { promises as fs } from "node:fs"
import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { configDir } from "./paths.js"

// Docs (2026-12-30): https://goose-docs.ai/docs/guides/config-files
// Config: ~/.config/goose/config.yaml (key: extensions)
const globalLocation: McpConfigLocation = {
  id: "global",
  keyPath: ["extensions"],
  path: ctx => join(configDir(ctx), "goose", "config.yaml"),
}

export const gooseSource: McpSourceDefinition = {
  id: "goose",
  displayName: "Goose",
  family: "agent program",
  locations: {
    macos: [globalLocation],
    linux: [globalLocation],
    windows: [globalLocation],
  },
  read: async ({ source, location, path }) => {
    try {
      await fs.access(path)
    } catch {
      return []
    }
    return [
      {
        id: `${source.id}:${location.scope ?? "global"}:_detected`,
        source: source.id,
        scope: location.scope ?? "global",
        name: "(goose config detected)",
        type: "unknown",
        parseNote:
          "Goose config found but YAML parsing is not implemented. " +
          "Open the Goose config file to inspect MCP entries.",
      },
    ]
  },
}
