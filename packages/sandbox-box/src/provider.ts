/**
 * boat Box `SandboxProvider` (boat.dev, formerly ascii.dev Box) — boots a Box cloud computer, ensures an
 * always-on systemd unit for the agentproto daemon is installed and running
 * on it, and exposes the daemon's `/mcp` endpoint via a stable Box hostname
 * so `createSandboxAgentSessionHost` (`@agentproto/sandbox`) can hand it
 * straight to `connectDaemonAgentSessionHost`.
 *
 * Box's `host <id> <port>` CLI exposes a port at
 * `https://<box-subdomain>-<port>.on.ascii.dev`, and re-running it for the
 * same box+port returns the same URL — so the hostname is computed directly
 * from `Box.subdomain` (assigned once, persists across stop/resume/fork)
 * rather than re-derived per call.
 *
 * Unlike e2b — whose per-command API can background a process that outlives
 * the command (`background: true`) but whose default 60s command timeout
 * SIGKILLs it anyway unless disabled — Box's command API
 * (`POST /boxes/{id}/commands`) is synchronous-only: it waits for the
 * process to exit and returns its output, with no background flag at all.
 * A process started via a bare `&` would die with the command's process
 * group. So the daemon is installed as a `systemd` unit (`Restart=always`)
 * instead: `systemctl enable --now` hands it to PID 1, which is exactly
 * what survives `box stop` (filesystem snapshot) + `box resume` — CLEANER
 * than e2b, which has to re-issue its serve command after every resume.
 *
 * systemd services don't inherit the invoking shell's environment, so the
 * secrets resolved into `opts.env` (e.g. `OPENROUTER_API_KEY`) are written to
 * an `EnvironmentFile` the unit references — otherwise the long-lived daemon
 * would boot with none of the credentials the agent step needs.
 */

import { BoxApi, Configuration, type Box } from "@asciidev/box-sdk"
import {
  bootstrapDaemon,
  DaemonBootstrapExecError,
  DaemonBootstrapHealthTimeoutError,
  DaemonBootstrapWriteError,
  type BootedSandbox,
  type DaemonBootstrapOptions,
  type DaemonBootstrapPrimitives,
  type SandboxBootOpts,
  type SandboxProbeResult,
  type SandboxProvider,
  type SandboxStatus,
  type SandboxSpec,
} from "@agentproto/sandbox"

/** `serve.ts`'s default port (`DEFAULT_MCP_URL` in `@agentproto/session-presets`). */
const DEFAULT_PORT = 18790
/** Box's documented default login user / home directory. */
const DEFAULT_WORKSPACE = "/home/user"
/**
 * Default Box lifetime. Box's own default TTL is 3600s (1 hour) —
 * survivable for short turns but the same class of mid-turn-reaper risk
 * e2b's 5-minute default caused (`DEFAULT_SANDBOX_TIMEOUT_MS` in
 * `@agentproto/sandbox-e2b`): boot + provisioning + a multi-minute agent
 * turn can cross the deadline. `null` disables Box's auto-stop entirely
 * (`box new --no-auto-stop` / `ttlSeconds: null`) — `config.ttlSeconds`
 * still overrides in either direction.
 */
const DEFAULT_TTL_SECONDS = null
const HEALTH_PROBE_TIMEOUT_MS = 3_000
const DAEMON_READY_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 500
/** Fixed per-request HTTP timeout for health-probe fetches, deliberately
 *  decoupled from `pollIntervalMs` (the delay BETWEEN probe attempts) — a
 *  short poll cadence must not also force each individual fetch to time out
 *  almost immediately on slow/congested networks. */
const HEALTH_FETCH_TIMEOUT_MS = 5_000
const UPDATE_CLI_TIMEOUT_SECONDS = 120
/** How long to wait for a fresh/resumed box to reach a usable state and get
 *  its subdomain assigned. Box is a fuller "cloud computer" than e2b's
 *  Firecracker microVM, so boot can take noticeably longer than e2b's. */
