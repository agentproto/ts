/**
 * One private `HERMES_HOME` per agentproto session.
 *
 * Since 1.x `hermes acp` is only a viewer: a background gateway, one per
 * `HERMES_HOME`, runs the sessions, with the env of whichever client started
 * it. agentproto hands each session its system prompt
 * (`AGENTPROTO_SYSTEM_PROMPT_FILE`) and API key through the spawn env, so on a
 * shared `~/.hermes` the second session answers with the first one's prompt and
 * bills the first one's key. A home per session gives each its own gateway.
 *
 * The same layout is used for 0.x, whose ACP server runs in-process and does
 * not need it: one code path, and nothing to detect before the spawn.
 *
 * The driver links the entries below back to the operator's home
 * (`stateHome.share` / `shareReadOnly`); this module derives what cannot be
 * linked and stops the session's gateway. It never writes to the real home and
 * never logs a value it read there.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import {
  GUARDED_SESSION_ENV,
  linkEntry,
  type AgentCliStateHome,
  type AgentCliStateHomeContext,
  type AgentCliStateHomePrepared,
} from "@agentproto/harness"
import { Document, isMap, isNode, isSeq, parse, parseDocument, visit, YAMLMap } from "yaml"

/**
 * Hermes' home relative to `$HOME`: `%LOCALAPPDATA%\hermes` on Windows,
 * `~/.hermes` everywhere else (same rule as hermes' own `hermes_constants.py`).
 */
export const HERMES_DEFAULT_HOME_DIR =
  process.platform === "win32" ? "AppData/Local/hermes" : ".hermes"

/**
 * Shared with the operator's home, both ways: logins (hermes writes through the
 * link and takes its lock beside the target, so a token refresh lands in the
 * real file) and what the user curates or hermes learns.
 */
const SHARED = [
  "auth.json",
  ".anthropic_oauth.json",
  "google_token.json",
  "google_client_secret.json",
  "mcp-tokens",
  "SOUL.md",
  "memories",
  "plugin-data",
  "skills",
  // Public model catalogue, 7 MB that every new home would download again.
  "models_dev_cache.json",
  "models_dev_cache.etag",
]

/**
 * Shared too, but read-only to an OS-confined session: installed code and
 * assets. Without `installs` and `tools` hermes 1.x downloads hundreds of MB
 * into every new home. `bin` / `node` are their 0.x counterparts.
 */
const SHARED_READ_ONLY = [
  "installs",
  "tools",
  "bin",
  "node",
  "models",
  "runtimes",
  "scripts",
  "skins",
  "skill-bundles",
]

/**
 * Every messaging or inbound platform hermes can start. A 1.x gateway connects
 * all configured ones, from config.yaml or from credentials in the env, so an
 * agent session's gateway would log in as the operator's bots next to their
 * own gateway: duplicate replies and stolen updates. An explicit
 * `enabled: false` is the one setting that beats credentials in the env.
 */
const PLATFORMS = [
  "a2a",
  "api_server",
  "bluebubbles",
  "buzz",
  "dingtalk",
  "discord",
  "email",
  "feishu",
  "google_chat",
  "homeassistant",
  "irc",
  "line",
  "matrix",
  "mattermost",
  "msgraph_webhook",
  "ntfy",
  "photon",
  "qqbot",
  "raft",
  "relay",
  "signal",
  "simplex",
  "slack",
  "sms",
  "teams",
  "telegram",
  "webhook",
  "wecom",
  "wecom_callback",
  "weixin",
  "whatsapp",
  "whatsapp_cloud",
  "yuanbao",
]

/** Catalog plugins 1.x installs once into every new home, unless recorded. */
const DEFAULT_PLUGINS = ["google", "hermes-mobile-app-connector", "qqbot", "weixin"]

/**
 * How long a session's gateway may outlive its last client (hermes: 600 s).
 * agentproto stops it when the session ends, so this only covers a daemon that
 * died before it could. It must stay above a slow client start, since the
 * gateway counts idle time from its own boot: measured 8 to 13 s on a loaded
 * machine, so 60 s leaves a wide margin and frees some 450 MB ten times sooner.
 */
export const HERMES_GATEWAY_IDLE_EXIT_SECONDS = 60

