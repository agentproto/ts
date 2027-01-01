/**
 * Daytona `SandboxProvider` — boots a persistent Daytona sandbox, starts the
 * agentproto daemon inside it and exposes the daemon's `/mcp` endpoint through
 * a Daytona preview URL, so `createSandboxAgentSessionHost`
 * (`@agentproto/sandbox`) can hand it straight to
 * `connectDaemonAgentSessionHost`.
 *
 * Built on the `v2` client of `@daytona/sdk` 2.x (`new Daytona().v2`), which
 * talks to Daytona Cloud. The SDK's `v0` namespace and the older
 * `@daytonaio/sdk` package are not used.
 *
 * Lifecycle, as the SDK documents it:
 *  - the sandbox is created `persistent: true`, the only mode where
 *    `pause()` / `resume()` exist. `pause()` keeps memory and running
 *    processes, so the daemon survives a pause/resume;
 *  - a plain `stop()` / `start()` keeps the disk but boots fresh processes,
 *    so `connect()` re-verifies the daemon and starts it again when it is down;
 *  - a persistent sandbox otherwise carries a 300 s lifetime timeout whose
 *    action is `pause`. A multi-minute agent turn would cross it, so the
 *    provider sets its own lifetime (default 4 h, action `pause`, so a lapse
 *    is resumable rather than destructive) and re-arms it in `extendTimeout`.
 *
 * The daemon is started with `sandbox.process.start`, a detached process
 * handle. Unlike Box (systemd) there is no init system to rely on, which is
 * why resume paths re-probe `/health` instead of assuming the daemon is up.
 */

import { Daytona } from "@daytona/sdk"
import {
  bootstrapDaemon,
  DaemonBootstrapExecError,
  DaemonBootstrapHealthTimeoutError,
  SandboxBootCancelledError,
  SandboxBoxGoneError,
  type BootedSandbox,
  type DaemonBootstrapPrimitives,
  type SandboxBootOpts,
  type SandboxExecOpts,
  type SandboxExecResult,
  type SandboxProbeResult,
  type SandboxProvider,
  type SandboxStatus,
  type SandboxSpec,
} from "@agentproto/sandbox"

/** `serve.ts`'s default port (`DEFAULT_MCP_URL` in `@agentproto/session-presets`). */
const DEFAULT_PORT = 18790
/** Persistent sandboxes default to a 300 s lifetime then pause; far too short for an agent turn. */
const DEFAULT_LIFETIME_SECONDS = 4 * 60 * 60
const HEALTH_PROBE_TIMEOUT_MS = 3_000
const DAEMON_READY_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 500
const HEALTH_FETCH_TIMEOUT_MS = 5_000
const UPDATE_CLI_TIMEOUT_SECONDS = 180
const READY_TIMEOUT_SECONDS = 120
/** Extra seconds the SDK waits for a command beyond its server-side kill timer. */
const EXEC_WAIT_SLACK_SECONDS = 15
const EXEC_IDLE_CLOSE_MS = 10_000
const PREVIEW_TOKEN_HEADER = "X-Daytona-Preview-Token"
/** Daytona states for `probe()`. */
const DAYTONA_STATUS: ReadonlyMap<string, SandboxStatus> = new Map<string, SandboxStatus>([
  ["started", "running"],
  ["paused", "paused"],
  ["stopped", "stopped"],
  ["archiving", "stopped"],
  ["archived", "stopped"],
  ["error", "failed"],
  ["build_failed", "failed"],
])
const PREVIEW_SKIP_WARNING_HEADER = "X-Daytona-Skip-Preview-Warning"

/** Result of `sandbox.exec` / `process.run` (the fields this provider reads). */
interface ProcessResultLike {
  exitCode?: number
  reason?: string
  stdout: string
  stderr: string
}