const BOX_READY_TIMEOUT_MS = 120_000

const READY_STATES = new Set(["ready", "idle", "running"])
const TERMINAL_BAD_STATES = new Set(["archived", "archiving", "error"])
/** Box states for `probe()`. An archived box holds a disk snapshot only, hence `stopped`. */
const BOX_STATUS: ReadonlyMap<string, SandboxStatus> = new Map<string, SandboxStatus>([
  ["ready", "running"],
  ["idle", "running"],
  ["running", "running"],
  ["archiving", "stopped"],
  ["archived", "stopped"],
  ["error", "failed"],
])

/** Default retry policy for `withBoxRetry` — 5 attempts, 1s/2s/4s/8s backoff. */
const BOX_RETRY_ATTEMPTS = 5
const BOX_RETRY_BASE_DELAY_MS = 1_000

const ENV_FILE_PATH = "/etc/agentproto/agentproto.env"
const SYSTEMD_UNIT_PATH = "/etc/systemd/system/agentproto.service"
/** Private directory inside the box work directory where the Box file API
 *  stages a bootstrap file before `sudo install` moves it into /etc. */
const BOOTSTRAP_STAGING_DIR = ".agentproto-bootstrap"

interface BoxSandboxConfig {
  /** Port the agentproto daemon listens on inside the box. Default 18790. */
  port?: number
  /** `--workspace` passed to `agentproto serve`. Default `/home/user`. */
  workspace?: string
  /** Box lifetime cap in seconds, forwarded as `ttlSeconds` on create.
   *  `null` disables Box's auto-stop. Defaults to `null` (see
   *  DEFAULT_TTL_SECONDS above) — Box's own default is a 1-hour auto-stop. */
  ttlSeconds?: number | null
  /** How long to wait for the health probe before assuming the daemon isn't already up. */
  healthProbeTimeoutMs?: number
  /** How long to wait for the daemon to become healthy after starting it. */
  daemonReadyTimeoutMs?: number
  /** Delay between health-probe / box-state-poll attempts. */
  pollIntervalMs?: number
  /** How long to wait for the box itself to reach a ready state + get its subdomain assigned. */
  boxReadyTimeoutMs?: number
  /** Run `npm i -g @agentproto/cli@<cliVersion>` before installing the
   *  systemd unit. Default true. Only runs when this provider is the one
   *  starting the daemon (skipped when the health probe finds it already up). */
  updateCliOnBoot?: boolean
  /** CLI version to install on boot, pinned instead of a floating `@latest`.
   *  Produces `@agentproto/cli@<version>`; when unset, falls back to `@latest`. */
  cliVersion?: string
  /** Extra npm package specs installed globally ALONGSIDE the CLI update
   *  (single `npm i -g` invocation) — e.g. the adapter the caller intends to
   *  spawn. Ignored when `updateCliOnBoot` is false or the daemon was
   *  already up. */
  installPackages?: string[]
  /** Timeout (seconds) for the `npm i -g` update command. Default 120. */
  updateCliTimeoutSeconds?: number
  /** Extra shell commands host-executed inside the box AFTER the boot `npm i -g`
   *  and systemd unit install, and BEFORE the daemon is started. Runs on
   *  EVERY boot/connect, even when the health probe finds the daemon
   *  already up — entries must be idempotent. */
  setupCommands?: string[]
}

