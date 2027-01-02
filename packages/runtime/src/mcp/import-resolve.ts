/**
 * resolveImportConnection — the ONE place an imported-MCP entry becomes a
 * connection config. Both connection paths call it: `McpProxyRegistry`
 * (daemon `/mcp` proxy + `/mcp/imported/<id>` native mounts) and
 * `resolveMcpServer` step 4 (MCP Apps host), so credentials and header
 * handling cannot diverge between them.
 *
 * P1 semantics:
 *   - `resolve: "snapshot"` (or absent — legacy entries) → the stored
 *     snapshot.
 *   - `resolve: "live"` → re-read discovery: exact `id` match, else a
 *     same-`source+scope` match by normalized url / command+args (heals a
 *     rename at the source; the new name is REPORTED as `origin`, the file
 *     is never rewritten here), else the snapshot + `stale`.
 *     Live values win for url/command/args/headers/env.
 *   - `secretRefs` are resolved LAST through `deps.resolveMcpSecret` into
 *     the SAME key (secret wins over live/snapshot). A ref that cannot be
 *     resolved never leaks the `<secretRef>` marker: the key is dropped and
 *     `stale.reason` names it (key names only, never values).
 */

import { SHARED_SLOT_NOTE_MARKER } from "@agentproto/auth"
import { homedir } from "node:os"
import { isAbsolute, resolve as resolvePath } from "node:path"
import type { McpConnectionConfig } from "./client-pool.js"
import type { McpCredentialDeps } from "./credential-deps.js"
import { discoverMcps, mcpSourcePaths, type DiscoveredMcp } from "./discovery/index.js"
import { mcpPlatform } from "./discovery/paths.js"
import {
  SECRET_REF_MARKER,
  sameProgram,
  type ImportedMcpEntry,
  type ImportedMcpOrigin,
} from "./imports.js"
import { loadWorkspacesConfig } from "../config/workspaces-config.js"
import { LOCAL_CREDENTIAL_PREFIX, resolveLocalCredentialFile } from "./local-credential-file.js"
import { markProgramEnv } from "./program-env.js"

export interface ResolvedImportConnection {
  config: McpConnectionConfig
  /** Set when the entry could not be resolved against its live source. */
  stale?: { reason: string }
  /** Set when a live rename was auto-healed (in memory only). */
  origin?: ImportedMcpOrigin
}

/** The connection-relevant slice of a discovered/snapshotted server. */
export function connectionOf(m: DiscoveredMcp): McpConnectionConfig {
  return {
    type: m.type,
    ...(m.command !== undefined ? { command: m.command } : {}),
    ...(m.args !== undefined ? { args: m.args } : {}),
    ...(m.cwd !== undefined ? { cwd: m.cwd } : {}),
    ...(m.env !== undefined ? { env: m.env } : {}),
    ...(m.url !== undefined ? { url: m.url } : {}),
    ...(m.headers !== undefined ? { headers: m.headers } : {}),
  }
}


export interface ResolveImportOptions {
  /** Override discovery (tests). */
  discover?: () => Promise<DiscoveredMcp[]>
  home?: string
}

const warnedOrigin = new Set<string>()

/** Normalized url identity: protocol + host + port + path. Query (incl.
 *  `callerSessionId` / `deferred`), fragment and trailing slashes are
 *  dropped; `localhost` / `[::1]` fold onto `127.0.0.1`. */
export function normUrl(u: string | undefined): string | undefined {
  if (!u) return undefined
  try {
    const x = new URL(u)
    const host = /^(localhost|\[::1\])$/.test(x.hostname) ? "127.0.0.1" : x.hostname
    return `${x.protocol}//${host}${x.port ? `:${x.port}` : ""}${x.pathname.replace(/\/+$/, "")}`
  } catch {
    return u.replace(/\/+$/, "")
  }
}

const ABS_PATH_ARG = /^(?:[/~]|[A-Za-z]:[\\/])/

/** Normalized stdio identity: command basename + args, with absolute-path
 *  args (and `--flag=/abs/path` values) dropped — they are per-profile /
 *  per-machine and would defeat matching. */
export function stdioKey(m: Pick<DiscoveredMcp, "command" | "args">): string | undefined {
  if (!m.command) return undefined
  const base = m.command.split(/[\\/]/).pop() || m.command
  const args = (m.args ?? []).filter(a => {
    const v = a.startsWith("-") && a.includes("=") ? a.slice(a.indexOf("=") + 1) : a
    return !ABS_PATH_ARG.test(v)
  })
  return JSON.stringify([base, args])
}

