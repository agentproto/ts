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

const ENV_FLAGS = new Set(["-e", "--env", "--environment"])
const HEADER_FLAGS = new Set(["-H", "--header"])
const ENV_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_.-]*)=([\s\S]*)$/
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i
const URL_KEY = /^(?:key|sig|signature|auth|authorization|pass|pwd|session|jwt|code|secret|token|api[-_]?key)$/i

const isSensitiveUrlKey = (key: string): boolean => isSensitiveKey(key) || URL_KEY.test(key)

const looksLikeSecretValue = (value: string): boolean =>
  maskSecrets(value) !== value || /^(?:Bearer|Basic)\s+/i.test(value)

/** A long, random-looking path/query token; ordinary short words and slugs stay readable. */
function looksRandom(value: string): boolean {
  if (value.length < 16) return false
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(value)) return false
  const hasLower = /[a-z]/.test(value)
  const hasUpper = /[A-Z]/.test(value)
  const hasDigit = /\d/.test(value)
  const hasSymbol = /[._~+/=-]/.test(value)
  if (hasDigit && (hasLower || hasUpper)) return true
  if (/^[A-Fa-f0-9]{24,}$/.test(value)) return true
  if (value.length >= 24 && [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length >= 2) return true
  return false
}

function redactPathSegments(pathname: string): { path: string; changed: boolean } {
  const segments = pathname.split("/")
  let previousKey: string | undefined
  let changed = false
  const redacted = segments.map(segment => {
    if (segment === "") {
      previousKey = undefined
      return segment
    }
    const eq = segment.indexOf("=")
    if (eq > 0) {
      const key = segment.slice(0, eq)
      const value = segment.slice(eq + 1)
      previousKey = undefined
      if (isSensitiveUrlKey(key) || looksLikeSecretValue(value) || looksRandom(value)) {
        changed = true
        return `${key}=${REDACTED}`
      }
      return segment
    }
    if (previousKey !== undefined && isSensitiveUrlKey(previousKey)) {
      previousKey = undefined
      changed = true
      return REDACTED
    }
    const decoded = (() => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })()
    previousKey = decoded
    if (looksLikeSecretValue(decoded) || looksRandom(decoded)) {
      changed = true
      return REDACTED
    }
    return segment
  })
  return { path: redacted.join("/"), changed }
}

function redactUrlFallback(raw: string): string {
  const withoutUserinfo = raw.replace(/(\/\/)[^/?#]*@/, `$1${REDACTED}@`)
  const cut = withoutUserinfo.search(/[?#]/)
  const base = cut >= 0 ? withoutUserinfo.slice(0, cut) : withoutUserinfo
  const suffix = cut >= 0 ? REDACTED : ""
  const scheme = base.indexOf("://")
  const pathStart = scheme >= 0 ? base.indexOf("/", scheme + 3) : base.indexOf("/")
  if (pathStart >= 0) {
    const prefix = base.slice(0, pathStart)
    const path = base.slice(pathStart)
    const redacted = redactPathSegments(path)
    return maskSecrets(prefix + redacted.path + suffix)
  }
  return maskSecrets(base + suffix)
}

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

    const queryKeys = [...new Set(parsed.searchParams.keys())]
    for (const key of queryKeys) {
      const values = parsed.searchParams.getAll(key)
      const sensitive = isSensitiveUrlKey(key) || values.some(value => looksLikeSecretValue(value) || looksRandom(value))
      if (!sensitive) continue
      parsed.searchParams.delete(key)
      for (const _value of values) parsed.searchParams.append(key, REDACTED)
      changed = true
    }

    if (parsed.pathname && parsed.pathname !== "/") {
      const redacted = redactPathSegments(parsed.pathname)
      if (redacted.changed) {
        parsed.pathname = redacted.path
        changed = true
      }
    }

    if (parsed.hash && parsed.hash.length > 1) {
      parsed.hash = REDACTED
      changed = true
    }
    if (changed) out = parsed.toString()
  } catch {
    // Not a parseable URL: hide the userinfo/query/fragment and token shapes.
    return redactUrlFallback(url)
  }
  return maskSecrets(out)
}

/** Hide the value of one `NAME=value` assignment, keeping the name. */
function redactAssignment(raw: string): string {
  const match = ENV_ASSIGNMENT.exec(raw)
  if (!match) return REDACTED
  return `${match[1]}=${match[2] === "" ? "" : REDACTED}`
}

/** Hide the value of one `Header: value` pair, keeping the header name. */
function redactHeader(raw: string): string {
  const colon = raw.indexOf(":")
  if (colon <= 0) return REDACTED
  const name = raw.slice(0, colon)
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name.trim())) return REDACTED
  return `${name.trim()}: ${REDACTED}`
}

export function redactArgs(args: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (ENV_FLAGS.has(arg)) {
      out.push(arg)
      if (i + 1 < args.length) out.push(redactAssignment(args[++i]!))
      continue
    }
    if (arg.startsWith("--env=") || arg.startsWith("--environment=")) {
      const eq = arg.indexOf("=")
      out.push(`${arg.slice(0, eq + 1)}${redactAssignment(arg.slice(eq + 1))}`)
      continue
    }
    if (arg.startsWith("-e") && arg.length > 2) {
      out.push(`-e${redactAssignment(arg.slice(2))}`)
      continue
    }
    if (HEADER_FLAGS.has(arg)) {
      out.push(arg)
      if (i + 1 < args.length) out.push(redactHeader(args[++i]!))
      continue
    }
    if (arg.startsWith("--header=")) {
      out.push(`--header=${redactHeader(arg.slice("--header=".length))}`)
      continue
    }
    if (arg.startsWith("-H") && arg.length > 2) {
      out.push(`-H${redactHeader(arg.slice(2))}`)
      continue
    }
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=")
      const name = (eq >= 0 ? arg.slice(0, eq) : arg).replace(/^-+/, "")
      if (isSensitiveKey(name)) {
        if (eq >= 0) out.push(`${arg.slice(0, eq + 1)}${REDACTED}`)
        else {
          out.push(arg)
          if (i + 1 < args.length) out.push(REDACTED), i++
        }
        continue
      }
    }
    if (ENV_ASSIGNMENT.test(arg)) {
      out.push(redactAssignment(arg))
      continue
    }
    out.push(URL_SCHEME.test(arg) ? redactUrl(arg) : maskSecrets(arg))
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

/** A copy of an imported MCP entry whose snapshot is safe for a tool/HTTP answer. */
export function redactImportedMcp<T extends { snapshot: DiscoveredMcp }>(entry: T): T {
  return { ...entry, snapshot: redactDiscoveredMcp(entry.snapshot) }
}

export const redactImportedMcps = <T extends { snapshot: DiscoveredMcp }>(entries: readonly T[]): T[] =>
  entries.map(redactImportedMcp)
