/**
 * Gaara `SandboxProvider` (https://gaara.sh, docs https://docs.gaara.sh) for
 * @agentproto/sandbox: boots a Gaara VM, starts the agentproto daemon inside
 * it, opens the daemon port as a public `*.gaara.run` address and hands its
 * `/mcp` endpoint to `createSandboxAgentSessionHost`.
 *
 * Shape notes, measured on a real account:
 *
 * - The VM has no systemd: the daemon runs under the shared `detached-loop`
 *   supervisor, which survives the exec that started it, and pause/wake.
 * - The VM is created `always-on`. In `standby` a daemon that only waits for
 *   requests counts as idle and is paused, and a visit to a public address
 *   never wakes it.
 * - The port address is public with no Gaara-side authentication, so the
 *   daemon's bearer token is the only gate on `/mcp`.
 * - A NEW box's address can answer 404 for about 3 minutes, whatever listens
 *   behind it, so the first boot waits for it. Pause and wake keep it.
 * - The edge waits 60s for the FIRST byte of an answer; the daemon's MCP
 *   answers stream, so longer tool calls go through.
 * - `auto_stop` is the only bound on a forgotten box, and it runs while the box
 *   works or is paused: `extendTimeout` re-arms it, `pause()` lengthens it.
 * - A new box is signed in to the whole workspace (`gaara_sign_in`) and gets
 *   every saved secret unless told otherwise. This provider turns the first
 *   off and asks for no secrets: the box runs agent code.
 */