function readBoxConfig(spec: SandboxSpec): BoxSandboxConfig {
  const config = (spec.config ?? {}) as Record<string, unknown>
  return {
    port: typeof config.port === "number" ? config.port : undefined,
    workspace: typeof config.workspace === "string" ? config.workspace : undefined,
    ttlSeconds:
      typeof config.ttlSeconds === "number" || config.ttlSeconds === null
        ? config.ttlSeconds
        : undefined,
    healthProbeTimeoutMs:
      typeof config.healthProbeTimeoutMs === "number" ? config.healthProbeTimeoutMs : undefined,
    daemonReadyTimeoutMs:
      typeof config.daemonReadyTimeoutMs === "number" ? config.daemonReadyTimeoutMs : undefined,
    pollIntervalMs: typeof config.pollIntervalMs === "number" ? config.pollIntervalMs : undefined,
    boxReadyTimeoutMs:
      typeof config.boxReadyTimeoutMs === "number" ? config.boxReadyTimeoutMs : undefined,
    updateCliOnBoot: typeof config.updateCliOnBoot === "boolean" ? config.updateCliOnBoot : undefined,
    cliVersion: typeof config.cliVersion === "string" ? config.cliVersion : undefined,
    installPackages: Array.isArray(config.installPackages)
      ? config.installPackages.filter((p): p is string => typeof p === "string" && p.length > 0)
      : undefined,
    updateCliTimeoutSeconds:
      typeof config.updateCliTimeoutSeconds === "number" ? config.updateCliTimeoutSeconds : undefined,
    setupCommands: Array.isArray(config.setupCommands)
      ? config.setupCommands.filter((c): c is string => typeof c === "string" && c.length > 0)
      : undefined,
  }
}

/** `process.env.BOX_API_KEY` read directly, exactly like e2b reads `E2B_API_KEY`.
 *  Box is now called boat (boat.dev; ascii.dev redirects there): boat's own
 *  variable `BOAT_API_KEY` is accepted as an alias, `BOX_API_KEY` wins when
 *  both are non-empty. The control-plane URL and `@asciidev/box-sdk` keep working
 *  on the legacy routes, so the identifier, package and base URL are unchanged. */
function makeBoxApi(): BoxApi {
  return new BoxApi(
    new Configuration({
      basePath: process.env.BOX_API_BASE_URL ?? "https://ascii.dev/api/box/v1",
      accessToken: process.env.BOX_API_KEY || process.env.BOAT_API_KEY,
    }),
  )
}

/** Matches ascii.dev control-plane failures known to be transient: network-level
 *  errors (DNS/connect/timeout), the box-sdk's `FetchError` wrapper (thrown
 *  when the underlying `fetch` itself rejects), and HTTP 429/5xx
 *  `ResponseError`s. Everything else — 404 not-found, other 4xx, archived/
 *  terminal-state errors — is terminal and must fail fast. */
function isTransientBoxError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name
    if (name === "FetchError") return true
    if (name === "ResponseError") {
      const status = (err as { response?: { status?: unknown } }).response?.status
      return typeof status === "number" && (status === 429 || status >= 500)
    }
  }
  const message = err instanceof Error ? err.message : String(err)
  return /could not reach the box api|operation timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network|fetch failed/i.test(
    message,
  )
}

interface BoxRetryOpts {
  /** Max attempts (first try + retries). Default `BOX_RETRY_ATTEMPTS` (5). */
  attempts?: number
  /** Base delay in ms before the first retry, doubling each subsequent
   *  attempt (1s/2s/4s/8s at the default). Default `BOX_RETRY_BASE_DELAY_MS`. */
  baseDelayMs?: number
}

/**
 * Retries an ascii.dev control-plane call on transient failures, with
 * jittered exponential backoff. ascii.dev's control plane is observably
 * flaky (`could not reach the Box API at https://ascii.dev: ... operation
 * timed out`) — a first-attempt timeout on `stop`/`remove` otherwise leaves
 * a box running (billable) with nothing to retry it. `stop`/`remove`/`resume`
 * are idempotent on ascii.dev (stopping an already-stopping box, etc.), so
 * retrying them is safe; terminal errors (404, other 4xx) are NOT retried —
 * see `isTransientBoxError`.
 */
