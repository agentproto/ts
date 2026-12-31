/**
 * `agentproto daemon <install|uninstall|start|stop|status|logs>`
 *
 * Service-management shim. On macOS we wrap `launchctl` with a
 * generated `~/Library/LaunchAgents/sh.agentproto.plist`; on Windows
 * we wrap the Task Scheduler — a per-user `schtasks /SC ONLOGON`
 * task (no admin needed) whose action is a hidden WScript supervisor
 * (`~/.agentproto/agentproto-daemon.vbs`) that runs the generated
 * `~/.agentproto/agentproto-daemon.cmd` launcher. On Linux we wrap
 * `systemctl --user` with a generated
 * `~/.config/systemd/user/agentproto.service`; when the box has no
 * usable systemd user session (containers, minimal VMs, E2B
 * sandboxes), the same verbs fall back to a detached `serve`
 * managed through a pidfile under `~/.agentproto/` so
 * start/stop/restart/status keep working. See the "Linux
 * (systemd --user)" section below.
 *
 * The plist's `ProgramArguments` is built from `~/.agentproto/config.json`'s
 * `daemon.*` keys (workspace, port, bind, allowedOrigins). The user
 * configures once via `agentproto config set …`, then `daemon install`
 * captures that snapshot. Re-run `install` after any config change
 * to refresh the plist. The Linux unit's `ExecStart` and the Windows
 * launcher's argv come out of the same `buildServeArgv(cfg)` snapshot.
 *
 * The plist's `EnvironmentVariables.PATH` is different: `install` captures a
 * one-time snapshot too, but `start`/`restart` self-heal it on every
 * kickstart by probing a login shell for the current PATH and rewriting the
 * plist if it changed — see the "PATH self-heal" section below
 * (`computeFreshDaemonPath`, `refreshPlistPathIfNeeded`; the Linux unit
 * self-heals the same way via `refreshUnitPathIfNeeded`). No manual
 * `uninstall`/`install` cycle needed after installing a new CLI tool.
 *
 * Logs go to `~/.agentproto/daemon.log` (stdout + stderr merged) on every
 * platform — the Linux unit redirects into the same file.
 *
 * Sub-verbs:
 *   install     write the plist + launchctl bootstrap (Linux: unit +
 *               systemctl enable --now; no systemd user session ⇒ detached
 *               pidfile daemon)
 *   uninstall   launchctl bootout + delete plist (Linux: disable --now +
 *               delete unit; also clears the pidfile fallback)
 *   start       launchctl kickstart WITHOUT -k — idempotent: launches the
 *               daemon if it's down, leaves a healthy one running. Never kills.
 *               (systemd `start` and the pidfile spawn are equally idempotent.)
 *   restart     launchctl kickstart -k — kill the running daemon and relaunch.
 *               The clean replacement for `pnpm killport 18790`.
 *   stop        launchctl kill SIGTERM
 *   status      plist installed? launchctl loaded? /health probe?
 *               last 10 lines of daemon.log (Linux names the active mode:
 *               systemd --user or the pidfile fallback, and flags when
 *               `loginctl enable-linger` is off)
 *   logs        tail daemon.log (10 lines by default, --lines <N>)
 */

import { execFileSync, spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import { homedir, platform as osPlatform, tmpdir, userInfo } from "node:os"
import { dirname, join, posix as pathPosix, resolve, win32 as pathWin32 } from "node:path"
import { parseArgs } from "node:util"
import { readDaemonRegistry } from "@agentproto/runtime"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import {
  compareVersions,
  runReleaseCheck,
  type ReleaseBuildSource,
  type ReleaseCheckView,
} from "@agentproto/runtime/release-check"
import {
  loadConfig,
  CONFIG_FILE_PATH,
  type AgentprotoConfig,
} from "@agentproto/runtime/config"

import { discoverDaemon, httpGetJson, isPidAlive } from "./_daemon-helpers.js"
import { resolveDaemonPort } from "../daemon-target.js"
import { clearStopMarker, writeCliJson, writeStopMarker } from "./daemon/contract.js"
import { daemonServiceEnv, filterDaemonEnv, previewDaemonEnv } from "./daemon/environment.js"
import { printStaleDaemonEnv, realBackend, runDaemonAutostart, runDaemonStatusJson } from "./daemon/contract-wiring.js"
import { renderServiceTarget } from "../registry/install-source.js"
import {
  extractPlistNodeBinary,
  guardDaemonNode,
  guardInstalledServiceNode,
} from "../node-version-guard.js"

const LABEL = "sh.agentproto"
/** launchd job label — exported for read-only probes (`agentproto doctor`). */
export const LAUNCHD_LABEL = LABEL
const USAGE = `agentproto daemon — run agentproto serve as a background service

Usage:
  agentproto daemon install [--dry-run]   register service + start it (macOS launchd, Linux systemd --user, Windows Task Scheduler)
  agentproto daemon uninstall             stop + deregister service (from another HOME: only stop this HOME's daemon)
  agentproto daemon start                 start the service (idempotent; never kills a healthy daemon)
  agentproto daemon restart               kill + relaunch the service (from another HOME: only stop this HOME's daemon)
  agentproto daemon stop                  stop the daemon (the registered service when this
                                          HOME owns it; otherwise only this HOME's daemon, by pid)
  agentproto daemon status [--json]       installed? running? /health reachable?
                                          --json: one JSON document (state, version, pid, port,
                                          service, autostart, interface address) for other programs
  agentproto daemon autostart on|off      launch at logon or not; never starts or stops the daemon
                                          stop, restart and uninstall never act on the registered
                                          service from another HOME; within its HOME, a port
                                          mismatch still refuses unless --force-service is passed
  agentproto daemon logs [--lines <N>]    tail daemon.log

Configure defaults via \`agentproto config set\` before \`install\`:
  agentproto config set daemon.workspace /path/to/project
  agentproto config set daemon.port 18790
  agentproto config set daemon.allowedOrigins https://example.com
`

/** Internal sub-verbs used to run the macOS restart sequence outside the
 *  daemon's process tree. Not part of the public CLI surface. */
const RESTART_LAUNCHER_VERB = "__restart-launcher"
const RESTART_WORKER_VERB = "__restart-worker"

export async function runDaemon(args: readonly string[]): Promise<number> {
  if (args[0] === RESTART_LAUNCHER_VERB) {
    return args[1] ? runRestartLauncher(args[1]) : 2
  }
  if (args[0] === RESTART_WORKER_VERB) {
    return args[1] ? runRestartWorker(args[1]) : 2
  }
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(USAGE)
    return args.length === 0 ? 2 : 0
  }
  if (osPlatform() !== "win32" && osPlatform() !== "darwin" && osPlatform() !== "linux") {
    process.stderr.write(
      `agentproto daemon: ${osPlatform()} not supported. macOS (launchd), Linux (systemd --user, ` +
        "with a detached-serve pidfile fallback) and Windows (Task Scheduler) ship today.\n",
    )
    return 2
  }
  const sub = args[0]
  if (sub === "autostart") return runDaemonAutostart(args.slice(1))
  if (sub === "status" && args.includes("--json")) return runDaemonStatusJson()
  const guarded = sub === "stop" || sub === "restart" || sub === "uninstall"
  const forceService = guarded && args.includes("--force-service")
  const rest = guarded ? args.slice(1).filter(a => a !== "--force-service") : args.slice(1)
  if (guarded) {
    const service = await inspectService()
    const currentHome = currentDaemonHome()
    const decision = evaluateServiceOwnership(sub, {
      currentHome,
      serviceHome: service.home,
      currentPort: explicitDaemonPort(),
      servicePort: service.port,
      forceService,
    })
    if (decision.kind === "refuse") {
      process.stderr.write(decision.message)
      return 1
    }
    if (decision.kind === "local") {
      process.stdout.write(decision.message)
      return stopHomeDaemon(sub, { serviceHome: service.home })
    }
    // The service is this HOME's: leave a trace of the request in its log
    // before the kill (the daemon cannot log its own stop afterwards).
    await appendStopTrace({
      verb: sub,
      stateDir: join(service.home, ".agentproto"),
      currentHome,
      target: serviceTargetName(),
    })
  }
  const win = osPlatform() === "win32"
  const linux = osPlatform() === "linux"
  // The stop-on-purpose marker: the Windows supervisor manages its own copy
  // inside runWin*; here the other platforms. `stop` writes it, the verbs
  // that launch the daemon clear it.
  if (!win && (sub === "stop" || sub === "uninstall")) await writeStopMarker()
  if (!win && (sub === "start" || sub === "restart" || (sub === "install" && !rest.includes("--dry-run")))) {
    await clearStopMarker()
  }
  switch (sub) {
    case "install": {
      // macOS: bootstrap refuses a job disabled by `autostart off`; lift it for the call.
      const code = win
        ? await runWinInstall(rest)
        : linux
          ? await runLinuxInstall(rest)
          : rest.includes("--dry-run")
            ? await runInstall(rest)
            : await withLaunchdAutostartLifted(() => runInstall(rest))
      if (code === 0 && !rest.includes("--dry-run")) await writeCliJson()
      return code
    }
    case "uninstall":
      return win ? runWinUninstall() : linux ? runLinuxUninstall() : runUninstall()
    case "start":
      // A disabled launchd job / scheduled task refuses to load: lift the
      // logon setting for the call, then put it back.
      return (realBackend()?.withEnabled(() =>
        win ? runWinStart() : linux ? runLinuxStart() : runStart(),
      )) ?? 2
    case "restart":
      return win
        ? (realBackend()?.withEnabled(() => runWinRestart()) ?? runWinRestart())
        : linux
          ? runLinuxRestart()
          : runRestartDetached()
    case "stop":
      return win ? runWinStop() : linux ? runLinuxStop() : runStop()
    case "status": {
      const code = await (win ? runWinStatus() : linux ? runLinuxStatus() : runStatus())
      await printStaleDaemonEnv()
      return code
    }
    case "logs":
      return runLogs(rest)
    default:
      process.stderr.write(
        `agentproto daemon: unknown sub-verb "${sub}".\n\n${USAGE}`,
      )
      return 2
  }
}

export interface ServiceOwnershipInput {
  /** The home this invocation runs under: `$AGENTPROTO_HOME` when set,
   *  else `$HOME` (both compared as daemon homes, see {@link isServiceHome}). */
  currentHome: string
  /** HOME declared by the installed service (plist/unit
   *  `EnvironmentVariables`). Callers that cannot read a definition pass the
   *  OS user's home, the directory the service would live under. */
  serviceHome: string
  /**
   * Port this invocation explicitly targets (`AGENTPROTO_DAEMON_URL` on
   * loopback), or null when none. The `daemon.port` config key is NOT used:
   * it can legitimately change after install, and stop/restart address the
   * service by label, not by port.
   */
  currentPort: number | null
  /** Port the registered service was installed with, or null when unknown. */
  servicePort: number | null
  /** `--force-service`: overrides a PORT mismatch, never a HOME mismatch. */
  forceService?: boolean
}

export type ServiceOwnership =
  /** The registered service is this HOME's: the launchd/systemd/task verb may run. */
  | { kind: "service" }
  /** Another HOME: leave the service alone, stop only this HOME's daemon by pid. */
  | { kind: "local"; message: string }
  /** Same HOME, wrong port, and no `--force-service`. */
  | { kind: "refuse"; message: string }

/** True when `currentHome` denotes the daemon home of `serviceHome`: the
 *  same directory, or its `~/.agentproto` state dir (the form
 *  `$AGENTPROTO_HOME` takes). Anything else belongs to another daemon. */
export function isServiceHome(currentHome: string, serviceHome: string): boolean {
  const current = resolve(currentHome)
  const service = resolve(serviceHome)
  return current === service || current === resolve(join(service, ".agentproto"))
}

/**
 * `daemon stop|restart|uninstall` act on ONE per-user service, whatever
 * HOME the calling process uses. From an isolated test daemon (its own
 * HOME / port) that would take down the real service, so a different HOME
 * routes to this HOME's own daemon by pid instead — `--force-service`
 * cannot cross that line. Within the service's HOME, a different port
 * still refuses unless `--force-service` is passed. Pure: no I/O.
 */
