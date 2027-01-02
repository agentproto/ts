/**
 * `~/.agentproto/imported-mcps.json` — the user's curated set of
 * discovered MCPs they want the daemon to know about. v1 is just
 * persistence + read-side; the actual MCP-proxy implementation
 * (where the daemon's /mcp endpoint aggregates the imported
 * servers' tools under namespace prefixes) is v2 work.
 *
 * Purpose: today, "I see you have chrome-devtools in claude" is
 * read-only. Once a user imports it, the operator agent can refer
 * to it ("the user said it's enabled — call it") and a future
 * proxy layer can actually expose it. We persist the choice now so
 * the data is in place when the proxy lands.
 *
 * File shape:
 *   {
 *     "version": 1,
 *     "imports": [
 *       {
 *         "id":         "claude-code:project:/path:chrome-devtools",
 *         "alias":      "chrome-devtools",
 *         "addedAt":    "2026-05-10T...",
 *         "snapshot":   { ...the DiscoveredMcp at import time }
 *       }
 *     ]
 *   }
 *
 * Snapshotting at import time keeps the daemon resilient to the
 * source config getting deleted (user runs `claude mcp remove ...`).
 * The imported entry stays usable; only the next discovery pass
 * stops listing it as "available to import."
 */

import { agentprotoHome } from "../agentproto-home.js"
import { hiddenCharIn } from "../approvals/rules-change/hidden-chars.js"
import { LOCAL_FILE_RESERVED_ARGS } from "./local-file-args.js"
import { withConfigLock } from "../config/config-lock.js"
import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { dirname, resolve as resolvePath } from "node:path"
import { removeMcpOAuthItemsBestEffort } from "./oauth.js"
import type { DiscoveredMcp } from "./discovery.js"
import type { SessionDescriptor } from "../sessions/types.js"

export { redactUrl } from "./discovery/redact.js"
export { SECRET_NAME, SECRET_SHAPE, isSecretParam, isSecretPlaceholder, urlHoldsSecret } from "./secret-detection.js"

export const IMPORTED_MCPS_PATH = (): string =>
  resolvePath(agentprotoHome(), "imported-mcps.json")

export const IMPORTED_MCPS_VERSION = 1 as const

/** Where an import came from. `plugin` (written by plugin-local-browser) and
 *  `manual` have no discovery source; `kind` otherwise mirrors
 *  `DiscoveredMcp["source"]`. */
export interface ImportedMcpOrigin {
  kind: DiscoveredMcp["source"] | "plugin" | "manual"
  scope: string
  name: string
}

/** `live` = re-read the source harness config at connect time (the snapshot is
 *  only a fallback); `snapshot` = the stored copy is authoritative. */
export type ImportedMcpResolve = "live" | "snapshot"

/** Opaque refs keyed by the header or env key they fill. Values never hold
 * secret material. Operator-provisioned `host-file:<alias>` references may
 * bind Authorization to a single snapshot-pinned loopback AIP-59 import. */
export interface ImportedMcpSecretRefs {
  headers?: Record<string, string>
  env?: Record<string, string>
}

