/**
 * `agentproto mcp <verb>` — imported MCP servers.
 *
 *   add | list | remove         See `mcp-add.ts`.
 *
 *   migrate-secrets [--apply]   Move literal header/env values in
 *                               ~/.agentproto/imported-mcps.json behind
 *                               keychain refs (`secretRefs`). Dry-run by
 *                               default (lists WHAT would move, key names
 *                               only, writes nothing). Never automatic.
 *
 *   mount-default <adapter> <importId…>
 *                               Mount imported MCPs NATIVELY (a real mcpServers
 *                               entry) in every spawn of <adapter>: creates or
 *                               extends bundle `harness-<adapter>` and lists it
 *                               in defaults.harnesses.<adapter>.bundles. Never
 *                               enabled by default; ids must already be imported.
 *
 *   login <alias|importId> [--url <url>] [--scope "a b"] [--no-open]
 *         [--timeout <duration>] [--manual|--paste]
 *         [--client-metadata-url <https://…>] [--client-id <id>]
 *                               OAuth login for a remote (http/sse) MCP that
 *                               answers 401 + resource_metadata. Discovers the
 *                               server, uses a pre-registered client, a Client
 *                               ID Metadata Document, or dynamic registration,
 *                               prints the consent URL + requested scopes, waits
 *                               for the loopback callback, stores tokens in the
 *                               keychain and verifies with tools/list. --url
 *                               creates a manual import when the alias is unknown.
 *
 *   logout <alias|importId>     Revoke the tokens at the server when it offers a
 *                               revocation endpoint, then forget the stored OAuth
 *                               state (keychain), even if the revocation fails.
 *
 * Safety (risk R1): per key the keychain write happens first and is
 * read-back verified; only then is the snapshot value replaced by the
 * `<secretRef>` marker, and the file is rewritten ONCE, atomically, at the
 * end. A failed key stays literal and is reported.
 */

