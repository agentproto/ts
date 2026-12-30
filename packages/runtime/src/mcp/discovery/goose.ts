import { promises as fs } from "node:fs"
import { join } from "node:path"
import type { McpConfigLocation, McpSourceDefinition } from "./contract.js"
import { appDataDir, configDir } from "./paths.js"
import { isRecord, parseMcpServerEntry, stringifyValues } from "./parse.js"
import { parseSimpleYaml } from "./yaml.js"

const macos = (): McpConfigLocation => ({
  id: "global",
  keyPath: ["extensions"],
  path: ctx => join(configDir(ctx), "goose", "config.yaml"),
})
const linux = macos
const windows = (): McpConfigLocation => ({
  id: "global",
  keyPath: ["extensions"],
  path: ctx => join(appDataDir(ctx), "Block", "goose", "config", "config.yaml"),
})

function normalizeGooseEntry(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const type = typeof raw.type === "string" ? raw.type : ""
  if (type === "builtin" || type === "platform") return undefined
  if (type === "streamable_http" || (type === "" && typeof raw.uri === "string")) {
    if (typeof raw.uri !== "string" && typeof raw.url !== "string") return undefined
    return {
      type: "http",
      ...(typeof raw.uri === "string" ? { url: raw.uri } : typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(isRecord(raw.headers) ? { headers: raw.headers } : {}),
    }
  }
  if (type === "stdio" || (type === "" && (typeof raw.cmd === "string" || typeof raw.command === "string"))) {
    const command = typeof raw.cmd === "string" ? raw.cmd : typeof raw.command === "string" ? raw.command : undefined
    if (command === undefined) return undefined
    const env: Record<string, string> = {
      ...(isRecord(raw.env) ? stringifyValues(raw.env) : {}),
      ...(isRecord(raw.envs) ? stringifyValues(raw.envs) : {}),
    }
    if (Array.isArray(raw.env_keys)) {
      for (const key of raw.env_keys) {
        if (typeof key === "string" && env[key] === undefined) env[key] = `\${${key}}`
      }
    }
    return {
      type: "stdio",
      command,
      ...(Array.isArray(raw.args) ? { args: raw.args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    }
  }
  return undefined
}

export const gooseSource: McpSourceDefinition = {
  id: "goose",
  displayName: "Goose",
  family: "agent program",
  locations: {
    macos: [macos()],
    linux: [linux()],
    windows: [windows()],
  },
  read: async ({ source, location, path, warn }) => {
    let raw: string
    try {
      raw = await fs.readFile(path, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
      warn(`${source.id}: read ${path} — ${(err as Error).message}`)
      return []
    }
    let root: Record<string, unknown>
    try {
      root = parseSimpleYaml(raw)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const line = /\bline\s+(\d+)\b/i.exec(message)?.[1]
      warn(`${source.id}: invalid YAML ${path}${line ? ` (line ${line})` : ""}`)
      return []
    }
    const extensions = root.extensions
    if (!isRecord(extensions)) return []
    const out = []
    for (const [name, value] of Object.entries(extensions)) {
      if (!isRecord(value)) continue
      const normalized = normalizeGooseEntry(value)
      if (!normalized) continue
      const mcp = parseMcpServerEntry({
        source: source.id,
        scope: location.scope ?? "global",
        name,
        raw: normalized,
      })
      if (mcp) out.push(mcp)
    }
    return out
  },
}