export function evaluateServiceOwnership(
  verb: string,
  input: ServiceOwnershipInput,
): ServiceOwnership {
  if (!isServiceHome(input.currentHome, input.serviceHome)) {
    return {
      kind: "local",
      message:
        `agentproto daemon ${verb}: ${input.currentHome} is not the HOME of the installed service ` +
        `(${input.serviceHome})${input.forceService ? " — --force-service cannot cross HOMEs" : ""}.\n` +
        "Leaving the service alone; stopping only this HOME's daemon by pid.\n",
    }
  }
  // An unknown side (no explicit target, or no readable service definition,
  // e.g. the Windows task or the Linux pidfile fallback) is never a mismatch.
  const portDiffers =
    input.currentPort !== null &&
    input.servicePort !== null &&
    input.currentPort !== input.servicePort
  if (!portDiffers || input.forceService) return { kind: "service" }
  return {
    kind: "refuse",
    message:
      `agentproto daemon ${verb}: refusing — this is not the daemon of this port: ` +
      `port ${input.currentPort} (service: ${input.servicePort}).\n` +
      "The service is per-user, so this would stop the registered service, not a daemon you " +
      "started under a different port. Stop that one by its pid or with " +
      `\`pkill -f "serve --port ${input.currentPort}"\`, or pass --force-service to target the service anyway.\n`,
  }
}

/** Port in a service definition's `serve … --port N` argv (plist, unit, task). */
export function parseServicePort(definition: string): number | null {
  const command = /^ExecStart=(.*)$/m.exec(definition)?.[1] ?? definition
  const m = /--port(?:<\/string>\s*<string>|\s+|=)(\d+)/.exec(command)
  return m ? Number(m[1]) : null
}

/** HOME declared by a service definition's environment: the plist's
 *  `EnvironmentVariables` `<key>HOME</key>`, or the unit's `Environment=HOME=`.
 *  Values are decoded the way the renderers escaped them (XML entities;
 *  systemd's `\"`/`\\` quoting). Null when the definition carries none (e.g.
 *  the Windows launcher). */
