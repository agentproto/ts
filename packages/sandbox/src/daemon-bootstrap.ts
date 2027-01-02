/**
 * Shared "daemon bootstrap" helper for sandbox provider packages.
 *
 * Installs the `@agentproto/cli` global package, writes the daemon's auth token
 * and environment to a 0600 env file, installs the supervisor (`systemd` unit,
 * a detached shell restart loop for VMs without systemd, or a provider-managed
 * detached process handle with no file/env-file step), optionally runs caller
 * setup commands, starts the daemon, probes `/health` with a bounded timeout,
 * and hands back the MCP URL.
 *
 * Pure logic over injected primitives (`exec`, `writeFile`, `resolveUrl`), so
 * every provider keeps its own transport and file semantics while sharing the
 * ordering, quoting and secret-handling rules:
 *
 * - the auth token is NEVER placed in an exec command line, supervisor unit or
 *   script; file-based supervisors read it from the 0600 env file (written
 *   through `writeFile`), and the detached-process supervisor passes it through
 *   the process environment (never the command line),
 * - every failure is a typed `DaemonBootstrapError` subclass,
 * - re-running against an already-healthy daemon is idempotent: install,
 *   file writes and start commands are skipped (caller setup hooks still run).
 */

import { randomBytes } from "node:crypto"

export type DaemonSupervisorStrategy = "systemd" | "detached-loop" | "detached-process"

export interface DaemonBootstrapExecResult {
  exitCode: number
  stdout?: string
  stderr?: string
}

export type DaemonBootstrapFetch = (
  url: string,
  init: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status?: number }>

