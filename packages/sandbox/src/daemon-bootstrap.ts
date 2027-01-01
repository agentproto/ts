/**
 * Shared "daemon bootstrap" helper for sandbox provider packages.
 *
 * Installs the `@agentproto/cli` global package, writes the daemon's auth token
 * and environment to a 0600 env file, installs the supervisor (`systemd` unit
 * or a detached shell restart loop for VMs without systemd), optionally runs
 * caller setup commands, starts the daemon, probes `/health` with a bounded
 * timeout, and hands back the MCP URL.
 *
 * Pure logic over injected primitives (`exec`, `writeFile`, `resolveUrl`), so
 * every provider keeps its own transport and file semantics while sharing the
 * ordering, quoting and secret-handling rules:
 *
 * - the auth token is NEVER placed in an exec command line, supervisor unit or
 *   script; only the 0600 env file (written through `writeFile`) carries it,
 *   and the supervisor expands the env var into the daemon's argv,
 * - every failure is a typed `DaemonBootstrapError` subclass,
 * - re-running against an already-healthy daemon is idempotent: install,
 *   file writes and start commands are skipped (caller setup hooks still run).
 */

import { randomBytes } from "node:crypto"

export type DaemonSupervisorStrategy = "systemd" | "detached-loop"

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
  writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void>
  resolveUrl(port: number): Promise<string> | string
  /** Optional overrides, primarily for deterministic tests. */
  fetch?: DaemonBootstrapFetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface DaemonBootstrapOptions {
  /** Port the agentproto daemon listens on inside the box. Default 18790. */
  port?: number
  /** How to keep the daemon alive. Default `"systemd"`. */
  supervisor?: DaemonSupervisorStrategy
  /** Run `npm i -g @agentproto/cli@<cliVersion>` before installing. Default true. */
  installCli?: boolean
  /** CLI version/spec suffix. Default `"latest"`. */
  cliVersion?: string
  /** Extra npm package specs installed alongside the CLI in one `npm i -g`. */
  cliExtras?: string[]
  /** Bearer token gating the daemon. Generated (32 random bytes, hex) when absent. */
  authToken?: string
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
  /** Directory for detached-loop files. Default `/tmp/agentproto-supervisor`. */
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
  /** Supervisor strategy that was used (or found already healthy). */
  supervisor: DaemonSupervisorStrategy
  /** The bearer token (never logged by this module). */
  token: string
  /** Re-run the bounded `/health` probe; rejects with a typed timeout error. */
  probe(timeoutMs?: number): Promise<void>
}