import { spawn } from "node:child_process"
import { readFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { KeychainStore } from "@agentproto/auth"
import { createBundle, getBundle, updateBundle, type Bundle } from "@agentproto/runtime/bundles"
import { loadConfig, loadConfigStrict, saveConfig, updateConfig, type AgentprotoConfig } from "@agentproto/runtime/config"
import { harnessDefaultsFor } from "@agentproto/runtime"
import { openMcpClient } from "@agentproto/runtime/mcp-client-pool"
import {
  loginMcpOAuth,
  mcpOAuthRef,
  removeMcpOAuthItems,
  revokeMcpOAuthTokens,
  type McpOAuthSecretIO,
  type McpRevocationReport,
} from "@agentproto/runtime/mcp-oauth"
import {
  isLiteralSecretValue,
  loadImportedMcps,
  withImportsLock,
  moveEntrySecrets,
  saveImportedMcps,
  type ImportedMcpEntry,
  type ImportedMcpsConfig,
} from "@agentproto/runtime/mcp-imports"
import { byHandArgv, cliPersonFacts, personPresent, printable, runMcpServers, type PersonFacts } from "./mcp-add.js"
import { runMcpAddLocal } from "./mcp-add-local.js"
import { runMcpSearch } from "./mcp-search.js"

const USAGE = `agentproto mcp — imported MCP servers

Usage:
  agentproto mcp add <name> [--env KEY[=value]]... -- <command> <args...>
  agentproto mcp add <name> --url <http(s)://…> [--header "Name: value"]... [--sse]
  agentproto mcp add-local <alias> --from <config 0600> [--allow-tools a,b,…]
  agentproto mcp add <name> --url <http(s)://…> --read-only [--yes|-y]
  agentproto mcp search <words…> [--json] [--limit <1-10>]
  agentproto mcp list
  agentproto mcp remove <name|id> [--force]
  agentproto mcp migrate-secrets [--apply]
  agentproto mcp mount-default <adapter> <importId...>
  agentproto mcp login <alias|importId> [--url <url>] [--scope "a b"] [--no-open]
                       [--timeout <duration>] [--manual|--paste]
                       [--client-metadata-url <https://…>] [--client-id <id>]
                       [--client-file <path>] [--auth-param key=value]...
                       [--allow-tool <name>]...
  agentproto mcp logout <alias|importId>

add needs an interactive terminal: without one it is refused before the server
is started or contacted, nothing is saved, and the message gives the command to
run by hand. --yes does not change this. The check also refuses a process
started by the daemon, even on a terminal, because that is not a person.
add-local, and login --url when it would create an import, follow the same rule.

add shows the exact command, starts the server and lists its tools, then saves
the import in imported-mcps.json; nothing is saved if it does not start. It
writes no .mcp.json and registers no workspace. --env KEY reads the value from
your environment (keeps it out of the shell history); every --env and --header
value is kept in the OS keychain, and a secret found in the server's arguments
or in the URL is refused. Pin package versions (npx -y pkg@1.2.3).

add-local imports a local loopback MCP config (source file mode 0600) and stores
its Authorization header as a local credential file managed by add-local
(host-file:<alias>, under ~/.agentproto/mcp-credentials/). The secret is never
passed as an argument, env var, log, or saved in imported-mcps.json/keychain.
mcp remove removes this managed credential file when the import is removed.
--read-only (add only) allows just the actions the server declares read-only
(readOnlyHint) at that moment; an action it adds later stays blocked, and a
server listing an action named with a pattern character is refused. add asks for
confirmation before saving; --yes or -y skips the question but never replaces
the person. The read-only allow-list is only the
server's own declaration at the moment of the add, so it is not a guarantee of
what that server will do later.

search looks in the open MCP registry, which is not checked, and contacts the
best results (no account, no registration, no token, never your words) to show
only those that answer, with who published them. It adds nothing. --limit
defaults to 5.

migrate-secrets lists the header/env values in imported-mcps.json that would
move to the OS keychain (names only; dry-run by default). --apply stores them,
verifies the read-back, then rewrites the file with secretRefs.

mount-default makes every future <adapter> spawn mount the given imported MCPs
as native MCP servers (bundle harness-<adapter> in defaults.harnesses.<adapter>.
bundles). Repeat to add more ids. Opt-in per adapter; nothing is mounted by
default. It needs a person at a terminal, like add.

login runs the OAuth consent for a remote MCP (any server that advertises
RFC 9728 resource metadata). It prints the authorization URL and the scopes
being requested; the consent click is yours. Tokens go to the OS keychain,
never to imported-mcps.json. The daemon refreshes them on its own; when they
are revoked it reports "oauth login required" until you run login again.
--timeout <duration> (30m, 1800s, 90s; default 5m, max 2h) bounds the wait.
--manual (alias --paste) also accepts the full callback URL pasted on stdin after consent, next
to the loopback listener (for a browser on another machine); the state is
checked and neither code nor state is ever printed.
--client-metadata-url <https://…/client-metadata.json> uses that Client ID
Metadata Document when the server advertises SEP-991 support (default is the
document hosted on the agentproto site). --client-id <id> uses a client_id
already registered at the server instead (mutually exclusive with the URL).
--client-file <path> reads your own OAuth client (client_id + client_secret)
from the JSON file the provider lets you download ("installed", "web", or the
top level); it needs --scope, and is exclusive with --client-id and
--client-metadata-url. The secret is never accepted as an argument (it would
stay in your shell history) and is kept only in the OS keychain, beside the
login: a later login reuses it, logout keeps it, remove deletes it.
--auth-param key=value adds a parameter to the authorization URL (repeatable;
the ones the flow owns, such as scope or state, are refused). --allow-tool
<name> (repeatable) sets the import's tool allow-list in the same write;
without it the existing list is kept.
--allow-tool needs a person at a terminal, like add, and names what it adds.
`

export interface MigrateSecretsDeps {
  load: () => Promise<ImportedMcpsConfig>
  save: (c: ImportedMcpsConfig) => Promise<void>
  storeMcpSecret?: (ref: string, value: string) => Promise<void>
  resolveMcpSecret?: (ref: string) => Promise<string | undefined>
}

export interface MigrateSecretsReport {
  /** `<alias>: headers.Authorization, env.X` lines (key names only). */
  lines: string[]
  moved: number
  warnings: string[]
  applied: boolean
}

/** Pure-ish core (injected store/file) so tests never touch the real home. */
export async function migrateSecrets(
  apply: boolean,
  deps: MigrateSecretsDeps
): Promise<MigrateSecretsReport> {
  const config = await deps.load()
  const lines: string[] = []
  const warnings: string[] = []
  let moved = 0
  const nextImports = []
  for (const entry of config.imports) {
    const keys = [
      ...Object.entries(entry.snapshot.headers ?? {})
        .filter(([, v]) => isLiteralSecretValue(v))
        .map(([k]) => `headers.${k}`),
      ...Object.entries(entry.snapshot.env ?? {})
        .filter(([, v]) => isLiteralSecretValue(v))
        .map(([k]) => `env.${k}`),
    ]
    if (keys.length === 0) {
      nextImports.push(entry)
      continue
    }
    lines.push(`${entry.alias}: ${keys.join(", ")}`)
    if (!apply) {
      nextImports.push(entry)
      continue
    }
    if (!deps.storeMcpSecret) {
      warnings.push(`${entry.alias}: no secret store available`)
      nextImports.push(entry)
      continue
    }
    const r = await moveEntrySecrets(entry, {
      storeMcpSecret: deps.storeMcpSecret,
      ...(deps.resolveMcpSecret ? { resolveMcpSecret: deps.resolveMcpSecret } : {}),
    })
    moved += r.moved.length
    warnings.push(...r.warnings.map(w => `${entry.alias}: ${w}`))
    nextImports.push(r.entry)
  }
  if (apply && moved > 0) await deps.save({ ...config, imports: nextImports })
  return { lines, moved, warnings, applied: apply && moved > 0 }
}

export interface MountDefaultDeps extends PersonFacts {
  loadImports: () => Promise<ImportedMcpsConfig>
  getBundle: (id: string) => Promise<Bundle | undefined>
  createBundle: (b: Bundle) => Promise<unknown>
  updateBundle: (id: string, patch: Partial<Omit<Bundle, "id">>) => Promise<unknown>
  loadConfig: () => Promise<AgentprotoConfig>
  saveConfig: (c: AgentprotoConfig) => Promise<void>
  /**
   * The write of the default-bundle link: under the configuration lock, over the file as it is now (the real command passes `updateConfig`).
   * Absent (tests): read with `loadConfig`, write with `saveConfig`.
   */
  updateConfig?: <T>(mutate: (c: AgentprotoConfig) => { config?: AgentprotoConfig; value: T }) => Promise<T>
}

export interface MountDefaultReport {
  bundleId: string
  /** `created` = new bundle, `updated` = ids added, `unchanged` = nothing new. */
  bundle: "created" | "updated" | "unchanged"
  added: string[]
  /** True when the bundle was appended to the adapter's default bundles. */
  linked: boolean
  /** Final imports of the bundle (`"*"` when a wildcard bundle already existed). */
  mcpImports: string[] | "*"
}

const ADAPTER_SLUG = /^[a-z0-9][a-z0-9-]*$/

/** Core of `mcp mount-default` — injected stores so tests never touch the
 *  real home. Throws `Error` with a user-facing message on bad input. */
export async function mountDefault(
  adapter: string,
  ids: readonly string[],
  deps: MountDefaultDeps
): Promise<MountDefaultReport> {
  if (!ADAPTER_SLUG.test(adapter)) {
    throw new Error(`invalid adapter slug '${adapter}' (lowercase kebab-case expected)`)
  }
  if (ids.length === 0) throw new Error("at least one import id is required")
  const imported = await deps.loadImports()
  const valid = new Set(imported.imports.map(e => e.id))
  const unknown = ids.filter(id => !valid.has(id))
  if (unknown.length > 0) {
    throw new Error(
      `unknown import id(s): ${unknown.join(", ")}. Valid ids: ${[...valid].join(", ") || "(none imported — run mcp_import first)"}`
    )
  }
  // Before any write: a mount reaches every new session of the adapter.
  if (!personPresent(deps)) {
    throw new Error(byHandArgv(["mount-default", adapter, ...ids], { what: "mounting an MCP server" }))
  }
  // The configuration is read first, strictly: one that cannot be read stops the command before any bundle is created.
  const config = await deps.loadConfig()
  const bundleId = `harness-${adapter}`
  const existing = await deps.getBundle(bundleId)
  let bundle: MountDefaultReport["bundle"]
  let added: string[]
  let mcpImports: string[] | "*"
  if (!existing) {
    added = [...new Set(ids)]
    mcpImports = added
    await deps.createBundle({
      id: bundleId,
      label: `Default MCP mounts for ${adapter}`,
      description: `Native imported-MCP mounts for every ${adapter} spawn (managed by \`agentproto mcp mount-default\`).`,
      mcpImports,
      skills: [],
    })
    bundle = "created"
  } else if (existing.mcpImports === "*") {
    added = []
    mcpImports = "*"
    bundle = "unchanged"
  } else {
    const have = new Set(existing.mcpImports)
    added = [...new Set(ids)].filter(id => !have.has(id))
    mcpImports = [...existing.mcpImports, ...added]
    if (added.length > 0) await deps.updateBundle(bundleId, { mcpImports })
    bundle = added.length > 0 ? "updated" : "unchanged"
  }
  // Written under the canonical `defaults.harnesses`; the current list is read through the deprecated `defaults.adapters` fallback too.
  // Read again and written under the configuration lock: the bundle work above took time.
  const update = deps.updateConfig ?? (async <T,>(mutate: (c: AgentprotoConfig) => { config?: AgentprotoConfig; value: T }): Promise<T> => {
    const out = mutate(await deps.loadConfig())
    if (out.config !== undefined) await deps.saveConfig(out.config)
    return out.value
  })
  const linked = await update(cfg => {
    const harnesses = cfg.defaults?.harnesses ?? {}
    const current = harnessDefaultsFor(cfg.defaults, adapter)?.bundles ?? []
    if (current.includes(bundleId)) return { value: false }
    return {
      config: {
        ...cfg,
        defaults: {
          ...cfg.defaults,
          harnesses: { ...harnesses, [adapter]: { ...harnesses[adapter], bundles: [...current, bundleId] } },
        },
      },
      value: true,
    }
  })
  return { bundleId, bundle, added, linked, mcpImports }
}

export interface McpLoginDeps extends PersonFacts {
  /** The words after `login`, for the command to run by hand. */
  argv?: readonly string[]
  /** Where the actions that `--allow-tool` adds are named, before the consent. */
  print?: (line: string) => void
  /** Revokes tokens at the server (default: `revokeMcpOAuthTokens`). */
  revoke?: typeof revokeMcpOAuthTokens
  load: () => Promise<ImportedMcpsConfig>
  save: (c: ImportedMcpsConfig) => Promise<void>
  io: McpOAuthSecretIO
  /** Runs a read-modify-write of the imports file exclusively (default: no lock). */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Print/open the consent URL. */
  onAuthorizationUrl: (url: URL) => void | Promise<void>
  /** Prove the stored credentials work; returns tool names. */
  verify: (entry: ImportedMcpEntry) => Promise<string[]>
  login?: typeof loginMcpOAuth
  timeoutMs?: number
  /** Second path to the callback: resolves with a pasted callback URL. */
  manualCallback?: (signal: AbortSignal) => Promise<string>
}

export const MIN_LOGIN_TIMEOUT_MS = 10_000
export const MAX_LOGIN_TIMEOUT_MS = 2 * 60 * 60_000

/** `30m`, `1800s`, `2h`, `90` (bare number = seconds) → ms, within [10s, 2h]. */
export function parseLoginTimeout(raw: string): number {
  const m = /^(\d+)\s*(s|m|h)?$/i.exec(raw.trim())
  if (!m) throw new Error(`invalid --timeout '${raw}' (use e.g. 90s, 30m, 2h)`)
  const unit = (m[2] ?? "s").toLowerCase()
  const ms = Number(m[1]) * (unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1000)
  if (ms < MIN_LOGIN_TIMEOUT_MS || ms > MAX_LOGIN_TIMEOUT_MS) {
    throw new Error(`--timeout '${raw}' is out of range (min 10s, max 2h)`)
  }
  return ms
}

export interface McpLoginReport {
  entry: ImportedMcpEntry
  created: boolean
  grantedScope?: string
  tools: string[]
}

const ALIAS_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function findEntry(config: ImportedMcpsConfig, key: string): ImportedMcpEntry | undefined {
  return config.imports.find(e => e.alias === key || e.id === key)
}

/** Core of `mcp login` — injected stores/network so tests use a fake server. */
export async function mcpLogin(
  key: string,
  opts: {
    url?: string
    scope?: string
    clientMetadataUrl?: string
    clientId?: string
    clientSecret?: string
    authorizationParams?: Record<string, string>
    allowTools?: string[]
  },
  deps: McpLoginDeps
): Promise<McpLoginReport> {
  const config = await deps.load()
  let entry = findEntry(config, key)
  let created = false
  if (!entry) {
    if (!opts.url) {
      throw new Error(`unknown import '${key}' — pass --url <https://…> to create it`)
    }
    if (!ALIAS_SLUG.test(key)) throw new Error(`invalid alias '${key}'`)
    // A new address: before anything is contacted or saved.
    if (!personPresent(deps)) {
      throw new Error(byHandArgv(["login", ...(deps.argv ?? [key, "--url", opts.url])]))
    }
    entry = {
      id: `manual:cli:${key}`,
      alias: key,
      addedAt: new Date().toISOString(),
      snapshot: {
        id: `manual:cli:${key}`,
        source: "workspace",
        scope: "manual",
        name: key,
        type: "http",
        url: opts.url,
      },
      resolve: "snapshot",
    }
    created = true
  } else if (opts.url && entry.snapshot.url !== opts.url) {
    throw new Error(
      `import '${key}' already points at ${entry.snapshot.url}; remove it first to change the url`
    )
  }
  const url = entry.snapshot.url
  if (!url || (entry.snapshot.type !== "http" && entry.snapshot.type !== "sse")) {
    throw new Error(`import '${key}' is not a remote (http/sse) MCP — OAuth does not apply`)
  }
  if (opts.allowTools?.length) {
    // Before anything is contacted or saved.
    if (!personPresent(deps)) {
      const argv = deps.argv ?? [key, ...opts.allowTools.flatMap(t => ["--allow-tool", t])]
      throw new Error(byHandArgv(["login", ...argv], { what: "changing the allowed actions of an MCP server" }))
    }
    // No list means every action was already allowed, so nothing is added.
    const before = created ? [] : entry.allowTools
    const added = before ? opts.allowTools.filter(t => !before.includes(t)) : []
    if (added.length > 0) deps.print?.(printable(`Actions added to the allowed list: ${added.join(", ")}`))
  }
  const scope = opts.scope ?? entry.auth?.scope
  const authorizationParams = opts.authorizationParams ?? entry.auth?.authorizationParams
  const result = await (deps.login ?? loginMcpOAuth)({
    importId: entry.id,
    alias: entry.alias,
    serverUrl: url,
    ...(scope ? { scope } : {}),
    ...(opts.clientMetadataUrl ? { clientMetadataUrl: opts.clientMetadataUrl } : {}),
    ...(opts.clientId ? { clientId: opts.clientId } : {}),
    ...(opts.clientSecret ? { clientSecret: opts.clientSecret } : {}),
    ...(authorizationParams ? { authorizationParams } : {}),
    io: deps.io,
    onAuthorizationUrl: deps.onAuthorizationUrl,
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.manualCallback ? { manualCallback: deps.manualCallback } : {}),
  })
  const build = (base: ImportedMcpEntry): ImportedMcpEntry => ({
    ...base,
    auth: {
      type: "oauth",
      ...(scope ? { scope } : {}),
      ...(authorizationParams ? { authorizationParams } : {}),
    },
    ...(opts.allowTools && opts.allowTools.length > 0 ? { allowTools: opts.allowTools } : {}),
  })
  // A login that ends without a saved import must not leave its login state or
  // client secret behind: revoke what was granted, then erase both items.
  const discardLogin = async (): Promise<void> => {
    try {
      await (deps.revoke ?? revokeMcpOAuthTokens)({ importId: entry.id, serverUrl: url, io: deps.io })
    } catch {
      // erasing the local copy is what matters
    }
    await removeMcpOAuthItems(entry.id, deps.io).catch(() => {})
  }
  // Verify before persisting the entry, so a broken login leaves no half-import.
  let tools: string[]
  try {
    tools = await deps.verify(build(entry))
  } catch (error) {
    if (created) await discardLogin()
    throw error
  }
  // Re-read under the lock: the file may have changed while the person was approving.
  const next = await (deps.lock ?? (<T,>(fn: () => Promise<T>) => fn()))(async () => {
    const fresh = await deps.load()
    const current = findEntry(fresh, entry.id)
    if ((!created && !current) || (current && current.snapshot.url !== url)) {
      await discardLogin()
      throw new Error(
        `import '${key}' was removed or changed while you were approving; nothing was saved and the new login was discarded — run the command again`
      )
    }
    const saved = build(current ?? entry)
    await deps.save({
      ...fresh,
      imports: [...fresh.imports.filter(e => e.id !== saved.id), saved],
    })
    return saved
  })
  return {
    entry: next,
    created,
    ...(result.grantedScope ? { grantedScope: result.grantedScope } : {}),
    tools,
  }
}

