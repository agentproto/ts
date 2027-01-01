/**
 * `agentproto mcp add-local <alias> --from <config 0600> [--allow-tools a,b,…]`
 *
 * Imports a loopback MCP server from a local config file by storing its
 * Authorization credential as an operator-provisioned local file
 * (`host-file:<alias>`). The secret never enters argv, env, command output,
 * logs, imported-mcps.json, or the OS keychain.
 */

import { constants } from "node:fs"
import { link, lstat, mkdir, open, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import {
  IMPORTED_MCPS_PATH,
  loadImportedMcps,
  saveImportedMcps,
  withImportsLock,
  type ImportedMcpEntry,
  type ImportedMcpsConfig,
} from "@agentproto/runtime/mcp-imports"

const NAME = /^[a-z0-9][a-z0-9_-]{0,80}$/
const MAX_CONFIG_BYTES = 64 * 1024
const MAX_CREDENTIAL_BYTES = 8192
const CREDENTIAL_DIR = "mcp-credentials"

export interface AddLocalArgs {
  alias: string
  from: string
  allowTools?: string[]
}

interface AddLocalSource {
  url: string
  authorization: string
}

export interface McpAddLocalDeps {
  home: string
  cwd: string
  uid: number | undefined
  load: () => Promise<ImportedMcpsConfig>
  save: (c: ImportedMcpsConfig) => Promise<void>
  lock: <T>(fn: () => Promise<T>) => Promise<T>
  print: (line: string) => void
  file: string
}

type FsError = NodeJS.ErrnoException

const fail = (message: string): Error => new Error(message)

function isControl(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value)
}

const ALLOW_TOOL = /^[A-Za-z0-9][A-Za-z0-9._:*?-]*$/

function parseAllowTools(value: string): string[] | { error: string } {
  const items = value.split(",").map(s => s.trim()).filter(Boolean)
  if (items.length === 0) return { error: "--allow-tools needs at least one tool name" }
  if (items.some(item => isControl(item) || !ALLOW_TOOL.test(item))) {
    return { error: "--allow-tools contains an invalid tool name" }
  }
  return [...new Set(items)]
}

export function parseAddLocalArgs(argv: readonly string[]): AddLocalArgs | { error: string } {
  let alias = ""
  let from = ""
  let allowTools: string[] | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--from" || a === "--allow-tools") {
      const v = argv[++i]
      if (!v) return { error: `${a} needs a value` }
      if (a === "--from") from = v
      else {
        const parsed = parseAllowTools(v)
        if ("error" in parsed) return { error: parsed.error }
        allowTools = parsed
      }
    } else if (a.startsWith("-")) {
      return { error: `unknown option '${a.split("=")[0]}'` }
    } else if (!alias) {
      alias = a
    } else {
      return { error: "unexpected argument" }
    }
  }
  if (!alias || !NAME.test(alias)) {
    return { error: "an alias is required (lowercase letters, digits, '_' or '-', max 81 chars)" }
  }
  if (!from) return { error: "--from is required" }
  return { alias, from, ...(allowTools ? { allowTools } : {}) }
}

const SECRET_NAME = /token|secret|passw(or)?d|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|authorization|bearer/i
const SECRET_SHAPE =
  /^(sk[-_][\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w{8,}|glpat-[\w-]{8,}|xox[abposr]-[\w-]{8,}|AKIA[0-9A-Z]{16}|AIza[\w-]{20,}|r8_\w{8,}|hf_\w{8,}|npm_\w{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|^bearer\s+[^$\s]/i
const isPlaceholder = (v: string): boolean => v.includes("${")
const isSecretParam = (k: string): boolean => SECRET_NAME.test(k) || /^(key|sig|signature|auth)$/i.test(k)
function urlHoldsSecret(url: URL): boolean {
  return [...url.searchParams].some(([k, v]) => !isPlaceholder(v) && v !== "" && (isSecretParam(k) || SECRET_SHAPE.test(v)))
}

function parseLoopbackHttpUrl(raw: unknown): string | { error: string } {
  if (typeof raw !== "string" || raw.length === 0) return { error: "the source config URL is invalid" }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { error: "the source config URL is invalid" }
  }
  if (!["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username || url.password) {
    return { error: "the source config URL must be a literal http(s) loopback URL" }
  }
  if (urlHoldsSecret(url)) {
    return { error: "the source config URL must not contain secrets; use the Authorization header instead" }
  }
  return url.href
}

function parseAuthorization(raw: unknown): string | { error: string } {
  if (typeof raw !== "string") return { error: "the source config is missing an Authorization header" }
  if (!raw.startsWith("Bearer ") || raw.length <= "Bearer ".length || isControl(raw)) {
    return { error: "the source config Authorization header is invalid" }
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CREDENTIAL_BYTES) {
    return { error: "the source config credential is too large" }
  }
  return raw
}

async function readSourceFile(path: string, uid: number | undefined): Promise<unknown> {
  if (uid === undefined) throw fail("the current user id is unavailable")
  const info = await lstat(path).catch((err: FsError) => {
    if (err.code === "ENOENT") throw fail("the source config file was not found")
    throw fail("the source config file could not be read")
  })
  if (info.isSymbolicLink()) throw fail("the source config file must not be a symbolic link")
  if (!info.isFile()) throw fail("the source config file must be a regular file")
  if (info.uid !== uid) throw fail("the source config file must be owned by the current user")
  if ((info.mode & 0o777) !== 0o600) {
    throw fail("the source config file must have mode 0600")
  }
  if (info.size > MAX_CONFIG_BYTES) throw fail("the source config file is too large")

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw fail("the source config file could not be read")
  })
  try {
    const file = await handle.stat()
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o777) !== 0o600 || file.size > MAX_CONFIG_BYTES) {
      throw fail("the source config file is not safe to read")
    }
    const data = await handle.readFile({ encoding: "utf8" })
    if (Buffer.byteLength(data, "utf8") !== file.size) {
      throw fail("the source config file could not be read")
    }
    try {
      return JSON.parse(data) as unknown
    } catch {
      throw fail("the source config file is not valid JSON")
    }
  } finally {
    await handle.close()
  }
}