import { randomBytes, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type {
  BootedSandbox,
  SandboxBootOpts,
  SandboxExecOpts,
  SandboxExecResult,
  SandboxProbeResult,
  SandboxProvider,
  SandboxSpec,
  SandboxStatus,
} from "@agentproto/sandbox"
import {
  bootstrapDaemon,
  DaemonBootstrapHealthTimeoutError,
  SandboxBootCancelledError,
  SandboxBoxGoneError,
  SandboxQuotaError,
  type DaemonBootstrapPrimitives,
} from "@agentproto/sandbox"
import {
  DEFAULT_API_URL,
  GaaraApiError,
  GaaraClient,
  isGaaraCapacityError,
  isGaaraNotFound,
  type GaaraAtStop,
  type GaaraCreateInput,
  type GaaraSandbox,
  type GaaraSize,
} from "./api.js"
import { readBoxFile, runCommand, shellQuote, writeBoxFile } from "./commands.js"

const PROVIDER_SLUG = "gaara"
const DEFAULT_PORT = 18790
const DEFAULT_WORKSPACE = "/workspace"
const DEFAULT_TIMEOUT_SECONDS = 3600
const MIN_TIMEOUT_SECONDS = 60
const MAX_TIMEOUT_SECONDS = 604_800
const DEFAULT_PAUSE_RETENTION_SECONDS = 604_800
const READY_TIMEOUT_MS = 120_000
/** The public address of a NEW box usually answers at once, but has answered 404
 *  for 5 minutes and more although the daemon listens: the health wait is long. */
const DAEMON_READY_TIMEOUT_MS = 900_000
/** How often the wait says the address does not answer yet. */
const WAIT_NOTICE_MS = 30_000
const INSTALL_TIMEOUT_MS = 600_000
const POLL_INTERVAL_MS = 500
const RECONNECT_PROBE_TIMEOUT_MS = 5_000

/** Under the box user's home: the daemon's supervisor script, pid, log and
 *  0600 env file. */
const SUPERVISOR_DIR_NAME = ".agentproto-supervisor"
export const AUTH_TOKEN_ENV_VAR = "AGENTPROTO_AUTH_TOKEN"
/** Label on every box this provider creates. */
export const AGENTPROTO_LABEL = "agentproto"
const BOOT_LABEL = "agentproto-boot"

export interface GaaraSandboxSpecConfig {
  /** Gaara API key. Falls back to `GAARA_API_KEY` in the host process env. */
  apiKey?: string
  /** Default `https://app.gaara.sh`. */
  apiUrl?: string
  /** `small` (2 vCPU / 4 GB, default), `default` (4 / 8) or `large` (8 / 16). */
  size?: GaaraSize
  /** Boot from a Gaara snapshot (name or id) instead of a fresh image. */
  snapshot?: string
  /** Seconds until auto-stop, re-armed by `extendTimeout`. Default 3600, clamp 60..604800. */
  timeoutSeconds?: number
  /** At auto-stop: `kill` (default) deletes the box, `pause` stops it and keeps
   *  its files so that `connect` can start it again. */
  onTimeout?: "kill" | "pause"
  /** Auto-stop applied by `pause()`, so a paused box outlives its running
   *  lifetime. Default 604800 (7 days). */
  pauseRetentionSeconds?: number
  /** Port the agentproto daemon listens on inside the box. Default 18790. */
  port?: number
  /** `--workspace` passed to `agentproto serve`. Default `/workspace`. */
  workspace?: string
  /** CLI version pinned on boot. Default `latest`. */
  cliVersion?: string
  /** Install `@agentproto/cli` on boot. Default true; turn off for a snapshot that has it. */
  updateCliOnBoot?: boolean
  /** Extra npm specs installed globally with the CLI. */
  installPackages?: string[]
  /** How long to wait for the daemon to answer on its public address.
   *  Default 360000: a new box's address can take about 3 minutes. */
  daemonReadyTimeoutMs?: number
  /** Idempotent shell commands run before the daemon starts, on every boot/connect. */
  setupCommands?: string[]
  /** False creates the box without internet access. */
  internet?: boolean
  /** Restrict what the box can reach. */
  network?: { domains?: string[]; cidrs?: string[] }
  /** Ids of saved Gaara secrets to give the box. Default none. */
  secrets?: string[]
  /** Extra labels for the box. */
  labels?: Record<string, string>
}

interface ResolvedConfig extends Required<Omit<GaaraSandboxSpecConfig, "snapshot" | "internet" | "network">> {
  snapshot?: string
  internet?: boolean
  network?: { domains?: string[]; cidrs?: string[] }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : []
}

function readConfig(raw: Record<string, unknown>, spec?: SandboxSpec): ResolvedConfig {
  const str = (value: unknown): string | undefined =>
    typeof value === "string" && value.length > 0 ? value : undefined
  const num = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback

  const labels = Object.fromEntries(
    Object.entries((raw.labels ?? {}) as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  )
  // AIP-36 `network.egress` and the provider's own `config.network` add up.
  const egress = strings((spec as { network?: { egress?: unknown } } | undefined)?.network?.egress)
  const configured = (raw.network ?? {}) as { domains?: unknown; cidrs?: unknown }
  const isAddress = (entry: string): boolean => /^[0-9.]+(\/\d+)?$/.test(entry) || entry.includes(":")
  const domains = [...strings(configured.domains), ...egress.filter(e => !isAddress(e))]
  const cidrs = [...strings(configured.cidrs), ...egress.filter(isAddress)]
  const snapshot = str(raw.snapshot)

  return {
    apiKey: str(raw.apiKey) ?? process.env.GAARA_API_KEY ?? "",
    apiUrl: str(raw.apiUrl) ?? DEFAULT_API_URL,
    size: raw.size === "default" || raw.size === "large" ? raw.size : "small",
    ...(snapshot !== undefined ? { snapshot } : {}),
    timeoutSeconds: num(raw.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS),
    onTimeout: raw.onTimeout === "pause" ? "pause" : "kill",
    pauseRetentionSeconds: num(
      raw.pauseRetentionSeconds,
      DEFAULT_PAUSE_RETENTION_SECONDS,
      MIN_TIMEOUT_SECONDS,
      MAX_TIMEOUT_SECONDS,
    ),
    port: num(raw.port, DEFAULT_PORT, 1, 65_535),
    workspace: str(raw.workspace) ?? DEFAULT_WORKSPACE,
    cliVersion: str(raw.cliVersion) ?? "latest",
    updateCliOnBoot: raw.updateCliOnBoot !== false,
    installPackages: strings(raw.installPackages),
    setupCommands: strings(raw.setupCommands),
    daemonReadyTimeoutMs: num(raw.daemonReadyTimeoutMs, DAEMON_READY_TIMEOUT_MS, 1_000, 900_000),
    ...(typeof raw.internet === "boolean" ? { internet: raw.internet } : {}),
    ...(domains.length + cidrs.length > 0
      ? { network: { ...(domains.length ? { domains } : {}), ...(cidrs.length ? { cidrs } : {}) } }
      : {}),
    secrets: strings(raw.secrets),
    labels,
  }
}

/** npm blocks install scripts by default; the daemon's terminal support (and
 *  some harness packages) need theirs. */
function allowScriptsCommand(config: ResolvedConfig): string {
  const names = ["node-pty", ...config.installPackages.map(spec => spec.replace(/(.)@[^/]*$/, "$1"))]
  return `npm config set ${shellQuote(`allow-scripts=${[...new Set(names)].join(",")}`)} --location=user`
}

function throwIfCancelled(opts: SandboxBootOpts, boxId?: string): void {
  if (opts.signal?.aborted) throw new SandboxBootCancelledError("sandbox boot cancelled", boxId)
}

/** `work`, abandoned as soon as the boot is cancelled: the health wait alone
 *  can last 15 minutes, on a box that is billed meanwhile. */
async function unlessCancelled<T>(work: Promise<T>, opts: SandboxBootOpts, boxId: string): Promise<T> {
  const { signal } = opts
  if (!signal) return work
  let onAbort = (): void => {}
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new SandboxBootCancelledError("sandbox boot cancelled", boxId))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

function asProviderError(err: unknown): unknown {
  return isGaaraCapacityError(err)
    ? new SandboxQuotaError(
        PROVIDER_SLUG,
        `gaara: no room for another box (${(err as GaaraApiError).code}): ` +
          "free one or fall back to a different sandbox provider.",
        err,
      )
    : err
}

async function waitUntilRunning(
  client: GaaraClient,
  boxId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const box = await client.getSandbox(boxId)
    if (box.state === "running") return
    if (box.state === "failed" || box.state === "deleted") {
      throw new Error(`@agentproto/sandbox-gaara: box ${boxId} is "${box.state}" instead of running.`)
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `@agentproto/sandbox-gaara: box ${boxId} was still "${box.state}" after ${timeoutMs}ms.`,
      )
    }
    await client.sleep(POLL_INTERVAL_MS)
    // The caller has already moved on: no more calls about this box.
    if (signal?.aborted) return
  }
}

