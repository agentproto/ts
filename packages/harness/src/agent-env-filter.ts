/**
 * What an agent's process inherits of the daemon's environment.
 *
 * The daemon is started from a shell that holds the operator's own keys
 * (cloud, registry, other model providers). An agent needs the ordinary
 * variables and the key of ITS model route, nothing else that looks like a
 * secret. What a session needs on top is declared (`agent_start` secrets,
 * project settings) and arrives through `opts.env`, which is applied after
 * this filter and is never touched by it.
 *
 * Three modes: `on` removes the foreign secret-looking names, `observe` only
 * reports them, `off` does nothing. A fresh install starts in `on`; an install
 * that already ran sessions starts in `observe`, so no running workflow loses a
 * variable it silently relied on. Only NAMES are ever reported, never values.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { ambientKeyNames } from "./ambient-key-names.js"
import { modelProvider } from "./model-provider.js"
import type { AgentCliDefinition } from "./types.js"

export type AgentEnvFilterMode = "on" | "observe" | "off"

export const AGENT_ENV_FILTER_ENV = "AGENTPROTO_AGENT_ENV_FILTER"
const MARKER_FILE = "agent-env-filter.json"
const EXISTING_INSTALL_AGE_MS = 24 * 60 * 60 * 1000

/** Names that look like a secret. Matched on the upper-cased name. */
const SECRET_NAME = /(?:API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|BEARER|AUTH[_-]?KEY|SESSION[_-]?KEY)|(?:_KEY|_KEY_ID|_PAT|_DSN|_CONNECTION_STRING)$|^(?:DATABASE|REDIS|MONGO|MONGODB|AMQP|POSTGRES|POSTGRESQL|MYSQL)_(?:URL|URI)$/
/** Look like a secret by name but are not: paths, sockets, counters, the daemon's own wiring. */
const NOT_SECRET = new Set([
  "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "XDG_SESSION_ID", "TERM_SESSION_ID", "KEYCHAIN_PATH",
  "NODE_AUTH_TOKEN_FILE", "GOOGLE_APPLICATION_CREDENTIALS", "AWS_SHARED_CREDENTIALS_FILE",
  "COLORTERM", "NODE_TLS_REJECT_UNAUTHORIZED",
])

export function looksLikeSecretName(name: string): boolean {
  const upper = name.toUpperCase()
  if (NOT_SECRET.has(upper)) return false
  // The daemon's own wiring for the session is set by the launch, not inherited.
  if (upper.startsWith("AGENTPROTO_")) return false
  if (/_(?:FILE|PATH|DIR)$/.test(upper)) return false
  return SECRET_NAME.test(upper)
}

export interface AgentEnvFilterResult {
  env: Record<string, string>
  /** Names that are (`on`) or would be (`observe`) removed. Never values. */
  flagged: string[]
  mode: AgentEnvFilterMode
}

export function filterAgentEnv(
  ambient: Readonly<Record<string, string>>,
  opts: { mode: AgentEnvFilterMode; keep?: Iterable<string> },
): AgentEnvFilterResult {
  if (opts.mode === "off") return { env: { ...ambient }, flagged: [], mode: "off" }
  const keep = new Set(opts.keep ?? [])
  const env: Record<string, string> = {}
  const flagged: string[] = []
  for (const [name, value] of Object.entries(ambient)) {
    if (!keep.has(name) && looksLikeSecretName(name)) {
      flagged.push(name)
      if (opts.mode === "on") continue
    }
    env[name] = value
  }
  return { env, flagged: flagged.sort(), mode: opts.mode }
}

/**
 * The names a spawn's own route legitimately finds in the ambient environment:
 * the same rule an app's session follows (`ambientKeyNames`) plus the bearer of
 * a subscription surface that is scoped to this route's provider (or to none).
 * A multi-provider CLI keeps its route's key only, never its whole key list.
 */
export function routeKeyNames(
  definition: AgentCliDefinition,
  input: { model?: unknown; routeKey?: string | undefined },
): string[] {
  const provider = modelProvider(definition, typeof input.model === "string" ? input.model : undefined)
  const names = new Set<string>(ambientKeyNames(definition, input.model, input.routeKey))
  if (input.routeKey) names.add(input.routeKey)
  if (definition.stateHome) names.add(definition.stateHome.env)
  const surfaces = definition.authSubscription === undefined ? [] : [definition.authSubscription].flat()
  for (const surface of surfaces) {
    if (surface.setEnv && (surface.provider === undefined || surface.provider === provider)) names.add(surface.setEnv)
  }
  return [...names]
}