export function extractLocalSource(config: unknown, alias: string): AddLocalSource | { error: string } {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { error: "the source config is invalid" }
  }
  const servers = (config as Record<string, unknown>).mcpServers
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { error: "the source config has no mcpServers entry for this alias" }
  }
  const server = (servers as Record<string, unknown>)[alias]
  if (!server || typeof server !== "object" || Array.isArray(server)) {
    return { error: "the source config has no mcpServers entry for this alias" }
  }
  const record = server as Record<string, unknown>
  const type = record.type
  if (type !== undefined && type !== "http") {
    return { error: "the source config must use an http transport" }
  }
  if ("env" in record && record.env !== undefined) {
    return { error: "the source config must not include env values" }
  }
  const url = parseLoopbackHttpUrl(record.url)
  if (typeof url !== "string") return url
  const headers = record.headers
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return { error: "the source config is missing an Authorization header" }
  }
  let authValue: unknown = undefined
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === "authorization") {
      if (authValue !== undefined) return { error: "the source config Authorization header is invalid" }
      authValue = value
    } else {
      return { error: "the source config contains unsupported headers; only Authorization is supported" }
    }
  }
  const authorization = parseAuthorization(authValue)
  if (typeof authorization !== "string") return authorization
  return { url, authorization }
}

function credentialPath(home: string, alias: string): string {
  return join(home, CREDENTIAL_DIR, `${alias}.json`)
}

async function ensureCredentialDir(home: string, uid: number): Promise<string> {
  const dir = join(home, CREDENTIAL_DIR)
  const dirStat = await lstat(dir).catch(async (err: FsError) => {
    if (err.code !== "ENOENT") throw fail("the credential directory is not safe to use")
    await mkdir(dir, { mode: 0o700 })
    return await lstat(dir)
  })
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw fail("the credential directory is not safe to use")
  }
  if (dirStat.uid !== uid || (dirStat.mode & 0o777) !== 0o700) {
    throw fail("the credential directory is not safe to use")
  }
  const checked = await stat(dir).catch(() => { throw fail("the credential directory is not safe to use") })
  if (!checked.isDirectory() || checked.uid !== uid || (checked.mode & 0o777) !== 0o700) {
    throw fail("the credential directory is not safe to use")
  }
  return dir
}