/** The public address of `port`, opening it when needed. Reusing an open one
 *  keeps the address stable across reconnects. */
async function publicUrl(client: GaaraClient, boxId: string, port: number): Promise<string> {
  const open = (await client.listPorts(boxId)).find(entry => entry.port === port && entry.access === "public")
  return (open ?? (await client.openPort(boxId, port))).url.replace(/\/+$/, "")
}

/** Start (or find) the daemon in a running box and return how to reach it. */
async function provision(
  client: GaaraClient,
  boxId: string,
  config: ResolvedConfig,
  opts: SandboxBootOpts,
  /** False for a fresh box, which cannot have a daemon yet. */
  reconnect: boolean,
): Promise<{ mcpUrl: string; token: string }> {
  const checked = async (command: string, timeoutMs: number) => {
    const result = await runCommand(client, boxId, command, { timeoutMs })
    if (result.exitCode !== 0) {
      throw new Error(`gaara: preparing box ${boxId} failed (exit ${result.exitCode}: ${result.stderr.trim()})`)
    }
    return result
  }
  const home = (await checked(`printf %s "$HOME"`, 30_000)).stdout.trim()
  if (!home.startsWith("/")) throw new Error(`gaara: box ${boxId} reports no home directory`)
  const supervisorDir = `${home}/${SUPERVISOR_DIR_NAME}`
  const envFilePath = `${supervisorDir}/agentproto.env`
  await checked(
    `mkdir -p ${shellQuote(supervisorDir)} ${shellQuote(config.workspace)} && ` +
      `chmod 700 ${shellQuote(supervisorDir)}` +
      (config.updateCliOnBoot ? ` && ${allowScriptsCommand(config)}` : ""),
    30_000,
  )

  const primitives: DaemonBootstrapPrimitives = {
    async exec(command, execOpts) {
      opts.log?.(command.startsWith("npm i -g") ? "installing the agentproto CLI" : "preparing the daemon")
      return runCommand(client, boxId, command, { timeoutMs: execOpts?.timeoutMs })
    },
    async writeFile(path, content, writeOpts) {
      const mode = (writeOpts?.mode ?? 0o600).toString(8)
      const quoted = shellQuote(path)
      // Create with the right mode first so a secret is never readable by others.
      await checked(`umask 077; test -e ${quoted} || : > ${quoted}; chmod ${mode} ${quoted}`, 30_000)
      await client.writeTextFile(boxId, path, content)
      await checked(`chmod ${mode} ${quoted}`, 30_000)
    },
    async readEnvValue(path, key) {
      // Only the asked line: the file also holds the box's credentials.
      const result = await checked(`grep ${shellQuote(`^${key}=`)} ${shellQuote(path)} || true`, 30_000)
      const line = result.stdout.split("\n").find(entry => entry.startsWith(`${key}=`))
      return line?.slice(key.length + 1)
    },
    resolveUrl: port => publicUrl(client, boxId, port),
    // Ends the abandoned health poll of a cancelled boot.
    sleep: ms => delay(ms, undefined, { signal: opts.signal }),
    async fetch(url, init) {
      const answer = await fetch(url, init).catch((error: unknown) => {
        stillWaiting("no answer")
        throw error
      })
      if (!answer.ok) stillWaiting(`HTTP ${answer.status}`)
      return { ok: answer.ok, status: answer.status }
    },
  }

  let waitingSince: number | undefined
  let noticedAt = 0
  let lastAnswer = "none"
  const stillWaiting = (answer: string) => {
    const now = Date.now()
    lastAnswer = answer
    waitingSince ??= now
    if (noticedAt !== 0 && now - noticedAt < WAIT_NOTICE_MS) return
    noticedAt = now
    const seconds = Math.round((now - waitingSince) / 1000)
    opts.log?.(`the box is starting, its address is not reachable yet (${answer}, ${seconds}s)`)
  }

  // Keep the installed token: a daemon that is slow to answer must not get its
  // env file rewritten with a new one.
  const known = reconnect ? await primitives.readEnvValue?.(envFilePath, AUTH_TOKEN_ENV_VAR) : undefined
  const authToken = known?.replace(/^'(.*)'$/, "$1")
  opts.log?.("waiting for the daemon's public address")
  const daemon = await bootstrapDaemon(primitives, {
    port: config.port,
    supervisor: "detached-loop",
    installCli: config.updateCliOnBoot,
    cliVersion: config.cliVersion,
    cliExtras: config.installPackages,
    envFilePath,
    detachedLoopDir: supervisorDir,
    authTokenEnvVar: AUTH_TOKEN_ENV_VAR,
    workspace: config.workspace,
    env: opts.env,
    setupCommands: config.setupCommands,
    ...(authToken ? { authToken } : {}),
    alreadyUpProbeTimeoutMs: reconnect ? RECONNECT_PROBE_TIMEOUT_MS : 0,
    healthTimeoutMs: config.daemonReadyTimeoutMs,
    installTimeoutMs: INSTALL_TIMEOUT_MS,
    execTimeoutMs: 30_000,
    setupTimeoutMs: INSTALL_TIMEOUT_MS,
  }).catch((error: unknown) => {
    if (!(error instanceof DaemonBootstrapHealthTimeoutError)) throw error
    throw new Error(
      `gaara: box ${boxId} started, but its address did not become reachable within ` +
        `${config.daemonReadyTimeoutMs / 1000}s (last answer: ${lastAnswer})`,
      { cause: error },
    )
  })
  opts.log?.("daemon healthy")
  return { mcpUrl: daemon.mcpUrl, token: daemon.token }
}