export function parseServiceHome(definition: string): string | null {
  const plist = /<key>HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(definition)
  if (plist?.[1]) return xmlUnescape(plist[1])
  // The unit has several Environment= lines (PATH first, then HOME): read
  // each one, unquote it, keep the HOME one.
  for (const m of definition.matchAll(/^Environment=(.*)$/gm)) {
    let raw = (m[1] ?? "").trim()
    if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1)
    if (!raw.startsWith("HOME=")) continue
    const value = raw
      .slice("HOME=".length)
      .replace(/\\(["\\])/g, "$1")
      .replace(/%%/g, "%")
    return value || null
  }
  return null
}

/** Where this invocation's daemon home comes from: `$AGENTPROTO_HOME` (the
 *  state dir itself) when set, else the OS user's home. `$HOME` is
 *  deliberately NOT read directly: on Windows it is not where
 *  `agentprotoHome()` (`os.homedir()` → USERPROFILE) or the service lives, so
 *  honouring it would route a stop to another HOME's registry while the
 *  service check saw a mismatch. Pure. */
export function resolveCurrentDaemonHome(
  agentprotoHomeEnv: string | undefined,
  homeDir: string,
): string {
  const state = agentprotoHomeEnv?.trim()
  return state ? resolve(state) : homeDir
}

function currentDaemonHome(): string {
  return resolveCurrentDaemonHome(process.env.AGENTPROTO_HOME, homedir())
}

/** Port this invocation explicitly targets, or null. */
function explicitDaemonPort(): number | null {
  const url = process.env.AGENTPROTO_DAEMON_URL
  if (url) {
    try {
      const u = new URL(url)
      if (["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.port) {
        return Number(u.port)
      }
    } catch {
      /* ignore a malformed URL; discovery reports it elsewhere */
    }
  }
  const envPort = process.env.AGENTPROTO_DAEMON_PORT
  if (envPort !== undefined && envPort.trim() !== "") {
    try {
      return resolveDaemonPort({ env: { AGENTPROTO_DAEMON_PORT: envPort } }).port
    } catch {
      return null
    }
  }
  return null
}

interface ServiceInspection {
  /** HOME the service was installed under. */
  home: string
  /** Port baked into its definition, when readable. */
  port: number | null
}

/** Read the registered service's definition (plist, unit or task script). */
async function inspectService(): Promise<ServiceInspection> {
  let fallbackHome = homedir()
  try {
    fallbackHome = userInfo().homedir || fallbackHome
  } catch {
    /* no passwd entry (containers): fall back to the current home */
  }
  const definition = osPlatform() === "darwin"
    ? launchdPlistPath(fallbackHome)
    : osPlatform() === "linux"
      ? systemdUnitPath(fallbackHome)
      : osPlatform() === "win32"
        ? schtasksTaskScriptPath(fallbackHome)
        : null
  let text: string | null = null
  if (definition) {
    try {
      text = await fs.readFile(definition, "utf8")
    } catch {
      /* not installed */
    }
  }
  return {
    home: (text ? parseServiceHome(text) : null) ?? fallbackHome,
    port: text ? parseServicePort(text) : null,
  }
}

/** Human name of the registered service for one trace line. */
function serviceTargetName(): string {
  if (osPlatform() === "darwin") return `launchd ${LABEL}`
  if (osPlatform() === "linux") return `systemd --user ${SYSTEMD_UNIT_NAME}`
  return `Task Scheduler ${SCHTASKS_TASK_NAME}`
}

/** One live daemon recorded under this HOME's central registry. */
export interface HomeDaemon {
  url: string
  pid: number
  port: number
  /** Registry file that recorded it. */
  path: string
  mtimeMs: number
}

/** Pick the daemon a stop from this HOME should signal: the preferred port
 *  when one is known and recorded, else the most recently started. Entries
 *  must arrive newest-first. */
export function pickHomeDaemon(
  entries: readonly HomeDaemon[],
  preferredPort: number | null = null,
): HomeDaemon | null {
  if (entries.length === 0) return null
  if (preferredPort !== null) {
    const match = entries.find(e => e.port === preferredPort)
    if (match) return match
  }
  return entries[0] ?? null
}

/** Live daemons from this HOME's central registry
 *  (`$AGENTPROTO_HOME/daemons/<port>.json`), newest first. */
async function readHomeDaemons(): Promise<HomeDaemon[]> {
  const registry = await readDaemonRegistry().catch(() => [])
  const out: HomeDaemon[] = []
  for (const entry of registry) {
    const port = typeof entry.meta.port === "number" ? entry.meta.port : null
    const pid = typeof entry.meta.pid === "number" ? entry.meta.pid : null
    if (port === null || pid === null || !isPidAlive(pid)) continue
    const bind = typeof entry.meta.bind === "string" ? entry.meta.bind : "127.0.0.1"
    out.push({
      url: `http://${bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind}:${port}`,
      pid,
      port,
      path: entry.path,
      mtimeMs: entry.mtime.getTime(),
    })
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Port a stop from this HOME prefers: an explicit `AGENTPROTO_DAEMON_URL`
 *  target, else `daemon.port` from this HOME's config. Null when neither. */
async function preferredHomePort(): Promise<number | null> {
  const explicit = explicitDaemonPort()
  if (explicit !== null) return explicit
  const cfg = await loadConfig().catch(() => null)
  return cfg?.daemon?.port ?? null
}

/** What a stop request logs into daemon.log: who asked, for which HOME. */
export interface StopTrace {
  verb: string
  /** `<stateDir>/daemon.log` receives the line. */
  stateDir: string
  /** HOME this invocation runs under. */
  currentHome: string
  /** What the request aimed at: `launchd sh.agentproto`, `pid 1234 (port 18799)`. */
  target: string
  /** Requester pid (defaults to this process). */
  requesterPid?: number
  /** Parent pid (defaults to this process's parent). */
  parentPid?: number
  /** Parent executable (argv[0] only, never its arguments); `undefined`
   *  probes for it, `null` says none. */
  parentCommand?: string | null
  now?: () => Date
}

/** The one log line: timestamp, requester (pid + parent executable), HOME, target. */
export function renderStopTrace(trace: StopTrace): string {
  const ts = (trace.now?.() ?? new Date()).toISOString()
  const requester = trace.requesterPid ?? process.pid
  const parentPid = trace.parentPid ?? process.ppid
  const parent = trace.parentCommand ? ` (${trace.parentCommand})` : ""
  return `${ts} [cli] daemon ${trace.verb} requested by pid ${requester}, parent ${parentPid}${parent} · home ${trace.currentHome} · target ${trace.target}\n`
}

/** Executable name of `ppid`, best-effort (`ps`; null on Windows or failure).
 *  Only the executable (`comm`), never its arguments: an argv can carry
 *  tokens or passwords and daemon.log is not private. */
function parentCommandOf(ppid: number): string | null {
  if (ppid <= 0 || osPlatform() === "win32") return null
  try {
    const out = execFileSync("ps", ["-o", "comm=", "-p", String(ppid)], {
      encoding: "utf8",
      timeout: 2_000,
    }).trim()
    return out || null
  } catch {
    return null
  }
}

/** Append a stop trace to `stateDir/daemon.log`. Best-effort: a trace must
 *  never block or fail the stop itself. */
export async function appendStopTrace(trace: StopTrace): Promise<void> {
  const line = renderStopTrace({
    ...trace,
    parentCommand:
      trace.parentCommand !== undefined
        ? trace.parentCommand
        : parentCommandOf(trace.parentPid ?? process.ppid),
  })
  try {
    await fs.mkdir(trace.stateDir, { recursive: true })
    await fs.appendFile(join(trace.stateDir, "daemon.log"), line, "utf8")
  } catch {
    /* best-effort */
  }
}

export interface HomeStopDeps {
  /** Live daemons of this HOME, newest first. Defaults to the registry. */
  entries?: () => Promise<HomeDaemon[]>
  /** Port to prefer; `undefined` derives it from the env/config. */
  preferredPort?: number | null
  kill?: (pid: number, signal: NodeJS.Signals) => void
  gather?: (endpointUrl?: string) => Promise<DaemonStopStats | null>
  appendTrace?: (trace: StopTrace) => Promise<void>
  /** State dir receiving the trace (defaults to `$AGENTPROTO_HOME|~/.agentproto`). */
  stateDir?: string
  /** HOME shown in messages (defaults to `$AGENTPROTO_HOME`/`$HOME`). */
  currentHome?: string
  /** The installed service's HOME. When the state dir we would read is that
   *  service's own, refuse: this path must never signal the registered
   *  daemon (defense in depth behind the HOME decision). */
  serviceHome?: string
}

/**
 * Another HOME's `stop`: the launchd/systemd service is not ours to touch,
 * so signal only this HOME's daemon by pid (the registry it wrote at boot).
 * Idempotent: no daemon recorded is a success with a note.
 */
export async function stopHomeDaemon(verb: string, deps: HomeStopDeps = {}): Promise<number> {
  const currentHome = deps.currentHome ?? currentDaemonHome()
  const stateDir = deps.stateDir ?? agentprotoHome()
  if (deps.serviceHome && isServiceHome(stateDir, deps.serviceHome)) {
    process.stderr.write(
      `agentproto daemon ${verb}: refusing to signal a daemon from ${stateDir}: ` +
        `that is the installed service's HOME (${deps.serviceHome})\n`,
    )
    return 1
  }
  const entries = await (deps.entries ?? readHomeDaemons)()
  const explicitPort = explicitDaemonPort()
  const preferredPort = deps.preferredPort !== undefined ? deps.preferredPort : await preferredHomePort()
  const target = pickHomeDaemon(entries, preferredPort)
  if (target && explicitPort !== null && target.port !== explicitPort) {
    process.stdout.write(
      `agentproto daemon ${verb}: no daemon recorded for ${currentHome} on port ${explicitPort}; nothing to stop.\n`,
    )
    return 0
  }
  if (!target) {
    process.stdout.write(
      `agentproto daemon ${verb}: no daemon recorded for ${currentHome}; nothing to stop.\n`,
    )
    return 0
  }
  await (deps.appendTrace ?? appendStopTrace)({
    verb,
    stateDir,
    currentHome,
    target: `pid ${target.pid} (port ${target.port})`,
  })
  const stats = await (deps.gather ?? gatherStopStats)(target.url).catch(() => null)
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal))
  try {
    kill(target.pid, "SIGTERM")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ESRCH") {
      process.stdout.write(`agentproto daemon ${verb}: pid ${target.pid} already gone\n`)
      return 0
    }
    process.stderr.write(
      `agentproto daemon ${verb}: failed to signal pid ${target.pid}: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
  process.stdout.write(
    `agentproto daemon: SIGTERM sent to pid ${target.pid} (port ${target.port})\n` +
      renderStopStats(stats),
  )
  return 0
}

export interface Paths {
  plist: string
  log: string
  /** `node /path/to/cli.mjs` — what launchd should exec. The CLI
   *  ships as an ESM `.mjs` file with no shebang; the pnpm/npm bin
   *  shim execs `node cli.mjs $@`. launchd doesn't run shell shims,
   *  so we reconstruct the `node + script` pair here. */
  argv: [string, string]
}

/** Where `daemon install` writes the launchd plist. */
export function launchdPlistPath(home: string = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${LABEL}.plist`)
}

/**
 * The global `node_modules` directory of the Node install a binary belongs to:
 * `<prefix>/lib/node_modules` on POSIX, `<prefix>/node_modules` on Windows.
 *
 * The doctor's node/adapter-mismatch check (F4) uses this to ask whether the
 * Node the daemon runs under can see the globally-installed `@agentproto/
 * adapter-*` packages. Global installs land under whichever Node ran
 * `npm i -g`, so after an nvm/fnm switch the daemon's Node and this CLI's Node
 * can differ — and the daemon's Node then resolves no adapters.
 */
export function globalNodeModulesDir(nodeExecPath: string, platform: NodeJS.Platform): string {
  // Select the path dialect from the ARGUMENT, not the host: doctor may be
  // asked about a Windows daemon from a POSIX machine (and the test suite
  // runs the win32 case on macOS).
  const path = platform === "win32" ? pathWin32 : pathPosix
  const binDir = path.dirname(nodeExecPath)
  return platform === "win32" ? path.join(binDir, "node_modules") : path.join(path.dirname(binDir), "lib", "node_modules")
}

export function paths(home: string = homedir()): Paths {
  return {
    plist: launchdPlistPath(home),
    log: join(home, ".agentproto", "daemon.log"),
    // process.execPath is the Node binary running THIS process (the
    // one running `agentproto daemon install`). Captures fnm / nvm /
    // homebrew / system Node correctly. argv[1] is the cli.mjs entry
    // resolved by the shim.
    argv: [
      process.execPath,
      process.argv[1] ?? "/dev/null",
    ],
  }
}

/** Injectable Node-version guard: returns a non-zero exit code to stop, or
 *  null to proceed. Defaults read the installed service definition. */
export type NodeGuardFn = () => number | null | Promise<number | null>

/** Check the Node binary the installed launchd plist will run. */
async function guardInstalledLaunchdNode(): Promise<number | null> {
  try {
    const xml = await fs.readFile(launchdPlistPath(), "utf8")
    return await guardInstalledServiceNode({ definition: xml, kind: "plist", platform: "darwin" })
  } catch {
    return null
  }
}

/** Check the Node binary the installed systemd unit will run. */
export async function guardInstalledSystemdNode(home: string = homedir()): Promise<number | null> {
  try {
    const unit = await fs.readFile(systemdUnitPath(home), "utf8")
    return await guardInstalledServiceNode({ definition: unit, kind: "unit", platform: "linux" })
  } catch {
    return null
  }
}

/** The plist can carry `daemon.env` values, so only its owner may read it.
 *  `mode` covers a new file, `chmod` one written by an earlier version. */
async function writePlist(path: string, data: string): Promise<void> {
  await fs.writeFile(path, data, { encoding: "utf8", mode: 0o600 })
  await fs.chmod(path, 0o600)
}

export { daemonServiceEnv } from "./daemon/environment.js"

/** Builds the `serve` argv from `daemon.*` config keys — shared between the
 *  one-time `install` snapshot and the PATH self-heal on `start`/`restart`,
 *  which re-derives the same argv rather than parsing it back out of the
 *  existing plist's XML. */
export function buildServeArgv(cfg: AgentprotoConfig): string[] {
  const daemon = cfg.daemon ?? {}
  const argv = ["serve"]
  if (daemon.workspace) argv.push("--workspace", daemon.workspace)
  const envPort = (process.env.AGENTPROTO_DAEMON_PORT ?? "").trim()
  if (envPort !== "") {
    try {
      argv.push("--port", String(resolveDaemonPort({ env: process.env, ...(typeof daemon.port === "number" ? { configPort: daemon.port } : {}) }).port))
    } catch {
      if (typeof daemon.port === "number") argv.push("--port", String(daemon.port))
    }
  } else if (typeof daemon.port === "number") {
    argv.push("--port", String(daemon.port))
  }
  if (daemon.bind) argv.push("--bind", daemon.bind)
  for (const origin of daemon.allowedOrigins ?? []) {
    argv.push("--allow-origin", origin)
  }
  if (daemon.label) argv.push("--label", daemon.label)
  const tunnelHost = cfg.tunnel?.host
  const autoconnect = cfg.tunnel?.autoconnect === true
  if (tunnelHost && autoconnect) argv.push("--connect", tunnelHost)
  return argv
}

async function runInstall(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { "dry-run": { type: "boolean" } },
  })
  const nodeRefusal = guardDaemonNode({ platform: "darwin" })
  if (nodeRefusal !== null) return nodeRefusal
  const cfg = await loadConfig()
  const p = paths()
  const argv = buildServeArgv(cfg)

  const env = daemonServiceEnv(cfg)
  const plist = renderPlist({
    label: LABEL,
    // `node /path/to/cli.mjs` first, then the serve verb + flags.
    fullArgv: [...p.argv, ...argv],
    logPath: p.log,
    // One-time capture of the installing invocation's PATH — this is the
    // documented "re-run install after any config change" behavior.
    // `start`/`restart` self-heal a fresher PATH on every kickstart instead
    // of relying on this ever being re-run; see `refreshPlistPathIfNeeded`.
    path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    // Match the workspace the daemon will serve; fall back to $HOME so a fresh
    // install never inherits launchd's default cwd (/) and then fails writing
    // `<workspace>/.agentproto`.
    workingDirectory: cfg.daemon?.workspace ?? (process.env.HOME ?? homedir()),
    env: values["dry-run"] ? previewDaemonEnv(env) : env,
  })

  if (values["dry-run"]) {
    process.stdout.write(
      `# Would install a service running:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null)}\n` +
        `# Would write ${p.plist}:\n\n${plist}\n# launchctl bootstrap gui/$(id -u) ${p.plist}\n`,
    )
    return 0
  }

  await fs.mkdir(dirname(p.plist), { recursive: true })
  await fs.mkdir(dirname(p.log), { recursive: true })
  await writePlist(p.plist, plist)
  process.stdout.write(`agentproto daemon: wrote ${p.plist}\n`)
  process.stdout.write(
    `agentproto daemon: service will run:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null)}`,
  )

  // If a previous version is loaded, bootout first so bootstrap
  // doesn't fail with "service already bootstrapped".
  await launchctl(["bootout", `gui/${process.getuid?.() ?? 0}/${LABEL}`]).catch(
    () => undefined,
  )

  const boot = await launchctl([
    "bootstrap",
    `gui/${process.getuid?.() ?? 0}`,
    p.plist,
  ])
  if (boot.code !== 0) {
    process.stderr.write(
      `agentproto daemon install: launchctl bootstrap failed (exit ${boot.code})\n${boot.stderr}\n`,
    )
    return 1
  }
  process.stdout.write(
    `agentproto daemon: loaded via launchd. Tail logs: agentproto daemon logs\n`,
  )
  return 0
}

async function runUninstall(): Promise<number> {
  const p = paths()
  const target = `gui/${process.getuid?.() ?? 0}/${LABEL}`
  const out = await launchctl(["bootout", target])
  if (out.code !== 0 && !/No such process/i.test(out.stderr)) {
    process.stderr.write(
      `agentproto daemon uninstall: launchctl bootout failed (exit ${out.code})\n${out.stderr}\n`,
    )
  }
  try {
    await fs.unlink(p.plist)
    process.stdout.write(`agentproto daemon: removed ${p.plist}\n`)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT") {
      process.stdout.write(`agentproto daemon: ${p.plist} already absent\n`)
    } else {
      process.stderr.write(
        `agentproto daemon uninstall: failed to remove plist: ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      )
      return 1
    }
  }
  return 0
}

/** What `/health` reports about the RUNNING daemon (plus the url we probed). */
export interface DaemonHealthInfo {
  url: string
  /** The agentproto home the daemon serves (absent on an older daemon). */
  home?: string | null
  version?: string | null
  /** Build identity of the running binary — see the runtime's meta.build. */
  build?: { sha?: string; builtAt?: string; source?: string; release?: string } | null
  pid?: number
  node?: string
  entry?: string | null
  /** The PATH the daemon captured at start (recap B4) — `null` when the
   *  daemon predates the field or runs with no PATH at all. */
  path?: string | null
  workspace?: string
  uptimeMs?: number
  /** Whether the daemon could write its registry entry (absent on an older daemon). `code` is the error code when it could not. */
  daemonRegistry?: { ok: boolean; code?: string }
  /** Message-delivery warnings (absent on an older daemon), e.g. a bypassPermissions
   *  Claude Code receiver that holds wakes until `crossSessionInbound` is `accept`. */
  warnings?: { kind: string; sessionId: string; message: string }[]
  /** Sandbox-session restart bookkeeping — absent on a daemon that predates
   *  detach-on-shutdown. `attached` is what a restart now would detach (the
   *  box keeps running); `reattach` is how the booted daemon's reattach pass
   *  is going. */
  sandboxSessions?: {
    attached: number
    reattach: {
      detachedAtBoot: number
      reattached: number
      gone: number
      failed: number
      /** Rows detached at boot belonging to a workspace bucket this daemon
       *  does not serve. Absent on a daemon predating the field. */
      unserved?: number
      pending: number
    }
  }
}

/**
 * Wall-clock cap on `restart`'s wait for the booted daemon's reattach pass:
 * the runtime's per-row deadline (30s, `DEFAULT_REATTACH_TIMEOUT_MS` in
 * `@agentproto/runtime`) plus a margin for rows beyond the default
 * concurrency. Replaces the old `120 × 500ms poll + 800ms fetch` budget
 * (~2.5 min of silence). Past this the CLI stops waiting — the pass keeps
 * running inside the daemon and `agentproto daemon status` shows the tally.
 */
export const REATTACH_WAIT_DEFAULT_MS = 60_000

/** After a restart: announce the reattach pass immediately, wait (bounded) for
 *  the booted daemon's pass to settle, then summarise it. Returns "" when
 *  nothing was detached. Detach, not kill: the provider box and its agent keep
 *  running while the daemon is down, and the next boot re-attaches to the same
 *  session ids. */
export async function awaitSandboxReattach(
  health: HealthFetchFn,
  detachedBefore: number,
  initial: DaemonHealthInfo | null,
  maxWaitMs = REATTACH_WAIT_DEFAULT_MS,
  pollMs = 500,
): Promise<string> {
  const initialReattach = initial?.sandboxSessions?.reattach
  const initialUnserved = initialReattach?.unserved ?? 0
  // Rows this daemon does not serve are not its pass to wait on — the daemon
  // that owns their bucket resolves them. Excluded from the wait, the tally
  // denominator, and "still pending"; surfaced as their own note at the end.
  const detached = initialReattach
    ? Math.max(0, initialReattach.detachedAtBoot - initialUnserved)
    : detachedBefore
  if (detached <= 0 && initialUnserved <= 0) return ""
  // Say what is happening NOW — the old pass sat silent for its whole budget.
  if (detached > 0 && initialReattach?.pending !== 0) {
    process.stdout.write(
      `  sandbox:   re-attaching ${detached} sandbox session${detached === 1 ? "" : "s"}…\n`,
    )
  }
  const deadline = Date.now() + Math.max(0, maxWaitMs)
  let info = initial
  for (;;) {
    const r = info?.sandboxSessions?.reattach
    if (r && r.pending === 0) break
    if (Date.now() >= deadline) break
    await new Promise(res => setTimeout(res, pollMs))
    info = (await health()) ?? info
  }
  const r = info?.sandboxSessions?.reattach
  if (!r) {
    return `  sandbox:   ${detached} detached; re-attach status unavailable\n`
  }
  const unserved = r.unserved ?? 0
  const total = Math.max(0, r.detachedAtBoot - unserved)
  const extras = [
    r.gone > 0 ? `${r.gone} gone` : "",
    r.failed > 0 ? `${r.failed} unreachable` : "",
    r.pending > 0 ? `${r.pending} still pending` : "",
  ].filter(Boolean)
  let out = ""
  if (total > 0) {
    out +=
      `  sandbox:   re-attached ${r.reattached}/${total} sandbox session${total === 1 ? "" : "s"}` +
      `${extras.length > 0 ? ` (${extras.join(", ")})` : ""}\n`
  }
  if (r.pending > 0) {
    // Out of budget: the pass is still running in the daemon — say so and say
    // where to watch it instead of leaving a bare "pending" hanging.
    out += `  sandbox:   re-attach pass continues in the daemon — check \`agentproto daemon status\`\n`
  }
  if (unserved > 0) {
    out += `  sandbox:   ${unserved} detached row${unserved === 1 ? "" : "s"} belong to other workspaces (not served by this daemon)\n`
  }
  return out
}

/**
 * The `sandbox:` tally line for `daemon status` — attached sessions plus the
 * boot reattach progress when the daemon reports one. `null` when there is
 * nothing sandbox-related to show.
 */
export function renderSandboxTally(
  sessions: NonNullable<DaemonHealthInfo["sandboxSessions"]>,
): string | null {
  if (sessions.attached <= 0 && sessions.reattach.detachedAtBoot <= 0) return null
  const parts = [`${sessions.attached} attached`]
  const r = sessions.reattach
  // Rows another daemon owns are not this daemon's to resolve or wait on —
  // exclude them from the tally denominator and from "still pending" (the
  // health `pending` already does), and note them on their own line.
  const unserved = r.unserved ?? 0
  const total = Math.max(0, r.detachedAtBoot - unserved)
  if (total > 0) {
    const extras = [
      r.gone > 0 ? `${r.gone} gone` : "",
      r.failed > 0 ? `${r.failed} unreachable` : "",
      r.pending > 0 ? `${r.pending} still pending` : "",
    ].filter(Boolean)
    parts.push(
      `re-attached ${r.reattached}/${total} sandbox session${total === 1 ? "" : "s"}` +
        `${extras.length > 0 ? ` (${extras.join(", ")})` : ""}`,
    )
  }
  let out = `  sandbox:   ${parts.join(" · ")}\n`
  if (unserved > 0) {
    out += `  sandbox:   ${unserved} detached row${unserved === 1 ? "" : "s"} belong to other workspaces (not served by this daemon)\n`
  }
  return out
}

/** " (workspace abc1234, built …)" — or "" when the daemon predates the
 *  `build` field. Shared by `start` and `status` so both render the same. */
export function renderBuild(build: DaemonHealthInfo["build"]): string {
  if (!build) return ""
  const parts = [
    build.source,
    build.sha || undefined,
    build.builtAt ? `built ${build.builtAt}` : undefined,
    build.release ? `counts as ${build.release}` : undefined,
  ].filter((p): p is string => typeof p === "string" && p.length > 0)
  return parts.length > 0 ? ` (${parts.join(", ")})` : ""
}

/**
 * The `release:` line for `daemon status` — same release-check logic the VS
 * Code indicator uses (WP-A/WP-C fold). Returns one of:
 *  - `up to date`       — this install is current.
 *  - `v<latest> available` — a newer `@agentproto/cli` is out.
 *  - `unknown`          — couldn't reach npm / no cache (offline-safe).
 */
export async function renderReleaseStatus(
  localVersion: string | null,
  buildSource: ReleaseBuildSource,
  check?: (opts: { localVersion: string | null; buildSource: ReleaseBuildSource }) => Promise<ReleaseCheckView>,
): Promise<string> {
  if (!localVersion) return "unknown"
  const view = check
    ? await check({ localVersion, buildSource })
    : await runReleaseCheck({ localVersion, buildSource, ttlMs: 60 * 60 * 1000 })
  switch (view.state) {
    case "behind":
      return view.latest ? `v${view.latest} available` : "unknown"
    case "workspace":
      // A workspace install: a newer release still means "rebuild required",
      // decided by the same version comparison as the shared logic.
      return view.latest && compareVersions(view.latest, localVersion) > 0
        ? `v${view.latest} available`
        : "up to date"
    case "current":
      return "up to date"
    default:
      return "unknown"
  }
}

/** Single `/health` attempt against the configured bind/port — null when
 *  unreachable. Injectable so the lifecycle tests never hit the network. */
export type HealthFetchFn = () => Promise<DaemonHealthInfo | null>

/** Injectable config + fetch for {@link fetchHealth} — the read-only
 *  `doctor` probe passes its own; defaults are the real ones. */
export interface FetchHealthDeps {
  config?: AgentprotoConfig
  fetchImpl?: typeof fetch
}

/** One `/health` attempt against `url` (a `http://host:port` base) — null
 *  when unreachable. Shared by {@link fetchHealth} and the stop summary of a
 *  daemon addressed by its registry URL. */
async function fetchHealthAt(
  url: string,
  doFetch: typeof fetch = fetch,
): Promise<DaemonHealthInfo | null> {
  try {
    const res = await doFetch(`${url}/health`, { signal: AbortSignal.timeout(800) })
    if (!res.ok) return null
    const body = (await res.json()) as Omit<DaemonHealthInfo, "url">
    return { ...body, url }
  } catch {
    return null
  }
}

export async function fetchHealth(deps: FetchHealthDeps = {}): Promise<DaemonHealthInfo | null> {
  const cfg = deps.config ?? (await loadConfig())
  const doFetch = deps.fetchImpl ?? fetch
  let port = cfg.daemon?.port ?? 18790
  try {
    port = resolveDaemonPort({
      env: process.env,
      ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}),
    }).port
  } catch {
    /* invalid env override: fall back to config/default for the probe */
  }
  const bind = cfg.daemon?.bind ?? "127.0.0.1"
  const host = bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return fetchHealthAt(`http://${urlHost}:${port}`, doFetch)
}