/** Bound on waiting for a stopped gateway to finish its shutdown. */
const GATEWAY_STOP_TIMEOUT_MS = 15_000

function stringsAt(doc: Document, path: string[]): string[] {
  const node = doc.getIn(path)
  return isSeq(node) ? (node.toJSON() as unknown[]).filter((v): v is string => typeof v === "string") : []
}

function mapAt(doc: Document, path: string[]): YAMLMap | undefined {
  const node = path.length === 0 ? doc.contents : doc.getIn(path)
  return isMap(node) ? node : undefined
}

/** Make sure `key` is a mapping before `setIn` goes below it: on a missing one,
 *  a YAML 1.1 document writes an `!!omap`, which hermes loads as a list. */
function ensureMap(doc: Document, key: string): void {
  if (!mapAt(doc, [key])) doc.set(key, new YAMLMap(doc.schema))
}

/**
 * The session's config.yaml: the operator's, minus everything that would make
 * the session's gateway act as theirs. Cannot be a link: hermes rewrites the
 * file, and these settings must not reach the operator's own gateway.
 *
 * YAML 1.1 like hermes' own loader, so an unquoted `yes` or `0755` keeps its
 * meaning; integers as bigints, since a chat id does not fit a double. Throws
 * when the text is not a YAML mapping.
 */
export function deriveSessionConfig(
  source: string,
  platformPlugins: readonly string[] = [],
  shellInitFile?: string,
): string {
  const doc: Document = parseDocument(source, { version: "1.1", uniqueKeys: false, intAsBigInt: true })
  if (doc.errors.length > 0) throw new Error("not valid YAML")
  if (doc.contents === null) doc.contents = new YAMLMap(doc.schema)
  if (!isMap(doc.contents)) throw new Error("not a YAML mapping")
  // Inline aliases: a block dropped below may hold the anchor of one kept.
  visit(doc, {
    Alias: (_key, alias) => {
      const target = alias.resolve(doc)?.clone()
      if (!isNode(target)) return undefined
      if ("anchor" in target) delete target.anchor
      return target
    },
    // This parser reads a lone `.` (hermes' `terminal.cwd`) as a YAML 1.1 float
    // without digits, and would write it back as `.nan`. Hermes reads a string.
    Scalar: (_key, node) => {
      if (Number.isNaN(node.value) && node.source && !/nan/i.test(node.source)) node.value = node.source
    },
  })
  ensureMap(doc, "gateway")
  // A block outside `platforms` with its own `enabled` would win over ours.
  const own = Object.keys((mapAt(doc, ["platforms"])?.toJSON() ?? {}) as Record<string, unknown>)
  const nested = Object.keys((mapAt(doc, ["gateway", "platforms"])?.toJSON() ?? {}) as Record<string, unknown>)
  const names = [...new Set([...PLATFORMS, ...platformPlugins, ...own, ...nested])].sort()
  for (const name of names) {
    for (const path of [[name], ["gateway", name]]) mapAt(doc, path)?.delete("enabled")
  }
  mapAt(doc, ["gateway"])?.delete("platforms")
  doc.set("platforms", doc.createNode(Object.fromEntries(names.map(n => [n, { enabled: false }]))))

  doc.setIn(["gateway", "unmanaged_idle_exit_seconds"], HERMES_GATEWAY_IDLE_EXIT_SECONDS)
  // Fixed-port listener for the browser UI: the operator's gateway owns it.
  if (mapAt(doc, ["webapp"])) doc.setIn(["webapp", "enabled"], false)

  if (shellInitFile) {
    // Ours goes last. A list replaces the profiles hermes reads by default, so
    // those are named when the operator set no list and did not turn them off.
    const own = stringsAt(doc, ["terminal", "shell_init_files"])
    const auto = doc.getIn(["terminal", "auto_source_bashrc"]) !== false
    const before = own.length > 0 ? own : auto ? HERMES_DEFAULT_SHELL_INIT_FILES : []
    ensureMap(doc, "terminal")
    doc.setIn(["terminal", "shell_init_files"], doc.createNode([...before, shellInitFile]))
  }

  const enabled = stringsAt(doc, ["plugins", "enabled"])
  if (enabled.some(n => platformPlugins.includes(n))) {
    doc.setIn(["plugins", "enabled"], doc.createNode(enabled.filter(n => !platformPlugins.includes(n))))
  }
  doc.set(
    "_default_plugins_installed",
    doc.createNode([...new Set([...stringsAt(doc, ["_default_plugins_installed"]), ...DEFAULT_PLUGINS])]),
  )
  return doc.toString()
}