function extraPorts(spec: SandboxSpec): number[] {
  const ports = (spec as { extraPorts?: unknown }).extraPorts
  return Array.isArray(ports) ? ports.filter((port): port is number => Number.isInteger(port)) : []
}

async function toBootedSandbox(
  client: GaaraClient,
  boxId: string,
  daemon: { mcpUrl: string; token: string },
  config: ResolvedConfig,
  atStop: GaaraAtStop,
  spec: SandboxSpec,
): Promise<BootedSandbox> {
  const ports: Record<number, string> = {}
  for (const port of extraPorts(spec)) ports[port] = await publicUrl(client, boxId, port)
  return {
    mcpUrl: daemon.mcpUrl,
    sandboxId: boxId,
    ...(Object.keys(ports).length > 0 ? { ports } : {}),
    // The public address is ungated: always hand the daemon's bearer to callers.
    token: daemon.token,
    authHeaders: { Authorization: `Bearer ${daemon.token}` },
    async stop(): Promise<void> {
      try {
        await client.deleteSandbox(boxId)
      } catch (err) {
        if (!isGaaraNotFound(err)) throw err
      }
    },
    async pause(): Promise<void> {
      await pauseBox(client, boxId, atStop, config.pauseRetentionSeconds)
    },
    async exec(opts: SandboxExecOpts): Promise<SandboxExecResult> {
      const startedAt = Date.now()
      const result = await runCommand(client, boxId, opts.command, opts)
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: Date.now() - startedAt,
        ...(result.truncated ? { truncated: true } : {}),
      }
    },
    readFile: path => readBoxFile(client, boxId, path),
    writeFile: (path, data) => writeBoxFile(client, boxId, path, data),
    async expose(port: number): Promise<{ url: string }> {
      return { url: await publicUrl(client, boxId, port) }
    },
    async extendTimeout(ms: number): Promise<void> {
      const seconds = Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.floor(ms / 1000)))
      await client.setAutoStop(boxId, seconds, atStop)
    },
    lifetimeMs: config.timeoutSeconds * 1000,
  }
}

