/**
 * `agentproto mcp add|list|remove` — import an MCP server by naming it, with no
 * `.mcp.json` to write and no workspace to register.
 *
 * `add` shows the exact command, starts the server and lists its tools, and only
 * then saves the import: a server that does not start leaves nothing behind.
 * Every `--env` / `--header` value goes to the OS keychain; a value that looks
 * like a secret anywhere it would be stored in clear (server arguments, URL) is
 * refused. No value is ever printed, errors included.
 */

import { existsSync } from "node:fs"
import { readFile, rm } from "node:fs/promises"
import { createInterface } from "node:readline"
import { basename, isAbsolute, resolve as resolvePath } from "node:path"
import { KeychainStore } from "@agentproto/auth"
import { insideDaemonSession, startedByDaemon } from "@agentproto/runtime/operator-credential"
import { openMcpClient } from "@agentproto/runtime/mcp-client-pool"
import {
  IMPORTED_MCPS_PATH,
  loadImportedMcps,
  moveEntrySecrets,
  saveImportedMcps,
  sessionsUsingMcpImport,
  withImportsLock,
  SECRET_NAME,
  SECRET_SHAPE,
  isSecretPlaceholder,
  urlHoldsSecret,
  type ImportedMcpEntry,
  type ImportedMcpsConfig,
} from "@agentproto/runtime/mcp-imports"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { readOnlyAllowTools } from "@agentproto/runtime/mcp-library"
import { mcpOAuthClientRef, mcpOAuthRef } from "@agentproto/runtime/mcp-oauth"
import { discoverDaemon, httpGetJson } from "./_daemon-helpers.js"

export { urlHoldsSecret }

const HIDDEN = "<hidden>"
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.+)$/

// ── Secret detection ─────────────────────────────────────────────

/** `--token-file`, `--api-key-env`, `--max-tokens`… name where a secret is, or are not one. */
const NOT_THE_VALUE = /(file|path|dir|env|url|uri|name|type|mode|limit|timeout|tokens)$/i
const URL_PASSWORD = /:\/\/[^/\s:@]*:[^/\s@$]+@/
const AUTH_HEADER = /^\s*(authorization|x-api-key|cookie)\s*:\s*(?!.*\$\{)\S/i

/** Indexes of the arguments that hold a secret. */
function secretArgIndexes(args: readonly string[]): number[] {
  const found = new Set<number>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const pair = /^-{0,2}([\w.-]+)=(.*)$/s.exec(a)
    const value = pair ? pair[2]! : a
    if (SECRET_SHAPE.test(value) || URL_PASSWORD.test(a) || AUTH_HEADER.test(a)) found.add(i)
    else if (pair && SECRET_NAME.test(pair[1]!) && !NOT_THE_VALUE.test(pair[1]!) && value && !isSecretPlaceholder(value)) found.add(i)
    if (!pair && a.startsWith("-") && SECRET_NAME.test(a) && !NOT_THE_VALUE.test(a)) {
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith("-") && !isSecretPlaceholder(next)) found.add(i + 1)
    }
  }
  return [...found]
}

export function hideArgs(args: readonly string[]): string[] {
  const hidden = new Set(secretArgIndexes(args))
  return args.map((a, i) => {
    if (!hidden.has(i)) return a
    const eq = /^(-{0,2}[\w.-]+=)/.exec(a)
    return eq ? `${eq[1]}${HIDDEN}` : HIDDEN
  })
}

export function hideUrl(raw: string): string {
  try {
    const u = new URL(raw)
    if (!urlHoldsSecret(u)) return raw
    u.username = ""
    u.password = ""
    for (const k of [...u.searchParams.keys()]) u.searchParams.set(k, "hidden")
    return u.toString()
  } catch {
    return HIDDEN
  }
}

/** Replace every known secret value in a text that will be shown (server stderr, errors). */
function redact(text: string, secrets: ReadonlySet<string>): string {
  let out = text
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join(HIDDEN)
  return out
}

/** A server chooses its own names: no control characters reach the terminal. */
export const printable = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")