/** Same upstream server, regardless of which config file declares it (P3
 *  double-mount detection). url-based when both have a url, else stdio. */
export function sameNativeUpstream(a: DiscoveredMcp, b: DiscoveredMcp): boolean {
  const ua = normUrl(a.url)
  const ub = normUrl(b.url)
  if (ua || ub) return ua !== undefined && ua === ub
  const ka = stdioKey(a)
  return ka !== undefined && ka === stdioKey(b)
}

/** Same server, to decide a call: unlike {@link sameNativeUpstream}, a command's arguments are compared in
 *  full, so two scripts run by one program stay two servers. */
export function sameDecidedServer(a: DiscoveredMcp, b: DiscoveredMcp): boolean {
  // The type says how each one is reached; a field the other transport uses is ignored.
  if (a.type === "stdio" || b.type === "stdio") {
    if (a.type !== b.type || !a.command || !b.command) return false
    const key = (m: DiscoveredMcp): string => JSON.stringify([m.command!.split(/[\\/]/).pop(), m.args ?? []])
    return key(a) === key(b)
  }
  const ua = normUrl(a.url)
  return ua !== undefined && ua === normUrl(b.url)
}

function sameUpstream(a: DiscoveredMcp, b: DiscoveredMcp): boolean {
  const ua = normUrl(a.url)
  const ub = normUrl(b.url)
  if (ua && ub) return ua === ub
  if (a.command && b.command) {
    return (
      a.command === b.command &&
      JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? [])
    )
  }
  return false
}

/** Upstream identity that secrets are bound to: http/sse = protocol+host+port
 *  (a PATH change on the same origin is allowed); stdio = command + args. */
function sameIdentity(a: DiscoveredMcp, b: DiscoveredMcp): boolean {
  if (a.type !== b.type) return false
  if (a.url || b.url) {
    try {
      return new URL(a.url ?? "").origin === new URL(b.url ?? "").origin
    } catch {
      return false
    }
  }
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? [])
  )
}

/**
 * Files whose mtime signals that a `live` entry's source changed.
 * Workspace entries point at the registered workspace's candidate files;
 * every other source uses the registry's declared config locations.
 */