export interface ImportedMcpEntry {
  id: string
  alias: string
  addedAt: string
  snapshot: DiscoveredMcp
  /** Additive (no file-version bump): link back to the source config. */
  origin?: ImportedMcpOrigin
  resolve?: ImportedMcpResolve
  secretRefs?: ImportedMcpSecretRefs
  /** http/sse only: the server authenticates with OAuth. Tokens live in the
   *  keychain (`mcpOAuthRef`), never in this file. Set by `mcp login`. */
  auth?: ImportedMcpAuth
  /** http/sse only: also send the caller session and node headers
   *  (`x-agentproto-caller-session`, `x-agentproto-caller-node`) to this server
   *  when it is not on this machine. Loopback servers always receive them. */
  forwardCaller?: boolean
  /** http only: mint an AIP-59 section 8 sub-session token per caller session
   *  and send it as `Agentproto-Subsession` instead of the bare caller header.
   *  Only meaningful when the server serves `POST /pair/subsessions`. */
  subsession?: "aip-59"
  /** Source-side tool allow-list, enforced by `McpProxyRegistry` on EVERY
   *  path to this import (`/mcp/imported/<id>`, `mcp_imported_tool_list`,
   *  `mcp_imported_call`, app tool calls): a tool outside it is hidden from
   *  `tools/list` and refused on `tools/call`, whatever the caller mounts.
   *  Entries are exact names or `*` patterns (`list_*`). Absent = no
   *  restriction; an empty array = no tool at all. A per-mount
   *  `?allowTools=` can only narrow it further, never widen it. */
  allowTools?: string[]
  /** Installed app this server belongs to. Only an import carrying an `appId`
   *  may emit app events, and only the names that app declared in `events:`. */
  appId?: string
  /** Per-call timeout for this import's `tools/call`, in ms. Absent = the MCP
   *  SDK default (60 s). Clamped to [`MIN_CALL_TIMEOUT_MS`, `MAX_CALL_TIMEOUT_MS`]
   *  on read and on write. */
  callTimeoutMs?: number
  /** Local-file actions handled by a companion program instead of the network call. */
  localFiles?: ImportedMcpLocalFileAction[]
  /** stdio: the program gets a basic environment plus what the entry declares. Set on every new import.
   *  Absent on an import accepted before: its program gets the daemon's environment. */
  programEnv?: "declared"
}

export interface ImportedMcpLocalFileAction {
  /** MCP tool name this applies to. */
  action: string
  /** Tool argument that carries the local file path. */
  pathArgument: string
  /** `send` (default) reads a local file; `receive` downloads to the local path. */
  mode?: "send" | "receive"
  /** Companion program to run (resolved path or command name). It gets `--sourcePath`,
   *  `--expectSize` and `--expectSha256` (`send`), or `--destinationPath` (`receive`). */
  program: string
  /** Environment variable that receives the fresh access token. */
  accessEnv?: string
  /** Extra arguments passed to the program before the file path arguments.
   *  Shown on the agreement card: no secret belongs here (see `accessEnv`). */
  args?: string[]
  /** Human-readable destination shown on the agreement card. Display only: it
   *  has no effect on where the program writes. */
  destination?: string
}

export const MIN_CALL_TIMEOUT_MS = 1_000
export const MAX_CALL_TIMEOUT_MS = 3_600_000

/** Validate a caller-supplied `callTimeoutMs` (REST body): absent or `null` (clear) pass,
 *  anything else must be an integer inside the clamp range. */
export function parseCallTimeoutInput(v: unknown): { ok: true; value: number | null | undefined } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: v }
  if (typeof v === "number" && Number.isInteger(v) && v >= MIN_CALL_TIMEOUT_MS && v <= MAX_CALL_TIMEOUT_MS) {
    return { ok: true, value: v }
  }
  return { ok: false }
}

/** A usable call timeout, clamped; undefined for anything that is not a finite number. */
export function clampCallTimeoutMs(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined
  return Math.min(MAX_CALL_TIMEOUT_MS, Math.max(MIN_CALL_TIMEOUT_MS, Math.round(v)))
}

export interface ImportedMcpAuth {
  type: "oauth"
  /** Scope to request; omitted = the server's advertised default. */
  scope?: string
  /** Extra authorization-request parameters (not secret), e.g. `access_type=offline`. */
  authorizationParams?: Record<string, string>
}

/** Value written into `snapshot.headers[K]` / `snapshot.env[K]` in place of a
 *  literal secret that now lives behind `secretRefs`. */
export const SECRET_REF_MARKER = "<secretRef>"

/** Discovery sources whose config can be re-read live. */
const LIVE_SOURCES: ReadonlySet<string> = new Set([
  "claude-code",
  "cursor",
  "codex",
  "workspace",
])

/** `live` only when discovery can actually re-find the entry: a discovery
 *  source AND a scope discovery scans (`global` / `project:*` / `workspace:*`).
 *  claude-code `local`-scope and plugin/manual entries stay `snapshot`. */
export function deriveResolve(snapshot: DiscoveredMcp): ImportedMcpResolve {
  if (!LIVE_SOURCES.has(snapshot.source)) return "snapshot"
  const s = snapshot.scope
  return s === "global" || s.startsWith("project:") || s.startsWith("workspace:")
    ? "live"
    : "snapshot"
}