export async function withBoxRetry<T>(fn: () => Promise<T>, opts: BoxRetryOpts = {}): Promise<T> {
  const attempts = opts.attempts ?? BOX_RETRY_ATTEMPTS
  const baseDelayMs = opts.baseDelayMs ?? BOX_RETRY_BASE_DELAY_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= attempts || !isTransientBoxError(err)) throw err
      const maxDelay = baseDelayMs * 2 ** (attempt - 1)
      const jitteredDelay = maxDelay === 0 ? 0 : maxDelay / 2 + Math.random() * (maxDelay / 2)
      await new Promise(resolve => setTimeout(resolve, jitteredDelay))
    }
  }
}

/** Poll `api.get` until the box reaches a ready state AND has its subdomain
 *  assigned (needed to compute its public host), or throw on a terminal bad
 *  state / timeout. */
async function waitUntilBoxReady(api: BoxApi, boxId: string, config: BoxSandboxConfig): Promise<Box> {
  const timeoutMs = config.boxReadyTimeoutMs ?? BOX_READY_TIMEOUT_MS
  const pollIntervalMs = config.pollIntervalMs ?? POLL_INTERVAL_MS
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { box } = await withBoxRetry(() => api.get({ boxId }))
    if (READY_STATES.has(box.state) && box.subdomain) return box
    if (TERMINAL_BAD_STATES.has(box.state)) {
      throw new Error(
        `@agentproto/sandbox-box: box ${boxId} entered terminal state "${box.state}" while waiting to become ready.`,
      )
    }
    if (Date.now() >= deadline) {
      throw new Error(`@agentproto/sandbox-box: box ${boxId} did not become ready within ${timeoutMs}ms.`)
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function boxExec(
  api: BoxApi,
  boxId: string,
  command: string,
  timeoutSeconds: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await api.command({ boxId, commandRequest: { command, timeoutSeconds } })
  const exitCode = typeof res?.exitCode === "number" ? res.exitCode : 1
  return {
    // A null/missing exitCode means the command timed out or was killed; treat
    // it as a failure instead of normalizing it to success.
    exitCode: res?.success === false && exitCode === 0 ? 1 : exitCode,
    stdout: res?.stdout ?? "",
    stderr: res?.stderr ?? "",
  }
}

async function boxExecOk(api: BoxApi, boxId: string, command: string, what: string): Promise<void> {
  const { exitCode, stderr } = await boxExec(api, boxId, command, 30)
  if (exitCode !== 0) {
    throw new Error(
      `@agentproto/sandbox-box: ${what} failed (exit ${exitCode})${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
    )
  }
}

/** Bootstrap primitives over Box's command/file APIs. Files are staged via
 *  `api.writeFile` (JSON body, so env secrets never reach an exec command)
 *  inside a 0700 directory, then `sudo install`ed at their root-owned target
 *  and requested mode. */
function boxBootstrapPrimitives(
  api: BoxApi,
  boxId: string,
  host: string,
): DaemonBootstrapPrimitives {
  let stagingReady = false
  return {
    exec: (command, opts) =>
      boxExec(api, boxId, command, Math.max(1, Math.ceil((opts?.timeoutMs ?? 30_000) / 1000))),
    async writeFile(path, content, opts) {
      if (!stagingReady) {
        await boxExecOk(
          api,
          boxId,
          `umask 077 && mkdir -p ${shellQuote(BOOTSTRAP_STAGING_DIR)} && chmod 700 ${shellQuote(BOOTSTRAP_STAGING_DIR)}`,
          "daemon bootstrap staging directory",
        )
        stagingReady = true
      }
      const staged = `${BOOTSTRAP_STAGING_DIR}/${path.slice(path.lastIndexOf("/") + 1)}`
      await api.writeFile({ boxId, fileWriteRequest: { path: staged, content, encoding: "utf8" } })
      const mode = (opts?.mode ?? 0o600).toString(8)
      const parent = path.slice(0, path.lastIndexOf("/")) || "/"
      await boxExecOk(
        api,
        boxId,
        `sudo mkdir -p ${shellQuote(parent)} && sudo install -m ${mode} ${shellQuote(staged)} ${shellQuote(path)}; ` +
          `rc=$?; rm -f ${shellQuote(staged)}; exit $rc`,
        `daemon bootstrap file ${path}`,
      )
    },
    async readEnvValue(path, key) {
      const { exitCode, stdout } = await boxExec(
        api,
        boxId,
        `sudo awk -F= -v k=${shellQuote(key)} '$1==k{print substr($0,index($0,"=")+1); exit}' ${shellQuote(path)}`,
        10,
      )
      if (exitCode !== 0) return undefined
      const v = stdout.trim()
      return v.length > 0 ? v : undefined
    },
    resolveUrl: () => `https://${host}`,
  }
}

/**
 * Bootstrap the daemon through the shared helper (CLI install, env/unit files,
 * setup commands, systemd start, health probe), preserving Box's ordering:
 * `box host` runs after the CLI install and before the env/unit write (or
 * before setup commands on an already-healthy box), and only re-runs
 * `--private` when gating an already-up daemon. Throws (after deleting the
 * box) if the daemon never comes up.
 */
async function ensureDaemonHealthy(
  api: BoxApi,
  boxId: string,
  host: string,
  port: number,
  workspace: string,
  config: BoxSandboxConfig,
  env: Record<string, string>,
  expose: "public" | "private" = "public",
): Promise<{ daemonToken: string; portToken?: string } | undefined> {
  const healthUrl = `https://${host}/health`
  const daemonReadyTimeoutMs = config.daemonReadyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS
  let token: string | undefined

  let portToken: string | undefined
  const options: DaemonBootstrapOptions = {
    port,
    installCli: config.updateCliOnBoot ?? true,
    cliVersion: config.cliVersion,
    cliExtras: config.installPackages,
    envFilePath: ENV_FILE_PATH,
    unitPath: SYSTEMD_UNIT_PATH,
    unitName: "agentproto",
    sudo: true,
    workspace,
    bind: "0.0.0.0",
    allowOrigin: `https://${host}`,
    systemdUser: "user",
    env,
    setupCommands: config.setupCommands,
    beforeConfigure: async ({ alreadyUp }) => {
      if (alreadyUp && expose === "public") return
      // Exposes the port at https://<subdomain>-<port>.on.ascii.dev; re-running
      // for the same box+port is safe. `box host` requires its own <ID>
      // argument even when run inside the box. `--private` returns the
      // `_token` in stdout (see `parseBoxHostToken`).
      const hostCommand = await boxExec(
        api,
        boxId,
        `box host ${boxId} ${port} ${expose === "private" ? "--private" : "--public"}`,
        30,
      )
      if (expose === "private") portToken = parseBoxHostToken(hostCommand.stdout)
    },
    alreadyUpProbeTimeoutMs: config.healthProbeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS,
    healthTimeoutMs: daemonReadyTimeoutMs,
    healthPollIntervalMs: config.pollIntervalMs ?? POLL_INTERVAL_MS,
    healthFetchTimeoutMs: HEALTH_FETCH_TIMEOUT_MS,
    installTimeoutMs: (config.updateCliTimeoutSeconds ?? UPDATE_CLI_TIMEOUT_SECONDS) * 1000,
    setupTimeoutMs: 60_000,
  }

  try {
    const bootstrapped = await bootstrapDaemon(boxBootstrapPrimitives(api, boxId, host), options)
    return { daemonToken: bootstrapped.token, ...(portToken ? { portToken } : {}) }
  } catch (err) {
    if (err instanceof DaemonBootstrapHealthTimeoutError) {
      await withBoxRetry(() => api.remove({ boxId }))
      throw new Error(
        `@agentproto/sandbox-box: agentproto daemon did not become healthy at ${healthUrl} ` +
          `within ${daemonReadyTimeoutMs}ms (box ${boxId}).`,
      )
    }
    if (err instanceof DaemonBootstrapExecError || err instanceof DaemonBootstrapWriteError) {
      if (err.cause instanceof Error) throw err.cause
    }
    throw err
  }
}

/** Cookie name ascii.dev's private-hosting edge gates the port on — the
 *  `_token` value is delivered to a client as `Cookie: <PORT_AUTH_COOKIE>=<token>`. */
const PORT_AUTH_COOKIE = "_port_auth"

/**
 * Extract the access token from `box host ... --private`'s output.
 *
 * VERIFIED LIVE (this replaced a guess that took the last output line as a
 * bearer token — it wasn't). `box host <id> <port> --private` prints a JSON
 * object whose `url` carries the token as a `_token` query param, e.g.
 * `{"access":"private", ..., "url":"https://<host>?_token=<64-hex>"}`. Hitting
 * that URL 302-redirects and `Set-Cookie`s `_port_auth=<token>` (30-day TTL);
 * the port edge then gates on THAT COOKIE — a bearer header or a `?_token=`
 * query on a sub-path is ignored (403). So the token a client needs is the
 * `_token` hex, presented as a cookie (see `PORT_AUTH_COOKIE` / `authHeaders`),
 * NOT the whole JSON blob and NOT a bearer.
 *
 * Tolerates leading log/status lines by scanning for the last line that parses
 * as JSON with a `url`; falls back to a raw `_token=` match if the shape drifts.
 */
function parseBoxHostToken(stdout: string): string {
  const lines = stdout
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0)

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]!) as { url?: unknown }
      if (typeof parsed.url === "string") {
        const token = new URL(parsed.url).searchParams.get("_token")
        if (token) return token
      }
    } catch {
      // not JSON — fall through to the raw regex fallback below
    }
  }

  const rawMatch = stdout.match(/[?&]_token=([A-Za-z0-9._-]+)/)
  if (rawMatch?.[1]) return rawMatch[1]

  throw new Error(
    "@agentproto/sandbox-box: `box host --private` produced no `_token` in its output.",
  )
}

