/** Shared file readers for discovery sources: JSON/JSONC, key paths, and error isolation. */

import { promises as fs } from "node:fs"
import type { DiscoveredMcp } from "./parse.js"
import { isRecord, parseMcpServerEntry } from "./parse.js"

/** Remove `//` / block comments and trailing commas without touching string contents. */
export function stripJsonc(text: string): string {
  let noComments = ""
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]!
    if (inString) {
      noComments += ch
      if (ch === "\\" && i + 1 < text.length) {
        noComments += text[++i]!
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      i++
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") noComments += "\n"
        i++
      }
      i += 2
      continue
    }
    noComments += ch
    i++
  }

  let out = ""
  let inStr = false
  for (let j = 0; j < noComments.length; j++) {
    const ch = noComments[j]!
    if (inStr) {
      out += ch
      if (ch === "\\" && j + 1 < noComments.length) {
        out += noComments[++j]!
      } else if (ch === '"') {
        inStr = false
      }
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === ",") {
      let k = j + 1
      while (k < noComments.length && /\s/.test(noComments[k]!)) k++
      if (noComments[k] === "}" || noComments[k] === "]") continue
    }
    out += ch
  }
  return out
}

export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return JSON.parse(stripJsonc(text))
  }
}

export function valueAtKeyPath(root: unknown, keys: readonly string[]): unknown {
  let current: unknown = root
  for (const key of keys) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

function jsonErrorPosition(err: unknown, raw: string): string {
  const message = err instanceof Error ? err.message : String(err)
  const m = /position\s+(\d+)/i.exec(message)
  if (m) {
    const pos = Number(m[1])
    if (Number.isFinite(pos) && pos >= 0) {
      let line = 1
      let col = 1
      for (let i = 0; i < Math.min(pos, raw.length); i++) {
        if (raw[i] === "\n") {
          line++
          col = 1
        } else {
          col++
        }
      }
      return ` (line ${line}, column ${col})`
    }
  }
  const lineCol = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message)
  if (lineCol) return ` (line ${lineCol[1]}, column ${lineCol[2]})`
  return ""
}

/**
 * Read a JSON/JSONC object. Missing file → undefined (no warning). Read or
 * parse failure → undefined after reporting a private path/parse diagnostic.
 */
export async function readJsonObject(
  path: string,
  source: string,
  warn: (message: string) => void,
): Promise<Record<string, unknown> | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    warn(`${source}: read ${path} — ${(err as Error).message}`)
    return undefined
  }
  let parsed: unknown
  try {
    parsed = parseJsonc(raw)
  } catch (err) {
    warn(`${source}: invalid JSON ${path}${jsonErrorPosition(err, raw)}`)
    return undefined
  }
  return isRecord(parsed) ? parsed : undefined
}

export function entriesFromServerMap(args: {
  source: string
  scope: string
  map: unknown
  strict?: boolean
  normalize?: (raw: unknown) => unknown
}): DiscoveredMcp[] {
  if (!isRecord(args.map)) return []
  const out: DiscoveredMcp[] = []
  for (const [name, raw] of Object.entries(args.map)) {
    const normalized = args.normalize ? args.normalize(raw) : raw
    if (normalized === undefined) continue
    const mcp = parseMcpServerEntry({ source: args.source, scope: args.scope, name, raw: normalized, strict: args.strict })
    if (mcp) out.push(mcp)
  }
  return out
}

/** Read one JSON/JSONC server map at a source location. */
export async function readJsonServerMap(input: {
  source: string
  path: string
  keyPath: readonly string[]
  scope?: string
  strict?: boolean
  warn: (message: string) => void
  normalize?: (raw: unknown) => unknown
  mapFromRoot?: (root: Record<string, unknown>) => unknown
}): Promise<DiscoveredMcp[]> {
  const root = await readJsonObject(input.path, input.source, input.warn)
  if (!root) return []
  const map = input.mapFromRoot ? input.mapFromRoot(root) : valueAtKeyPath(root, input.keyPath)
  return entriesFromServerMap({
    source: input.source,
    scope: input.scope ?? "global",
    map,
    strict: input.strict,
    ...(input.normalize ? { normalize: input.normalize } : {}),
  })
}
