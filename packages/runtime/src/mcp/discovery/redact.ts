/**
 * Tool-answer projection of a discovered server: names/keys stay, secret
 * values do not. `discoverMcps()` itself keeps the real values for launch
 * approval and import; only copies crossing a tool/HTTP answer boundary pass
 * through here.
 */

import { isSensitiveKey, REDACTED } from "../../approvals/masked-preview.js"
import { maskSecrets } from "../../approvals/mask-secrets.js"
import type { DiscoveredMcp } from "./parse.js"

const hideRecordValues = (record: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.keys(record).map(key => [key, REDACTED]))

export function redactUrl(url: string): string {
  let out = url
  try {
    const parsed = new URL(url)
    let changed = false
    if (parsed.username || parsed.password) {
      parsed.username = ""
      parsed.password = ""
      changed = true
    }
    const keys = [...new Set(parsed.searchParams.keys())]
    for (const key of keys) {
      if (!isSensitiveKey(key)) continue
      const values = parsed.searchParams.getAll(key)
      parsed.searchParams.delete(key)
      for (const _value of values) parsed.searchParams.append(key, REDACTED)
      changed = true
    }
    if (changed) out = parsed.toString()
  } catch {
    // Not a parseable URL: fall through to token-shape masking below.
  }
  return maskSecrets(out)
}

export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = []
  let hideNext = false
  for (const arg of args) {
    if (hideNext) {
      hideNext = false
      out.push(REDACTED)
      continue
    }
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=")
      const name = (eq >= 0 ? arg.slice(0, eq) : arg).replace(/^-+/, "")
      if (isSensitiveKey(name)) {
        if (eq >= 0) out.push(`${arg.slice(0, eq + 1)}${REDACTED}`)
        else {
          out.push(arg)
          hideNext = true
        }
        continue
      }
    }
    out.push(/^https?:\/\//i.test(arg) ? redactUrl(arg) : maskSecrets(arg))
  }
  return out
}

/** A copy of a discovered MCP safe to return in a tool/HTTP answer. */
export function redactDiscoveredMcp(mcp: DiscoveredMcp): DiscoveredMcp {
  const out: DiscoveredMcp = { ...mcp }
  if (out.command !== undefined) out.command = maskSecrets(out.command)
  if (out.args !== undefined) out.args = redactArgs(out.args)
  if (out.cwd !== undefined) out.cwd = maskSecrets(out.cwd)
  if (out.env !== undefined) out.env = hideRecordValues(out.env)
  if (out.url !== undefined) out.url = redactUrl(out.url)
  if (out.headers !== undefined) out.headers = hideRecordValues(out.headers)
  if (out.tags !== undefined) out.tags = out.tags.map(maskSecrets)
  if (out.parseNote !== undefined) out.parseNote = maskSecrets(out.parseNote)
  return out
}

export const redactDiscoveredMcps = (mcps: readonly DiscoveredMcp[]): DiscoveredMcp[] =>
  mcps.map(redactDiscoveredMcp)