/** Auto-stop keeps running while a box is paused, so lengthen it first. */
async function pauseBox(
  client: GaaraClient,
  boxId: string,
  atStop: GaaraAtStop,
  retentionSeconds: number,
): Promise<void> {
  await client.setAutoStop(boxId, retentionSeconds, atStop)
  await client.freeze(boxId)
}

/** The box, or `SandboxBoxGoneError` when the provider no longer has it. */
async function existingBox(client: GaaraClient, boxId: string): Promise<GaaraSandbox> {
  let box: GaaraSandbox
  try {
    box = await client.getSandbox(boxId)
  } catch (err) {
    if (isGaaraNotFound(err)) throw new SandboxBoxGoneError(boxId, err)
    throw err
  }
  if (box.state === "deleted") throw new SandboxBoxGoneError(boxId)
  return box
}

/** Bring a paused, stopped or failed box back to running. */
async function revive(client: GaaraClient, box: GaaraSandbox, signal?: AbortSignal): Promise<void> {
  if (box.state === "paused") await client.wake(box.id)
  else if (box.state === "stopped" || box.state === "stopping") await client.start(box.id)
  else if (box.state === "failed") {
    if (box.can_restart !== true) {
      throw new Error(`@agentproto/sandbox-gaara: box ${box.id} failed and cannot be started again.`)
    }
    await client.restart(box.id)
  }
  await waitUntilRunning(client, box.id, READY_TIMEOUT_MS, signal)
}

/** Gaara's states in the shared vocabulary; transitional ones are left out. */
const STATUS: ReadonlyMap<string, SandboxStatus> = new Map<string, SandboxStatus>([
  ["running", "running"],
  ["paused", "paused"],
  ["stopped", "stopped"],
  ["failed", "failed"],
])

/**
 * `createGaaraSandboxProvider(config)`: an AIP-36 `SandboxProvider` factory.
 * `config` seeds every boot/connect's `spec.config` (a per-spec value wins).
 */