export async function waitForHealth(
  health: HealthFetchFn,
  attempts: number,
  delayMs: number,
): Promise<DaemonHealthInfo | null> {
  for (let i = 0; i < attempts; i++) {
    const info = await health()
    if (info) return info
    if (i < attempts - 1) await new Promise(r => setTimeout(r, delayMs))
  }
  return null
}

/**
 * Like {@link waitForHealth}, but rejects a `/health` answer carrying
 * `stalePid`: right after a kickstart the outgoing daemon still answers for a
 * few seconds while it drains, and its pid must not be mistaken for the boot
 * we asked for. `stalePid` null (nothing answered before) accepts any daemon;
 * a daemon that predates the `pid` field is accepted too (nothing to compare).
 */
export async function waitForFreshHealth(
  health: HealthFetchFn,
  attempts: number,
  delayMs: number,
  stalePid: number | null,
  sleep: SleepFn = defaultSleep,
): Promise<DaemonHealthInfo | null> {
  for (let i = 0; i < attempts; i++) {
    const info = await health()
    if (info && (stalePid === null || info.pid === undefined || info.pid !== stalePid)) {
      return info
    }
    if (i < attempts - 1) await sleep(delayMs)
  }
  return null
}

function tilde(p: string | null | undefined): string {
  if (!p) return "?"
  const home = homedir()
  return p.startsWith(home) ? "~" + p.slice(home.length) : p
}

/** The post-start/restart info block: what booted, where its bin lives,
 *  where it serves, where it logs. */
export function printLifecycleInfo(verb: string, info: DaemonHealthInfo | null): void {
  const p = paths()
  if (!info) {
    process.stdout.write(
      `agentproto daemon: ${verb} (not answering /health yet — check \`agentproto daemon logs\`)\n`,
    )
    return
  }
  process.stdout.write(
    `agentproto daemon: ${verb}\n` +
      `  version:   ${info.version ?? "?"}${renderBuild(info.build)} · pid ${info.pid ?? "?"} · up ${humaniseUptime(info.uptimeMs ?? 0)}\n` +
      `  bin:       ${tilde(info.node)} ${tilde(info.entry)}\n` +
      `  url:       ${info.url}\n` +
      `  workspace: ${tilde(info.workspace)}\n` +
      `  logs:      ${tilde(p.log)}\n`,
  )
}

// ---------------------------------------------------------------------------
// PATH self-heal
//
// `install` bakes the plist's EnvironmentVariables.PATH from whatever PATH
// the `agentproto daemon install` invocation happened to have — captured
// ONCE. A CLI installed afterwards (e.g. `uv tool install mistral-vibe`,
// landing in ~/.local/bin via a line sourced only for interactive shells)
// is invisible to the daemon forever, even across `daemon restart`, because
// `kickstart` alone never re-renders the plist. The fix: recompute PATH and
// rewrite the plist BEFORE every `start`/`restart` kickstart, so the daemon
// self-heals without requiring a manual `uninstall` + `install`.
// ---------------------------------------------------------------------------

/** Extra bin dirs that commonly aren't picked up even by a login-shell probe
 *  (e.g. a shell profile that only conditionally sources them). Appended
 *  after the probed PATH, deduped, existing entries win. */
export const EXTRA_PATH_DIRS: readonly string[] = [
  "~/.local/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "~/.cargo/bin",
]

/** The extra dirs that make sense on a given platform: Windows keeps only the
 *  home-relative ones (`/opt/homebrew/bin`, `/usr/local/bin` are POSIX
 *  absolute paths that mean nothing in a `;`-joined Windows PATH). */
export function extraPathDirsFor(platform: NodeJS.Platform): readonly string[] {
  if (platform !== "win32") return EXTRA_PATH_DIRS
  return EXTRA_PATH_DIRS.filter(dir => dir.startsWith("~/"))
}

function expandTilde(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p
}

/**
 * Dedup a PATH-list (order-preserving, first occurrence wins), then append
 * any of `extraDirs` not already present. Pure — no I/O — this is the
 * unit-testable core of the self-heal. `separator` is `:` on POSIX and `;` on
 * Windows (`path.delimiter` of the target platform); callers pick the extra
 * dirs per platform (`extraPathDirsFor`).
 */
export function computeDaemonPath(
  basePath: string,
  extraDirs: readonly string[] = EXTRA_PATH_DIRS,
  separator: string = ":",
): string {
  const seen = new Set<string>()
  const parts: string[] = []
  const push = (dir: string) => {
    if (dir && !seen.has(dir)) {
      seen.add(dir)
      parts.push(dir)
    }
  }
  for (const raw of basePath.split(separator)) push(raw)
  for (const dir of extraDirs) push(expandTilde(dir))
  return parts.join(separator)
}

/** Only rewrite the plist when the computed PATH actually differs from
 *  what's currently there — avoids `bootout`/`bootstrap` churn on every
 *  restart when nothing changed. `currentPath` is `null` when the plist
 *  doesn't exist yet or has no PATH entry (never mid-way "needs a refresh"
 *  in that case — there's nothing installed to refresh). */
export function pathNeedsRefresh(currentPath: string | null, freshPath: string): boolean {
  return currentPath !== null && currentPath !== freshPath
}

/** Pull the PATH out of `cmd /d /c set PATH` output. `set PREFIX` (no `=`)
 *  lists EVERY variable starting with PREFIX, so the output also carries
 *  `PATHEXT=...` (and any other `PATH*` variable) on essentially every
 *  Windows machine. Select the single `PATH=` line; the rest is ignored.
 *  Pure — unit-tested with a `PATH=...\r\nPATHEXT=...` fixture. */
export function parseCmdSetPath(stdout: string): string | null {
  const line = stdout.split(/\r?\n/).find(l => /^PATH=/i.test(l))
  if (!line) return null
  const value = line.slice("PATH=".length).trim()
  return value || null
}

/** Injectable probe for the login-shell PATH — mirrors {@link LaunchctlFn}
 *  so tests can stub it without spawning a real shell. `null` means the
 *  probe failed/timed out/returned nothing usable. */
export type ShellProbeFn = () => Promise<string | null>

/**
 * Spawn a login shell and capture `$PATH` the way an interactive terminal
 * would see it — profile-sourced dirs like `~/.local/bin` from
 * `uv tool install` included. `process.env.PATH` of the CLI invocation itself
 * is deliberately NOT used here: a script or non-interactive caller (cron,
 * another tool, launchd itself) can have a minimal PATH, which is exactly
 * today's staleness bug in miniature.
 *
 * POSIX: `$SHELL` (falling back to `/bin/zsh` on macOS, `/bin/sh` elsewhere)
 * with `-lc`. Windows has no `-lc`: cmd.exe runs `set PATH`, which prints the
 * user + machine PATH of the logon session as `PATH=<value>` (parsed by
 * {@link parseCmdSetPath}, never echoed through `%PATH%` expansion).
 *
 * Returns `null` on spawn error, non-zero exit, empty output, or timeout so
 * the caller can fall back to `process.env.PATH` instead of crashing.
 */