const shellQuote = (s: string): string => (/^[A-Za-z0-9_@%+=:,./<>-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)
const commandLine = (command: string, args: readonly string[]): string => [command, ...args].map(shellQuote).join(" ")

// ── Package versions ─────────────────────────────────────────────

const EXACT_VERSION = /^(@[^/@]+\/)?[^@]+@\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/

/** The registry package a runner (`npx`, `bunx`, `pnpm dlx`…) will fetch, and whether its version is exact. */
export function packageSpec(command: string, args: readonly string[]): { spec: string; pinned: boolean } | undefined {
  const runner = basename(command).replace(/\.(cmd|exe)$/i, "")
  let rest = [...args]
  if (runner === "pnpm" || runner === "yarn" || runner === "npm") {
    const i = rest.findIndex(a => a === "dlx" || (runner === "npm" && (a === "exec" || a === "x")))
    if (i < 0) return undefined
    rest = rest.slice(i + 1)
  } else if (runner !== "npx" && runner !== "bunx") return undefined
  let spec: string | undefined
  for (let i = 0; i < rest.length && spec === undefined; i++) {
    const a = rest[i]!
    if (a === "-p" || a === "--package") spec = rest[i + 1]
    else if (a.startsWith("--package=")) spec = a.slice("--package=".length)
    else if (!a.startsWith("-")) spec = a
  }
  if (spec === undefined || /^[./]/.test(spec)) return undefined
  return { spec, pinned: EXACT_VERSION.test(spec) }
}

// ── Arguments ────────────────────────────────────────────────────

export interface AddArgs {
  name: string
  url?: string
  sse: boolean
  command?: string
  args: string[]
  /** `undefined` value = take it from the caller's environment. */
  env: Array<[string, string | undefined]>
  headers: Array<[string, string]>
  /** Only the actions the server declares read-only, as listed now, may be called. */
  readOnly: boolean
  /** In an interactive terminal, do not ask before saving a read-only list. */
  yes: boolean
}

/** Errors never repeat what was typed beyond an option's name: it may be a secret. */
export function parseAddArgs(argv: readonly string[]): AddArgs | { error: string } {
  const dashes = argv.indexOf("--")
  const own = dashes < 0 ? argv : argv.slice(0, dashes)
  const server = dashes < 0 ? [] : argv.slice(dashes + 1)
  const out: AddArgs = { name: "", sse: false, args: server.slice(1), env: [], headers: [], readOnly: false, yes: false }
  if (server[0] !== undefined) out.command = server[0]
  for (let i = 0; i < own.length; i++) {
    const a = own[i]!
    if (a === "--sse") out.sse = true
    else if (a === "--read-only") out.readOnly = true
    else if (a === "--yes" || a === "-y") out.yes = true
    else if (a === "--url" || a === "--env" || a === "--header") {
      const v = own[++i]
      if (!v) return { error: `${a} needs a value` }
      if (a === "--url") out.url = v
      else if (a === "--env") {
        const eq = v.indexOf("=")
        const key = eq < 0 ? v : v.slice(0, eq)
        if (!ENV_KEY.test(key)) return { error: "--env takes KEY or KEY=value" }
        out.env.push([key, eq < 0 ? undefined : v.slice(eq + 1)])
      } else {
        const h = HEADER.exec(v)
        if (!h) return { error: "--header takes 'Name: value'" }
        out.headers.push([h[1]!, h[2]!])
      }
    } else if (a.startsWith("-")) return { error: `unknown option '${a.split("=")[0]}'` }
    else if (!out.name) out.name = a
    else return { error: "unexpected argument after the name (the server command goes after `--`)" }
  }
  if (!out.name || !NAME.test(out.name)) return { error: "a name is required (letters, digits, '.', '_', '-')" }
  if (!out.url === !out.command) return { error: "give either `-- <command> <args…>` or `--url <address>`" }
  if (out.url !== undefined) {
    let protocol = ""
    try {
      protocol = new URL(out.url).protocol
    } catch {
      // reported below
    }
    if (protocol !== "http:" && protocol !== "https:") return { error: "--url takes an http(s) address" }
    if (out.env.length) return { error: "--env is for a command; use --header with --url" }
  } else if (out.headers.length || out.sse) return { error: "--header and --sse are for --url" }
  return out
}

// ── add / list / remove ──────────────────────────────────────────

export interface ServerProbe {
  /** `name version` as the server reports itself. */
  server?: string
  tools: { name: string; readOnlyHint?: boolean }[]
}

/** What tells whether a person is here. A terminal alone does not. */
export interface PersonFacts {
  /** stdin and stdout are a terminal. */
  interactive?: boolean
  /** This process runs inside a daemon session. */
  insideDaemonSession?: boolean
  /** This process was started by the daemon. */
  startedByDaemon?: boolean
}

export const personPresent = (f: PersonFacts): boolean =>
  Boolean(f.interactive) && !f.insideDaemonSession && !f.startedByDaemon

/** The facts about this process, for the CLI wiring. */
export function cliPersonFacts(): PersonFacts {
  return {
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    insideDaemonSession: insideDaemonSession(),
    startedByDaemon: startedByDaemon(),
  }
}

export interface McpAddDeps extends PersonFacts {
  load: () => Promise<ImportedMcpsConfig>
  save: (c: ImportedMcpsConfig) => Promise<void>
  /** The imports file's lock: held across duplicate check, keychain writes and save. */
  lock: <T>(fn: () => Promise<T>) => Promise<T>
  secrets: {
    store: (ref: string, value: string) => Promise<void>
    resolve: (ref: string) => Promise<string | undefined>
    remove: (ref: string) => Promise<void>
  }
  print: (line: string) => void
  env: Record<string, string | undefined>
  cwd: string
  /** Path of the imports file, for messages. */
  file: string
  connect?: (entry: ImportedMcpEntry) => Promise<ServerProbe>
  /** Asked before a read-only list is saved, with the actions kept. */
  confirm?: (allowed: string[], all: string[]) => Promise<boolean>
  /** Overall bound on the start + tool listing. */
  timeoutMs?: number
}

/** Above the MCP SDK's own 60 s per request: this one catches a transport that never opens (SSE). */
const PROBE_TIMEOUT_MS = 150_000

class ProbeTimeoutError extends Error {}

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeoutError(`no answer within ${Math.round(ms / 1000)} s`)), ms)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