export function createGaaraSandboxProvider(baseConfig: GaaraSandboxSpecConfig = {}): SandboxProvider {
  const resolve = (spec?: SandboxSpec): ResolvedConfig =>
    readConfig({ ...baseConfig, ...((spec?.config ?? {}) as Record<string, unknown>) }, spec)

  function clientFor(config: ResolvedConfig): GaaraClient {
    if (config.apiKey === "") {
      throw new Error(
        "@agentproto/sandbox-gaara: no Gaara API key: set spec.config.apiKey " +
          "or the GAARA_API_KEY environment variable.",
      )
    }
    return new GaaraClient({ apiKey: config.apiKey, apiUrl: config.apiUrl })
  }

  return {
    async boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
      const config = resolve(spec)
      const client = clientFor(config)
      throwIfCancelled(opts)
      const atStop: GaaraAtStop = config.onTimeout === "pause" ? "keep" : "delete"
      const bootId = randomUUID()
      const sessionId = (spec as { id?: unknown }).id
      const input: GaaraCreateInput = {
        name: `agentproto-${randomBytes(5).toString("hex")}`,
        size: config.size,
        mode: "always-on",
        at_stop: atStop,
        auto_stop: config.timeoutSeconds,
        gaara_sign_in: false,
        secrets: config.secrets,
        labels: {
          ...config.labels,
          [AGENTPROTO_LABEL]: "1",
          [BOOT_LABEL]: bootId,
          ...(typeof sessionId === "string" && sessionId.length > 0 ? { session: sessionId } : {}),
        },
        ...(config.snapshot !== undefined ? { from_snapshot: config.snapshot } : {}),
        ...(config.internet !== undefined ? { internet: config.internet } : {}),
        ...(config.network !== undefined ? { network: config.network } : {}),
      }

      let boxId: string
      try {
        opts.log?.("create requested")
        boxId = (await client.createSandbox(input, bootId)).id
      } catch (err) {
        // The service can fail a create whose box did start: sweep by label.
        const strays = await client.listSandboxes([`${BOOT_LABEL}:${bootId}`]).catch(() => [])
        for (const stray of strays) await client.deleteSandbox(stray.id).catch(() => undefined)
        throw asProviderError(err)
      }
      try {
        throwIfCancelled(opts, boxId)
        await unlessCancelled(waitUntilRunning(client, boxId, READY_TIMEOUT_MS, opts.signal), opts, boxId)
        opts.log?.("running")
        throwIfCancelled(opts, boxId)
        const daemon = await unlessCancelled(provision(client, boxId, config, opts, false), opts, boxId)
        throwIfCancelled(opts, boxId)
        return await toBootedSandbox(client, boxId, daemon, config, atStop, spec)
      } catch (err) {
        await client.deleteSandbox(boxId).catch(() => undefined)
        throw asProviderError(err)
      }
    },

    /** Reconnect: wake a paused box, start a stopped one, then re-arm it. */
    async connect(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
      const config = resolve(spec)
      const client = clientFor(config)
      throwIfCancelled(opts, sandboxId)
      const box = await existingBox(client, sandboxId)
      const atStop: GaaraAtStop = box.at_stop ?? "delete"
      throwIfCancelled(opts, sandboxId)
      try {
        await unlessCancelled(revive(client, box, opts.signal), opts, sandboxId)
      } catch (err) {
        throw asProviderError(err)
      }
      throwIfCancelled(opts, sandboxId)
      await client.setAutoStop(sandboxId, config.timeoutSeconds, atStop)
      const daemon = await unlessCancelled(provision(client, sandboxId, config, opts, true), opts, sandboxId)
      // A cancelled reconnect leaves the box alone: it did not create it.
      throwIfCancelled(opts, sandboxId)
      return toBootedSandbox(client, sandboxId, daemon, config, atStop, spec)
    },

    async probe(sandboxId: string): Promise<SandboxProbeResult> {
      try {
        const box = await existingBox(clientFor(resolve()), sandboxId)
        const status = STATUS.get(box.state)
        return { alive: true, ...(status ? { status } : {}), state: box.state }
      } catch (err) {
        if (err instanceof SandboxBoxGoneError) {
          return { alive: false, status: "gone" }
        }
        throw err
      }
    },

    async pause(sandboxId: string): Promise<void> {
      const config = resolve()
      const client = clientFor(config)
      const box = await existingBox(client, sandboxId)
      if (box.state === "paused" || box.state === "stopped") return
      await pauseBox(client, sandboxId, box.at_stop ?? "delete", config.pauseRetentionSeconds)
    },

    async remove(sandboxId: string): Promise<void> {
      try {
        await clientFor(resolve()).deleteSandbox(sandboxId)
      } catch (err) {
        if (!isGaaraNotFound(err)) throw err
      }
    },
  }
}

/** Bare provider instance the catalog/registry wraps. */
export const gaaraSandboxProvider: SandboxProvider = createGaaraSandboxProvider()