export async function mcpLogout(
  key: string,
  deps: Pick<McpLoginDeps, "load" | "io"> & { revoke?: typeof revokeMcpOAuthTokens }
): Promise<{ alias: string; revocation: McpRevocationReport }> {
  const entry = findEntry(await deps.load(), key)
  // An import removed from the file must still be cleanable by its id.
  const id = entry?.id ?? key
  const serverUrl = entry?.snapshot.url
  let revocation: McpRevocationReport
  try {
    revocation = serverUrl
      ? await (deps.revoke ?? revokeMcpOAuthTokens)({ importId: id, serverUrl, io: deps.io })
      : { status: "skipped", reason: "the import is no longer in the file, so its server is unknown" }
  } catch (error) {
    revocation = {
      status: "failed",
      reason: error instanceof Error ? error.message.slice(0, 200) : "revocation failed",
    }
  }
  // The local copy goes whatever the server said.
  await deps.io.write(mcpOAuthRef(id), "")
  return { alias: entry?.alias ?? key, revocation }
}

function openInBrowser(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open"
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url]
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref()
  } catch {
    // printing the URL is the fallback
  }
}

export function parseLoginArgs(rest: readonly string[]): {
  key?: string
  url?: string
  scope?: string
  noOpen: boolean
  timeoutMs?: number
  manual: boolean
  clientMetadataUrl?: string
  clientId?: string
  clientFile?: string
  authParams?: Record<string, string>
  allowTools?: string[]
  error?: string
} {
  let key: string | undefined
  let url: string | undefined
  let scope: string | undefined
  let noOpen = false
  let manual = false
  let timeoutMs: number | undefined
  let clientMetadataUrl: string | undefined
  let clientId: string | undefined
  let clientFile: string | undefined
  const authParams: Record<string, string> = {}
  const allowTools: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === "--no-open") noOpen = true
    else if (a === "--manual" || a === "--paste") manual = true
    else if (a === "--client-secret" || a.startsWith("--client-secret=")) {
      return {
        noOpen,
        manual,
        error:
          "--client-secret is not accepted: an argument stays in your shell history. Put the client in a JSON file and pass --client-file <path>",
      }
    } else if (
      a === "--client-file" ||
      a === "--allow-tool" ||
      a === "--auth-param" ||
      a === "--url" ||
      a === "--scope" ||
      a === "--timeout" ||
      a === "--client-metadata-url" ||
      a === "--client-id"
    ) {
      const v = rest[++i]
      if (!v) return { noOpen, manual, error: `${a} needs a value` }
      if (a === "--url") url = v
      else if (a === "--client-file") clientFile = v
      else if (a === "--allow-tool") allowTools.push(v)
      else if (a === "--auth-param") {
        const eq = v.indexOf("=")
        if (eq <= 0) return { noOpen, manual, error: `--auth-param needs key=value (got '${v.slice(0, eq < 0 ? 40 : eq)}')` }
        authParams[v.slice(0, eq)] = v.slice(eq + 1)
      }
      else if (a === "--scope") scope = v
      else if (a === "--client-metadata-url") clientMetadataUrl = v
      else if (a === "--client-id") clientId = v
      else {
        try {
          timeoutMs = parseLoginTimeout(v)
        } catch (err) {
          return { noOpen, manual, error: (err as Error).message }
        }
      }
    } else if (a.startsWith("-")) return { noOpen, manual, error: `unexpected option '${a}'` }
    else if (!key) key = a
    else return { noOpen, manual, error: `unexpected argument '${a}'` }
  }
  if (clientId && clientMetadataUrl) {
    return {
      noOpen,
      manual,
      error: "--client-id and --client-metadata-url are mutually exclusive",
    }
  }
  if (clientFile && (clientId || clientMetadataUrl)) {
    return {
      noOpen,
      manual,
      error: "--client-file cannot be combined with --client-id or --client-metadata-url",
    }
  }
  return {
    ...(clientFile ? { clientFile } : {}),
    ...(Object.keys(authParams).length > 0 ? { authParams } : {}),
    ...(allowTools.length > 0 ? { allowTools } : {}),
    ...(key ? { key } : {}),
    ...(url ? { url } : {}),
    ...(scope ? { scope } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
    ...(clientId ? { clientId } : {}),
    noOpen,
    manual,
  }
}