/**
 * What hermes sources before a terminal command when `terminal.shell_init_files`
 * is empty: a copy of `_resolve_shell_init_files` in its
 * `terminal_backends/local.py` (1.0.8). Update it if hermes changes that list.
 */
const HERMES_DEFAULT_SHELL_INIT_FILES = ["~/.profile", "~/.bash_profile", "~/.bashrc"]

/** Sourced last by the shell hermes runs commands in; see `writeGuardPathFile`. */
const GUARD_PATH_FILE = "agentproto-guard-path.sh"

/**
 * Hermes runs terminal commands on the PATH of a login shell, whose startup
 * files put the real tools back ahead of the command guard's shims. This file,
 * sourced after them, puts the shim directory first again. Undefined when the
 * session is not guarded (the shims are POSIX scripts, so never on Windows).
 */
function writeGuardPathFile(ctx: AgentCliStateHomeContext): string | undefined {
  const file = join(ctx.dir, GUARD_PATH_FILE)
  const shimDir = ctx.env[GUARDED_SESSION_ENV] ? ctx.env.PATH?.split(delimiter)[0] : undefined
  if (!shimDir || process.platform === "win32") {
    rmSync(file, { force: true })
    return undefined
  }
  replaceFile(file, `export PATH='${shimDir.replaceAll("'", "'\\''")}':"$PATH"\n`)
  return file
}

/** Offset just past the quote that closes `text`, or -1. `"` and `'` values may
 *  both escape it with a backslash, as in hermes' own dotenv parser. */
function closingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++
    else if (text[i] === quote) return i + 1
  }
  return -1
}

/**
 * Where hermes 1.x keeps the Python and tools it installed, named explicitly.
 *
 * Left alone it uses `$HERMES_HOME/tools`, and it fingerprints its shared
 * package environment (under `installs`) with that path as written. Through a
 * session's own link the path differs for every home, so each new session, and
 * then the operator's own hermes, found the install outdated and finished "an
 * interrupted update" again before answering: minutes, over the network.
 *
 * `facts.json` is hermes' record of that store: without it (0.x, or an install
 * that keeps its tools elsewhere) there is nothing to name.
 */
function toolStoreEnv(ctx: AgentCliStateHomeContext): Record<string, string> {
  const store = join(ctx.realHome, "tools")
  if (ctx.env.HERMES_RUNTIME_DIR || !existsSync(join(store, "facts.json"))) return {}
  return { HERMES_RUNTIME_DIR: realpathSync(store) }
}

/** Lines of a dotenv file, without the assignments of `drop`. A quoted value
 *  may span lines: they are kept or dropped with their name. */
export function filterDotenv(source: string, drop: ReadonlySet<string>): string {
  const out: string[] = []
  const lines = source.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?(?:'([^']+)'|([^\s=#'"]+))\s*=\s*(["']?)(.*)$/s.exec(lines[i]!)
    let last = i
    if (m?.[3]) {
      let value = m[4]!
      while (closingQuote(value, m[3]) < 0 && last + 1 < lines.length) value += "\n" + lines[++last]!
      // Never closed: not a multi-line value, take the line on its own.
      if (closingQuote(value, m[3]) < 0) last = i
    }
    if (!m || !drop.has(m[1] ?? m[2]!)) out.push(...lines.slice(i, last + 1))
    i = last
  }
  return out.join("\n")
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** A plugin that adds a messaging platform (`kind: platform`). */
function isPlatformPlugin(dir: string): boolean {
  try {
    const manifest: unknown = parse(readFileSync(join(dir, "plugin.yaml"), "utf8"))
    return typeof manifest === "object" && manifest !== null && "kind" in manifest && manifest.kind === "platform"
  } catch {
    return false
  }
}