async function publishCredentialFile(opts: {
  dir: string
  alias: string
  uid: number
  url: string
  authorization: string
}): Promise<{ created: boolean; path: string }> {
  const target = join(opts.dir, `${opts.alias}.json`)
  const existing = await lstat(target).catch((err: FsError) => {
    if (err.code === "ENOENT") return undefined
    throw fail("the credential file could not be checked")
  })
  if (existing) {
    throw fail(`the credential file already exists; remove it before retrying: ${target}`)
  }

  const tmp = join(opts.dir, `.${opts.alias}.tmp-${process.pid}-${Date.now()}`)
  const payload = JSON.stringify({ url: opts.url, value: opts.authorization })
  if (Buffer.byteLength(payload, "utf8") > MAX_CREDENTIAL_BYTES) {
    throw fail("the source config credential is too large")
  }

  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    .catch(() => { throw fail("the credential file could not be created") })
  let closed = false
  try {
    const fstat = await handle.stat()
    if (!fstat.isFile() || fstat.uid !== opts.uid || (fstat.mode & 0o077) !== 0) {
      throw fail("the credential file could not be created safely")
    }
    await handle.writeFile(payload, { encoding: "utf8" })
    await handle.sync()
    await handle.close()
    closed = true

    // Re-verify temp before linking.
    const tmpStat = await lstat(tmp).catch(() => { throw fail("the credential file could not be created") })
    if (!tmpStat.isFile() || tmpStat.uid !== opts.uid || (tmpStat.mode & 0o777) !== 0o600 || tmpStat.nlink !== 1) {
      throw fail("the credential file could not be created safely")
    }
    try {
      await link(tmp, target)
    } catch (err) {
      const e = err as FsError
      if (e.code === "EEXIST") {
        throw fail(`the credential file already exists; remove it before retrying: ${target}`)
      }
      throw fail("the credential file could not be published")
    }
    await rm(tmp, { force: true })
    return { created: true, path: target }
  } catch (err) {
    if (!closed) await handle.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

function buildEntry(alias: string, url: string, allowTools?: string[]): ImportedMcpEntry {
  const snapshot = {
    id: `manual:cli:${alias}`,
    source: "workspace" as const,
    scope: "manual",
    name: alias,
    type: "http" as const,
    url,
  }
  return {
    id: snapshot.id,
    alias,
    addedAt: new Date().toISOString(),
    snapshot,
    origin: { kind: "manual", scope: "manual", name: alias },
    resolve: "snapshot",
    subsession: "aip-59",
    secretRefs: { headers: { Authorization: `host-file:${alias}` } },
    ...(allowTools?.length ? { allowTools: [...allowTools] } : {}),
  }
}

function duplicate(config: ImportedMcpsConfig, alias: string): boolean {
  return config.imports.some(e => e.alias === alias || e.id === `manual:cli:${alias}`)
}

export async function mcpAddLocal(input: AddLocalArgs, deps: McpAddLocalDeps): Promise<{ entry: ImportedMcpEntry; credentialPath: string }> {
  const { alias } = input
  const fromPath = resolve(deps.cwd, input.from)
  const raw = await readSourceFile(fromPath, deps.uid)
  const source = extractLocalSource(raw, alias)
  if ("error" in source) throw fail(source.error)

  const targetPath = credentialPath(deps.home, alias)
  let createdCredential = false

  // Check obvious duplicate/import state before touching filesystem.
  const current = await deps.load()
  if (duplicate(current, alias)) {
    throw fail(`'${alias}' is already imported; run \`agentproto mcp remove ${alias}\` first`)
  }
  // Preflight: credential file existing means either a previous interrupted run or conflict.
  const existingCred = await lstat(targetPath).catch((err: FsError) => err.code === "ENOENT" ? undefined : null)
  if (existingCred === null) throw fail("the credential file could not be checked")
  if (existingCred) {
    // If import doesn't exist, tell user to remove file (interrupted run case).
    throw fail(`the credential file already exists; remove it before retrying: ${targetPath}`)
  }

  const saved = await deps.lock(async () => {
    const config = await deps.load()
    if (duplicate(config, alias)) {
      throw fail(`'${alias}' is already imported; run \`agentproto mcp remove ${alias}\` first`)
    }
    const existing = await lstat(targetPath).catch((err: FsError) => err.code === "ENOENT" ? undefined : null)
    if (existing === null) throw fail("the credential file could not be checked")
    if (existing) {
      throw fail(`the credential file already exists; remove it before retrying: ${targetPath}`)
    }

    if (deps.uid === undefined) throw fail("the current user id is unavailable")
    const dir = await ensureCredentialDir(deps.home, deps.uid)

    const published = await publishCredentialFile({
      dir,
      alias,
      uid: deps.uid,
      url: source.url,
      authorization: source.authorization,
    })
    createdCredential = published.created

    const entry = buildEntry(alias, source.url, input.allowTools)
    try {
      await deps.save({ ...config, imports: [...config.imports, entry] })
      return entry
    } catch (err) {
      if (createdCredential) {
        await rm(targetPath, { force: true }).catch(() => {})
      }
      throw err
    }
  })

  deps.print(`Imported '${alias}' from local config.`)
  deps.print(`  url: ${source.url}`)
  deps.print(`  credential: ${targetPath}`)
  deps.print(`Saved to ${deps.file} (id manual:cli:${alias}).`)
  return { entry: saved, credentialPath: targetPath }
}

export async function runMcpAddLocal(argv: readonly string[]): Promise<number> {
  const parsed = parseAddLocalArgs(argv)
  if ("error" in parsed) {
    process.stderr.write(`agentproto mcp add-local: ${parsed.error}\n`)
    return 2
  }
  try {
    await mcpAddLocal(parsed, {
      home: agentprotoHome(),
      cwd: process.cwd(),
      uid: process.geteuid?.(),
      load: () => loadImportedMcps(),
      save: c => saveImportedMcps(c),
      lock: fn => withImportsLock(fn),
      print: line => void process.stdout.write(line + "\n"),
      file: IMPORTED_MCPS_PATH(),
    })
    return 0
  } catch (err) {
    process.stderr.write(`agentproto mcp add-local: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}