/** The primitive surface the daemon bootstrap needs from a sandbox provider. */
export interface DaemonBootstrapPrimitives {
  exec(command: string, opts?: { timeoutMs?: number }): Promise<DaemonBootstrapExecResult>
  /**
   * Write a file inside the box. Implementations MUST create missing parent
   * directories and MUST enforce `opts.mode` on the resulting file, including
   * `chmod` when the file already existed (a rewrite must never leave the
   * 0600 env file world-readable). Writes of the env file and supervisor files
   * are expected to be symlink-safe / executed as the box owner or root.
   */
  writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void>
  resolveUrl(port: number): Promise<string> | string
  /**
   * Optional: start the daemon under a provider-managed detached process
   * handle (`supervisor: "detached-process"`). The helper passes the quoted
   * serve command, the env and the workspace/port; no env or supervisor file
   * is written. When `requireAuth` is true, the auth token is passed in the
   * process environment (not the command line).
   */
  startDetachedProcess?(spec: {
    command: string
    env: Record<string, string>
    workspace: string
    port: number
  }): Promise<void>
  /**
   * Optional: read ONE key's serialized value from the daemon env file
   * (the part after `KEY=`, unparsed) without bringing the file's other
   * secrets back to the host. Preferred over `readFile` for token recovery.
   */
  readEnvValue?(path: string, key: string): Promise<string | undefined>
  /**
   * Optional fallback for recovering the generated token from the env file on
   * an already-healthy re-run. Providers that keep additional secrets in that
   * file should implement `readEnvValue` instead, or make this return only the
   * token line so unrelated box secrets never reach the host process.
   */
  readFile?(path: string): Promise<string | Uint8Array>
  /** Optional overrides, primarily for deterministic tests. */
  fetch?: DaemonBootstrapFetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface DaemonBootstrapOptions {
  /** Port the agentproto daemon listens on inside the box. Default 18790. */
  port?: number
  /** How to keep the daemon alive. Default `"systemd"`. Must match the
   *  supervisor already installed when calling against an already-healthy box;
   *  the result reports this requested strategy as-is. */
  supervisor?: DaemonSupervisorStrategy
  /** Run `npm i -g @agentproto/cli@<cliVersion>` before installing. Default true. */
  installCli?: boolean
  /** CLI version/spec suffix. Default `"latest"`. */
  cliVersion?: string
  /** Extra npm package specs installed alongside the CLI in one `npm i -g`. */
  cliExtras?: string[]
  /** Bearer token gating the daemon. Generated (32 random bytes, hex) on a
   *  fresh start when absent. Explicit tokens must be at least 8 characters
   *  from `[A-Za-z0-9._~+/=-]` so substring redaction/secret guards stay
   *  meaningful. On an already-healthy re-run with no explicit token, the
   *  helper recovers it from the env file through `readEnvValue` (or
   *  `readFile`), or fails fast if neither is available. Ignored (and must be
   *  omitted) when `requireAuth` is false. */
  authToken?: string
  /** Whether the daemon is gated by a bearer token. Default true. Set false
   *  for providers whose daemon is intentionally unauthenticated: no token is
   *  generated or written to the env file, supervisor commands omit
   *  token, and `result.token` is the empty string. */
  requireAuth?: boolean
  /** Env var name the supervisor reads the token from. Default `AGENTPROTO_AUTH_TOKEN`. */
  authTokenEnvVar?: string
  /** Extra env vars written to the daemon's env file. */
  env?: Record<string, string>
  /** Path of the 0600 env file. Default `/etc/agentproto/agentproto.env`. */
  envFilePath?: string
  /** systemd unit path. Default `/etc/systemd/system/agentproto.service`. */
  unitPath?: string
  /** systemd service name passed to `systemctl`. Default `agentproto`. */
  unitName?: string
  /** `User=` line in the systemd unit. Default `"user"`; pass `""` to omit. */
  systemdUser?: string
  /** Prefix privileged commands (`systemctl`, npm install) with `sudo`. Default false. */
  sudo?: boolean
  /** Daemon workspace path. Default `"/home/user"`. */
  workspace?: string
  /** Bind address passed to `agentproto serve`. Default `"0.0.0.0"`. */
  bind?: string
  /** Optional `--allow-origin` passed to `agentproto serve`. */
  allowOrigin?: string
  /** Idempotent shell commands run after install/files and before start. */
  setupCommands?: string[]
  /** Optional provider hook run after the CLI install (or immediately after
   *  the already-up probe when the daemon is already healthy) and before the
   *  env/supervisor files are written and setup commands run. `alreadyUp`
   *  tells the hook which path is running. */
  beforeConfigure?: (context: { alreadyUp: boolean }) => Promise<void> | void
  /** Directory for detached-loop files. Default `/var/lib/agentproto/supervisor`.
   *  Must live under a non-world-writable parent; the helper checks it is not a
   *  symlink/non-directory and creates it with mode 0700 before writing. */
  detachedLoopDir?: string
  /** Health endpoint path. Default `"/health"`. */
  healthPath?: string
  /** Extra headers for the health probe (e.g. private preview tokens). */
  healthHeaders?: Record<string, string>
  /** Short probe window used to detect an already-running daemon. Default 2000ms. */
  alreadyUpProbeTimeoutMs?: number
  /** Overall wait for the freshly-started daemon to become healthy. Default 60000ms. */
  healthTimeoutMs?: number
  /** Delay between health probe attempts. Default 500ms. */
  healthPollIntervalMs?: number
  /** Per-request fetch timeout for one health probe. Default 5000ms. */
  healthFetchTimeoutMs?: number
  /** Timeout for ordinary exec calls. Default 30000ms. */
  execTimeoutMs?: number
  /** Timeout for the npm install exec call. Default 120000ms. */
  installTimeoutMs?: number
  /** Timeout for each setup command. Default 60000ms. */
  setupTimeoutMs?: number
}

export interface DaemonBootstrapResult {
  /** Reachable `<base>/mcp` URL for the daemon. */
  mcpUrl: string
  /** Supervisor strategy that was requested (the installed one when the
   *  daemon was already healthy — callers must pass a matching option). */
  supervisor: DaemonSupervisorStrategy
  /** The bearer token (never logged by this module); empty when `requireAuth`
   *  is false. */
  token: string
  /** Re-run the bounded `/health` probe; rejects with a typed timeout error. */
  probe(timeoutMs?: number): Promise<void>
}

export type DaemonBootstrapErrorCode =
  | "invalid_options"
  | "resolve_url_failed"
  | "token_recovery_failed"
  | "exec_failed"
  | "write_failed"
  | "health_timeout"
  | "secret_in_command"

export class DaemonBootstrapError extends Error {
  readonly code: DaemonBootstrapErrorCode
  constructor(code: DaemonBootstrapErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "DaemonBootstrapError"
    this.code = code
  }
}

export class DaemonBootstrapExecError extends DaemonBootstrapError {
  readonly command: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  constructor(command: string, exitCode: number, stdout: string, stderr: string, options?: { cause?: unknown }) {
    const detail = (stderr.trim() || stdout.trim()).slice(0, 300)
    super(
      "exec_failed",
      `daemon bootstrap command failed (exit ${exitCode})${detail ? `: ${detail}` : ""}`,
      options,
    )
    this.name = "DaemonBootstrapExecError"
    this.command = command
    this.exitCode = exitCode
    this.stdout = stdout
    this.stderr = stderr
  }
}

export class DaemonBootstrapWriteError extends DaemonBootstrapError {
  readonly path: string
  constructor(path: string, cause: unknown) {
    super("write_failed", `daemon bootstrap could not write ${path}: ${errorMessage(cause)}`, { cause })
    this.name = "DaemonBootstrapWriteError"
    this.path = path
  }
}

export class DaemonBootstrapHealthTimeoutError extends DaemonBootstrapError {
  readonly url: string
  readonly timeoutMs: number
  constructor(url: string, timeoutMs: number) {
    super("health_timeout", `agentproto daemon did not become healthy at ${url} within ${timeoutMs}ms`)
    this.name = "DaemonBootstrapHealthTimeoutError"
    this.url = url
    this.timeoutMs = timeoutMs
  }
}

export class DaemonBootstrapSecretError extends DaemonBootstrapError {
  constructor(where: string) {
    super("secret_in_command", `refusing to send the daemon auth token to ${where}`)
    this.name = "DaemonBootstrapSecretError"
  }
}

const DEFAULT_PORT = 18790
const DEFAULT_ENV_FILE_PATH = "/etc/agentproto/agentproto.env"
const DEFAULT_UNIT_PATH = "/etc/systemd/system/agentproto.service"
const DEFAULT_UNIT_NAME = "agentproto"
const DEFAULT_WORKSPACE = "/home/user"
const DEFAULT_BIND = "0.0.0.0"
const DEFAULT_AUTH_TOKEN_ENV_VAR = "AGENTPROTO_AUTH_TOKEN"
const DEFAULT_DETACHED_LOOP_DIR = "/var/lib/agentproto/supervisor"
const DEFAULT_HEALTH_PATH = "/health"
const AUTH_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{8,}$/
const DEFAULT_ALREADY_UP_PROBE_TIMEOUT_MS = 2_000
const DEFAULT_HEALTH_TIMEOUT_MS = 60_000
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 500
const DEFAULT_HEALTH_FETCH_TIMEOUT_MS = 5_000
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000
const DEFAULT_SETUP_TIMEOUT_MS = 60_000

interface ResolvedOptions {
  port: number
  supervisor: DaemonSupervisorStrategy
  installCli: boolean
  cliVersion: string
  cliExtras: string[]
  explicitAuthToken?: string
  requireAuth: boolean
  authTokenEnvVar: string
  env: Record<string, string>
  envFilePath: string
  unitPath: string
  unitName: string
  systemdUser: string
  sudo: boolean
  workspace: string
  bind: string
  allowOrigin?: string
  setupCommands: string[]
  detachedLoopDir: string
  healthPath: string
  healthHeaders?: Record<string, string>
  alreadyUpProbeTimeoutMs: number
  healthTimeoutMs: number
  healthPollIntervalMs: number
  healthFetchTimeoutMs: number
  execTimeoutMs: number
  installTimeoutMs: number
  setupTimeoutMs: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function redact(text: string, token: string): string {
  return token ? text.split(token).join("[REDACTED]") : text
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function serializeEnvValue(supervisor: DaemonSupervisorStrategy, value: string): string {
  if (supervisor === "detached-loop") {
    // Shell-source-safe single quotes (the detached loop `.` sources the file).
    return shQuote(value)
  }
  // systemd EnvironmentFile: double-quoted with backslash escapes, no expansion.
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function parseSerializedEnvValue(supervisor: DaemonSupervisorStrategy, raw: string): string {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    if (supervisor === "detached-loop") {
      return raw.slice(1, -1).split(`'\\''`).join("'")
    }
    return raw.slice(1, -1)
  }
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    if (supervisor === "systemd") {
      return raw.slice(1, -1).replace(/\\(["\\])/g, "$1")
    }
    return raw.slice(1, -1)
  }
  return raw
}

function sanitizeCause(err: unknown, token: string): unknown {
  if (!token) return err
  if (err instanceof Error) {
    const message = redact(err.message, token)
    const stack = err.stack ? redact(err.stack, token) : undefined
    if (message === err.message && stack === err.stack) return err
    const sanitized = new Error(message)
    sanitized.name = err.name
    if (stack !== undefined) sanitized.stack = stack
    return sanitized
  }
  const asString = String(err)
  const redacted = redact(asString, token)
  return redacted === asString ? err : new Error(redacted)
}

function doubleQuoteEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "")
}

function joinUrl(base: string, path: string): string {
  const cleanBase = stripTrailingSlash(base)
  const cleanPath = path.startsWith("/") ? path : `/${path}`
  return `${cleanBase}${cleanPath}`
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const defaultFetch: DaemonBootstrapFetch = async (url, init) => {
  const res = await globalThis.fetch(url, {
    ...(init.signal ? { signal: init.signal } : {}),
    ...(init.headers ? { headers: init.headers } : {}),
  })
  return { ok: res.ok, status: res.status }
}

function resolveOptions(options: DaemonBootstrapOptions): ResolvedOptions {
  const port = options.port ?? DEFAULT_PORT
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new DaemonBootstrapError("invalid_options", `invalid daemon port: ${String(options.port)}`)
  }
  const supervisor = options.supervisor ?? "systemd"
  if (supervisor !== "systemd" && supervisor !== "detached-loop" && supervisor !== "detached-process") {
    throw new DaemonBootstrapError("invalid_options", `invalid supervisor strategy: ${String(supervisor)}`)
  }
  const requireAuth = options.requireAuth ?? true
  if (!requireAuth && options.authToken !== undefined) {
    throw new DaemonBootstrapError(
      "invalid_options",
      "authToken cannot be set when requireAuth is false",
    )
  }
  if (options.authToken !== undefined && !AUTH_TOKEN_PATTERN.test(options.authToken)) {
    throw new DaemonBootstrapError(
      "invalid_options",
      "daemon authToken must be at least 8 characters from [A-Za-z0-9._~+/=-]",
    )
  }
  const authTokenEnvVar = options.authTokenEnvVar ?? DEFAULT_AUTH_TOKEN_ENV_VAR
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(authTokenEnvVar)) {
    throw new DaemonBootstrapError("invalid_options", `invalid authTokenEnvVar: ${authTokenEnvVar}`)
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new DaemonBootstrapError("invalid_options", `invalid env key: ${JSON.stringify(key)}`)
    }
    if (/[\r\n\0]/.test(value)) {
      throw new DaemonBootstrapError("invalid_options", `env value for ${key} must be single-line`)
    }
  }
  return {
    port,
    supervisor,
    installCli: options.installCli ?? true,
    cliVersion: options.cliVersion ?? "latest",
    cliExtras: options.cliExtras ?? [],
    ...(options.authToken !== undefined ? { explicitAuthToken: options.authToken } : {}),
    requireAuth,
    authTokenEnvVar,
    env: options.env ?? {},
    envFilePath: options.envFilePath ?? DEFAULT_ENV_FILE_PATH,
    unitPath: options.unitPath ?? DEFAULT_UNIT_PATH,
    unitName: options.unitName ?? DEFAULT_UNIT_NAME,
    systemdUser: options.systemdUser ?? "user",
    sudo: options.sudo ?? false,
    workspace: options.workspace ?? DEFAULT_WORKSPACE,
    bind: options.bind ?? DEFAULT_BIND,
    ...(options.allowOrigin !== undefined ? { allowOrigin: options.allowOrigin } : {}),
    setupCommands: options.setupCommands ?? [],
    detachedLoopDir: options.detachedLoopDir ?? DEFAULT_DETACHED_LOOP_DIR,
    healthPath: options.healthPath ?? DEFAULT_HEALTH_PATH,
    ...(options.healthHeaders !== undefined ? { healthHeaders: options.healthHeaders } : {}),
    alreadyUpProbeTimeoutMs: options.alreadyUpProbeTimeoutMs ?? DEFAULT_ALREADY_UP_PROBE_TIMEOUT_MS,
    healthTimeoutMs: options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    healthPollIntervalMs: options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS,
    healthFetchTimeoutMs: options.healthFetchTimeoutMs ?? DEFAULT_HEALTH_FETCH_TIMEOUT_MS,
    execTimeoutMs: options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
    installTimeoutMs: options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    setupTimeoutMs: options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
  }
}

function envFileContents(opts: ResolvedOptions, token: string): string {
  const lines = Object.entries(opts.env)
    .filter(([key]) => key !== opts.authTokenEnvVar)
    .map(([key, value]) => `${key}=${serializeEnvValue(opts.supervisor, value)}`)
  if (opts.requireAuth) {
    lines.push(`${opts.authTokenEnvVar}=${serializeEnvValue(opts.supervisor, token)}`)
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`
}

function missingTokenError(opts: ResolvedOptions): DaemonBootstrapError {
  return new DaemonBootstrapError(
    "token_recovery_failed",
    `daemon is already healthy but ${opts.envFilePath} has no ${opts.authTokenEnvVar} entry. ` +
      "This sandbox was most likely created by a version that set no daemon token: recreate it " +
      "(nothing is deleted automatically).",
  )
}

async function recoverTokenFromEnvFile(
  primitives: DaemonBootstrapPrimitives,
  opts: ResolvedOptions,
): Promise<string> {
  let rawValue: string | undefined
  if (primitives.readEnvValue) {
    try {
      rawValue = await primitives.readEnvValue(opts.envFilePath, opts.authTokenEnvVar)
    } catch (err) {
      throw new DaemonBootstrapError(
        "token_recovery_failed",
        `daemon is already healthy and no authToken was supplied; could not read ` +
          `${opts.authTokenEnvVar} from ${opts.envFilePath}: ${errorMessage(err)}`,
        { cause: err },
      )
    }
    if (rawValue === undefined) {
      throw missingTokenError(opts)
    }
  } else if (primitives.readFile) {
    let raw: string
    try {
      const data = await primitives.readFile(opts.envFilePath)
      raw = typeof data === "string" ? data : new TextDecoder().decode(data)
    } catch (err) {
      throw new DaemonBootstrapError(
        "token_recovery_failed",
        `daemon is already healthy and no authToken was supplied; could not read ${opts.envFilePath}: ` +
          errorMessage(err),
        { cause: err },
      )
    }
    const prefix = `${opts.authTokenEnvVar}=`
    const line = raw.split(/\r?\n/).find(entry => entry.startsWith(prefix))
    if (!line) {
      throw missingTokenError(opts)
    }
    rawValue = line.slice(prefix.length)
  } else {
    throw new DaemonBootstrapError(
      "token_recovery_failed",
      "daemon is already healthy and no authToken was supplied; pass authToken, or provide " +
        `readEnvValue/readFile so the token can be read from ${opts.envFilePath}`,
    )
  }
  const token = parseSerializedEnvValue(opts.supervisor, rawValue)
  if (!AUTH_TOKEN_PATTERN.test(token)) {
    throw new DaemonBootstrapError(
      "token_recovery_failed",
      `daemon token recovered from ${opts.envFilePath} is malformed`,
    )
  }
  return token
}

function buildCliInstallCommand(opts: ResolvedOptions): string {
  const specs = [`@agentproto/cli@${opts.cliVersion}`, ...opts.cliExtras]
  const quoted = specs.map(shQuote).join(" ")
  return opts.sudo ? `sudo env "PATH=$PATH" npm i -g ${quoted}` : `npm i -g ${quoted}`
}

/** Merges `daemon.authToken` into the daemon's `config.json` (mode 0600), so
 *  `agentproto serve` reads the token from a file. The script holds no double
 *  quote, dollar, percent or backslash: a shell and a systemd unit quote it the
 *  same way. */
const DAEMON_AUTH_CONFIG_SCRIPT = [
  "const fs=require('fs'),path=require('path'),os=require('os')",
  "const token=process.env[process.argv[1]]",
  "if(!token)process.exit(1)",
  "const home=(process.env.AGENTPROTO_HOME||'').trim()||path.join(os.homedir(),'.agentproto')",
  "const file=path.join(home,'config.json')",
  "let cfg={}",
  "try{cfg=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){if(e.code&&e.code!=='ENOENT')throw e}",
  "if(!cfg||typeof cfg!=='object'||Array.isArray(cfg))cfg={}",
  "const active=cfg.profiles&&cfg.profiles[cfg.activeProfile]",
  "if(active&&active.daemon)delete active.daemon.authToken",
  "cfg.daemon=Object.assign({},cfg.daemon,{authToken:token})",
  "fs.mkdirSync(home,{recursive:true})",
  "const tmp=file+'.'+process.pid+'.tmp'",
  "fs.writeFileSync(tmp,JSON.stringify(cfg,null,2),{mode:0o600,flag:'wx'})",
  "fs.renameSync(tmp,file)",
].join(";")

/**
 * Command to run before `agentproto serve`, with the token in the
 * environment variable `authTokenEnvVar` and with the daemon's own user, `HOME`
 * and `AGENTPROTO_HOME`.
 */
export function daemonAuthConfigCommand(authTokenEnvVar: string): string {
  return `node -e "${DAEMON_AUTH_CONFIG_SCRIPT}" ${authTokenEnvVar}`
}

/** `agentproto serve`, without the token variable once the config holds it: the
 *  daemon and what it spawns do not get it in their environment. */
function serveProgram(opts: ResolvedOptions): string {
  return opts.requireAuth ? `env -u ${opts.authTokenEnvVar} agentproto serve` : "agentproto serve"
}

/** The whole shell launch: the config first, then the daemon. */
function serveShellCommand(opts: ResolvedOptions): string {
  const serve = `${serveProgram(opts)} ${serveArgs(opts, shQuote).join(" ")}`
  return opts.requireAuth ? `${daemonAuthConfigCommand(opts.authTokenEnvVar)} && ${serve}` : serve
}

function serveArgs(opts: ResolvedOptions, quote: (value: string) => string): string[] {
  const args = [
    `--port ${opts.port}`,
    `--bind ${quote(opts.bind)}`,
    `--workspace ${quote(opts.workspace)}`,
  ]
  if (opts.allowOrigin !== undefined) {
    args.push(`--allow-origin ${quote(opts.allowOrigin)}`)
  }
  return args
}

function buildSystemdUnit(opts: ResolvedOptions): string {
  const args = [
    `--port ${opts.port}`,
    `--bind "${doubleQuoteEscape(opts.bind)}"`,
    `--workspace "${doubleQuoteEscape(opts.workspace)}"`,
  ]
  if (opts.allowOrigin !== undefined) {
    args.push(`--allow-origin "${doubleQuoteEscape(opts.allowOrigin)}"`)
  }
  const lines = [
    "[Unit]",
    "Description=agentproto daemon",
    "After=network.target",
    "",
    "[Service]",
    `EnvironmentFile=-${opts.envFilePath}`,
    ...(opts.requireAuth ? [`ExecStartPre=${daemonAuthConfigCommand(opts.authTokenEnvVar)}`] : []),
    `ExecStart=${serveProgram(opts)} ${args.join(" ")}`,
    "Restart=always",
  ]
  if (opts.systemdUser.length > 0) {
    lines.push(`User=${opts.systemdUser}`)
  }
  lines.push("", "[Install]", "WantedBy=multi-user.target")
  return `${lines.join("\n")}\n`
}

function buildDetachedLoopScript(opts: ResolvedOptions): string {
  return [
    "#!/bin/sh",
    "# agentproto daemon supervisor: restart the daemon whenever it exits.",
    "while true; do",
    "  set -a",
    `  . ${shQuote(opts.envFilePath)}`,
    "  set +a",
    `  ${serveShellCommand(opts)}`,
    "  sleep 1",
    "done",
    "",
  ].join("\n")
}

function buildDetachedDirCommand(dir: string): string {
  const quoted = shQuote(dir)
  return [
    "umask 077",
    `if [ -L ${quoted} ] || { [ -e ${quoted} ] && [ ! -d ${quoted} ]; }; then`,
    '  echo "refusing unsafe detached loop directory" >&2',
    "  exit 1",
    "fi",
    `mkdir -p ${quoted}`,
    `chmod 700 ${quoted}`,
  ].join("\n")
}

function buildDetachedStartCommand(scriptPath: string, pidPath: string, logPath: string): string {
  return [
    `if [ -f ${shQuote(pidPath)} ] && kill -0 "$(cat ${shQuote(pidPath)})" 2>/dev/null; then`,
    "  exit 0",
    "fi",
    `setsid nohup sh ${shQuote(scriptPath)} >> ${shQuote(logPath)} 2>&1 < /dev/null &`,
    `echo $! > ${shQuote(pidPath)}`,
  ].join("\n")
}

async function runExec(
  primitives: DaemonBootstrapPrimitives,
  token: string,
  command: string,
  timeoutMs: number,
  what: string,
): Promise<DaemonBootstrapExecResult> {
  if (token && command.includes(token)) {
    throw new DaemonBootstrapSecretError(`${what} command`)
  }
  let result: DaemonBootstrapExecResult
  try {
    result = await primitives.exec(command, { timeoutMs })
  } catch (err) {
    throw new DaemonBootstrapExecError(
      redact(command, token),
      -1,
      "",
      redact(errorMessage(err), token),
      { cause: sanitizeCause(err, token) },
    )
  }
  const exitCode = typeof result.exitCode === "number" ? result.exitCode : 0
  const stdout = redact(result.stdout ?? "", token)
  const stderr = redact(result.stderr ?? "", token)
  if (exitCode !== 0) {
    throw new DaemonBootstrapExecError(redact(command, token), exitCode, stdout, stderr)
  }
  return { exitCode, stdout, stderr }
}

async function writeFileChecked(
  primitives: DaemonBootstrapPrimitives,
  token: string,
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  try {
    await primitives.writeFile(path, content, { mode })
  } catch (err) {
    throw new DaemonBootstrapWriteError(path, sanitizeCause(err, token))
  }
}

async function pollUntilHealthy(
  primitives: DaemonBootstrapPrimitives,
  url: string,
  timeoutMs: number,
  opts: {
    pollIntervalMs: number
    fetchTimeoutMs: number
    headers?: Record<string, string>
  },
): Promise<boolean> {
  const now = primitives.now ?? Date.now
  const sleep = primitives.sleep ?? defaultSleep
  const fetchImpl = primitives.fetch ?? defaultFetch
  const deadline = now() + Math.max(0, timeoutMs)
  const pollIntervalMs = Math.max(1, opts.pollIntervalMs)
  const maxAttempts = Math.max(1, Math.ceil(Math.max(0, timeoutMs) / pollIntervalMs) + 2)

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = now()
    // Attempt 0 is allowed even with a zero budget (one quick probe); every
    // later attempt must still have time left before the deadline.
    if (attempt > 0 && current >= deadline) return false
    const remaining = Math.max(0, deadline - current)
    // Clamp the request timeout to the remaining budget; a zero budget still
    // gets a 1ms bound so a single timed-out call cannot overshoot by seconds.
    const perRequestMs = remaining > 0 ? Math.max(1, Math.min(opts.fetchTimeoutMs, remaining)) : 1
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(perRequestMs)
        : undefined
    try {
      const res = await fetchImpl(url, {
        ...(signal ? { signal } : {}),
        ...(opts.headers ? { headers: opts.headers } : {}),
      })
      if (res.ok) return true
    } catch {
      // Not up yet (connection refused, proxy 502, timeout, …).
    }
    const after = now()
    if (after >= deadline) return false
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - after)))
  }
  return false
}

/**
 * Bootstrap the agentproto daemon inside a sandbox and return its MCP URL.
 * Throws a typed `DaemonBootstrapError` subclass on failure.
 */
export async function bootstrapDaemon(
  primitives: DaemonBootstrapPrimitives,
  options: DaemonBootstrapOptions = {},
): Promise<DaemonBootstrapResult> {
  const opts = resolveOptions(options)
  if (opts.supervisor === "detached-process" && !primitives.startDetachedProcess) {
    throw new DaemonBootstrapError(
      "invalid_options",
      "detached-process supervisor requires a startDetachedProcess primitive",
    )
  }
  const knownToken = opts.explicitAuthToken ?? ""

  let baseUrl: string
  try {
    baseUrl = (await primitives.resolveUrl(opts.port)).trim()
  } catch (err) {
    throw new DaemonBootstrapError(
      "resolve_url_failed",
      `daemon bootstrap could not resolve the daemon URL: ${redact(errorMessage(err), knownToken)}`,
      { cause: sanitizeCause(err, knownToken) },
    )
  }
  if (baseUrl.length === 0) {
    throw new DaemonBootstrapError("resolve_url_failed", "resolveUrl returned an empty URL")
  }

  const healthUrl = joinUrl(baseUrl, opts.healthPath)
  const mcpUrl = joinUrl(baseUrl, "/mcp")
  const pollBase = {
    pollIntervalMs: opts.healthPollIntervalMs,
    fetchTimeoutMs: opts.healthFetchTimeoutMs,
    ...(opts.healthHeaders ? { headers: opts.healthHeaders } : {}),
  }

  const probe = async (timeoutMs = opts.healthTimeoutMs): Promise<void> => {
    const healthy = await pollUntilHealthy(primitives, healthUrl, timeoutMs, pollBase)
    if (!healthy) {
      throw new DaemonBootstrapHealthTimeoutError(healthUrl, timeoutMs)
    }
  }

  let token = opts.requireAuth ? opts.explicitAuthToken : undefined

  const runSetupCommands = async (): Promise<void> => {
    for (const command of opts.setupCommands) {
      await runExec(primitives, token ?? "", command, opts.setupTimeoutMs, "setup")
    }
  }

  const alreadyUp = await pollUntilHealthy(primitives, healthUrl, opts.alreadyUpProbeTimeoutMs, pollBase)
  if (alreadyUp) {
    token = opts.requireAuth
      ? (opts.explicitAuthToken ?? (await recoverTokenFromEnvFile(primitives, opts)))
      : ""
    await options.beforeConfigure?.({ alreadyUp: true })
    await runSetupCommands()
    return { mcpUrl, supervisor: opts.supervisor, token, probe }
  }

  const resolvedToken = opts.requireAuth ? (token ?? randomBytes(32).toString("hex")) : ""
  token = resolvedToken

  if (opts.installCli) {
    await runExec(primitives, resolvedToken, buildCliInstallCommand(opts), opts.installTimeoutMs, "CLI install")
  }

  await options.beforeConfigure?.({ alreadyUp: false })

  // Write the env file for every supervisor so env vars are persisted and the
  // token can be recovered on an already-healthy re-run (detached-process has
  // no supervisor unit/script, but recovery still needs the 0600 token file).
  await writeFileChecked(
    primitives,
    resolvedToken,
    opts.envFilePath,
    envFileContents(opts, resolvedToken),
    0o600,
  )

  if (opts.supervisor === "systemd") {
    await writeFileChecked(primitives, resolvedToken, opts.unitPath, buildSystemdUnit(opts), 0o644)
  } else if (opts.supervisor === "detached-loop") {
    await runExec(
      primitives,
      resolvedToken,
      buildDetachedDirCommand(opts.detachedLoopDir),
      opts.execTimeoutMs,
      "detached supervisor directory",
    )
    const scriptPath = `${opts.detachedLoopDir}/supervise.sh`
    await writeFileChecked(
      primitives,
      resolvedToken,
      scriptPath,
      buildDetachedLoopScript(opts),
      0o700,
    )
  }

  await runSetupCommands()

  if (opts.supervisor === "systemd") {
    const sudo = opts.sudo ? "sudo " : ""
    const startCommand =
      `${sudo}systemctl daemon-reload && ${sudo}systemctl enable --now ${shQuote(opts.unitName)}`
    await runExec(primitives, resolvedToken, startCommand, opts.execTimeoutMs, "systemd start")
  } else if (opts.supervisor === "detached-loop") {
    const scriptPath = `${opts.detachedLoopDir}/supervise.sh`
    const pidPath = `${opts.detachedLoopDir}/supervisor.pid`
    const logPath = `${opts.detachedLoopDir}/supervisor.log`
    await runExec(
      primitives,
      resolvedToken,
      buildDetachedStartCommand(scriptPath, pidPath, logPath),
      opts.execTimeoutMs,
      "detached supervisor start",
    )
  } else {
    const command = serveShellCommand(opts)
    const processEnv = { ...opts.env }
    if (opts.requireAuth) processEnv[opts.authTokenEnvVar] = resolvedToken
    try {
      await primitives.startDetachedProcess!({
        command,
        env: processEnv,
        workspace: opts.workspace,
        port: opts.port,
      })
    } catch (err) {
      throw new DaemonBootstrapExecError(
        redact(command, resolvedToken),
        -1,
        "",
        redact(errorMessage(err), resolvedToken),
        { cause: sanitizeCause(err, resolvedToken) },
      )
    }
  }

  await probe(opts.healthTimeoutMs)
  return { mcpUrl, supervisor: opts.supervisor, token: resolvedToken, probe }
}