/**
 * One line of pasted callback URL (prompt on `prompt`, default stderr).
 * Resolves on the first line. On EOF (closed / non-interactive stdin) it does
 * NOT reject: it stays pending so the loopback path can still win the race;
 * it only settles on a line or when `signal` aborts.
 */
export function readPastedCallback(
  signal: AbortSignal,
  input: NodeJS.ReadableStream = process.stdin,
  prompt: { write(s: string): unknown } = process.stderr
): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input, terminal: false })
    prompt.write("Paste the full callback URL (http://127.0.0.1:PORT/callback?code=…&state=…) and press Enter:\n")
    rl.once("line", line => {
      rl.close()
      resolve(line)
    })
    signal.addEventListener(
      "abort",
      () => {
        rl.close()
        reject(new Error("aborted"))
      },
      { once: true }
    )
  })
}

/**
 * Read an OAuth client JSON as providers hand it out: `{ installed: {...} }`,
 * `{ web: {...} }` or the bare object. Errors never quote the file's content.
 */
export async function readClientFile(
  path: string,
  read: (p: string) => Promise<string> = p => readFile(p, "utf8")
): Promise<{ clientId: string; clientSecret: string }> {
  let raw: string
  try {
    raw = await read(path)
  } catch {
    throw new Error(`--client-file: cannot read '${path}'`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`--client-file: '${path}' is not valid JSON`)
  }
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
  const root = isObj(parsed) ? parsed : {}
  const section = isObj(root.installed) ? root.installed : isObj(root.web) ? root.web : root
  const id = section.client_id
  const secret = section.client_secret
  if (typeof id !== "string" || id.trim() === "" || typeof secret !== "string" || secret === "") {
    throw new Error(`--client-file: '${path}' has no client_id and client_secret (looked in "installed", "web" and the top level)`)
  }
  return { clientId: id, clientSecret: secret }
}