function homeDir(env: NodeJS.ProcessEnv): string {
  const own = env.AGENTPROTO_HOME
  return own !== undefined && own.trim() !== "" ? resolve(own) : join(homedir(), ".agentproto")
}

function parseMode(raw: unknown): AgentEnvFilterMode | undefined {
  if (typeof raw !== "string") return undefined
  const v = raw.trim().toLowerCase()
  return v === "on" || v === "observe" || v === "off" ? v : undefined
}

/** True when the home already holds state older than a day: sessions have run here before. */
function isExistingInstall(home: string, now: number): boolean {
  try {
    for (const entry of readdirSync(home)) {
      if (entry === MARKER_FILE) continue
      if (now - statSync(join(home, entry)).mtimeMs > EXISTING_INSTALL_AGE_MS) return true
    }
  } catch {
    // No home yet: a fresh install.
  }
  return false
}

/** True when `AGENTPROTO_AGENT_ENV_FILTER` names a valid mode and overrides the marker. */
export function isAgentEnvFilterForced(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseMode(env[AGENT_ENV_FILTER_ENV]) !== undefined
}

/**
 * The mode for this daemon: `AGENTPROTO_AGENT_ENV_FILTER`, else the operator's
 * `<home>/agent-env-filter.json`, else decided once (`on` fresh, `observe`
 * existing) and written to that file so the answer stays the same. With
 * `persist: false` (a read-only caller such as `doctor`) nothing is written.
 */
export function resolveAgentEnvFilterMode(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  opts: { persist?: boolean } = {},
): AgentEnvFilterMode {
  const forced = parseMode(env[AGENT_ENV_FILTER_ENV])
  if (forced) return forced
  const home = homeDir(env)
  const file = join(home, MARKER_FILE)
  try {
    if (existsSync(file)) {
      const saved = parseMode((JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown }).mode)
      if (saved) return saved
    }
  } catch {
    // An unreadable marker is decided again below.
  }
  const mode: AgentEnvFilterMode = isExistingInstall(home, now) ? "observe" : "on"
  if (opts.persist === false) return mode
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(file, `${JSON.stringify({ mode, decidedAt: new Date(now).toISOString() }, null, 2)}\n`)
  } catch {
    // Read-only home: the decision just is not remembered.
  }
  return mode
}

/**
 * Resolves the mode, filters, and logs the NAMES (never values) that are or
 * would be removed. The one call every launch point makes with its ambient env.
 *
 * The filter mode is resolved from `opts.processEnv ?? process.env` (not from
 * `ambient`), so callers filtering a non-process env must pass the matching
 * `processEnv` explicitly.
 */
export function applyAgentEnvFilter(
  ambient: Readonly<Record<string, string | undefined>>,
  opts: { label: string; keep?: Iterable<string>; processEnv?: NodeJS.ProcessEnv },
): AgentEnvFilterResult {
  const strings: Record<string, string> = {}
  for (const [k, v] of Object.entries(ambient)) if (typeof v === "string") strings[k] = v
  const result = filterAgentEnv(strings, {
    mode: resolveAgentEnvFilterMode(opts.processEnv ?? process.env),
    ...(opts.keep ? { keep: opts.keep } : {}),
  })
  if (result.flagged.length > 0) {
    console.warn(
      `[agent-env] ${opts.label}: filter ${result.mode}: ` +
        `${result.mode === "on" ? "removed" : "would remove"} ${result.flagged.length} variable(s): ${result.flagged.join(", ")}`,
    )
  }
  return result
}

/**
 * Counts the secret-looking names of an environment. This is a raw count: an
 * agent keeps at most the one key of its own route out of them.
 */
export function countUnneededKeys(env: Readonly<Record<string, string | undefined>>): { count: number; names: string[] } {
  const names = Object.entries(env)
    .filter(([name, value]) => value !== undefined && looksLikeSecretName(name))
    .map(([name]) => name)
    .sort()
  return { count: names.length, names }
}