async function probeServer(entry: ImportedMcpEntry): Promise<ServerProbe> {
  const { type, command, args, cwd, env, url, headers } = entry.snapshot
  const client = await openMcpClient(
    { type, command, args, cwd, env, url, headers },
    { label: `"${entry.alias}"`, expandHeaders: true, programEnv: "declared" },
  )
  try {
    const tools: ServerProbe["tools"] = []
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...page.tools.map(t => ({ name: t.name, readOnlyHint: t.annotations?.readOnlyHint })))
      cursor = page.nextCursor
    } while (cursor)
    const v = client.getServerVersion()
    return { tools, ...(v ? { server: `${v.name} ${v.version}` } : {}) }
  } finally {
    await client.close().catch(() => {})
  }
}

/** Set only when the command relies on where it was typed: the daemon runs elsewhere. */
function neededCwd(command: string, args: readonly string[], cwd: string): string | undefined {
  const relative = (v: string): boolean => !v.startsWith("-") && !isAbsolute(v) && (v.startsWith(".") || existsSync(resolvePath(cwd, v)))
  return (command.includes("/") && !isAbsolute(command)) || args.some(relative) ? cwd : undefined
}

export interface McpAddReport {
  entry: ImportedMcpEntry
  tools: string[]
}

/** Values that must never be shown: what --env and --header carry, and secret-named variables. */
function knownSecrets(input: Pick<AddArgs, "env" | "headers">, env: McpAddDeps["env"]): Set<string> {
  const secrets = new Set<string>()
  const expand = (v: string): string => v.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, k: string, d?: string) => env[k] ?? d ?? "")
  const given = [...input.env.map(([k, v]) => v ?? env[k] ?? ""), ...input.headers.map(([, v]) => v)]
  for (const v of given) {
    for (const s of [v, expand(v), v.replace(/^\w+\s+/, "")]) if (s.length >= 4) secrets.add(s)
  }
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 4 && SECRET_NAME.test(k)) secrets.add(v)
  return secrets
}