/** Wrap a ready box into the `BootedSandbox` shape common to `boot` and
 *  `connect`. `pause()` maps to Box's `stop` (snapshot/archive, resumable);
 *  `stop()` fully reaps the box. When gated (`token` present, attach path),
 *  the caller authenticates with a `Cookie: _port_auth=<token>` — see
 *  `parseBoxHostToken`. */
function toBootedSandbox(
  api: BoxApi,
  boxId: string,
  host: string,
  auth?: { daemonToken: string; portToken?: string },
): BootedSandbox {
  const authHeaders = {
    ...(auth?.portToken ? { Cookie: `${PORT_AUTH_COOKIE}=${auth.portToken}` } : {}),
    ...(auth?.daemonToken ? { Authorization: `Bearer ${auth.daemonToken}` } : {}),
  }
  return {
    mcpUrl: `https://${host}/mcp`,
    sandboxId: boxId,
    ...(auth?.daemonToken ? { token: auth.daemonToken } : {}),
    ...(Object.keys(authHeaders).length > 0 ? { authHeaders } : {}),
    async stop(): Promise<void> {
      // VERIFIED LIVE: `api.remove` alone on a box that isn't actively
      // running acks `{"status":"deleted"}` but leaves it in state `idle`,
      // STILL counting against the account's `maxActiveBoxes` — a silent leak
      // (a fresh boot then fails the cap). Reaping needs `stop` (snapshot)
      // THEN `remove`; that pair archives it and frees the slot. `stop` is
      // best-effort — an already-stopped box 4xxs and we still want the
      // `remove` — so its failure must not abort the teardown.
      await withBoxRetry(() => api.stop({ boxId })).catch(() => {})
      await withBoxRetry(() => api.remove({ boxId }))
    },
    async pause(): Promise<void> {
      await withBoxRetry(() => api.stop({ boxId }))
    },
  }
}