/** Keychain path + account for one secret slot of an import. Ref format
 *  `agentproto/mcp-import/<importId>#<header|env>:<KEY>` (split on LAST `#`). */
export function mcpSecretRef(
  importId: string,
  kind: "header" | "env",
  key: string
): string {
  return `agentproto/mcp-import/${importId}#${kind}:${key}`
}

const PLACEHOLDER_RE = /\$\{[A-Z_][A-Z0-9_]*(?::-[^}]*)?\}/i

/** A value worth moving to the keychain: non-empty, not already the marker,
 *  and not a `${VAR}` placeholder (those expand at connect, no secret at rest). */
export function isLiteralSecretValue(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v !== SECRET_REF_MARKER &&
    !PLACEHOLDER_RE.test(v)
  )
}

export interface MoveSecretsResult {
  entry: ImportedMcpEntry
  /** Header/env KEY names moved this call (never values). */
  moved: string[]
  /** Human warnings (key names only). */
  warnings: string[]
}

/**
 * Move every literal header/env value of `entry.snapshot` behind a keychain
 * ref. Keychain write happens FIRST per key; only on success is the snapshot
 * value replaced by the marker (a failed write keeps the literal + warns).
 * Read-back verification when `resolve` is supplied.
 */
export async function moveEntrySecrets(
  entry: ImportedMcpEntry,
  hooks: {
    storeMcpSecret?: (ref: string, value: string) => Promise<void>
    resolveMcpSecret?: (ref: string) => Promise<string | undefined>
  }
): Promise<MoveSecretsResult> {
  if (!hooks.storeMcpSecret) {
    const has =
      Object.values(entry.snapshot.headers ?? {}).some(isLiteralSecretValue) ||
      Object.values(entry.snapshot.env ?? {}).some(isLiteralSecretValue)
    return {
      entry,
      moved: [],
      warnings: has
        ? [
            "no secret store available: header/env values were kept as literals in imported-mcps.json (mode 0600)",
          ]
        : [],
    }
  }
  const moved: string[] = []
  const warnings: string[] = []
  const secretRefs: ImportedMcpSecretRefs = {
    ...(entry.secretRefs?.headers ? { headers: { ...entry.secretRefs.headers } } : {}),
    ...(entry.secretRefs?.env ? { env: { ...entry.secretRefs.env } } : {}),
  }
  const headers = entry.snapshot.headers ? { ...entry.snapshot.headers } : undefined
  const env = entry.snapshot.env ? { ...entry.snapshot.env } : undefined
  const passes: Array<["header" | "env", Record<string, string> | undefined]> = [
    ["header", headers],
    ["env", env],
  ]
  for (const [kind, map] of passes) {
    if (!map) continue
    for (const [key, value] of Object.entries(map)) {
      if (!isLiteralSecretValue(value)) continue
      const ref = mcpSecretRef(entry.id, kind, key)
      try {
        await hooks.storeMcpSecret(ref, value)
        if (hooks.resolveMcpSecret) {
          const back = await hooks.resolveMcpSecret(ref)
          if (back !== value) throw new Error("read-back mismatch")
        }
      } catch (err) {
        warnings.push(
          `could not store ${kind} "${key}" in the secret store (${
            err instanceof Error ? err.message : "error"
          }); kept as a literal`
        )
        continue
      }
      map[key] = SECRET_REF_MARKER
      const bucket = kind === "header" ? "headers" : "env"
      secretRefs[bucket] = { ...(secretRefs[bucket] ?? {}), [key]: ref }
      moved.push(`${kind}:${key}`)
    }
  }
  if (moved.length === 0) return { entry, moved, warnings }
  return {
    entry: {
      ...entry,
      snapshot: {
        ...entry.snapshot,
        ...(headers ? { headers } : {}),
        ...(env ? { env } : {}),
      },
      secretRefs,
    },
    moved,
    warnings,
  }
}

export interface ImportedMcpsConfig {
  version: typeof IMPORTED_MCPS_VERSION
  imports: ImportedMcpEntry[]
}