/**
 * Written into every home prepared here. Tells it from a session dir older than
 * private homes, which exists too but holds no hermes state. The runtime looks
 * for the same name (`transcripts/hermes-home.ts`).
 */
export const HERMES_SESSION_HOME_MARKER = ".agentproto-hermes-home.json"

interface HomeMarker {
  version: 1
  /** Hash of the system prompt text the home's session renders. */
  systemPrompt: string | null
}

function readMarker(dir: string): HomeMarker | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dir, HERMES_SESSION_HOME_MARKER), "utf8"))
    if (typeof raw !== "object" || raw === null) return undefined
    const text = (raw as Record<string, unknown>).systemPrompt
    return { version: 1, systemPrompt: typeof text === "string" ? text : null }
  } catch {
    return undefined
  }
}

/**
 * Hermes freezes a session's system prompt when it starts and reuses it on
 * resume. When a respawn brings another text, ask for the one rebuild hermes
 * has for that. Safe mode: no plugin code runs, since a confined session could
 * have put some in its home. False when it did not take (0.x has no such verb).
 */
async function refreshSystemPrompt(ctx: AgentCliStateHomeContext): Promise<boolean> {
  return await new Promise(resolve => {
    execFile(
      "hermes",
      ["sessions", "refresh-prompts"],
      { env: { ...ctx.env, ...toolStoreEnv(ctx), HERMES_HOME: ctx.dir, HERMES_SAFE_MODE: "1" }, timeout: 30_000, windowsHide: true },
      err => resolve(!err),
    )
  })
}

export async function prepareHermesSessionHome(
  ctx: AgentCliStateHomeContext,
): Promise<AgentCliStateHomePrepared> {
  const { dir, realHome } = ctx
  const before = readMarker(dir)
  const readPaths: string[] = []

  // plugins/ is the session's own directory, so an install made from inside a
  // session stays there; each of the operator's plugins is linked into it.
  const plugins = join(dir, "plugins")
  const realPlugins = join(realHome, "plugins")
  mkdirSync(plugins, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(plugins, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) rmSync(join(plugins, entry.name))
  }
  const platformPlugins: string[] = []
  for (const name of existsSync(realPlugins) ? readdirSync(realPlugins) : []) {
    const target = join(realPlugins, name)
    if (isPlatformPlugin(target)) {
      platformPlugins.push(name)
      continue
    }
    if (!existsSync(target) || existsSync(join(plugins, name))) continue
    linkEntry(target, join(plugins, name))
    readPaths.push(realpathSync(target))
  }

  const guardPathFile = writeGuardPathFile(ctx)
  let config: string
  try {
    config = deriveSessionConfig(read(join(realHome, "config.yaml")) ?? "", platformPlugins, guardPathFile)
  } catch (err) {
    console.warn(
      `[adapter-hermes] ${join(realHome, "config.yaml")} is ${err instanceof Error ? err.message : "unreadable"}: ` +
        `this session runs on hermes' defaults`,
    )
    config = deriveSessionConfig("", [], guardPathFile)
  }
  replaceFile(join(dir, "config.yaml"), config)

  // Hermes loads `.env` OVER its process env, so a key stored there would beat
  // the credential this session was given. Link the file, unless it assigns a
  // name this spawn decided: then the session gets a copy without those.
  const realEnvFile = join(realHome, ".env")
  const envFile = join(dir, ".env")
  rmSync(envFile, { force: true })
  const dotenv = read(realEnvFile)
  if (dotenv !== undefined) {
    const own = filterDotenv(dotenv, new Set([...ctx.pinnedEnv, "HERMES_HOME", "HERMES_GATEWAY_LOCK_DIR"]))
    if (own === dotenv) {
      linkEntry(realEnvFile, envFile)
      readPaths.push(realpathSync(realEnvFile))
    } else {
      replaceFile(envFile, own)
    }
  }

  // Hermes also keeps a per-USER record of "the" host gateway. A session's
  // gateway must neither claim it nor find the operator's there.
  const locks = join(dir, "gateway-locks")
  mkdirSync(locks, { recursive: true, mode: 0o700 })

  const promptFile = ctx.env.AGENTPROTO_SYSTEM_PROMPT_FILE
  const text = promptFile ? read(promptFile) : undefined
  let systemPrompt = text === undefined ? null : createHash("sha256").update(text).digest("hex")
  if (before && before.systemPrompt !== systemPrompt && existsSync(join(dir, "state.db"))) {
    if (!(await refreshSystemPrompt(ctx))) {
      console.warn("[adapter-hermes] the system prompt changed, but this hermes keeps the one the session started with")
      // Try again on the next spawn.
      systemPrompt = before.systemPrompt
    }
  }
  const marker: HomeMarker = { version: 1, systemPrompt }
  replaceFile(join(dir, HERMES_SESSION_HOME_MARKER), JSON.stringify(marker) + "\n")
  return { env: { HERMES_GATEWAY_LOCK_DIR: locks, ...toolStoreEnv(ctx) }, readPaths }
}