async function runLoginLogout(
  verb: "login" | "logout",
  rest: readonly string[],
  facts: PersonFacts,
): Promise<number> {
  const args = parseLoginArgs(rest)
  if (args.error || !args.key) {
    process.stderr.write(
      `agentproto mcp ${verb}: ${args.error ?? "an alias or import id is required"}\n`
    )
    return 2
  }
  const store = new KeychainStore()
  const split = (ref: string): { path: string; account: string } => {
    const i = ref.lastIndexOf("#")
    return i < 0 ? { path: ref, account: ref } : { path: ref.slice(0, i), account: ref.slice(i + 1) }
  }
  const io: McpOAuthSecretIO = {
    read: async ref => (await store.read(split(ref)))?.value || undefined,
    write: async (ref, value) => {
      if (value === "") await store.delete(split(ref))
      else await store.write(split(ref), { value, kind: "pat" })
    },
  }
  try {
    const own = args.clientFile ? await readClientFile(args.clientFile) : undefined
    if (verb === "logout") {
      const r = await mcpLogout(args.key, { load: () => loadImportedMcps(), io })
      process.stdout.write(`OAuth state for '${r.alias}' removed from the keychain.\n`)
      if (r.revocation.status === "revoked") {
        process.stdout.write("The server revoked the tokens.\n")
      } else if (r.revocation.status === "skipped") {
        process.stdout.write(`Tokens not revoked at the server: ${r.revocation.reason}.\n`)
      } else {
        process.stderr.write(
          `Warning: the server could not revoke the tokens (${r.revocation.reason}); they may stay valid there until they expire. The local copy is gone.\n`
        )
      }
      return 0
    }
    const r = await mcpLogin(
      args.key,
      {
        ...(args.url ? { url: args.url } : {}),
        ...(args.scope ? { scope: args.scope } : {}),
        ...(args.clientMetadataUrl ? { clientMetadataUrl: args.clientMetadataUrl } : {}),
        ...(args.clientId ? { clientId: args.clientId } : {}),
        ...(own ? { clientId: own.clientId, clientSecret: own.clientSecret } : {}),
        ...(args.authParams ? { authorizationParams: args.authParams } : {}),
        ...(args.allowTools ? { allowTools: args.allowTools } : {}),
      },
      {
        load: () => loadImportedMcps(),
        save: c => saveImportedMcps(c),
        lock: fn => withImportsLock(fn),
        io,
        argv: rest,
        ...facts,
        print: line => void process.stdout.write(line + "\n"),
        ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.manual
          ? {
              manualCallback: readPastedCallback,
            }
          : {}),
        onAuthorizationUrl: url => {
          const scopes = url.searchParams.get("scope")
          process.stdout.write(
            `Open this URL to authorize (the consent click is yours):\n\n  ${url.toString()}\n\n` +
              `Requested scopes: ${scopes ?? "(server default)"}\n` +
              `Waiting for the callback on ${url.searchParams.get("redirect_uri") ?? "loopback"} …\n`
          )
          if (!args.noOpen) openInBrowser(url.toString())
        },
        verify: async entry => {
          const client = await openMcpClient(
            {
              type: entry.snapshot.type,
              url: entry.snapshot.url!,
              oauth: {
                importId: entry.id,
                alias: entry.alias,
                ...(entry.auth?.scope ? { scope: entry.auth.scope } : {}),
              },
            },
            // `openMcpClient` lives in a different tsup entry than the
            // daemon's own `setMcpCredentialDeps` call in `serve.ts` — its
            // ambient-global fallback would see an empty store here (see
            // `createDaemonOAuthProvider`). Pass `io` explicitly instead.
            { label: `import "${entry.alias}"`, oauthSecrets: io }
          )
          try {
            return (await client.listTools()).tools.map(t => t.name)
          } finally {
            await client.close().catch(() => {})
          }
        },
      }
    )
    process.stdout.write(
      `Logged in: ${r.entry.alias} (${r.entry.id})${r.created ? " — import created" : ""}\n` +
        `Granted scopes: ${r.grantedScope ?? "(not reported)"}\n` +
        `${r.tools.length} tool(s): ${r.tools.join(", ")}\n` +
        "Mount it with a bundle (mcpImports) or `agentproto mcp mount-default`; the daemon must run a build that includes oauth support.\n"
    )
    return 0
  } catch (err) {
    process.stderr.write(`agentproto mcp ${verb}: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}

export async function runMcp(
  argv: readonly string[],
  facts: PersonFacts = cliPersonFacts(),
): Promise<number> {
  const [verb, ...rest] = argv
  if (!verb || verb === "--help" || verb === "-h" || verb === "help") {
    process.stdout.write(USAGE)
    return 0
  }
  if (verb === "add" || verb === "list" || verb === "remove") return runMcpServers(verb, rest)
  if (verb === "add-local") return runMcpAddLocal(rest)
  if (verb === "search") return runMcpSearch(rest)
  if (verb === "login" || verb === "logout") return runLoginLogout(verb, rest, facts)
  if (verb === "mount-default") {
    const [adapter, ...ids] = rest
    if (!adapter || ids.length === 0 || [adapter, ...ids].some(a => a.startsWith("-"))) {
      process.stderr.write(`usage: agentproto mcp mount-default <adapter> <importId...>\n`)
      return 2
    }
    try {
      const r = await mountDefault(adapter, ids, {
        loadImports: () => loadImportedMcps(),
        getBundle,
        createBundle,
        updateBundle,
        loadConfig: () => loadConfigStrict(),
        saveConfig: c => saveConfig(c),
        updateConfig,
        ...facts,
      })
      process.stdout.write(
        `bundle ${r.bundleId}: ${r.bundle}${r.added.length ? ` (+${r.added.join(", ")})` : ""}\n` +
          `defaults.harnesses.${adapter}.bundles: ${r.linked ? "linked" : "already linked"}\n` +
          "New '" + adapter + "' spawns mount these natively; running sessions are unchanged.\n"
      )
      return 0
    } catch (err) {
      process.stderr.write(`agentproto mcp mount-default: ${err instanceof Error ? err.message : String(err)}\n`)
      return 1
    }
  }
  if (verb !== "migrate-secrets") {
    process.stderr.write(`agentproto mcp: unknown subcommand '${verb}'\n\n${USAGE}`)
    return 2
  }
  const apply = rest.includes("--apply")
  const unknown = rest.filter(a => a !== "--apply")
  if (unknown.length > 0) {
    process.stderr.write(`agentproto mcp migrate-secrets: unexpected argument '${unknown[0]}'\n`)
    return 2
  }
  const store = new KeychainStore()
  const split = (ref: string): { path: string; account: string } => {
    const i = ref.lastIndexOf("#")
    return i < 0 ? { path: ref, account: ref } : { path: ref.slice(0, i), account: ref.slice(i + 1) }
  }
  const report = await migrateSecrets(apply, {
    load: () => loadImportedMcps(),
    save: c => saveImportedMcps(c),
    storeMcpSecret: async (ref, value) => {
      await store.write(split(ref), { value, kind: "pat" })
    },
    resolveMcpSecret: async ref => (await store.read(split(ref)))?.value,
  })
  if (report.lines.length === 0) {
    process.stdout.write("No literal header/env values to move.\n")
    return 0
  }
  process.stdout.write(
    `${apply ? "Moved to keychain" : "Would move to keychain (dry run — nothing written; pass --apply)"}:\n` +
      report.lines.map(l => `  ${l}\n`).join("")
  )
  for (const w of report.warnings) process.stderr.write(`warning: ${w}\n`)
  if (apply) process.stdout.write(`${report.moved} value(s) moved.\n`)
  return report.warnings.length > 0 && apply ? 1 : 0
}