const EMPTY: ImportedMcpsConfig = {
  version: IMPORTED_MCPS_VERSION,
  imports: [],
}

export async function loadImportedMcps(
  path: string = IMPORTED_MCPS_PATH()
): Promise<ImportedMcpsConfig> {
  let raw: string
  try {
    raw = await fs.readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return EMPTY
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `agentproto: ${path} is not valid JSON (${
        err instanceof Error ? err.message : String(err)
      }). Delete or fix manually.`
    )
  }
  return normalize(parsed)
}

let importsLock: Promise<unknown> = Promise.resolve()

/** Run a load-modify-save of the imports file one at a time, so two writers (an install binding
 *  an app, `mcp_import`, `agentproto mcp add` in another process) cannot overwrite each other's
 *  change: queued in this process, then under the system lock of the configuration writers. */
export function withImportsLock<T>(fn: () => Promise<T>, path: string = IMPORTED_MCPS_PATH()): Promise<T> {
  const run = importsLock.then(() => withConfigLock(path, fn))
  importsLock = run.catch(() => undefined)
  return run
}

export async function saveImportedMcps(
  config: ImportedMcpsConfig,
  path: string = IMPORTED_MCPS_PATH()
): Promise<void> {
  const defaultPath = resolvePath(agentprotoHome(), "imported-mcps.json")
  // The guard protects the user's own store: an explicit AGENTPROTO_HOME is a test/second home.
  const ownHome = (process.env.AGENTPROTO_HOME ?? "").trim() !== ""
  if (!ownHome && resolvePath(path) === defaultPath && config.imports.some(entry => entry.id.startsWith("fixture:"))) {
    throw new Error("Refusing to write MCP fixtures to the user import store. Use a temporary AGENTPROTO_HOME.")
  }
  await fs.mkdir(dirname(path), { recursive: true })
  const previous = await fs.readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined
    throw err
  })
  const suffix = randomUUID()
  const tmp = `${path}.tmp.${suffix}`
  // The old and new documents can contain upstream credentials.
  const options = { encoding: "utf8", mode: 0o600, flag: "wx" } as const
  try {
    await fs.writeFile(tmp, JSON.stringify(config, null, 2) + "\n", options)
    if (previous !== undefined && normalize(JSON.parse(previous)).imports.length > config.imports.length) {
      const timestamp = new Date().toISOString().replace(/:/g, "-")
      await fs.writeFile(`${path}.bak-${timestamp}-${suffix}`, previous, options)
    }
    await fs.rename(tmp, path)
  } finally {
    await fs.rm(tmp, { force: true })
  }
}

/** Do these two start the same program? Their variables are not compared. */
export const sameProgram = (a: DiscoveredMcp, b: DiscoveredMcp): boolean =>
  JSON.stringify([a.type, a.command, a.args ?? [], a.cwd]) === JSON.stringify([b.type, b.command, b.args ?? [], b.cwd])

/**
 * Add (or replace) an import. Snapshots the discovered MCP at
 * import time so the entry stays usable when the source config
 * disappears.
 */