export function probeLoginShellPath(
  timeoutMs = 3000,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  // Windows: `set PATH` (no `%PATH%` echo) so cmd never re-parses the value —
  // a PATH entry with cmd metacharacters (`C:\R&D\bin`) is printed verbatim
  // instead of being expanded into the command line. `set PATH` prints
  // `PATH=<value>`; the parser below strips the prefix.
  const [cmd, args] =
    platform === "win32"
      ? [process.env.ComSpec || "cmd.exe", ["/d", "/c", "set PATH"]]
      : [
          process.env.SHELL && process.env.SHELL.trim() !== ""
            ? process.env.SHELL
            : platform === "darwin"
              ? "/bin/zsh"
              : "/bin/sh",
          ["-lc", 'echo -n "$PATH"'],
        ]
  return new Promise(resolve => {
    let settled = false
    const finish = (result: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, timeoutMs)
    let stdout = ""
    child.stdout?.setEncoding("utf8").on("data", c => (stdout += c))
    child.on("error", () => finish(null))
    child.on("exit", code => {
      const value = platform === "win32" ? parseCmdSetPath(stdout) : stdout.trim()
      finish(code === 0 && value ? value : null)
    })
  })
}

/** Probe the login shell for PATH (falling back to `process.env.PATH` on
 *  failure) and run it through {@link computeDaemonPath}. The separator and
 *  the fallback default follow the target platform, so a Windows daemon keeps
 *  `;`-separated PATH entries intact.
 */
export async function computeFreshDaemonPath(
  probe: ShellProbeFn = () => probeLoginShellPath(3000, platform),
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const separator = platform === "win32" ? ";" : ":"
  const fallback =
    process.env.PATH ?? (platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin")
  const base = (await probe()) ?? fallback
  return computeDaemonPath(base, extraPathDirsFor(platform), separator)
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

/** Pull the current `EnvironmentVariables.PATH` value back out of a
 *  previously-rendered plist's XML — `null` when the plist has no such key
 *  (shouldn't happen for a plist we wrote, but be defensive). */
export function extractPlistPathValue(xml: string): string | null {
  const m = xml.match(/<key>PATH<\/key><string>([^<]*)<\/string>/)
  return m && m[1] !== undefined ? xmlUnescape(m[1]) : null
}

const LAUNCHCTL_TRANSIENT_BUSY_CODE = 37
/** launchd's "Input/output error" while a just-booted-out job is still being
 *  torn down: bootstrap lands before launchd finished the removal. Same
 *  transient family as 37, just a different errno. */
const LAUNCHCTL_TRANSIENT_IO_CODE = 5
const LAUNCHCTL_MISSING_JOB_CODE = 113
const LAUNCHCTL_JOB_REMOVAL_POLL_MS = 250
const LAUNCHCTL_JOB_REMOVAL_TIMEOUT_MS = 10_000
/** Total bootstrap/kickstart attempts on a transient code (5 or 37). */
const LAUNCHCTL_TRANSIENT_ATTEMPTS = 5
/** Back-off multiplier between transient attempts: 250ms, 500ms, 1s, 2s. */
const LAUNCHCTL_TRANSIENT_BACKOFF = 2

type SleepFn = (ms: number) => Promise<void>

const defaultSleep: SleepFn = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** launchd codes that mean "try again in a moment", not "this will never load":
 *  37 = operation already in progress, 5 = I/O error during a removal. */
function isTransientLaunchctlCode(code: number): boolean {
  return code === LAUNCHCTL_TRANSIENT_BUSY_CODE || code === LAUNCHCTL_TRANSIENT_IO_CODE
}

/** Delay before the retry following `attempt` (1-based), growing by `factor`. */
function transientRetryDelay(attempt: number, factor: number): number {
  return LAUNCHCTL_JOB_REMOVAL_POLL_MS * factor ** (attempt - 1)
}

function isMissingLaunchdJob(result: LaunchctlResult): boolean {
  return (
    result.code === LAUNCHCTL_MISSING_JOB_CODE ||
    /No such process|Could not find service|service not found/i.test(result.stderr)
  )
}

async function waitForLaunchdJobAbsent(opts: {
  run: LaunchctlFn
  target: string
  sleep?: SleepFn
  now?: () => number
  timeoutMs?: number
}): Promise<boolean> {
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? Date.now
  const deadline = now() + (opts.timeoutMs ?? LAUNCHCTL_JOB_REMOVAL_TIMEOUT_MS)
  while (true) {
    const probe = await opts.run(["print", opts.target])
    if (probe.code !== 0) return true
    if (now() >= deadline) return false
    await sleep(LAUNCHCTL_JOB_REMOVAL_POLL_MS)
  }
}

interface RefreshPlistPathOpts {
  plistPath: string
  /** Raw XML of the currently-installed plist, or `null` if there isn't
   *  one (nothing to refresh — `kickstart` will fail with its own
   *  "run install first" hint). */
  currentXml: string | null
  fullArgv: string[]
  logPath: string
  freshPath: string
  run: LaunchctlFn
  writeFile?: (path: string, data: string) => Promise<void>
  /** Sink for the one-line Node mismatch notice; defaults to stdout. */
  write?: (text: string) => void
  /** WorkingDirectory to render. */
  workingDirectory: string
  /** Extra env vars to render (daemon.env). */
  env?: Record<string, string>
  /** Test seam for waiting out a transient launchd removal. */
  sleep?: SleepFn
  /** Test seam for the removal deadline. */
  now?: () => number
  /** Test seam for the transient retry back-off factor (default 2). */
  retryBackoff?: number
  /** Test seam for the number of bootstrap attempts on transient codes. */
  retryAttempts?: number
  /** Outgoing daemon pid: after `bootout`, wait for this process to finish
   *  its clean shutdown before bootstrapping the replacement job. A slow
   *  daemon still tearing down sessions must not cause bootstrap to fail. */
  oldPid?: number | null
  /** Test seam for checking whether the outgoing daemon is still alive. */
  isPidAlive?: (pid: number) => boolean
  /** Test seam for the outgoing-pid wait deadline. */
  oldPidWaitTimeoutMs?: number
}

/**
 * Core gating + action for the service-definition self-heal: given the
 * plist's current XML and a freshly-computed PATH + current config, rewrite
 * (via {@link renderPlist}) and re-bootstrap when the rendered plist differs
 * from the one on disk. This reloads both PATH changes and config/env changes.
 * Returns whether it rewrote.
 */
export async function refreshPlistPathIfNeeded(opts: RefreshPlistPathOpts): Promise<boolean> {
  if (opts.currentXml === null) return false

  // Keep the Node binary the service is already installed with. `install` is
  // the deliberate way to repoint it; a PATH self-heal must not silently
  // swap the daemon onto whatever `node` this CLI happens to resolve.
  const installedNode = extractPlistNodeBinary(opts.currentXml)
  if (installedNode && installedNode !== process.execPath) {
    const write = opts.write ?? ((text: string) => process.stdout.write(text))
    write(
      `agentproto daemon: the service runs Node ${installedNode}, keeping it; current Node is ` +
        `${process.execPath} (run \`agentproto daemon install\` to switch).\n`,
    )
  }

  const fullArgv =
    installedNode && installedNode !== opts.fullArgv[0]
      ? [installedNode, ...opts.fullArgv.slice(1)]
      : opts.fullArgv

  const plist = renderPlist({
    label: LABEL,
    fullArgv,
    logPath: opts.logPath,
    path: opts.freshPath,
    workingDirectory: opts.workingDirectory,
    env: opts.env,
  })
  if (plist === opts.currentXml) return false
  const writeFile = opts.writeFile ?? writePlist
  await writeFile(opts.plistPath, plist)

  // Re-bootstrap so the running launchd job picks up the rewritten plist —
  // `kickstart` alone reloads the PROGRAM, not the job DEFINITION. Mirrors
  // `runInstall`'s bootout-then-bootstrap sequence.
  const uid = process.getuid?.() ?? 0
  const target = `gui/${uid}/${LABEL}`
  const write = opts.write ?? ((t: string) => process.stdout.write(t))
  const writeErr = (msg: string) => process.stderr.write(msg)

  const bootout = await opts.run(["bootout", target])
  if (bootout.code === LAUNCHCTL_TRANSIENT_BUSY_CODE) {
    const gone = await waitForLaunchdJobAbsent({
      run: opts.run,
      target,
      sleep: opts.sleep,
      now: opts.now,
    })
    if (!gone) {
      writeErr(
        `agentproto daemon: launchctl bootout is still in progress for ${target} after ${LAUNCHCTL_JOB_REMOVAL_TIMEOUT_MS / 1000}s; not reloading the service\n${bootout.stderr || bootout.stdout}`.trimEnd() +
          "\n",
      )
      return false
    }
  } else if (bootout.code !== 0 && !isMissingLaunchdJob(bootout)) {
    // Unexpected bootout failure: continue to bootstrap, which will report a
    // definitive error if the job is still loaded.
    writeErr(
      `agentproto daemon: launchctl bootout exited ${bootout.code} for ${target}; attempting bootstrap anyway\n${bootout.stderr || bootout.stdout}`.trimEnd() +
        "\n",
    )
  }

  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? Date.now
  // `bootout` only asks launchd to stop the old job; the daemon process can
  // still be finishing its synchronous session teardown. Wait (bounded) for
  // the old pid to disappear so `bootstrap` doesn't race a process still
  // holding the port, then fall through to the transient bootstrap retries.
  if (typeof opts.oldPid === "number" && opts.oldPid > 1) {
    const alive = opts.isPidAlive ?? isPidAlive
    const deadline = now() + (opts.oldPidWaitTimeoutMs ?? LAUNCHCTL_JOB_REMOVAL_TIMEOUT_MS)
    while (alive(opts.oldPid) && now() < deadline) {
      await sleep(LAUNCHCTL_JOB_REMOVAL_POLL_MS)
    }
  }

  // `bootstrap` can race the tail of the bootout: launchd answers 37 (busy) or
  // 5 (I/O error) until the old job is really gone. Retry both with a growing
  // delay, bounded; a definitive failure is still reported below.
  const retryBackoff = opts.retryBackoff ?? LAUNCHCTL_TRANSIENT_BACKOFF
  const retryAttempts = opts.retryAttempts ?? LAUNCHCTL_TRANSIENT_ATTEMPTS
  const bootstrap = () => opts.run(["bootstrap", `gui/${uid}`, opts.plistPath])
  let boot = await bootstrap()
  for (let attempt = 1; isTransientLaunchctlCode(boot.code) && attempt < retryAttempts; attempt++) {
    if (boot.code === LAUNCHCTL_TRANSIENT_BUSY_CODE) {
      const gone = await waitForLaunchdJobAbsent({
        run: opts.run,
        target,
        sleep: opts.sleep,
        now: opts.now,
      })
      if (!gone) {
        writeErr(
          `agentproto daemon: launchctl bootstrap is still blocked by an in-progress removal for ${target} after ${LAUNCHCTL_JOB_REMOVAL_TIMEOUT_MS / 1000}s\n${boot.stderr || boot.stdout}`.trimEnd() +
            "\n",
        )
        return false
      }
    }
    await sleep(transientRetryDelay(attempt, retryBackoff))
    boot = await bootstrap()
  }
  if (boot.code !== 0) {
    writeErr(
      `agentproto daemon: launchctl bootstrap failed (exit ${boot.code}) for ${target}\n${boot.stderr || boot.stdout}`.trimEnd() +
        "\n",
    )
    return false
  }

  write(`agentproto daemon: reloaded launchd job (service definition updated)\n`)
  return true
}

/** Real wiring for {@link refreshPlistPathIfNeeded}: reads the actual plist
 *  off disk, probes a real login shell, reloads config for the argv. Never
 *  throws — this is best-effort and must never block a `start`/`restart`. */
export async function selfHealDaemonPath(
  run: LaunchctlFn,
  opts: { beforePid?: number | null } = {},
): Promise<boolean> {
  try {
    const p = paths()
    let currentXml: string | null
    try {
      currentXml = await fs.readFile(p.plist, "utf8")
    } catch {
      currentXml = null
    }
    if (currentXml === null) return false

    const [freshPath, cfg] = await Promise.all([computeFreshDaemonPath(), loadConfig()])
    return await refreshPlistPathIfNeeded({
      plistPath: p.plist,
      currentXml,
      fullArgv: [...p.argv, ...buildServeArgv(cfg)],
      logPath: p.log,
      freshPath,
      run,
      workingDirectory: cfg.daemon?.workspace ?? (process.env.HOME ?? homedir()),
      env: daemonServiceEnv(cfg),
      oldPid: opts.beforePid ?? null,
    })
  } catch {
    return false
  }
}

/** Injectable sync step ahead of `kickstart` — see the PATH self-heal
 *  section above. `beforePid` is the outgoing daemon's pid when known. */
export type PathSyncFn = (
  run: LaunchctlFn,
  opts?: { beforePid?: number | null },
) => Promise<boolean>

function formatKickstartFailure(verb: "start" | "restart", out: LaunchctlResult): string {
  const detail = out.stderr || out.stdout || `launchctl exited ${out.code}`
  if (out.code === LAUNCHCTL_MISSING_JOB_CODE) {
    return (
      `agentproto daemon ${verb}: launchd job is not loaded (exit ${out.code})\n${detail}\n` +
        `  Run \`agentproto daemon install\` first.\n`
    )
  }
  if (isTransientLaunchctlCode(out.code)) {
    return (
      `agentproto daemon ${verb}: launchd reported a transient state (exit ${out.code})\n${detail}\n` +
      `  Try again in a moment. If it persists, run \`agentproto daemon install\`.\n`
    )
  }
  return (
    `agentproto daemon ${verb}: ${detail} (exit ${out.code})\n` +
    `  Run \`agentproto daemon install\` first.\n`
  )
}

async function kickstartLaunchdService(opts: {
  run: LaunchctlFn
  target: string
  plistPath: string
  force: boolean
  sleep?: SleepFn
}): Promise<LaunchctlResult> {
  const uid = process.getuid?.() ?? 0
  const args = opts.force ? ["kickstart", "-k", opts.target] : ["kickstart", opts.target]
  const sleep = opts.sleep ?? defaultSleep

  let out = await opts.run(args)

  if (out.code === LAUNCHCTL_MISSING_JOB_CODE) {
    // Job not loaded: bootstrap the existing plist, then retry kickstart once.
    const boot = await opts.run(["bootstrap", `gui/${uid}`, opts.plistPath])
    if (boot.code === 0) {
      out = await opts.run(args)
    } else {
      return {
        code: out.code,
        stdout: out.stdout,
        stderr:
          (out.stderr || out.stdout || `launchctl exited ${out.code}`) +
          `\nbootstrap recovery failed (exit ${boot.code}): ${boot.stderr || boot.stdout || "unknown error"}`,
      }
    }
  }

  // Same transient family as the bootstrap retry above (37 busy, 5 I/O):
  // back off and try again, bounded.
  for (let attempt = 1; isTransientLaunchctlCode(out.code) && attempt < LAUNCHCTL_TRANSIENT_ATTEMPTS; attempt++) {
    await sleep(transientRetryDelay(attempt, LAUNCHCTL_TRANSIENT_BACKOFF))
    out = await opts.run(args)
  }

  return out
}

/**
 * `start` — idempotent launch. `kickstart` WITHOUT `-k` asks launchd to start
 * the service if it isn't running and is a no-op if it already is; it never
 * kills a healthy daemon. Pairs with the crash-only `KeepAlive` in
 * {@link renderPlist} and the idempotent `serve` preflight: a re-`start` won't
 * fight an incumbent, so a hand-relaunch or a `RunAtLoad` respawn settles
 * cleanly instead of crash-looping on the port. Use `restart` to force-cycle.
 */
export async function runStart(
  run: LaunchctlFn = launchctl,
  health: HealthFetchFn = fetchHealth,
  probeAttempts = 20,
  syncPath: PathSyncFn = selfHealDaemonPath,
  guardNode: NodeGuardFn = guardInstalledLaunchdNode,
  sleep: SleepFn = (ms) => new Promise<void>(r => setTimeout(r, ms)),
): Promise<number> {
  const nodeRefusal = await guardNode()
  if (nodeRefusal !== null) return nodeRefusal
  // Probe BEFORE the reload: a reload can already boot the new daemon, and
  // that new pid must not be mistaken for the outgoing one (it would then be
  // rejected forever as "stale"). Whatever answered before the reload is the
  // only pid we know to be old.
  const before = await health().catch(() => null)
  const beforePid = before?.pid ?? null
  const reloaded = await syncPath(run, { beforePid }).catch(() => false)
  const target = `gui/${process.getuid?.() ?? 0}/${LABEL}`

  // If the daemon answering before was the launchd job's own process, it is
  // already healthy: `start` is idempotent and must leave it alone (no kick,
  // no kill). A daemon that answers but is NOT that process is a leftover
  // (e.g. still draining after SIGTERM) and its pid proves nothing.
  if (!reloaded && beforePid !== null) {
    const jobPid = parseLaunchdJobPid((await run(["print", target])).stdout)
    if (jobPid === beforePid) {
      printLifecycleInfo("already running", before)
      return 0
    }
  }

  const out = await kickstartLaunchdService({
    run,
    target,
    plistPath: paths().plist,
    force: false,
    sleep,
  })
  if (out.code !== 0) {
    process.stderr.write(formatKickstartFailure("start", out))
    return out.code
  }
  let booted = await waitForFreshHealth(health, probeAttempts, 300, beforePid, sleep)
  if (!booted && beforePid !== null) {
    // One last look, so the failure can say WHICH state we are in instead of
    // always blaming a stale daemon: it may have exited already.
    const last = await health().catch(() => null)
    if (last && last.pid !== undefined && last.pid !== beforePid) {
      booted = last
    } else {
      // Do not print the old daemon's info as a successful start.
      const stale = last?.pid === beforePid ? "still answering" : "is gone"
      process.stderr.write(
        `agentproto daemon start: no new daemon answered /health after kickstart ` +
          `(previous pid ${beforePid}${before?.uptimeMs !== undefined ? `, up ${humaniseUptime(before.uptimeMs)}` : ""} ${stale})\n` +
          `  Check \`agentproto daemon status\` or \`agentproto daemon logs\`.\n`,
      )
      return 1
    }
  }
  printLifecycleInfo("started", booted)
  return 0
}

/**
 * `restart` — force-cycle. `kickstart -k` kills the running daemon (if any)
 * and relaunches it. This is the clean replacement for `pnpm killport 18790`:
 * a supervised restart that goes through launchd rather than SIGKILLing the
 * port out from under it.
 */
export async function runRestart(
  run: LaunchctlFn = launchctl,
  health: HealthFetchFn = fetchHealth,
  probeAttempts = 20,
  syncPath: PathSyncFn = selfHealDaemonPath,
  reattachPollMs = 500,
  reattachWaitMs = REATTACH_WAIT_DEFAULT_MS,
  guardNode: NodeGuardFn = guardInstalledLaunchdNode,
  sleep: SleepFn = (ms) => new Promise<void>(r => setTimeout(r, ms)),
): Promise<number> {
  const nodeRefusal = await guardNode()
  if (nodeRefusal !== null) return nodeRefusal
  // Read BEFORE the plist reload / kickstart — the outgoing daemon can't
  // answer afterwards. Its pid is both what the reload waits to disappear
  // before bootstrapping and what `waitForFreshHealth` must refuse once it
  // landed.
  const before = await health().catch(() => null)
  const beforePid = before?.pid ?? null
  const detaching = before?.sandboxSessions?.attached ?? 0
  if (detaching > 0) {
    process.stdout.write(
      `agentproto daemon: ${detaching} sandbox session${detaching === 1 ? "" : "s"} will be detached ` +
        `(box + agent keep running — not killed) and re-attached after boot\n`,
    )
  }
  const reloaded = await syncPath(run, { beforePid }).catch(() => false)
  const target = `gui/${process.getuid?.() ?? 0}/${LABEL}`
  // A successful plist reload already did bootout -> bootstrap and started the
  // replacement job; kickstarting it with -k would immediately kill that fresh
  // daemon. Only the no-reload path needs the force-cycle kickstart.
  if (!reloaded) {
    const out = await kickstartLaunchdService({
      run,
      target,
      plistPath: paths().plist,
      force: true,
      sleep,
    })
    if (out.code !== 0) {
      process.stderr.write(formatKickstartFailure("restart", out))
      return out.code
    }
  }
  const booted = await waitForFreshHealth(health, probeAttempts, 300, beforePid, sleep)
  printLifecycleInfo("restarted", booted)
  const reattachLine = await awaitSandboxReattach(
    health,
    detaching,
    booted,
    reattachWaitMs,
    reattachPollMs,
  )
  if (reattachLine) process.stdout.write(reattachLine)
  return 0
}

// ---------------------------------------------------------------------------
// Detached restart handoff (macOS)
//
// `launchctl bootout` / `kickstart -k` stop the daemon, and the daemon's
// shutdown tears down every session child tree. When `agentproto daemon
// restart` runs inside one of those sessions, the CLI is itself a descendant
// of the daemon: it is SIGTERM/SIGKILLed after `bootout` and before
// `bootstrap`, leaving the launchd job unloaded. Node's SIGTERM handler then
// also tries `ResetStdio()` on a pty/pipe whose peer just closed, tripping
// `node::ResetStdio()`'s fcntl assertion.
//
// The handoff runs the whole restart in a double-spawned process that is
// reparented to launchd/init, in its own session, with `stdio: "ignore"` and
// without the session markers. In a daemon session the foreground CLI waits
// for the worker to be armed and then exits cleanly so the daemon can stop
// it; the worker waits for that exit, then performs the restart and writes
// its output to daemon.log. From a regular terminal the CLI stays and waits
// for the worker's result (printed + exit code) until bootstrap and the new
// daemon pid have completed.
// ---------------------------------------------------------------------------

const SESSION_ID_ENV = "AGENTPROTO_SESSION_ID"
const PARENT_SESSION_ID_ENV = "AGENTPROTO_PARENT_SESSION_ID"
const RESTART_HANDOFF_POLL_MS = 50
const RESTART_HANDOFF_READY_TIMEOUT_MS = 15_000
const RESTART_HANDOFF_RESULT_TIMEOUT_MS = 180_000
const RESTART_PARENT_EXIT_TIMEOUT_MS = 10_000

export interface RestartHandoffTask {
  mode: "wait" | "detached"
  parentPid: number
  readyPath: string
  resultPath: string
  logPath: string
}

export interface RestartHandoffResult {
  code: number
  stdout: string
  stderr: string
}

/** Environment for the detached helper: keep HOME/PATH/config, drop the
 *  session identity so neither the daemon's process sweep nor anything
 *  attributing work to the ended session touches it. */
export function detachedRestartEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env }
  delete out[SESSION_ID_ENV]
  delete out[PARENT_SESSION_ID_ENV]
  return out
}