export type DaemonBootstrapErrorCode =
  | "invalid_options"
  | "resolve_url_failed"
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
const DEFAULT_DETACHED_LOOP_DIR = "/tmp/agentproto-supervisor"
const DEFAULT_HEALTH_PATH = "/health"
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
  authToken: string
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
  if (supervisor !== "systemd" && supervisor !== "detached-loop") {
    throw new DaemonBootstrapError("invalid_options", `invalid supervisor strategy: ${String(supervisor)}`)
  }
  const authToken = options.authToken ?? randomBytes(32).toString("hex")
  if (authToken.length === 0 || /[\r\n]/.test(authToken)) {
    throw new DaemonBootstrapError("invalid_options", "daemon authToken must be a non-empty single-line string")
  }
  const authTokenEnvVar = options.authTokenEnvVar ?? DEFAULT_AUTH_TOKEN_ENV_VAR
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(authTokenEnvVar)) {
    throw new DaemonBootstrapError("invalid_options", `invalid authTokenEnvVar: ${authTokenEnvVar}`)
  }
  return {
    port,
    supervisor,
    installCli: options.installCli ?? true,
    cliVersion: options.cliVersion ?? "latest",
    cliExtras: options.cliExtras ?? [],
    authToken,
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

function envFileContents(opts: ResolvedOptions): string {
  const lines = Object.entries(opts.env)
    .filter(([key]) => key !== opts.authTokenEnvVar)
    .map(([key, value]) => `${key}=${value}`)
  lines.push(`${opts.authTokenEnvVar}=${opts.authToken}`)
  return `${lines.join("\n")}\n`
}

function buildCliInstallCommand(opts: ResolvedOptions): string {
  const specs = [`@agentproto/cli@${opts.cliVersion}`, ...opts.cliExtras]
  const quoted = specs.map(shQuote).join(" ")
  return opts.sudo ? `sudo env "PATH=$PATH" npm i -g ${quoted}` : `npm i -g ${quoted}`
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
  args.push(`--auth-token "$${opts.authTokenEnvVar}"`)
  return args
}

function buildSystemdUnit(opts: ResolvedOptions): string {
  const args = [
    `--port ${opts.port}`,
    `--bind ${doubleQuoteEscape(opts.bind)}`,
    `--workspace "${doubleQuoteEscape(opts.workspace)}"`,
  ]
  if (opts.allowOrigin !== undefined) {
    args.push(`--allow-origin "${doubleQuoteEscape(opts.allowOrigin)}"`)
  }
  args.push(`--auth-token \${${opts.authTokenEnvVar}}`)
  const lines = [
    "[Unit]",
    "Description=agentproto daemon",
    "After=network.target",
    "",
    "[Service]",
    `EnvironmentFile=-${opts.envFilePath}`,
    `ExecStart=agentproto serve ${args.join(" ")}`,
    "Restart=always",
  ]
  if (opts.systemdUser.length > 0) {
    lines.push(`User=${opts.systemdUser}`)
  }
  lines.push("", "[Install]", "WantedBy=multi-user.target")
  return `${lines.join("\n")}\n`
}

function buildDetachedLoopScript(opts: ResolvedOptions): string {
  const args = serveArgs(opts, shQuote)
  return [
    "#!/bin/sh",
    "# agentproto daemon supervisor: restart the daemon whenever it exits.",
    "while true; do",
    "  set -a",
    `  . ${shQuote(opts.envFilePath)}`,
    "  set +a",
    `  agentproto serve ${args.join(" ")}`,
    "  sleep 1",
    "done",
    "",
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
  if (command.includes(token)) {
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
      { cause: err },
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
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  try {
    await primitives.writeFile(path, content, { mode })
  } catch (err) {
    throw new DaemonBootstrapWriteError(path, err)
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
    const remaining = Math.max(0, deadline - now())
    const perRequestMs = Math.max(1, Math.min(opts.fetchTimeoutMs, remaining > 0 ? remaining : opts.fetchTimeoutMs))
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
  const token = opts.authToken

  let baseUrl: string
  try {
    baseUrl = (await primitives.resolveUrl(opts.port)).trim()
  } catch (err) {
    throw new DaemonBootstrapError(
      "resolve_url_failed",
      `daemon bootstrap could not resolve the daemon URL: ${redact(errorMessage(err), token)}`,
      { cause: err },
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

  const runSetupCommands = async (): Promise<void> => {
    for (const command of opts.setupCommands) {
      await runExec(primitives, token, command, opts.setupTimeoutMs, "setup")
    }
  }

  const alreadyUp = await pollUntilHealthy(primitives, healthUrl, opts.alreadyUpProbeTimeoutMs, pollBase)
  if (alreadyUp) {
    await runSetupCommands()
    return { mcpUrl, supervisor: opts.supervisor, token, probe }
  }

  if (opts.installCli) {
    await runExec(primitives, token, buildCliInstallCommand(opts), opts.installTimeoutMs, "CLI install")
  }

  await writeFileChecked(primitives, opts.envFilePath, envFileContents(opts), 0o600)

  if (opts.supervisor === "systemd") {
    await writeFileChecked(primitives, opts.unitPath, buildSystemdUnit(opts), 0o644)
  } else {
    const scriptPath = `${opts.detachedLoopDir}/supervise.sh`
    await writeFileChecked(primitives, scriptPath, buildDetachedLoopScript(opts), 0o700)
  }

  await runSetupCommands()

  if (opts.supervisor === "systemd") {
    const sudo = opts.sudo ? "sudo " : ""
    const startCommand =
      `${sudo}systemctl daemon-reload && ${sudo}systemctl enable --now ${shQuote(opts.unitName)}`
    await runExec(primitives, token, startCommand, opts.execTimeoutMs, "systemd start")
  } else {
    const scriptPath = `${opts.detachedLoopDir}/supervise.sh`
    const pidPath = `${opts.detachedLoopDir}/supervisor.pid`
    const logPath = `${opts.detachedLoopDir}/supervisor.log`
    await runExec(
      primitives,
      token,
      buildDetachedStartCommand(scriptPath, pidPath, logPath),
      opts.execTimeoutMs,
      "detached supervisor start",
    )
  }

  await probe(opts.healthTimeoutMs)
  return { mcpUrl, supervisor: opts.supervisor, token, probe }
}