export function addImport(
  config: ImportedMcpsConfig,
  input: { snapshot: DiscoveredMcp; alias?: string; allowTools?: string[]; callTimeoutMs?: number | null; appId?: string; localFiles?: ImportedMcpLocalFileAction[] | null }
): ImportedMcpsConfig {
  const alias = (input.alias ?? input.snapshot.name).trim()
  if (!alias) {
    throw new Error("addImport: alias resolves to empty string")
  }
  const addedAt = new Date().toISOString()
  const next: ImportedMcpEntry = {
    id: input.snapshot.id,
    alias,
    addedAt,
    snapshot: input.snapshot,
    origin: {
      kind: input.snapshot.source,
      scope: input.snapshot.scope,
      name: input.snapshot.name,
    },
    resolve: deriveResolve(input.snapshot),
  }
  // Re-importing an id must never silently drop a restriction: keep the
  // existing allow-list unless the caller passes a new one.
  const allowTools =
    input.allowTools ?? config.imports.find(e => e.id === input.snapshot.id)?.allowTools
  if (allowTools) next.allowTools = [...allowTools]
  const appId = input.appId ?? config.imports.find(e => e.id === input.snapshot.id)?.appId
  if (appId) next.appId = appId
  // Like the allow-list, a re-import keeps the existing timeout unless a new one is given.
  // `null` clears the timeout; absent keeps the existing one.
  const callTimeoutMs =
    input.callTimeoutMs === null
      ? undefined
      : clampCallTimeoutMs(input.callTimeoutMs ?? config.imports.find(e => e.id === input.snapshot.id)?.callTimeoutMs)
  if (callTimeoutMs !== undefined) next.callTimeoutMs = callTimeoutMs
  const rawLocalFiles =
    input.localFiles === null
      ? undefined
      : input.localFiles ?? config.imports.find(e => e.id === input.snapshot.id)?.localFiles
  if (rawLocalFiles !== undefined) {
    const parsedLocal = parseLocalFiles(rawLocalFiles)
    if (!parsedLocal.ok) throw new Error(`addImport: ${parsedLocal.reason}`)
    if (parsedLocal.value) next.localFiles = parsedLocal.value.map(f => ({ ...f, ...(f.args ? { args: [...f.args] } : {}) }))
  }
  // The same program imported again keeps what it had; a new or changed one gets the declared environment.
  const prior = config.imports.find(e => e.id === input.snapshot.id)
  if (!prior || prior.programEnv === "declared" || !sameProgram(prior.snapshot, input.snapshot)) next.programEnv = "declared"
  const others = config.imports.filter(e => e.id !== input.snapshot.id)
  return { ...config, imports: [...others, next] }
}

/** The entry an import of `snapshot` would write, secrets still in place: what the launch guard judges before anything is saved. */
export function importPreview(snapshot: DiscoveredMcp, alias?: string): ImportedMcpEntry {
  return addImport({ version: IMPORTED_MCPS_VERSION, imports: [] }, { snapshot, ...(alias ? { alias } : {}) }).imports[0]!
}

/**
 * `addImport` + move literal header/env values behind keychain refs (via the
 * `storeMcpSecret` hook). Hook absent → literals kept and a warning returned.
 * Callers persist `config` and surface `warnings` in their reply.
 */
export async function addImportWithSecrets(
  config: ImportedMcpsConfig,
  input: { snapshot: DiscoveredMcp; alias?: string; allowTools?: string[]; callTimeoutMs?: number | null; appId?: string; localFiles?: ImportedMcpLocalFileAction[] | null },
  hooks: {
    storeMcpSecret?: (ref: string, value: string) => Promise<void>
    resolveMcpSecret?: (ref: string) => Promise<string | undefined>
  }
): Promise<{ config: ImportedMcpsConfig; entry: ImportedMcpEntry; warnings: string[] }> {
  const added = addImport(config, input)
  const entry = added.imports.find(e => e.id === input.snapshot.id)!
  const moved = await moveEntrySecrets(entry, hooks)
  return {
    config: {
      ...added,
      imports: added.imports.map(e => (e.id === entry.id ? moved.entry : e)),
    },
    entry: moved.entry,
    warnings: moved.warnings,
  }
}