/** Unlink first: a link left in a reused home must never be written through. */
function replaceFile(path: string, content: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, content, { mode: 0o600 })
}

// ── gateway lifetime ───────────────────────────────────────────────────

interface GatewayRecord {
  pid: number
  startTime: number
}

/** The gateway `dir` recorded about itself, when it really names this home. */
function gatewayRecord(dir: string): GatewayRecord | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dir, "gateway.pid"), "utf8"))
    if (typeof raw !== "object" || raw === null) return undefined
    const { pid, start_time, hermes_home } = raw as Record<string, unknown>
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return undefined
    if (typeof start_time !== "number" || typeof hermes_home !== "string") return undefined
    if (realpathSync(hermes_home) !== realpathSync(dir)) return undefined
    return { pid, startTime: start_time }
  } catch {
    return undefined
  }
}

/**
 * Whether `pid` is still the process that wrote the record, not a recycled pid.
 * Same fingerprint as hermes: `/proc/<pid>/stat` field 22 on Linux, else the
 * start time in centiseconds (`ps` rounds it to a second). Unknown means no.
 */
async function isRecordedProcess({ pid, startTime }: GatewayRecord): Promise<boolean> {
  if (process.platform === "win32") return false
  if (process.platform === "linux") {
    const stat = read(`/proc/${pid}/stat`)
    const ticks = Number(stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19])
    return Math.abs(ticks - startTime) <= 200
  }
  const started = await new Promise<string>(resolve => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, timeout: 5000 }, (err, stdout) =>
      resolve(err ? "" : stdout.trim()),
    )
  })
  return Math.abs(Date.parse(started) - startTime * 10) <= 3000
}

/**
 * Stop the gateway of one session home: SIGTERM, hermes' own graceful stop,
 * then wait for it to go. The pid comes only from that home's `gateway.pid`,
 * and only when the record names that home and the process still is the one that
 * wrote it, so no other gateway can be hit. Never SIGKILL: it can corrupt
 * state.db, and the idle exit catches a gateway that would not stop.
 *
 * On Windows this is a no-op: SIGTERM there is a hard kill.
 */
export async function stopHermesSessionGateway(
  dir: string,
  opts: { timeoutMs?: number } = {},
): Promise<void> {
  const record = gatewayRecord(dir)
  if (!record || !(await isRecordedProcess(record))) return
  try {
    process.kill(record.pid, "SIGTERM")
  } catch {
    return
  }
  const deadline = Date.now() + (opts.timeoutMs ?? GATEWAY_STOP_TIMEOUT_MS)
  while (Date.now() < deadline) {
    try {
      process.kill(record.pid, 0)
    } catch {
      return
    }
    await new Promise(r => setTimeout(r, 100))
  }
}

export const hermesStateHome: AgentCliStateHome = {
  env: "HERMES_HOME",
  defaultDir: HERMES_DEFAULT_HOME_DIR,
  isolate: "always",
  share: SHARED,
  shareReadOnly: SHARED_READ_ONLY,
  // Rebuilt by hermes on demand: 25 to 30 MB per home, half of it an emergency
  // disk reserve. state.db, which a resume needs, stays.
  disposable: [".disk_reserve", "cache", "logs", "models_dev_cache.json", "models_dev_cache.etag"],
  prepare: prepareHermesSessionHome,
  release: dir => stopHermesSessionGateway(dir),
}