/** The slice of the SDK's v2 `Sandbox` handle this provider uses. */
export interface DaytonaSandboxLike {
  readonly id: string
  readonly state: string
  exec(command: string, options?: Record<string, unknown>): Promise<ProcessResultLike>
  process: {
    start(command: string, options?: Record<string, unknown>): Promise<unknown>
  }
  fs: {
    readBytes(path: string): Promise<Uint8Array>
    writeBytes(path: string, data: Uint8Array): Promise<void>
  }
  ports: {
    expose(port: number, options?: { public?: boolean }): Promise<{ url: string }>
    previewLink(port: number): Promise<{ url: string; token: string }>
  }
  start(options?: { timeoutSeconds?: number }): Promise<void>
  stop(options?: { timeoutSeconds?: number }): Promise<void>
  pause(options?: { timeoutSeconds?: number }): Promise<void>
  resume(options?: { timeoutSeconds?: number }): Promise<void>
  delete(options?: { timeoutSeconds?: number }): Promise<void>
  refreshData(): Promise<void>
  wait(options?: Record<string, unknown>): Promise<unknown>
  updateLifecyclePolicy(options: {
    timeoutSeconds?: number
    onTimeout?: "stop" | "pause" | "delete"
  }): Promise<unknown>
}

/** The slice of the SDK's `daytona.v2` client this provider uses. */
export interface DaytonaClientLike {
  create(image: string | undefined, options: Record<string, unknown>): Promise<DaytonaSandboxLike>
  get(id: string): Promise<DaytonaSandboxLike>
  /** Releases the client's connections. Called on teardown paths. */
  close?(): Promise<void>
}

interface DaytonaSandboxConfig {
  /** Port the agentproto daemon listens on inside the sandbox. Default 18790. */
  port?: number
  /** `--workspace` passed to `agentproto serve`. Default: the sandbox's `$HOME`. */
  workspace?: string
  /** Image the sandbox is created from. Default: the platform's default image.
   *  It must provide Node.js + npm (the CLI is installed with `npm i -g`). */
  image?: string
  /** Lifetime in seconds before Daytona pauses the sandbox. Default 14400 (4 h). */
  lifetimeSeconds?: number
  /** Daytona region. Default: the account's default. */
  region?: string
  /** vCPUs / memory MiB / disk MiB, forwarded as the SDK's `resources`. */
  cpu?: number
  memoryMib?: number
  diskMib?: number
  /** Labels set on the sandbox. `agentproto: "1"` is always added. */
  labels?: Record<string, string>
  healthProbeTimeoutMs?: number
  daemonReadyTimeoutMs?: number
  pollIntervalMs?: number
  /** Seconds to wait for create / start / resume to reach `started`. Default 120. */
  readyTimeoutSeconds?: number
  /** Run `npm i -g @agentproto/cli@<cliVersion>` before starting the daemon. Default true. */
  updateCliOnBoot?: boolean
  cliVersion?: string
  /** Extra npm package specs installed alongside the CLI in one `npm i -g`. */
  installPackages?: string[]
  updateCliTimeoutSeconds?: number
  /** Idempotent shell commands run on EVERY boot/connect, before the daemon starts. */
  setupCommands?: string[]
}

function readConfig(spec: SandboxSpec): DaytonaSandboxConfig {
  const c = (spec.config ?? {}) as Record<string, unknown>
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined)
  const strings = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : undefined
  const labels =
    c.labels && typeof c.labels === "object" && !Array.isArray(c.labels)
      ? Object.fromEntries(
          Object.entries(c.labels as Record<string, unknown>).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : undefined
  return {
    port: num(c.port),
    workspace: str(c.workspace),
    image: str(c.image),
    lifetimeSeconds: num(c.lifetimeSeconds),
    region: str(c.region),
    cpu: num(c.cpu),
    memoryMib: num(c.memoryMib),
    diskMib: num(c.diskMib),
    labels,
    healthProbeTimeoutMs: num(c.healthProbeTimeoutMs),
    daemonReadyTimeoutMs: num(c.daemonReadyTimeoutMs),
    pollIntervalMs: num(c.pollIntervalMs),
    readyTimeoutSeconds: num(c.readyTimeoutSeconds),
    updateCliOnBoot: typeof c.updateCliOnBoot === "boolean" ? c.updateCliOnBoot : undefined,
    cliVersion: str(c.cliVersion),
    installPackages: strings(c.installPackages),
    updateCliTimeoutSeconds: num(c.updateCliTimeoutSeconds),
    setupCommands: strings(c.setupCommands),
  }
}