export async function liveSourcePaths(
  entry: ImportedMcpEntry,
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string[]> {
  const src = entry.snapshot.source
  if (src === "workspace") {
    const slug = entry.snapshot.scope.replace(/^workspace:/, "")
    try {
      const cfg = await loadWorkspacesConfig()
      const ws = cfg.workspaces.find(w => w.slug === slug)
      if (!ws) return []
      return [
        resolvePath(ws.path, ".mcp.json"),
        resolvePath(ws.path, ".cursor", "mcp.json"),
        resolvePath(ws.path, ".vscode", "mcp.json"),
      ]
    } catch {
      return []
    }
  }
  return mcpSourcePaths(src, { home, platform: mcpPlatform(), env })
}

export async function resolveImportConnection(
  entry: ImportedMcpEntry,
  deps?: McpCredentialDeps,
  opts: ResolveImportOptions = {}
): Promise<ResolvedImportConnection> {
  let base: DiscoveredMcp = entry.snapshot
  let stale: { reason: string } | undefined
  let origin: ImportedMcpOrigin | undefined
  let upstreamChanged = false

  if (entry.resolve === "live") {
    let found: DiscoveredMcp | undefined
    try {
      const all = await (opts.discover ?? (() => discoverMcps(opts.home ? { home: opts.home } : {})))()
      found = all.find(m => m.id === entry.snapshot.id)
      if (!found) {
        const cands = all.filter(
          m =>
            m.source === entry.snapshot.source &&
            m.scope === entry.snapshot.scope &&
            sameUpstream(m, entry.snapshot)
        )
        if (cands.length === 1) {
          found = cands[0]
          origin = {
            kind: found!.source,
            scope: found!.scope,
            name: found!.name,
          }
        }
      }
    } catch {
      found = undefined
    }
    if (found) {
      base = found
      if (entry.secretRefs && !sameIdentity(found, entry.snapshot)) {
        upstreamChanged = true
      }
    } else {
      stale = { reason: "source-entry-missing" }
    }
  }

  const config = connectionOf(base)
  if (config.type === "stdio" && base.source === "workspace" && base.scope.startsWith("workspace:")
      && (config.cwd === undefined || !isAbsolute(config.cwd))) {
    const slug = base.scope.slice("workspace:".length)
    const workspaces = await loadWorkspacesConfig().catch(() => undefined)
    const workspace = workspaces?.workspaces.find(candidate => candidate.slug === slug)
    if (workspace) config.cwd = resolvePath(workspace.path, config.cwd ?? ".")
  } else if (config.type === "stdio" && config.cwd !== undefined && !isAbsolute(config.cwd)
      && base.scope.startsWith("project:")) {
    const projectPath = base.scope.slice("project:".length)
    if (isAbsolute(projectPath)) config.cwd = resolvePath(projectPath, config.cwd)
  }
  if (entry.auth?.type === "oauth" && (config.type === "http" || config.type === "sse")) {
    // The stored OAuth state is bound to its origin (checked by the provider),
    // so a re-pointed live entry cannot receive these tokens.
    config.oauth = {
      importId: entry.id,
      alias: entry.alias,
      ...(entry.auth.scope ? { scope: entry.auth.scope } : {}),
    }
  }
  const refs = entry.secretRefs
  if (refs && upstreamChanged) {
    // Secrets are bound to the upstream they were imported for: never inject
    // them into a re-pointed live entry. Drop the ref'd keys (and any marker).
    const dropH = new Set(Object.keys(refs.headers ?? {}).map(k => k.toLowerCase()))
    if (config.headers) {
      config.headers = Object.fromEntries(
        Object.entries(config.headers).filter(
          ([k, v]) => !dropH.has(k.toLowerCase()) && v !== SECRET_REF_MARKER
        )
      )
    }
    if (config.env) {
      const dropE = new Set(Object.keys(refs.env ?? {}))
      config.env = Object.fromEntries(
        Object.entries(config.env).filter(
          ([k, v]) => !dropE.has(k) && v !== SECRET_REF_MARKER
        )
      )
    }
    stale = { reason: "upstream-changed" }
  } else if (refs) {
    const unresolved: string[] = []
    const sharedNotes = new Set<string>()
    const resolveOne = async (ref: string, header?: string): Promise<string | undefined> => {
      try {
        if (ref.startsWith(LOCAL_CREDENTIAL_PREFIX)) {
          return header ? await resolveLocalCredentialFile(ref, header, entry) : undefined
        }
        return deps?.resolveMcpSecret ? await deps.resolveMcpSecret(ref) : undefined
      } catch (err) {
        // A secret that only the shared slot of the default home holds: keep the
        // message, it is what tells the user to store it again.
        if (err instanceof Error && err.message.includes(SHARED_SLOT_NOTE_MARKER)) {
          sharedNotes.add(err.message)
          console.warn(`[mcp-import] ${entry.id}: ${err.message}`)
        }
        return undefined
      }
    }
    if (refs.headers) {
      const headers: Record<string, string> = { ...(config.headers ?? {}) }
      for (const [key, ref] of Object.entries(refs.headers)) {
        const value = await resolveOne(ref, key)
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === key.toLowerCase()) delete headers[k]
        }
        if (value !== undefined) headers[key] = value
        else {
          // Fall back to the live/snapshot value unless it is the marker.
          const fallback = (base.headers ?? {})[key]
          if (!ref.startsWith(LOCAL_CREDENTIAL_PREFIX) && fallback !== undefined && fallback !== SECRET_REF_MARKER) headers[key] = fallback
          else unresolved.push(`headers.${key}`)
        }
      }
      config.headers = headers
    }
    if (refs.env) {
      const env: Record<string, string> = { ...(config.env ?? {}) }
      for (const [key, ref] of Object.entries(refs.env)) {
        const value = await resolveOne(ref)
        if (value !== undefined) env[key] = value
        else {
          const fallback = (base.env ?? {})[key]
          if (!ref.startsWith(LOCAL_CREDENTIAL_PREFIX) && fallback !== undefined && fallback !== SECRET_REF_MARKER) env[key] = fallback
          else {
            delete env[key]
            unresolved.push(`env.${key}`)
          }
        }
      }
      config.env = env
    }
    if (unresolved.length > 0) {
      const why = `secret-unresolved: ${unresolved.join(", ")}${sharedNotes.size > 0 ? ` (${[...sharedNotes].join(" ")})` : ""}`
      stale = { reason: stale ? `${stale.reason}; ${why}` : why }
    }
  }

  // The daemon's environment goes to the program that was accepted with it: a live source that
  // now names another one gets what a new import gets.
  markProgramEnv(config, entry.programEnv ?? (sameProgram(base, entry.snapshot) ? "inherited" : "declared"))
  return {
    config,
    ...(stale ? { stale } : {}),
    ...(origin ? { origin } : {}),
  }
}
