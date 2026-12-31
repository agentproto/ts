import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { configDir } from "./paths.js"
import { isRecord } from "./parse.js"
import { readJsonServerMap } from "./read.js"

const jsonLocation = (id: string, file: string): McpConfigLocation => ({
  id,
  keyPath: ["mcp", "servers"],
  path: ctx => join(configDir(ctx), "opencode", file),
})

const locations: McpConfigLocation[] = [
  jsonLocation("json", "opencode.json"),
  jsonLocation("jsonc", "opencode.jsonc"),
]

function openCodeServerMap(root: Record<string, unknown>): unknown {
  const mcp = root.mcp
  if (!isRecord(mcp)) return undefined
  // Current config shape: `mcp.servers`. Accept the direct `mcp.<name>`
  // map too (other OpenCode releases/tools write it).
  if (isRecord(mcp.servers)) return mcp.servers
  const entries = Object.values(mcp)
  return entries.every(v => isRecord(v) && (typeof v.type === "string" || "command" in v || "url" in v || "serverUrl" in v))
    ? mcp
    : undefined
}

export const openCodeSource: McpSourceDefinition = {
  id: "opencode",
  displayName: "OpenCode",
  family: "agent program",
  locations: {
    macos: locations,
    linux: locations,
    windows: locations,
  },
  read: ({ source, location, path, warn }) =>
    readJsonServerMap({
      source: source.id,
      path,
      keyPath: location.keyPath,
      warn,
      scope: location.scope,
      mapFromRoot: openCodeServerMap,
    }),
}