function extraPortsOf(spec: SandboxSpec): number[] {
  const raw = (spec as SandboxSpec & { extraPorts?: unknown }).extraPorts
  return Array.isArray(raw) ? raw.filter((p): p is number => Number.isInteger(p) && p > 0) : []
}

/** The SDK reads `DAYTONA_API_KEY` from the process env when no key is passed. */
function makeClient(): DaytonaClientLike {
  const daytona = new Daytona()
  const v2: DaytonaClientLike = daytona.v2
  return {
    create: (image, options) => v2.create(image, options),
    get: id => v2.get(id),
    close: () => daytona.close(),
  }
}

/** True for the SDK's not-found error (`NotFoundError`, HTTP 404). */
export function isNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const e = err as { name?: unknown; status?: unknown; statusCode?: unknown }
  if (e.status === 404 || e.statusCode === 404) return true
  return typeof e.name === "string" && /NotFound/.test(e.name)
}

/** Single-quote a value for `sh -c`. */
function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function stripSlash(url: string): string {
  return url.replace(/\/+$/, "")
}

interface Exposure {
  baseUrl: string
  headers: Record<string, string>
  token?: string
  authHeaders?: Record<string, string>
}

/**
 * Public exposure (default) is an ungated preview URL, like Box/e2b. Private
 * exposure (`attachSandbox`) uses `previewLink`, whose token must travel in
 * the `X-Daytona-Preview-Token` header.
 */
async function exposeDaemon(
  sandbox: DaytonaSandboxLike,
  port: number,
  mode: "public" | "private",
): Promise<Exposure> {
  if (mode === "private") {
    // `previewLink` leaves an already-public port public (and returns an empty
    // token); only `expose(port, { public: false })` flips the visibility.
    await sandbox.ports.expose(port, { public: false })
    const link = await sandbox.ports.previewLink(port)
    if (!link.token) {
      throw new Error(
        `@agentproto/sandbox-daytona: port ${port} is still public after a private expose; refusing to hand out an ungated attach descriptor.`,
      )
    }
    const authHeaders = { [PREVIEW_TOKEN_HEADER]: link.token }
    return {
      baseUrl: stripSlash(link.url),
      headers: { ...authHeaders, [PREVIEW_SKIP_WARNING_HEADER]: "true" },
      token: link.token,
      authHeaders,
    }
  }
  const endpoint = await sandbox.ports.expose(port, { public: true })
  return {
    baseUrl: stripSlash(endpoint.url),
    headers: { [PREVIEW_SKIP_WARNING_HEADER]: "true" },
  }
}

async function readHome(sandbox: DaytonaSandboxLike): Promise<string> {
  const res = await sandbox.exec('printf %s "$HOME"', { executionTimeoutSeconds: 15, timeoutSeconds: 30 })
  const home = res.stdout.trim()
  if (res.exitCode === 0 && home.startsWith("/")) return home
  throw new Error(
    "@agentproto/sandbox-daytona: could not read $HOME in the sandbox; set config.workspace.",
  )
}

/** `executionTimeoutSeconds` makes the sandbox KILL the process; `timeoutSeconds`
 *  alone is only the caller's wait budget (the process keeps running). */