/** Spawn options for both hops of the detached helper. Exported so tests can
 *  pin the contract: no inherited stdio (the old pty may be closing), own
 *  session (`detached`), sanitized env. */
export function buildRestartHelperSpawnOptions(
  env: NodeJS.ProcessEnv,
  cwd: string,
): {
  cwd: string
  detached: true
  stdio: "ignore"
  env: NodeJS.ProcessEnv
  windowsHide: true
} {
  return {
    cwd,
    detached: true,
    stdio: "ignore",
    env: detachedRestartEnv(env),
    windowsHide: true,
  }
}

/** A CLI that carries a daemon session marker is inside the tree the restart
 *  will tear down, so it hands off and exits instead of waiting on a result
 *  that can never reach it. */
export function restartHandoffMode(env: NodeJS.ProcessEnv = process.env): "wait" | "detached" {
  return env[SESSION_ID_ENV] || env[PARENT_SESSION_ID_ENV] ? "detached" : "wait"
}

export interface RestartLauncherDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  entry?: string
  execPath?: string
  spawn?: typeof spawn
}

/** Hidden sub-verb: middle hop. Spawns the actual worker detached and exits,
 *  so the worker is reparented to launchd/init before it does anything. */
export async function runRestartLauncher(
  taskPath: string,
  deps: RestartLauncherDeps = {},
): Promise<number> {
  const entry = deps.entry ?? process.argv[1]
  if (!entry) return 2
  const spawnFn = deps.spawn ?? spawn
  const options = buildRestartHelperSpawnOptions(deps.env ?? process.env, deps.cwd ?? process.cwd())
  return await new Promise<number>(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawnFn(
        deps.execPath ?? process.execPath,
        [entry, "daemon", RESTART_WORKER_VERB, taskPath],
        options,
      )
    } catch {
      resolve(1)
      return
    }
    let settled = false
    child.once("error", () => {
      if (settled) return
      settled = true
      resolve(1)
    })
    child.once("spawn", () => {
      if (settled) return
      settled = true
      child.unref()
      resolve(typeof child.pid === "number" ? 0 : 1)
    })
  })
}

/** macOS: run the restart with the launchd job loadable even when autostart is off. */
function withLaunchdAutostartLifted<T>(fn: () => Promise<T>): Promise<T> {
  const backend = realBackend("darwin")
  return backend ? backend.withEnabled(fn) : fn()
}

export interface RestartWorkerDeps {
  /** Injectable restart body; defaults to the real {@link runRestart}. */
  runRestart?: () => Promise<number>
  /** Test seams for the two process-lifecycle waits. */
  waitForReparent?: () => Promise<void>
  waitForParentExit?: (pid: number) => Promise<void>
}