/** A word of a command to paste into a shell, with the known and secret-shaped parts hidden. */
function pasteWord(secrets: ReadonlySet<string>): (s: string) => string {
  const scrub = (word: string): string =>
    redact(word, secrets)
      .split(/([/\\?&#=:;,\s]+)/)
      .map(part => (SECRET_SHAPE.test(part) ? HIDDEN : part))
      .join("")
  // Stricter than `shellQuote`, which is for display: this line gets pasted into a shell.
  return s => quoteWord(scrub(s))
}

const quoteWord = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

function refusedByHand(line: string, notes: string[] = [], what = "adding an MCP server"): string {
  const all = [
    ...notes,
    ...(line.includes("<value>") || line.includes(HIDDEN) ? [`replace each <value> or ${HIDDEN} with the real one`] : []),
  ]
  return (
    `${what} needs a person at an interactive terminal, so nothing was saved. ` +
    `Run this by hand in a terminal${all.length ? ` (${all.join("; ")})` : ""}:\n  ${line}`
  )
}

/** A word safe to show on a terminal: quoted as for a shell, with secret-looking parts hidden. */
export function shownWord(env: McpAddDeps["env"] = process.env): (s: string) => string {
  const word = pasteWord(knownSecrets({ env: [], headers: [] }, env))
  return s => printable(word(s))
}

/** The same refusal for the other ways in: `argv` is what follows `base` on the command line. */
export function byHandArgv(
  argv: readonly string[],
  { what, base = ["agentproto", "mcp"] }: { what?: string; base?: string[] } = {},
): string {
  const word = pasteWord(knownSecrets({ env: [], headers: [] }, process.env))
  let fragment = false
  const safe = hideArgs(argv).map((a, i) => {
    if (argv[i - 1] !== "--url" || a === HIDDEN) return a
    const [url = "", ...rest] = a.split("#")
    fragment ||= rest.length > 0
    return hideUrl(url)
  })
  const line = printable([...base, ...safe.map(word)].join(" "))
  return refusedByHand(line, fragment ? ["the URL fragment, after #, was removed"] : [], what)
}

/** The refusal of an add made without a person: why, and the same add to type in a terminal, with no secret in it. */
function byHand(input: AddArgs, deps: Pick<McpAddDeps, "env" | "cwd">): string {
  const word = pasteWord(knownSecrets(input, deps.env))
  const quote = quoteWord

  const words = ["agentproto", "mcp", "add", word(input.name)]
  // A fragment is never sent to a server, so leaving it out does not change what is added.
  const [url, ...fragment] = input.url?.split("#") ?? []
  if (url !== undefined) words.push("--url", word(hideUrl(url)))
  if (input.sse) words.push("--sse")
  if (input.readOnly) words.push("--read-only")
  for (const [key] of input.env) words.push("--env", quote(key))
  for (const [key, value] of input.headers) {
    words.push("--header", quote(`${key}: ${/^((Bearer|Basic|Token) )?\$\{\w+\}$/.test(value) ? value : "<value>"}`))
  }
  let cd = ""
  if (input.command !== undefined) {
    // What is glued to a short option may be its value, so it is not shown.
    const args = hideArgs(input.args).map(a => (/^-[A-Za-z0-9]./.test(a) ? `${a.slice(0, 2)}${HIDDEN}` : a))
    words.push("--", word(input.command), ...args.map(word))
    const cwd = neededCwd(input.command, input.args, deps.cwd)
    if (cwd) cd = `cd ${word(cwd)} && `
  }
  const line = printable(cd + words.join(" "))
  return refusedByHand(line, [
    ...(input.env.length ? ["set each --env variable there first"] : []),
    ...(fragment.length ? ["the URL fragment, after #, was removed"] : []),
  ])
}

export async function mcpAdd(input: AddArgs, deps: McpAddDeps): Promise<McpAddReport> {
  // First, before anything is started or contacted. `--yes` cannot stand in for the person.
  if (!personPresent(deps)) throw new Error(byHand(input, deps))
  const { name, command, args } = input
  const duplicate = (c: ImportedMcpsConfig): boolean => c.imports.some(e => e.alias === name || e.id === `manual:cli:${name}`)
  const taken = `'${name}' is already imported; run \`agentproto mcp remove ${name}\` first, or pick another name`

  if (command !== undefined) {
    if (URL_PASSWORD.test(command) || SECRET_SHAPE.test(command)) {
      throw new Error(
        "the command itself holds a secret: it is stored in clear, so nothing was saved. Give the program to run after `--`.",
      )
    }
    const i = secretArgIndexes(args)[0]
    if (i !== undefined) {
      throw new Error(
        `server argument ${i + 1} looks like a secret: arguments are stored in clear, so nothing was saved. ` +
          "Pass it with --env KEY (the value is read from your environment and kept in the OS keychain), if the server reads it from a variable.",
      )
    }
  } else if (input.url!.includes("${")) {
    throw new Error(
      "variables in a URL are not expanded, so nothing was saved. Give the full URL; send a secret with --header 'Name: value'.",
    )
  } else if (urlHoldsSecret(new URL(input.url!))) {
    throw new Error(
      "the URL holds a secret: it is stored in clear, so nothing was saved. Send it with --header 'Name: value' (kept in the OS keychain).",
    )
  }

  const env: Record<string, string> = {}
  for (const [key, value] of input.env) {
    const v = value ?? deps.env[key]
    if (v === undefined) throw new Error(`--env ${key}: the variable is not set in this environment`)
    env[key] = v
  }
  const headers = Object.fromEntries(input.headers)

  const secrets = knownSecrets(input, deps.env)

  if (duplicate(await deps.load())) throw new Error(taken)

  const id = `manual:cli:${name}`
  const cwd = command === undefined ? undefined : neededCwd(command, args, deps.cwd)
  const snapshot: ImportedMcpEntry["snapshot"] = {
    id,
    source: "workspace",
    scope: "manual",
    name,
    ...(command !== undefined
      ? { type: "stdio", command, args, ...(cwd ? { cwd } : {}), ...(input.env.length ? { env } : {}) }
      : { type: input.sse ? "sse" : "http", url: input.url!, ...(input.headers.length ? { headers } : {}) }),
  }
  const entry: ImportedMcpEntry = {
    id,
    alias: name,
    addedAt: new Date().toISOString(),
    snapshot,
    origin: { kind: "manual", scope: "manual", name },
    resolve: "snapshot",
  }

  // Everything that will run or be contacted, before it is.
  deps.print(`Adding MCP server '${name}' (${snapshot.type})`)
  if (command !== undefined) {
    deps.print(`  command: ${commandLine(command, args)}`)
    const pkg = packageSpec(command, args)
    deps.print(
      `  version: ${pkg ? `${pkg.spec}${pkg.pinned ? " (exact)" : " (not fixed)"}` : "none stated (not a package runner)"}`,
    )
    if (pkg && !pkg.pinned) {
      deps.print(
        `  warning: '${pkg.spec}' has no fixed version, so a later start may run different code. Pin it, e.g. <package>@1.2.3.`,
      )
    }
    for (const k of Object.keys(env)) deps.print(`  env: ${k}=${HIDDEN}`)
  } else {
    deps.print(`  url: ${input.url}`)
    for (const k of Object.keys(headers)) deps.print(`  header: ${k}: ${HIDDEN}`)
  }
  deps.print("Starting it to list its tools (nothing is saved yet)…")

  let probe: ServerProbe
  try {
    probe = await within(deps.timeoutMs ?? PROBE_TIMEOUT_MS, (deps.connect ?? probeServer)(entry))
  } catch (err) {
    const why = redact(err instanceof Error ? err.message : String(err), secrets)
    const needsLogin = command === undefined && /401|unauthorized/i.test(why)
    // `mcp login` imports every action, writes included: it must not be suggested for a read-only add.
    const oauth = needsLogin
      ? input.readOnly
        ? "\nThis server needs an account and cannot be added read-only yet; nothing was added."
        : `\nIf this server signs in with OAuth: agentproto mcp login ${name} --url ${shellQuote(input.url!)}`
      : ""
    // No `cause`: it would carry the unredacted text.
    const message = `'${name}' did not start, nothing was saved: ${why}${oauth}`
    throw err instanceof ProbeTimeoutError ? new ProbeTimeoutError(message) : new Error(message)
  }
  // The list is the tools seen now: one the server adds later is not in it. A name made of pattern characters refuses the whole add.
  const allowTools = input.readOnly ? readOnlyAllowTools(probe.tools) : undefined
  const toolNames = probe.tools.map(t => t.name)
  const server = probe.server ? printable(redact(probe.server, secrets)) : "(no name)"
  deps.print(`Server answered: ${server}, ${toolNames.length} tool(s)`)
  if (toolNames.length) deps.print(`  ${printable(redact(toolNames.join(", "), secrets))}`)
  if (allowTools) {
    deps.print(`Read-only: ${allowTools.length} of ${toolNames.length} tool(s) allowed, the ones the server declares read-only. Actions it adds later stay blocked.`)
    if (allowTools.length) deps.print(`  allowed: ${printable(redact(allowTools.join(", "), secrets))}`)
    if (!input.yes && !(await deps.confirm?.(allowTools, toolNames))) throw new Error("not confirmed, so nothing was saved")
    deps.print("  A read still sends what it asks to the server, and the declaration is the server's own word.")
  }

  const saved = await deps.lock(async () => {
    const config = await deps.load()
    if (duplicate(config)) throw new Error(taken)
    const refs: string[] = []
    try {
      const moved = await moveEntrySecrets(entry, {
        storeMcpSecret: async (ref, value) => {
          refs.push(ref)
          await deps.secrets.store(ref, value)
        },
        resolveMcpSecret: deps.secrets.resolve,
      })
      if (moved.warnings.length) {
        // `moveEntrySecrets` would keep the value in clear: refuse instead.
        const keys = refs.map(r => r.slice(r.lastIndexOf("#") + 1)).join(", ")
        throw new Error(`could not store a value in the OS keychain (tried ${keys}); nothing was saved`)
      }
      const withList = allowTools ? { ...moved.entry, allowTools } : moved.entry
      await deps.save({ ...config, imports: [...config.imports, withList] })
      return withList
    } catch (err) {
      for (const ref of refs) await deps.secrets.remove(ref).catch(() => {})
      throw err
    }
  })

  deps.print(`Saved to ${deps.file} (id ${id}). No .mcp.json written, workspaces.json untouched.`)
  const stored = [...Object.values(saved.secretRefs?.env ?? {}), ...Object.values(saved.secretRefs?.headers ?? {})]
  for (const ref of stored) deps.print(`  secret stored in the OS keychain: ${ref}`)
  if (saved.snapshot.type === "stdio") deps.print("The daemon asks the owner once before it first starts this command (if its environment changes what runs, only the owner's own start asks).")
  return { entry: saved, tools: toolNames }
}

export async function mcpList(deps: Pick<McpAddDeps, "load" | "print">): Promise<void> {
  const { imports } = await deps.load()
  if (imports.length === 0) {
    deps.print("No imported MCP server. Add one with `agentproto mcp add`.")
    return
  }
  for (const e of imports) {
    const s = e.snapshot
    deps.print(`${printable(e.alias)}  (${s.type}, id ${printable(e.id)})`)
    if (s.command) deps.print(`  command: ${printable(commandLine(s.command, hideArgs(s.args ?? [])))}`)
    if (s.url) deps.print(`  url: ${printable(hideUrl(s.url))}`)
    const keys = [...Object.keys(s.env ?? {}).map(k => `env ${k}`), ...Object.keys(s.headers ?? {}).map(k => `header ${k}`)]
    if (keys.length) deps.print(`  set (values not shown): ${printable(keys.join(", "))}`)
  }
}

export interface McpRemoveDeps extends Pick<McpAddDeps, "load" | "save" | "lock" | "secrets" | "print"> {
  /** Ids of running sessions that mount the import. */
  sessionsUsing: (id: string) => Promise<string[]>
  /** Agentproto home (tests). Defaults to agentprotoHome(). */
  home?: string
}

async function localCredentialRefPath(entry: ImportedMcpEntry, home = agentprotoHome()): Promise<string | undefined> {
  // Only clean up credentials created by `mcp add-local`: snapshot http, loopback,
  // resolve snapshot, aip-59, and a host-file ref for the entry's own alias.
  if (entry.snapshot.type !== "http" || entry.resolve === "live" || entry.subsession !== "aip-59") return undefined
  let target: URL
  try {
    target = new URL(entry.snapshot.url ?? "")
    if (!["http:", "https:"].includes(target.protocol) || !["127.0.0.1", "[::1]"].includes(target.hostname) || target.username || target.password) return undefined
  } catch {
    return undefined
  }
  const refs = entry.secretRefs?.headers ?? {}
  for (const [key, ref] of Object.entries(refs)) {
    if (key.toLowerCase() !== "authorization" || typeof ref !== "string" || !ref.startsWith("host-file:")) continue
    const alias = ref.slice("host-file:".length)
    if (alias !== entry.alias || !/^[a-z0-9][a-z0-9_-]{0,80}$/.test(alias)) continue
    const path = resolvePath(home, "mcp-credentials", `${alias}.json`)
    // Alias is already constrained to [a-z0-9_-]; join/resolve cannot escape dir.
    // Only delete files that were created by `mcp add-local` (marked) for this exact URL.
    try {
      const raw = await readFile(path, "utf8")
      const parsed = JSON.parse(raw) as { url?: unknown; value?: unknown; managedBy?: unknown }
      if (parsed.managedBy !== "mcp-add-local") return undefined
      if (parsed.url !== target.href) return undefined
      if (typeof parsed.value !== "string" || !parsed.value.startsWith("Bearer ")) return undefined
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT") return undefined
      return undefined // unknown/unreadable file: do not delete
    }
    return path
  }
  return undefined
}

export async function mcpRemove(key: string, opts: { force: boolean }, deps: McpRemoveDeps): Promise<void> {
  const find = (config: ImportedMcpsConfig): ImportedMcpEntry => {
    const byId = config.imports.filter(e => e.id === key)
    const found = byId.length ? byId : config.imports.filter(e => e.alias === key)
    if (found.length === 0) throw new Error(`no imported MCP named '${key}' (see \`agentproto mcp list\`)`)
    if (found.length > 1) throw new Error(`several imports are named '${key}', remove by id: ${found.map(e => e.id).join(", ")}`)
    return found[0]!
  }
  const { id } = find(await deps.load())
  // Outside the lock: a slow daemon must not hold up the other writers.
  const sessions = opts.force ? [] : await deps.sessionsUsing(id)
  if (sessions.length) {
    throw new Error(`'${key}' is mounted by running session(s) ${sessions.join(", ")}; pass --force to remove it anyway`)
  }
  const removed = await deps.lock(async () => {
    const config = await deps.load()
    const entry = find(config)
    if (entry.id !== id) throw new Error(`'${key}' changed while it was being removed; run the command again`)
    await deps.save({ ...config, imports: config.imports.filter(e => e.id !== id) })
    return entry
  })
  deps.print(`Removed '${removed.alias}' (${removed.id}).`)
  const refs = [...Object.values(removed.secretRefs?.env ?? {}), ...Object.values(removed.secretRefs?.headers ?? {})]
    .filter(ref => ref.startsWith("agentproto/mcp-import/"))
  if (removed.auth?.type === "oauth") refs.push(mcpOAuthRef(removed.id), mcpOAuthClientRef(removed.id))
  for (const ref of refs) {
    try {
      await deps.secrets.remove(ref)
      deps.print(`  removed from the OS keychain: ${ref}`)
    } catch {
      deps.print(`  warning: could not remove this OS keychain entry: ${ref}`)
    }
  }
  const localCred = await localCredentialRefPath(removed, deps.home)
  if (localCred) {
    try {
      await rm(localCred, { force: false })
      deps.print(`  removed local credential file: ${localCred}`)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === "ENOENT") deps.print(`  local credential file already absent: ${localCred}`)
      else deps.print(`  warning: could not remove local credential file: ${localCred}`)
    }
  }
}

// ── CLI wiring ───────────────────────────────────────────────────

async function askToConfirm(allowed: string[]): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await new Promise<boolean>(resolve => {
      const onClose = () => resolve(false)
      rl.once("close", onClose)
      rl.question(`Save with only these ${allowed.length} action(s) allowed? [y/N] `, answer => {
        rl.off("close", onClose)
        resolve(/^y(es)?$/i.test(answer.trim()))
      })
    })
  } finally {
    rl.close()
  }
}