function killTimeout(seconds: number): { executionTimeoutSeconds: number; timeoutSeconds: number } {
  const kill = Math.max(1, Math.ceil(seconds))
  return { executionTimeoutSeconds: kill, timeoutSeconds: kill + EXEC_WAIT_SLACK_SECONDS }
}

const INSTALL_WHAT =
  "`npm i -g @agentproto/cli` (the image must provide Node.js and npm; set config.image)"

function commandError(what: string, exit: number | string, stdout: string, stderr: string): Error {
  const detail = (stderr || stdout).trim().slice(0, 300)
  return new Error(`@agentproto/sandbox-daytona: ${what} failed (exit ${exit})${detail ? `: ${detail}` : ""}`)
}

/** Bootstrap through the shared helper (CLI install, setup hooks, health
 *  probe); Daytona supplies its SDK as the `detached-process` supervisor so
 *  `process.start` keeps the daemon handle and receives env directly (no init
 *  system, no env file; unauthenticated behind the preview URL). */
async function ensureDaemonHealthy(
  sandbox: DaytonaSandboxLike,
  exposure: Exposure,
  port: number,
  workspace: string,
  config: DaytonaSandboxConfig,
  env: Record<string, string>,
): Promise<string | undefined> {
  const setupCommands = config.setupCommands ?? []
  const what = (command: string): string =>
    setupCommands.includes(command) ? `setup command \`${command.slice(0, 60)}\`` : INSTALL_WHAT
  const primitives: DaemonBootstrapPrimitives = {
    async exec(command, opts) {
      const res = await sandbox.exec(command, {
        ...killTimeout((opts?.timeoutMs ?? 30_000) / 1000),
        ...(setupCommands.includes(command) ? { cwd: workspace } : {}),
      })
      if (res.exitCode === undefined) throw commandError(what(command), res.reason ?? "?", res.stdout, res.stderr)
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr }
    },
    async writeFile(filePath, content, opts) {
      const data = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content)
      if (!filePath.startsWith("/")) throw new Error(`@agentproto/sandbox-daytona: writeFile needs an absolute path, got "${filePath}".`)
      const slash = filePath.lastIndexOf("/")
      const dir = slash > 0 ? filePath.slice(0, slash) : "/"
      const mkdir = await sandbox.exec(`mkdir -p ${shq(dir)}`, killTimeout(30))
      if (mkdir.exitCode !== 0) {
        const detail = (mkdir.stderr || mkdir.stdout).trim().slice(0, 300)
        throw new Error(`@agentproto/sandbox-daytona: mkdir ${dir} failed (exit ${mkdir.exitCode ?? mkdir.reason ?? "?"})${detail ? `: ${detail}` : ""}`)
      }
      await sandbox.fs.writeBytes(filePath, data)
      if (opts?.mode !== undefined) {
        const mode = opts.mode.toString(8).padStart(4, "0")
        const chmod = await sandbox.exec(`chmod ${mode} ${shq(filePath)}`, killTimeout(15))
        if (chmod.exitCode !== 0) {
          const detail = (chmod.stderr || chmod.stdout).trim().slice(0, 300)
          throw new Error(`@agentproto/sandbox-daytona: chmod ${filePath} failed (exit ${chmod.exitCode ?? chmod.reason ?? "?"})${detail ? `: ${detail}` : ""}`)
        }
      }
    },
    async readEnvValue(filePath, key) {
      const res = await sandbox.exec(
        `awk -F= -v k=${shq(key)} '$1==k{print substr($0,index($0,"=")+1); exit}' ${shq(filePath)}`,
        killTimeout(10),
      )
      if (res.exitCode !== 0) return undefined
      const v = res.stdout.trim()
      return v.length > 0 ? v : undefined
    },
    resolveUrl: () => exposure.baseUrl,
    async startDetachedProcess({ command, env: processEnv }) {
      await sandbox.process.start(command, {
        cwd: workspace, env: processEnv, name: "agentproto-daemon", keepLogs: "until_cleanup",
      })
    },
  }
  try {
    const bootstrapped = await bootstrapDaemon(primitives, {
      port, supervisor: "detached-process", workspace, bind: "0.0.0.0",
      allowOrigin: new URL(exposure.baseUrl).origin, env, setupCommands, healthHeaders: exposure.headers,
      installCli: config.updateCliOnBoot ?? true, cliVersion: config.cliVersion, cliExtras: config.installPackages,
      alreadyUpProbeTimeoutMs: config.healthProbeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS,
      healthTimeoutMs: config.daemonReadyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS,
      healthPollIntervalMs: config.pollIntervalMs ?? POLL_INTERVAL_MS,
      healthFetchTimeoutMs: HEALTH_FETCH_TIMEOUT_MS,
      installTimeoutMs: (config.updateCliTimeoutSeconds ?? UPDATE_CLI_TIMEOUT_SECONDS) * 1000,
      setupTimeoutMs: 60_000,
    })
    return bootstrapped.token
  } catch (err) {
    if (err instanceof DaemonBootstrapHealthTimeoutError) return undefined
    if (!(err instanceof DaemonBootstrapExecError)) throw err
    if (err.exitCode === -1 && err.cause instanceof Error) throw err.cause
    throw commandError(what(err.command), err.exitCode, err.stdout, err.stderr)
  }
}