/** `boxSandboxProvider.boot`/`.connect` — see module docs. */
export const boxSandboxProvider: SandboxProvider = {
  async boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const config = readBoxConfig(spec)
    const port = config.port ?? DEFAULT_PORT
    const workspace = config.workspace ?? DEFAULT_WORKSPACE
    const api = makeBoxApi()

    const created = await api.create({
      createBoxRequest: {
        ttlSeconds: config.ttlSeconds === undefined ? DEFAULT_TTL_SECONDS : config.ttlSeconds,
        env: opts.env,
      },
    })
    const boxId = created.box.id

    const box = await waitUntilBoxReady(api, boxId, config)
    if (!box.subdomain) {
      throw new Error(`@agentproto/sandbox-box: box ${boxId} has no assigned subdomain.`)
    }
    const host = `${box.subdomain}-${port}.on.ascii.dev`
    const auth = await ensureDaemonHealthy(api, boxId, host, port, workspace, config, opts.env)
    if (!auth) {
      throw new Error(`@agentproto/sandbox-box: agentproto daemon did not become healthy at https://${host}/health (box ${boxId}).`)
    }
    return toBootedSandbox(api, boxId, host, auth)
  },

  async connect(boxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const config = readBoxConfig(spec)
    const port = config.port ?? DEFAULT_PORT
    const workspace = config.workspace ?? DEFAULT_WORKSPACE
    const api = makeBoxApi()

    // Box's no-auto-stop (the default, DEFAULT_TTL_SECONDS above) is sticky
    // across resumes, unlike e2b's timeout which resets and must be re-armed
    // here — `ResumeRequest` has no ttl field to re-arm even if it didn't.
    await withBoxRetry(() => api.resume({ boxId, resumeRequest: {} }))

    if (opts.keepAlive) {
      // `attachSandbox`'s always-on rendezvous model: defensively (re-)pin
      // this EXISTING box to no-auto-stop, in case it was created before
      // DEFAULT_TTL_SECONDS or with an explicit numeric ttlSeconds that
      // would otherwise still let the provider reap it.
      await withBoxRetry(() => api.update({ boxId, updateBoxRequest: { ttlSeconds: null } }))
    }

    const box = await waitUntilBoxReady(api, boxId, config)
    if (!box.subdomain) {
      throw new Error(`@agentproto/sandbox-box: box ${boxId} has no assigned subdomain.`)
    }
    const host = `${box.subdomain}-${port}.on.ascii.dev`
    const auth = await ensureDaemonHealthy(api, boxId, host, port, workspace, config, opts.env, opts.expose)
    if (!auth) {
      throw new Error(`@agentproto/sandbox-box: agentproto daemon did not become healthy at https://${host}/health (box ${boxId}).`)
    }
    return toBootedSandbox(api, boxId, host, auth)
  },

  /** Control-plane liveness: one `get`, no resume. 404 means gone; any other
   *  error propagates ("check failed", never "box died"). */
  async probe(boxId: string): Promise<SandboxProbeResult> {
    const api = makeBoxApi()
    try {
      const { box } = await withBoxRetry(() => api.get({ boxId }))
      const status = BOX_STATUS.get(box.state)
      return { alive: true, ...(status ? { status } : {}), state: box.state }
    } catch (err) {
      if ((err as { response?: { status?: unknown } }).response?.status === 404) {
        return { alive: false, status: "gone" }
      }
      throw err
    }
  },

  /** The `stop()` pair (best-effort stop, then remove) WITHOUT connecting —
   *  a stopped/archived/idle box is reaped straight from the control plane,
   *  no resume. A box that's already gone is success. */
  async remove(boxId: string): Promise<void> {
    const api = makeBoxApi()
    await withBoxRetry(() => api.stop({ boxId })).catch(() => {})
    try {
      await withBoxRetry(() => api.remove({ boxId }))
    } catch (err) {
      if (!/not.*found|404|doesn't exist|does not exist/i.test(err instanceof Error ? err.message : String(err))) {
        throw err
      }
    }
  },
}