function delay(ms: number): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

async function defaultWaitForReparent(): Promise<void> {
  const deadline = Date.now() + 5_000
  while (process.ppid !== 1 && Date.now() < deadline) await delay(10)
}

async function defaultWaitForParentExit(pid: number): Promise<void> {
  const deadline = Date.now() + RESTART_PARENT_EXIT_TIMEOUT_MS
  while (isPidAlive(pid) && Date.now() < deadline) await delay(10)
}

function captureProcessOutput(): {
  stdout: string[]
  stderr: string[]
  restore: () => void
} {
  const stdout: string[] = []
  const stderr: string[] = []
  const origOut = process.stdout.write
  const origErr = process.stderr.write
  const makeWriter = (chunks: string[]): typeof process.stdout.write =>
    ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback
      if (typeof cb === "function") (cb as () => void)()
      return true
    }) as typeof process.stdout.write
  process.stdout.write = makeWriter(stdout)
  process.stderr.write = makeWriter(stderr)
  return {
    stdout,
    stderr,
    restore: () => {
      process.stdout.write = origOut
      process.stderr.write = origErr
    },
  }
}

/** Hidden sub-verb: final worker hop. Reparented to launchd/init and detached
 *  from all session stdio, it executes the full restart and reports back. */
export async function runRestartWorker(
  taskPath: string,
  deps: RestartWorkerDeps = {},
): Promise<number> {
  let task: RestartHandoffTask
  try {
    task = JSON.parse(await fs.readFile(taskPath, "utf8")) as RestartHandoffTask
  } catch {
    return 1
  }
  const appendLog = async (text: string): Promise<void> => {
    if (!text) return
    try {
      await fs.mkdir(dirname(task.logPath), { recursive: true })
      await fs.appendFile(task.logPath, text, "utf8")
    } catch {
      /* best-effort */
    }
  }

  try {
    await (deps.waitForReparent ?? defaultWaitForReparent)()
    await fs.writeFile(task.readyPath, String(process.pid), { mode: 0o600 })
    if (task.mode === "detached") {
      // Let the in-session CLI finish exiting cleanly before the daemon
      // starts tearing down its children. It is no longer in our tree once
      // its pid is gone, and we are already reparented to launchd/init.
      await (deps.waitForParentExit ?? defaultWaitForParentExit)(task.parentPid)
    }

    const captured = captureProcessOutput()
    let code: number
    try {
      code = await (deps.runRestart ?? (() => withLaunchdAutostartLifted(() => runRestart())))()
    } catch (err) {
      captured.stderr.push(
        `agentproto daemon restart: detached worker failed: ${
          err instanceof Error ? err.stack ?? err.message : String(err)
        }\n`,
      )
      code = 1
    } finally {
      captured.restore()
    }
    const stdout = captured.stdout.join("")
    const stderr = captured.stderr.join("")
    if (task.mode === "detached") {
      await appendLog(stdout + stderr)
      if (code !== 0 && !stderr && !stdout) {
        await appendLog(`agentproto daemon restart: detached worker exited ${code}\n`)
      }
      await fs.rm(dirname(taskPath), { recursive: true, force: true }).catch(() => undefined)
    } else {
      const payload: RestartHandoffResult = { code, stdout, stderr }
      const tmp = `${task.resultPath}.tmp`
      await fs.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 })
      await fs.rename(tmp, task.resultPath)
    }
    return 0
  } catch (err) {
    if (task.mode === "detached") {
      await appendLog(
        `agentproto daemon restart: detached worker failed: ${
          err instanceof Error ? err.stack ?? err.message : String(err)
        }\n`,
      )
    }
    return 1
  }
}

export interface RestartDetachedDeps {
  env?: NodeJS.ProcessEnv
  cwd?: string
  entry?: string
  guardNode?: NodeGuardFn
  /** Injectable launcher spawner; default spawns the hidden launcher verb. */
  spawnLauncher?: (taskPath: string) => Promise<number>
  sleep?: SleepFn
  now?: () => number
  pollMs?: number
  readyTimeoutMs?: number
  resultTimeoutMs?: number
  logPath?: string
  tmpDirRoot?: string
}

async function defaultSpawnRestartLauncher(
  taskPath: string,
  env: NodeJS.ProcessEnv,
  entry: string,
  cwd: string,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        process.execPath,
        [entry, "daemon", RESTART_LAUNCHER_VERB, taskPath],
        buildRestartHelperSpawnOptions(env, cwd),
      )
    } catch (err) {
      reject(err)
      return
    }
    let settled = false
    child.once("error", (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.once("spawn", () => {
      if (settled) return
      settled = true
      const pid = child.pid
      child.unref()
      if (typeof pid !== "number") reject(new Error("restart launcher did not spawn"))
      else resolve(pid)
    })
  })
}

async function waitForFile(path: string, opts: {
  timeoutMs: number
  pollMs: number
  sleep: SleepFn
  now: () => number
}): Promise<boolean> {
  const deadline = opts.now() + opts.timeoutMs
  while (true) {
    try {
      await fs.access(path)
      return true
    } catch {
      /* not yet */
    }
    if (opts.now() >= deadline) return false
    await opts.sleep(opts.pollMs)
  }
}

async function waitForResultFile(path: string, opts: {
  timeoutMs: number
  pollMs: number
  sleep: SleepFn
  now: () => number
}): Promise<RestartHandoffResult | null> {
  const deadline = opts.now() + opts.timeoutMs
  while (true) {
    try {
      const raw = await fs.readFile(path, "utf8")
      const parsed = JSON.parse(raw) as RestartHandoffResult
      if (
        typeof parsed?.code === "number" &&
        typeof parsed.stdout === "string" &&
        typeof parsed.stderr === "string"
      ) {
        return parsed
      }
    } catch {
      /* not complete yet */
    }
    if (opts.now() >= deadline) return null
    await opts.sleep(opts.pollMs)
  }
}

/** Foreground `daemon restart` entry for launchd. Hands the sequence to the
 *  detached worker and either waits for its result (regular terminal) or
 *  exits cleanly before the daemon tears down its session (in-session). */
export async function runRestartDetached(opts: RestartDetachedDeps = {}): Promise<number> {
  const env = opts.env ?? process.env
  const nodeRefusal = await (opts.guardNode ?? guardInstalledLaunchdNode)()
  if (nodeRefusal !== null) return nodeRefusal

  const mode = restartHandoffMode(env)
  const sleep = opts.sleep ?? defaultSleep
  const now = opts.now ?? Date.now
  const pollMs = opts.pollMs ?? RESTART_HANDOFF_POLL_MS
  const readyTimeoutMs = opts.readyTimeoutMs ?? RESTART_HANDOFF_READY_TIMEOUT_MS
  const resultTimeoutMs = opts.resultTimeoutMs ?? RESTART_HANDOFF_RESULT_TIMEOUT_MS
  const cwd = opts.cwd ?? process.cwd()
  const entry = opts.entry ?? process.argv[1] ?? ""

  const dir = await fs.mkdtemp(join(opts.tmpDirRoot ?? tmpdir(), "agentproto-restart-"))
  const taskPath = join(dir, "task.json")
  const readyPath = join(dir, "ready")
  const resultPath = join(dir, "result.json")
  const task: RestartHandoffTask = {
    mode,
    parentPid: process.pid,
    readyPath,
    resultPath,
    logPath: opts.logPath ?? paths().log,
  }
  await fs.writeFile(taskPath, JSON.stringify(task), { mode: 0o600 })

  const spawnLauncher =
    opts.spawnLauncher ??
    ((path: string) => defaultSpawnRestartLauncher(path, env, entry, cwd))
  try {
    await spawnLauncher(taskPath)
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    process.stderr.write(
      `agentproto daemon restart: failed to spawn detached restart helper: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    )
    return 1
  }

  const ready = await waitForFile(readyPath, {
    timeoutMs: readyTimeoutMs,
    pollMs,
    sleep,
    now,
  })
  if (!ready) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    process.stderr.write(
      "agentproto daemon restart: detached restart helper did not become ready\n",
    )
    return 1
  }

  if (mode === "detached") {
    // The worker is armed and reparented. Exit cleanly now; it waits for our
    // pid to disappear before booting out/kickstarting the daemon.
    process.stdout.write(
      "agentproto daemon: restart handed off to a detached process; this session will be stopped by the restart\n",
    )
    return 0
  }

  const result = await waitForResultFile(resultPath, {
    timeoutMs: resultTimeoutMs,
    pollMs,
    sleep,
    now,
  })
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  if (!result) {
    process.stderr.write("agentproto daemon restart: detached restart helper timed out\n")
    return 1
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  return result.code
}

/** The lifetime summary printed on `stop` — gathered BEFORE the SIGTERM
 *  (the daemon can't answer afterwards). All fields best-effort. */
export interface DaemonStopStats {
  uptimeMs?: number
  version?: string | null
  sessions?: number
  /** Sandbox sessions this stop detaches (box keeps running) — see `awaitSandboxReattach`. */
  sandboxDetached?: number
  tokensIn?: number
  tokensOut?: number
  unpricedTokens?: number
  spentUsd?: number
}

export type StopStatsFn = () => Promise<DaemonStopStats | null>

/** `/health` for uptime/version, then `/usage/rollup` over exactly the
 *  daemon's own uptime window — sessions with activity + token totals +
 *  the local spend estimate for THIS daemon run, not all history. When
 *  `endpointUrl` is given (a daemon addressed by its registry entry), stats
 *  come from THAT daemon; otherwise from this HOME's configured one. */
export async function gatherStopStats(endpointUrl?: string): Promise<DaemonStopStats | null> {
  const health = endpointUrl ? await fetchHealthAt(endpointUrl) : await fetchHealth()
  if (!health) return null
  const stats: DaemonStopStats = {
    ...(health.uptimeMs !== undefined ? { uptimeMs: health.uptimeMs } : {}),
    version: health.version ?? null,
    ...(health.sandboxSessions?.attached ? { sandboxDetached: health.sandboxSessions.attached } : {}),
  }
  try {
    let baseUrl = endpointUrl ?? null
    if (!baseUrl) {
      const report = await discoverDaemon()
      if (report.found) baseUrl = report.found.url
    }
    if (baseUrl) {
      const windowS = Math.max(1, Math.ceil((health.uptimeMs ?? 0) / 1000))
      const rollup = await httpGetJson<{
        total: { spentUsd: number; tokensIn: number; tokensOut: number; unpricedTokens: number }
        sessionsConsidered: number
      }>(`${baseUrl}/usage/rollup?window=${windowS}s`)
      stats.sessions = rollup.sessionsConsidered
      stats.tokensIn = rollup.total.tokensIn
      stats.tokensOut = rollup.total.tokensOut
      stats.unpricedTokens = rollup.total.unpricedTokens
      stats.spentUsd = rollup.total.spentUsd
    }
  } catch {
    // Usage rollup is decoration on the goodbye line — never block a stop.
  }
  return stats
}

/** `1.2M` / `340k` / `512` — compact token counts for the stop summary. */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

/** The ran/sandbox/activity lines of the `stop` goodbye summary — shared by
 *  the launchd, systemd and pidfile branches so all three report a stop the
 *  same way. `""` when there are no stats. */
export function renderStopStats(stats: DaemonStopStats | null): string {
  if (!stats) return ""
  let msg = `  ran:       ${humaniseUptime(stats.uptimeMs ?? 0)}${stats.version ? ` · v${stats.version}` : ""}\n`
  if (stats.sandboxDetached) {
    msg +=
      `  sandbox:   ${stats.sandboxDetached} sandbox session${stats.sandboxDetached === 1 ? "" : "s"} detached ` +
      `(box + agent keep running — not killed); re-attached on next start\n`
  }
  if (stats.sessions !== undefined) {
    const tokens = `${fmtTokens(stats.tokensIn ?? 0)} in / ${fmtTokens(stats.tokensOut ?? 0)} out tok`
    const unpriced = stats.unpricedTokens ? ` · ${fmtTokens(stats.unpricedTokens)} unpriced` : ""
    const spend = stats.spentUsd !== undefined ? ` · ~$${stats.spentUsd.toFixed(2)} est` : ""
    msg += `  activity:  ${stats.sessions} session${stats.sessions === 1 ? "" : "s"} · ${tokens}${spend}${unpriced}\n`
  }
  return msg
}

export async function runStop(
  run: LaunchctlFn = launchctl,
  gather: StopStatsFn = gatherStopStats,
): Promise<number> {
  // Gather BEFORE killing — a stopped daemon answers nothing.
  const stats = await gather()
  const target = `gui/${process.getuid?.() ?? 0}/${LABEL}`
  const out = await run(["kill", "SIGTERM", target])
  if (out.code !== 0) {
    process.stderr.write(
      `agentproto daemon stop: ${out.stderr || "launchctl exited " + out.code}\n`,
    )
    return out.code
  }
  process.stdout.write("agentproto daemon: SIGTERM sent\n" + renderStopStats(stats))
  return 0
}

/** The `pid = N` line of `launchctl print` output, or null (job not running,
 *  not loaded, or an output format we don't recognise). */
export function parseLaunchdJobPid(stdout: string): number | null {
  const m = stdout.match(/^\s*pid\s*=\s*(\d+)/m)
  return m ? Number(m[1]) : null
}

async function runStatus(): Promise<number> {
  const p = paths()
  const cfg = await loadConfig()
  let port = cfg.daemon?.port ?? 18790
  try {
    port = resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
  } catch {
    /* invalid env override: fall back to config/default for the probe */
  }
  const bind = cfg.daemon?.bind ?? "127.0.0.1"

  // 1. plist installed?
  let plistOk = false
  try {
    await fs.access(p.plist)
    plistOk = true
  } catch {
    /* not installed */
  }

  // 2. launchctl loaded?
  const target = `gui/${process.getuid?.() ?? 0}/${LABEL}`
  const printOut = await launchctl(["print", target])
  const loaded = printOut.code === 0
  // Extract pid (or state) from the print output — best-effort regex
  // so a launchctl output format change doesn't crash us.
  const jobPid = parseLaunchdJobPid(printOut.stdout)
  const stateMatch = printOut.stdout.match(/^\s*state\s*=\s*(\w+)/m)

  // 3. /health probe.
  let health: string | null = null
  let release: string | null = null
  let buildSource: ReleaseBuildSource = null
  let sandboxSessions: DaemonHealthInfo["sandboxSessions"] | undefined
  try {
    const res = await fetch(`http://${bind}:${port}/health`, {
      signal: AbortSignal.timeout(800),
    })
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        workspace?: string
        uptimeMs?: number
        version?: string | null
        build?: DaemonHealthInfo["build"]
        sandboxSessions?: DaemonHealthInfo["sandboxSessions"]
      }
      health =
        `ok${body.version ? ` · v${body.version}` : ""}${renderBuild(body.build)}` +
        ` · workspace=${body.workspace ?? "?"} · up ${humaniseUptime(body.uptimeMs ?? 0)}`
      // Fold the release check (same logic the VS Code indicator uses): state
      // the install channel + whether a newer release exists.
      buildSource = body.build?.source === "workspace" ? "workspace" : "tarball"
      release = await renderReleaseStatus(body.version ?? null, buildSource)
      sandboxSessions = body.sandboxSessions
    } else {
      health = `HTTP ${res.status}`
    }
  } catch {
    health = "unreachable"
  }

  process.stdout.write(
    `agentproto daemon status\n` +
      `  plist:     ${plistOk ? "installed" : "not installed"} (${p.plist})\n` +
      `  launchd:   ${loaded ? "loaded" : "not loaded"}` +
      (jobPid !== null ? ` · pid=${jobPid}` : "") +
      (stateMatch ? ` · state=${stateMatch[1]}` : "") +
      `\n` +
      `  /health:   ${health}  (http://${bind}:${port})\n` +
      (sandboxSessions ? (renderSandboxTally(sandboxSessions) ?? "") : "") +
      `  release:   ${release ?? "unknown"}\n` +
      `  config:    ${CONFIG_FILE_PATH()}\n` +
      `  logs:      ${p.log}\n`,
  )

  // Tail the last 5 lines so users see what the daemon is up to.
  try {
    const buf = await fs.readFile(p.log, "utf8")
    const tail = buf.split("\n").slice(-6).join("\n").trim()
    if (tail) {
      process.stdout.write(`\n  recent logs:\n${indent(tail, "    ")}\n`)
    }
  } catch {
    /* no log yet */
  }
  return plistOk && loaded ? 0 : 1
}