async function exposeExtraPorts(
  sandbox: DaytonaSandboxLike,
  ports: number[],
): Promise<Record<number, string> | undefined> {
  if (ports.length === 0) return undefined
  const out: Record<number, string> = {}
  for (const p of ports) out[p] = stripSlash((await sandbox.ports.expose(p, { public: true })).url)
  return out
}

/** exec / readFile / writeFile, each run through `withSandbox` so a handle can
 *  open the sandbox lazily and know when an operation has finished. */
type WithSandbox = <T>(fn: (sandbox: DaytonaSandboxLike) => Promise<T>) => Promise<T>

function boxSeams(
  withSandbox: WithSandbox,
): Required<Pick<BootedSandbox, "exec" | "readFile" | "writeFile">> {
  return {
    exec(opts: SandboxExecOpts): Promise<SandboxExecResult> {
      return withSandbox(async sandbox => {
        const startedAt = Date.now()
        const res = await sandbox.exec(opts.command, {
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.timeoutMs ? killTimeout(opts.timeoutMs / 1000) : {}),
        })
        if (res.exitCode === undefined) {
          throw new Error(
            `@agentproto/sandbox-daytona: command ended without an exit code (${res.reason ?? "unknown reason"}).`,
          )
        }
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          durationMs: Date.now() - startedAt,
        }
      })
    },
    readFile(path: string): Promise<Uint8Array> {
      return withSandbox(sandbox => sandbox.fs.readBytes(path))
    },
    async writeFile(path: string, data: Uint8Array): Promise<void> {
      // Validate before touching (and possibly waking) the sandbox.
      if (!path.startsWith("/")) {
        throw new Error(`@agentproto/sandbox-daytona: writeFile needs an absolute path, got "${path}".`)
      }
      const slash = path.lastIndexOf("/")
      const dir = slash > 0 ? path.slice(0, slash) : "/"
      await withSandbox(async sandbox => {
        const res = await sandbox.exec(`mkdir -p ${shq(dir)}`, killTimeout(30))
        if (res.exitCode !== 0) {
          const detail = (res.stderr || res.stdout).trim().slice(0, 300)
          throw new Error(`@agentproto/sandbox-daytona: mkdir ${dir} failed (exit ${res.exitCode ?? res.reason ?? "?"})${detail ? `: ${detail}` : ""}`)
        }
        await sandbox.fs.writeBytes(path, data)
      })
    },
  }
}