/** Active sessions whose native MCP mount points at this import. */
export function sessionsUsingMcpImport(
  id: string,
  sessions: readonly Pick<SessionDescriptor, "id" | "status" | "mcpServers">[],
): string[] {
  const mountPath = `/mcp/imported/${encodeURIComponent(id)}`
  return sessions.filter(session =>
    (session.status === "running" || session.status === "starting") &&
    session.mcpServers?.some(server =>
      server.transport === "http" &&
      server.ref?.split(/[?#]/, 1)[0]?.endsWith(mountPath)
    )
  ).map(session => session.id)
}

export function removeImport(
  config: ImportedMcpsConfig,
  id: string
): ImportedMcpsConfig {
  return { ...config, imports: config.imports.filter(e => e.id !== id) }
}

/** Remove an import from the file (under the lock) and then its OAuth login
 *  and own client from the daemon's secret store. The one removal the HTTP
 *  route and the session tool share. */
export async function removeImportedMcp(id: string): Promise<void> {
  await withImportsLock(async () => saveImportedMcps(removeImport(await loadImportedMcps(), id)))
  await removeMcpOAuthItemsBestEffort(id)
}

export function findImport(
  config: ImportedMcpsConfig,
  id: string
): ImportedMcpEntry | undefined {
  return config.imports.find(e => e.id === id)
}

function normalize(parsed: unknown): ImportedMcpsConfig {
  if (!parsed || typeof parsed !== "object") return EMPTY
  const obj = parsed as Record<string, unknown>
  const imports: ImportedMcpEntry[] = []
  if (Array.isArray(obj.imports)) {
    for (const entry of obj.imports) {
      if (!entry || typeof entry !== "object") continue
      const e = entry as Record<string, unknown>
      const id = typeof e.id === "string" ? e.id : ""
      const alias = typeof e.alias === "string" ? e.alias : id
      const addedAt =
        typeof e.addedAt === "string" ? e.addedAt : new Date().toISOString()
      const snapshot = e.snapshot as DiscoveredMcp | undefined
      if (!id || !snapshot) continue
      const extra: Partial<ImportedMcpEntry> = {}
      const origin = parseOrigin(e.origin)
      if (origin) extra.origin = origin
      if (e.resolve === "live" || e.resolve === "snapshot") extra.resolve = e.resolve
      const secretRefs = parseSecretRefs(e.secretRefs)
      if (secretRefs) extra.secretRefs = secretRefs
      const auth = parseAuth(e.auth)
      if (auth) extra.auth = auth
      if (e.forwardCaller === true) extra.forwardCaller = true
      if (e.programEnv === "declared") extra.programEnv = "declared"
      if (typeof e.appId === "string" && e.appId.trim() !== "") extra.appId = e.appId
      // An allow-list that is present but malformed must fail CLOSED (no
      // tool), never open: a non-array is treated as an empty list.
      if (e.allowTools !== undefined) {
        extra.allowTools = Array.isArray(e.allowTools)
          ? e.allowTools.filter((t): t is string => typeof t === "string" && t.length > 0)
          : []
      }
      const callTimeoutMs = clampCallTimeoutMs(e.callTimeoutMs)
      if (callTimeoutMs !== undefined) extra.callTimeoutMs = callTimeoutMs
      if (e.subsession !== undefined) {
        if (e.subsession === "aip-59" && snapshot.type === "http") {
          extra.subsession = "aip-59"
        } else {
          console.warn(
            `agentproto: import "${alias}" declares subsession but is not an http "aip-59" entry; ignoring`,
          )
        }
      }
      const localFiles = parseLocalFiles(e.localFiles)
      if (!localFiles.ok) {
        console.warn(`agentproto: import "${alias}" has invalid localFiles; refusing the import: ${localFiles.reason}`)
        continue
      }
      if (localFiles.value) extra.localFiles = localFiles.value
      imports.push({ id, alias, addedAt, snapshot, ...extra })
    }
  }
  return { version: IMPORTED_MCPS_VERSION, imports }
}

function parseAuth(v: unknown): ImportedMcpAuth | undefined {
  if (!v || typeof v !== "object") return undefined
  const o = v as Record<string, unknown>
  if (o.type !== "oauth") return undefined
  const params = parseStringMap(o.authorizationParams)
  return {
    type: "oauth",
    ...(typeof o.scope === "string" && o.scope ? { scope: o.scope } : {}),
    ...(params ? { authorizationParams: params } : {}),
  }
}

function parseOrigin(v: unknown): ImportedMcpOrigin | undefined {
  if (!v || typeof v !== "object") return undefined
  const o = v as Record<string, unknown>
  if (
    typeof o.kind !== "string" ||
    typeof o.scope !== "string" ||
    typeof o.name !== "string"
  )
    return undefined
  return { kind: o.kind as ImportedMcpOrigin["kind"], scope: o.scope, name: o.name }
}

function parseStringMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string") out[k] = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parseSecretRefs(v: unknown): ImportedMcpSecretRefs | undefined {
  if (!v || typeof v !== "object") return undefined
  const o = v as Record<string, unknown>
  const headers = parseStringMap(o.headers)
  const env = parseStringMap(o.env)
  if (!headers && !env) return undefined
  return { ...(headers ? { headers } : {}), ...(env ? { env } : {}) }
}

const MAX_DESTINATION_CHARS = 200

/** Why a declared destination cannot be shown as it reads, or undefined. */
function unreadableDestination(text: string): string | undefined {
  if (text.length > MAX_DESTINATION_CHARS) return `must be at most ${MAX_DESTINATION_CHARS} characters`
  if (hiddenCharIn(text) !== undefined) return "must not hold a newline, an invisible or a bidirectional character"
  if (/ {2}/.test(text)) return "must not hold a run of spaces"
  if (/\p{Script=Latin}/u.test(text) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(text)) {
    return "must not mix Latin with Cyrillic or Greek letters"
  }
  return undefined
}

type ParsedLocalFiles = { ok: true; value: ImportedMcpLocalFileAction[] | undefined } | { ok: false; reason: string }

function parseLocalFiles(v: unknown): ParsedLocalFiles {
  if (v === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(v)) return { ok: false, reason: "localFiles must be an array" }
  const out: ImportedMcpLocalFileAction[] = []
  for (const item of v) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, reason: "localFiles entry must be an object" }
    const o = item as Record<string, unknown>
    if (typeof o.action !== "string" || o.action.trim() === "") return { ok: false, reason: "localFiles entry.action must be a non-empty string" }
    if (typeof o.pathArgument !== "string" || o.pathArgument.trim() === "") return { ok: false, reason: "localFiles entry.pathArgument must be a non-empty string" }
    if (typeof o.program !== "string" || o.program.trim() === "") return { ok: false, reason: "localFiles entry.program must be a non-empty string" }
    const mode = o.mode === "receive" ? "receive" : o.mode === "send" ? "send" : undefined
    if (o.mode !== undefined && mode === undefined) return { ok: false, reason: "localFiles entry.mode must be 'send' or 'receive'" }
    const accessEnv = typeof o.accessEnv === "string" && o.accessEnv.trim() !== "" ? o.accessEnv : undefined
    if (o.accessEnv !== undefined && (typeof o.accessEnv !== "string" || o.accessEnv.trim() === "")) return { ok: false, reason: "localFiles entry.accessEnv must be a non-empty string" }
    const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === "string") : undefined
    if (o.args !== undefined && (!Array.isArray(o.args) || args?.length !== o.args.length)) return { ok: false, reason: "localFiles entry.args must be an array of strings" }
    const destination = typeof o.destination === "string" && o.destination.trim() !== "" ? o.destination : undefined
    if (o.destination !== undefined && destination === undefined) return { ok: false, reason: "localFiles entry.destination must be a non-empty string" }
    const unreadable = destination === undefined ? undefined : unreadableDestination(destination)
    if (unreadable !== undefined) return { ok: false, reason: `localFiles entry.destination ${unreadable}` }
    if (LOCAL_FILE_RESERVED_ARGS.has(o.pathArgument)) return { ok: false, reason: "localFiles entry.pathArgument is a name the daemon computes" }
    out.push({
      action: o.action,
      pathArgument: o.pathArgument,
      ...(mode ? { mode } : {}),
      program: o.program,
      ...(accessEnv ? { accessEnv } : {}),
      ...(args && args.length > 0 ? { args } : {}),
      ...(destination ? { destination } : {}),
    })
  }
  return { ok: true, value: out.length > 0 ? out : undefined }
}

/** KEY names only (never refs' targets or values) — for status surfaces. */
export function secretRefKeys(
  entry: Pick<ImportedMcpEntry, "secretRefs">
): { headers?: string[]; env?: string[] } | undefined {
  const r = entry.secretRefs
  if (!r) return undefined
  const headers = r.headers ? Object.keys(r.headers) : []
  const env = r.env ? Object.keys(r.env) : []
  if (headers.length === 0 && env.length === 0) return undefined
  return {
    ...(headers.length ? { headers } : {}),
    ...(env.length ? { env } : {}),
  }
}
