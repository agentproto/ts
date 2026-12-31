import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { appDataDir, configDir } from "./paths.js"
import { readJsonServerMap } from "./read.js"

const settings = (id: string, path: McpConfigLocation["path"]): McpConfigLocation => ({
  id,
  keyPath: ["context_servers"],
  path,
})

const mac = settings("global", ctx => join(configDir(ctx), "zed", "settings.json"))
const linux = settings("global", ctx => join(configDir(ctx), "zed", "settings.json"))
const win = settings("global", ctx => join(appDataDir(ctx), "Zed", "settings.json"))

export const zedSource: McpSourceDefinition = {
  id: "zed",
  displayName: "Zed",
  family: "editor",
  locations: {
    macos: [mac],
    linux: [linux],
    windows: [win],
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