function toBootedSandbox(
  client: DaytonaClientLike,
  sandbox: DaytonaSandboxLike,
  exposure: Exposure,
  config: DaytonaSandboxConfig,
  ports?: Record<number, string>,
  daemonToken?: string,
): BootedSandbox {
  const close = (): Promise<void> => (client.close ? client.close().catch(() => {}) : Promise.resolve())
  const lifetimeSeconds = config.lifetimeSeconds ?? DEFAULT_LIFETIME_SECONDS
  const authHeaders = {
    ...(exposure.authHeaders ?? {}),
    ...(daemonToken ? { Authorization: `Bearer ${daemonToken}` } : {}),
  }
  return {
    mcpUrl: `${exposure.baseUrl}/mcp`,
    sandboxId: sandbox.id,
    ...(daemonToken ? { token: daemonToken } : exposure.token ? { token: exposure.token } : {}),
    ...(Object.keys(authHeaders).length > 0 ? { authHeaders } : {}),
    ...(ports ? { ports } : {}),
    lifetimeMs: lifetimeSeconds * 1000,
    async expose(port: number): Promise<{ url: string }> {
      const endpoint = await sandbox.ports.expose(port, { public: true })
      return { url: stripSlash(endpoint.url) }
    },
    ...boxSeams(fn => fn(sandbox)),
    async extendTimeout(ms: number): Promise<void> {
      await sandbox.updateLifecyclePolicy({
        timeoutSeconds: Math.max(1, Math.ceil(ms / 1000)),
        onTimeout: "pause",
      })
    },
    async stop(): Promise<void> {
      try {
        await sandbox.delete({ timeoutSeconds: 60 })
      } catch (err) {
        if (!isNotFound(err)) throw err
      } finally {
        await close()
      }
    },
    async pause(): Promise<void> {
      try {
        await sandbox.pause({ timeoutSeconds: 120 })
      } finally {
        await close()
      }
    },
  }
}

/** Bring a sandbox to `started`: resume a paused one (keeps the daemon),
 *  start a stopped one (fresh processes), wait on a transitional one. */
async function ensureStarted(sandbox: DaytonaSandboxLike, timeoutSeconds: number): Promise<void> {
  await sandbox.refreshData()
  switch (sandbox.state) {
    case "started":
      return
    case "paused":
      await sandbox.resume({ timeoutSeconds })
      return
    case "stopped":
      await sandbox.start({ timeoutSeconds })
      return
    case "destroying":
    case "destroyed":
    case "error":
      throw new SandboxBoxGoneError(sandbox.id, new Error(`state "${sandbox.state}"`))
    case "pausing":
      await sandbox.wait({ until: "paused", timeoutSeconds })
      await sandbox.resume({ timeoutSeconds })
      return
    case "stopping":
      await sandbox.wait({ until: "stopped", timeoutSeconds })
      await sandbox.start({ timeoutSeconds })
      return
    default:
      await sandbox.wait({ until: "started", timeoutSeconds })
  }
}