async function runLogs(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { lines: { type: "string", short: "n" } },
  })
  const n = values.lines ? Number.parseInt(values.lines, 10) : 10
  const p = paths()
  try {
    const buf = await fs.readFile(p.log, "utf8")
    const lines = buf.split("\n")
    process.stdout.write(lines.slice(-n - 1).join("\n"))
    if (!buf.endsWith("\n")) process.stdout.write("\n")
  } catch (err) {
    process.stderr.write(
      `agentproto daemon logs: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  // #2062: surface local LLM sidecar start/runtime errors too. The sidecar
  // writes its own log (<workspace>/.agentproto/llm-endpoint-<port>.log) and
  // the daemon log may only contain a short spawn-error line.
  try {
    const cfg = await loadConfig().catch(() => ({} as AgentprotoConfig))
    const health = await fetchHealth({ config: cfg }).catch(() => null)
    const dirs = new Set<string>()
    const pushDir = (workspace: string | null | undefined) => {
      if (!workspace) return
      dirs.add(join(workspace, ".agentproto"))
    }
    pushDir(health?.workspace)
    pushDir(cfg.daemon?.workspace ?? null)
    pushDir(process.env.AGENTPROTO_WORKSPACE ?? null)
    pushDir(homedir())
    const candidates: Array<{ file: string; mtimeMs: number }> = []
    for (const dir of dirs) {
      let entries: string[] = []
      try {
        entries = await fs.readdir(dir)
      } catch {
        continue
      }
      for (const name of entries) {
        if (!/^llm-endpoint-.*\.log$/.test(name)) continue
        const file = join(dir, name)
        try {
          const st = await fs.stat(file)
          if (st.isFile()) candidates.push({ file, mtimeMs: st.mtimeMs })
        } catch {
          /* ignore */
        }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const latest = candidates[0]
    if (latest) {
      const sidecar = await fs.readFile(latest.file, "utf8").catch(() => "")
      const tail = sidecar.split("\n").slice(-n - 1).join("\n").trimEnd()
      if (tail) {
        process.stdout.write(`\n--- llm sidecar logs (${tilde(latest.file)}) ---\n`)
        process.stdout.write(tail)
        if (!tail.endsWith("\n")) process.stdout.write("\n")
      }
    }
  } catch {
    /* best-effort: daemon log was already shown */
  }
  return 0
}

interface PlistOpts {
  label: string
  /** Full argv launchd execs — `[node, cli.mjs, serve, …]`. */
  fullArgv: string[]
  logPath: string
  /** `EnvironmentVariables.PATH` to bake into the plist. Callers decide how
   *  to compute this — `runInstall` captures `process.env.PATH` once, the
   *  `start`/`restart` self-heal recomputes it fresh each time (see
   *  `computeFreshDaemonPath`). */
  path: string
  /** launchd working directory. Defaults to $HOME at the call site when no
   *  workspace is configured, so a fresh install never resolves the workspace
   *  to `/` (launchd's default cwd) and then fails writing `<workspace>/.agentproto`. */
  workingDirectory: string
  /** Extra environment variables rendered into the plist (e.g. proxy vars).
   *  `PATH` and `HOME` are always added by the renderer and must not be passed here. */
  env?: Record<string, string>
}

export function renderPlist(opts: PlistOpts): string {
  const argEls = opts.fullArgv
    .map(a => `    <string>${xmlEscape(a)}</string>`)
    .join("\n")
  const envEls = Object.entries(filterDaemonEnv(opts.env))
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`)
    .join("\n")
  const envBlock = envEls ? envEls + "\n" : ""
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(opts.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argEls}
  </array>
  <key>RunAtLoad</key><true/>
  <!-- Crash-only restart: relaunch when the daemon exits NON-zero (a crash),
       but leave a clean exit-0 alone. The idempotent \`serve\` exits 0 when a
       healthy daemon already owns the port; a bare \`KeepAlive: true\` would
       fight that by respawning the redundant launcher into an EADDRINUSE
       crash-loop. SuccessfulExit:false restarts on failure only. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>WorkingDirectory</key><string>${xmlEscape(opts.workingDirectory)}</string>
  <key>StandardOutPath</key><string>${xmlEscape(opts.logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(opts.logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envBlock}    <key>PATH</key><string>${xmlEscape(opts.path)}</string>
    <key>HOME</key><string>${xmlEscape(process.env.HOME ?? homedir())}</string>
  </dict>
</dict>
</plist>
`
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

// Windows (schtasks, with a Startup-folder fallback): see
// ./daemon/windows.ts.
import {
  runWinInstall,
  runWinRestart,
  runWinStart,
  runWinStatus,
  runWinStop,
  runWinUninstall,
  SCHTASKS_TASK_NAME,
  schtasksTaskScriptPath,
} from "./daemon/windows.js"
export {
  SCHTASKS_TASK_NAME,
  WIN_EXECUTION_POLICY_PROBE,
  WIN_SUPERVISOR_INITIAL_DELAY_MS,
  WIN_SUPERVISOR_MAX_DELAY_MS,
  WIN_SUPERVISOR_STABLE_MS,
  WIN_SUPERVISOR_VERSION_MARKER,
  detectWinDaemonMode,
  extractWinLauncherPath,
  isCurrentWinSupervisorScript,
  readWinExecutionPolicy,
  refreshWinLauncherPathIfNeeded,
  renderSchtasksTr,
  renderWinDaemonScript,
  renderWinStartupShim,
  renderWinSupervisorForHome,
  renderWinSupervisorScript,
  runWinInstall,
  runWinRestart,
  runWinStart,
  runWinStatus,
  runWinStop,
  runWinUninstall,
  schtasksTaskScriptPath,
  winDaemonInstallCommand,
  winDaemonShimCommand,
  winExecutionPolicyBlocksScripts,
  winSchtasksTaskAbsent,
  winLegacyStartupScriptPath,
  winStartupDir,
  winStartupScriptPath,
  winStopMarkerPath,
  winSupervisorScriptPath,
  winTaskDefinitionUsesSupervisor,
} from "./daemon/windows.js"
export type {
  SchtasksFn,
  WinDaemonMode,
  WinPathSyncFn,
  WinDeps,
  WinHealthProbeFn,
  WinHealthSummary,
  WinStopDeps,
  WinSupervisorSpawnFn,
  WinSupervisorScriptOptions,
} from "./daemon/windows.js"
// Shared with ./daemon/windows.ts.
export { spawnDetachedServe }
export type { LaunchctlResult }

// Linux (systemd --user, with a detached-serve pidfile fallback): see
// ./daemon/linux.ts.
import {
  runLinuxInstall,
  runLinuxRestart,
  runLinuxStart,
  runLinuxStatus,
  runLinuxStop,
  runLinuxUninstall,
  spawnDetachedServe,
  SYSTEMD_UNIT_NAME,
  systemdUnitPath,
  type ServeSpawnFn,
} from "./daemon/linux.js"
export {
  SYSTEMD_UNIT_NAME,
  detectLinuxDaemonMode,
  detectSystemdLinger,
  extractUnitPathValue,
  linuxPidfilePath,
  refreshUnitPathIfNeeded,
  renderLingerNote,
  renderSystemdUnit,
  runLinuxInstall,
  runLinuxRestart,
  runLinuxStart,
  runLinuxStatus,
  runLinuxStop,
  runLinuxUninstall,
  systemdQuote,
  systemdUnitPath,
} from "./daemon/linux.js"
export type {
  ExecCmdResult,
  LinuxDaemonMode,
  LinuxDeps,
  LinuxExecFn,
  LinuxHealthProbeFn,
  LinuxHealthSummary,
  ServeSpawnFn,
  SystemdFn,
} from "./daemon/linux.js"

interface LaunchctlResult {
  code: number
  stdout: string
  stderr: string
}

/** Runner shape shared by `launchctl` and its test doubles. */
type LaunchctlFn = (args: string[]) => Promise<LaunchctlResult>

export function launchctl(args: string[]): Promise<LaunchctlResult> {
  return new Promise(resolve => {
    const child = spawn("launchctl", args, { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout?.setEncoding("utf8").on("data", c => (stdout += c))
    child.stderr?.setEncoding("utf8").on("data", c => (stderr += c))
    child.on("error", err =>
      resolve({ code: 127, stdout, stderr: err.message }),
    )
    child.on("exit", code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

export function humaniseUptime(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60 ? `${s % 60}s` : ""}`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ""}`
  const d = Math.floor(h / 24)
  return `${d}d${h % 24 ? `${h % 24}h` : ""}`
}

export function indent(s: string, prefix: string): string {
  return s
    .split("\n")
    .map(l => prefix + l)
    .join("\n")
}