function realDeps(): McpAddDeps {
  const store = new KeychainStore()
  const split = (ref: string): { path: string; account: string } => {
    const i = ref.lastIndexOf("#")
    return i < 0 ? { path: ref, account: ref } : { path: ref.slice(0, i), account: ref.slice(i + 1) }
  }
  return {
    load: () => loadImportedMcps(),
    save: c => saveImportedMcps(c),
    lock: fn => withImportsLock(fn),
    secrets: {
      store: async (ref, value) => {
        await store.write(split(ref), { value, kind: "pat" })
      },
      resolve: async ref => (await store.read(split(ref)))?.value,
      remove: async ref => {
        await store.delete(split(ref))
      },
    },
    print: line => void process.stdout.write(line + "\n"),
    env: process.env,
    cwd: process.cwd(),
    file: IMPORTED_MCPS_PATH(),
    ...cliPersonFacts(),
    confirm: askToConfirm,
  }
}

/** Running sessions of the local daemon that mount `id`; none when no daemon answers. */
async function daemonSessionsUsing(id: string): Promise<string[]> {
  try {
    const { found } = await discoverDaemon()
    if (!found) return []
    const body = await httpGetJson<{ sessions?: Parameters<typeof sessionsUsingMcpImport>[1] }>(`${found.url}/sessions`, {
      ...(found.token ? { token: found.token } : {}),
      signal: AbortSignal.timeout(3_000),
    })
    return sessionsUsingMcpImport(id, body.sessions ?? [])
  } catch {
    process.stderr.write("note: the daemon did not answer, so running sessions were not checked.\n")
    return []
  }
}

export async function runMcpServers(verb: "add" | "list" | "remove", rest: readonly string[]): Promise<number> {
  const fail = (message: string, code: number): number => {
    process.stderr.write(`agentproto mcp ${verb}: ${message}\n`)
    return code
  }
  try {
    if (verb === "add") {
      const args = parseAddArgs(rest)
      if ("error" in args) return fail(args.error, 2)
      await mcpAdd(args, realDeps())
    } else if (verb === "list") {
      if (rest.length) return fail("takes no argument", 2)
      await mcpList(realDeps())
    } else {
      const force = rest.includes("--force")
      const names = rest.filter(a => a !== "--force")
      if (names.length !== 1 || names[0]!.startsWith("-")) return fail("usage: agentproto mcp remove <name|id> [--force]", 2)
      await mcpRemove(names[0]!, { force }, { ...realDeps(), sessionsUsing: daemonSessionsUsing })
    }
    return 0
  } catch (err) {
    // A transport still trying to open would keep the process alive.
    if (err instanceof ProbeTimeoutError) setTimeout(() => process.exit(1), 500).unref()
    return fail(err instanceof Error ? err.message : String(err), 1)
  }
}