export function createDaytonaSandboxProvider(
  deps: { makeClient?: () => DaytonaClientLike } = {},
): SandboxProvider {
  const newClient = deps.makeClient ?? makeClient

  async function getSandbox(client: DaytonaClientLike, sandboxId: string): Promise<DaytonaSandboxLike> {
    try {
      return await client.get(sandboxId)
    } catch (err) {
      if (isNotFound(err)) throw new SandboxBoxGoneError(sandboxId, err)
      throw err
    }
  }

  async function openExisting(
    sandboxId: string,
    spec: SandboxSpec,
    opts: SandboxBootOpts,
  ): Promise<BootedSandbox> {
    const config = readConfig(spec)
    const port = config.port ?? DEFAULT_PORT
    const client = newClient()
    try {
      const sandbox = await getSandbox(client, sandboxId)
      await ensureStarted(sandbox, config.readyTimeoutSeconds ?? READY_TIMEOUT_SECONDS)
      if (opts.keepAlive) {
        // Re-arm the lifetime so an always-on rendezvous box is not paused under the caller.
        await sandbox.updateLifecyclePolicy({
          timeoutSeconds: config.lifetimeSeconds ?? DEFAULT_LIFETIME_SECONDS,
          onTimeout: "pause",
        })
      }
      const exposure = await exposeDaemon(sandbox, port, opts.expose === "private" ? "private" : "public")
      const workspace = config.workspace ?? (await readHome(sandbox))
      const daemonToken = await ensureDaemonHealthy(sandbox, exposure, port, workspace, config, opts.env)
      if (daemonToken === undefined) {
        // A box we did not create is never destroyed on a failed connect.
        throw new Error(
          `@agentproto/sandbox-daytona: agentproto daemon did not become healthy at ${exposure.baseUrl}/health (sandbox ${sandboxId}).`,
        )
      }
      return toBootedSandbox(client, sandbox, exposure, config, undefined, daemonToken)
    } catch (err) {
      await client.close?.().catch(() => {})
      throw err
    }
  }

  return {
    async boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
      const config = readConfig(spec)
      const port = config.port ?? DEFAULT_PORT
      const client = newClient()
      let sandbox: DaytonaSandboxLike | undefined
      // Cancellation + progress hooks between the boot phases.
      const checkpoint = (phase: string): void => {
        if (opts.signal?.aborted) throw new SandboxBootCancelledError(`sandbox boot cancelled (${phase})`, sandbox?.id)
        opts.log?.(`daytona: ${phase}`)
      }
      try {
        checkpoint("creating sandbox")
        const resources = {
          ...(config.cpu !== undefined ? { cpu: config.cpu } : {}),
          ...(config.memoryMib !== undefined ? { memoryMib: config.memoryMib } : {}),
          ...(config.diskMib !== undefined ? { diskMib: config.diskMib } : {}),
        }
        sandbox = await client.create(config.image, {
          persistent: true,
          env: opts.env,
          labels: { agentproto: "1", ...(config.labels ?? {}) },
          lifecyclePolicy: {
            timeoutSeconds: config.lifetimeSeconds ?? DEFAULT_LIFETIME_SECONDS,
            onTimeout: "pause",
          },
          ...(config.region ? { region: config.region } : {}),
          ...(Object.keys(resources).length > 0 ? { resources } : {}),
          waitSeconds: config.readyTimeoutSeconds ?? READY_TIMEOUT_SECONDS,
        })
        opts.onRetainedSandboxCreated?.(sandbox.id)
        checkpoint(`sandbox ${sandbox.id} created, waiting for it to start`)
        if (sandbox.state !== "started") await sandbox.wait({ timeoutSeconds: config.readyTimeoutSeconds ?? READY_TIMEOUT_SECONDS })

        checkpoint("sandbox started, exposing the daemon port")
        const exposure = await exposeDaemon(sandbox, port, opts.expose === "private" ? "private" : "public")
        const workspace = config.workspace ?? (await readHome(sandbox))
        checkpoint("starting the agentproto daemon")
        const daemonToken = await ensureDaemonHealthy(sandbox, exposure, port, workspace, config, opts.env)
        checkpoint("daemon health checked")
        if (daemonToken === undefined) {
          throw new Error(
            `@agentproto/sandbox-daytona: agentproto daemon did not become healthy at ${exposure.baseUrl}/health ` +
              `within ${config.daemonReadyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS}ms (sandbox ${sandbox.id}).`,
          )
        }
        const ports = await exposeExtraPorts(sandbox, extraPortsOf(spec))
        return toBootedSandbox(client, sandbox, exposure, config, ports, daemonToken)
      } catch (err) {
        // The sandbox is ours and half-built: reap it so it stops billing.
        if (sandbox) await sandbox.delete({ timeoutSeconds: 60 }).catch(() => {})
        await client.close?.().catch(() => {})
        throw err
      }
    },

    connect(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
      return openExisting(sandboxId, spec, opts)
    },

    /** One-shot exec on an existing sandbox: starts it if needed but never
     *  touches the daemon, the port exposure or the lifetime. The handle does
     *  not own the sandbox (`stop()` only releases the SDK client, which is
     *  also closed after 10 s idle and reopened on the next call). `mcpUrl`
     *  is empty: nothing is exposed. */
    async connectForExec(sandboxId: string, spec: SandboxSpec, _opts: SandboxBootOpts): Promise<BootedSandbox> {
      const config = readConfig(spec)
      type Session = { client: DaytonaClientLike; sandbox: DaytonaSandboxLike }
      let session: Session | undefined
      let opening: Promise<Session> | undefined
      let inflight = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      const release = async (): Promise<void> => {
        if (timer) clearTimeout(timer)
        timer = undefined
        const current = session
        session = undefined
        await current?.client.close?.().catch(() => {})
      }
      const open = async (): Promise<Session> => {
        const client = newClient()
        try {
          const sandbox = await getSandbox(client, sandboxId)
          await ensureStarted(sandbox, config.readyTimeoutSeconds ?? READY_TIMEOUT_SECONDS)
          return { client, sandbox }
        } catch (err) {
          await client.close?.().catch(() => {})
          throw err
        }
      }
      // The idle timer only runs while no operation is in flight, so a long
      // command never has its client closed under it; concurrent first calls
      // share one opening.
      const withSandbox: WithSandbox = async fn => {
        if (timer) clearTimeout(timer)
        timer = undefined
        inflight++
        try {
          if (!session) {
            opening ??= open()
              .then(opened => (session = opened))
              .finally(() => {
                opening = undefined
              })
            await opening
          }
          return await fn((session as Session).sandbox)
        } finally {
          inflight--
          if (inflight === 0 && session) {
            timer = setTimeout(() => void release(), EXEC_IDLE_CLOSE_MS)
            const unref = (timer as { unref?: () => void }).unref
            unref?.call(timer)
          }
        }
      }
      await withSandbox(async () => {}) // start the sandbox now and fail fast on a gone id
      return {
        mcpUrl: "",
        sandboxId,
        ...boxSeams(withSandbox),
        stop: release,
      }
    },

    async probe(sandboxId: string): Promise<SandboxProbeResult> {
      const client = newClient()
      try {
        const sandbox = await client.get(sandboxId)
        const gone = sandbox.state === "destroyed" || sandbox.state === "destroying"
        const status = gone ? "gone" : DAYTONA_STATUS.get(sandbox.state)
        return { alive: !gone, ...(status ? { status } : {}), state: sandbox.state }
      } catch (err) {
        if (isNotFound(err)) return { alive: false, status: "gone" }
        throw err
      } finally {
        await client.close?.().catch(() => {})
      }
    },

    async pause(sandboxId: string): Promise<void> {
      const client = newClient()
      try {
        let sandbox: DaytonaSandboxLike
        try {
          sandbox = await client.get(sandboxId)
        } catch (err) {
          if (isNotFound(err)) throw new SandboxBoxGoneError(sandboxId, err)
          throw err
        }
        if (sandbox.state === "paused") return
        await sandbox.pause({ timeoutSeconds: 120 })
      } finally {
        await client.close?.().catch(() => {})
      }
    },

    /** Delete without resuming. An id that is already gone is success. */
    async remove(sandboxId: string): Promise<void> {
      const client = newClient()
      try {
        const sandbox = await client.get(sandboxId)
        await sandbox.delete({ timeoutSeconds: 60 })
      } catch (err) {
        if (!isNotFound(err)) throw err
      } finally {
        await client.close?.().catch(() => {})
      }
    },
  }
}

/** `daytonaSandboxProvider.boot`/`.connect` — see module docs. Needs `DAYTONA_API_KEY`. */
export const daytonaSandboxProvider: SandboxProvider = createDaytonaSandboxProvider()
