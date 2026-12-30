/**
 * The contract a graphical shell (a tray icon, a launcher) relies on to drive
 * the daemon through the CLI instead of owning any service of its own:
 *
 * - `agentproto daemon status --json`: one JSON document on stdout.
 * - `agentproto daemon autostart on|off`: the logon setting alone, see
 *   `./autostart.ts`.
 * - `~/.agentproto/cli.json`: where the CLI and its Node are. A GUI process has
 *   no terminal PATH; it reads this file rather than guessing.
 * - a "stopped on purpose" marker: written by `daemon stop`, cleared by
 *   `start`, `restart`, `install` and by a daemon that boots. Anything that
 *   would otherwise relaunch the daemon on its own (`--ensure-daemon`) must
 *   respect it.
 *
 * Pure functions plus injected effects, so every platform is testable on any
 * host.
 */

import { promises as fs } from "node:fs"
import { dirname, join } from "node:path"
import type { DaemonEnvStatus } from "./environment.js"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"

/** Bump when a field of the status document changes meaning or is removed. */
export const DAEMON_CONTRACT_VERSION = 1

/** Same file the Windows supervisor already watches (`agentproto-daemon.stopped`). */
export const STOP_MARKER_NAME = "agentproto-daemon.stopped"

export function stopMarkerFile(stateDir: string = agentprotoHome()): string {
  return join(stateDir, STOP_MARKER_NAME)
}

export async function writeStopMarker(stateDir: string = agentprotoHome()): Promise<boolean> {
  const file = stopMarkerFile(stateDir)
  try {
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(file, "explicitly stopped by agentproto daemon\n", "utf8")
    return true
  } catch {
    return false
  }
}

export async function clearStopMarker(stateDir: string = agentprotoHome()): Promise<void> {
  await fs.rm(stopMarkerFile(stateDir), { force: true }).catch(() => {})
}

export async function hasStopMarker(stateDir: string = agentprotoHome()): Promise<boolean> {
  return fs.access(stopMarkerFile(stateDir)).then(() => true, () => false)
}

// ---------------------------------------------------------------------------
// cli.json
// ---------------------------------------------------------------------------

export interface CliLocation {
  schema: 1
  /** The Node binary that runs the CLI. */
  node: string
  /** The CLI entry file (`node <cli> ...`). */
  cli: string
  version: string
  contract: number
  writtenAt: string
}

export function cliJsonFile(stateDir: string = agentprotoHome()): string {
  return join(stateDir, "cli.json")
}

export function buildCliLocation(opts: {
  node: string
  cli: string
  version: string
  now?: Date
}): CliLocation {
  return {
    schema: 1,
    node: opts.node,
    cli: opts.cli,
    version: opts.version,
    contract: DAEMON_CONTRACT_VERSION,
    writtenAt: (opts.now ?? new Date()).toISOString(),
  }
}

/** Write `cli.json` atomically. Best effort: a read-only home must not stop a
 *  daemon from booting. Returns whether the file was written. */
export async function writeCliJson(
  stateDir: string = agentprotoHome(),
  info?: Partial<Pick<CliLocation, "node" | "cli" | "version">>,
): Promise<boolean> {
  const cli = info?.cli ?? process.argv[1]
  if (!cli) return false
  const body = buildCliLocation({
    node: info?.node ?? process.execPath,
    cli,
    version: info?.version ?? (typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev"),
  })
  const file = cliJsonFile(stateDir)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.mkdir(dirname(file), { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(body, null, 2) + "\n", "utf8")
    await fs.rename(tmp, file)
    return true
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {})
    return false
  }
}

// ---------------------------------------------------------------------------
// status --json
// ---------------------------------------------------------------------------

/**
 * - `running`: `/health` answers.
 * - `unresponsive`: the service manager (or `runtime.json`) names a live
 *   process but `/health` is silent. Never read this as "stopped".
 * - `stopped`: installed, nothing running.
 * - `not-installed`: no service and nothing running.
 */
export type DaemonState = "running" | "unresponsive" | "stopped" | "not-installed"

export type ServiceManager = "launchd" | "systemd" | "task-scheduler" | "startup-folder" | "pidfile" | "none"

/** What a platform backend reports about the service itself. */
export interface ServiceProbe {
  manager: ServiceManager
  installed: boolean
  /** Pid the service manager holds, when it knows one. */
  managerPid: number | null
  /** `null`: this backend cannot say, or cannot change it. */
  autostart: boolean | null
}

export interface DaemonStatusDocument {
  schema: 1
  contract: number
  platform: NodeJS.Platform
  state: DaemonState
  version: string | null
  daemonEnv?: DaemonEnvStatus
  pid: number | null
  port: number
  bind: string
  /** `http://<bind>:<port>` */
  url: string
  serviceInstalled: boolean
  serviceManager: ServiceManager
  autostart: boolean | null
  stoppedByUser: boolean
  /** The page to open, or null while the daemon is not running. Chosen here, never by the caller. */
  uiUrl: string | null
  cli: { node: string; entry: string | null; version: string }
}

export interface StatusDeps {
  platform: NodeJS.Platform
  config: () => Promise<{ port: number; bind: string }>
  health: () => Promise<{ version?: string | null; pid?: number } | null>
  daemonEnv?: (url: string) => Promise<DaemonEnvStatus | undefined>
  probeService: () => Promise<ServiceProbe>
  /** Live pid recorded by the daemon itself (`runtime.json`), or null. */
  runtimePid: () => Promise<number | null>
  isAlive: (pid: number) => boolean
  stoppedByUser: () => Promise<boolean>
  /** Id of the app that serves as the interface (Session Chat when installed, else the builtin panel). */
  uiAppId: () => string
  cli: { node: string; entry: string | null; version: string }
}

export async function collectDaemonStatus(deps: StatusDeps): Promise<DaemonStatusDocument> {
  const [cfg, health, service, runtimePid, stopped] = await Promise.all([
    deps.config(),
    deps.health().catch(() => null),
    deps.probeService(),
    deps.runtimePid().catch(() => null),
    deps.stoppedByUser().catch(() => false),
  ])
  // A wildcard bind is not an address a browser can open.
  const host = cfg.bind === "0.0.0.0" || cfg.bind === "::" ? "127.0.0.1" : cfg.bind
  const url = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${cfg.port}`
  const livePid = [service.managerPid, runtimePid].find(p => typeof p === "number" && deps.isAlive(p)) ?? null
  let state: DaemonState
  if (health) state = "running"
  else if (livePid !== null) state = "unresponsive"
  else if (service.installed) state = "stopped"
  else state = "not-installed"
  const pid = health?.pid ?? livePid
  const daemonEnv = health ? await deps.daemonEnv?.(url) : undefined
  return {
    schema: 1,
    contract: DAEMON_CONTRACT_VERSION,
    platform: deps.platform,
    state,
    version: health?.version ?? null,
    ...(daemonEnv ? { daemonEnv } : {}),
    pid: typeof pid === "number" ? pid : null,
    port: cfg.port,
    bind: cfg.bind,
    url,
    serviceInstalled: service.installed,
    serviceManager: service.manager,
    autostart: service.autostart,
    stoppedByUser: stopped,
    uiUrl: state === "running" ? `${url}/apps/${deps.uiAppId()}/ui/` : null,
    cli: deps.cli,
  }
}
