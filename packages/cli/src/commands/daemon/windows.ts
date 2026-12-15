/**
 * Windows branch of `agentproto daemon`: a per-user Task Scheduler task,
 * with a Startup-folder fallback when `schtasks /Create` is refused.
 * Moved verbatim out of `../daemon.ts`, which re-exports the public names.
 */

import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import type { ReleaseBuildSource } from "@agentproto/runtime/release-check"
import { loadConfig, CONFIG_FILE_PATH } from "@agentproto/runtime/config"

import { renderServiceTarget } from "../../registry/install-source.js"
import {
  buildServeArgv,
  computeFreshDaemonPath,
  fetchHealth,
  humaniseUptime,
  indent,
  paths,
  pathNeedsRefresh,
  printLifecycleInfo,
  renderBuild,
  renderReleaseStatus,
  spawnDetachedServe,
  waitForHealth,
  type DaemonHealthInfo,
  type HealthFetchFn,
  type LaunchctlResult,
  type ServeSpawnFn,
} from "../daemon.js"

// ---------------------------------------------------------------------------
// Windows (schtasks)
//
// No plist on Windows — the equivalent generated file is
// `~/.agentproto/agentproto-daemon.cmd`, a one-line cmd launcher whose args
// come out of the same `buildServeArgv(cfg)` snapshot launchd's
// `ProgramArguments` uses. `schtasks /TR` is a single stored command string
// whose quoting rules (re-parsed by Task Scheduler AND by cmd routinely) are
// hostile to multi-argv payloads and to output redirection, so the task's
// /TR is just the quoted launcher path; the .cmd file is where redirection
// (`>> daemon.log 2>&1`) and argv quoting live. A per-user ONLOGON task
// under HKCU normally needs no elevation, BUT a managed enterprise account
// can still be refused by group policy ("Access is denied"). When
// `schtasks /Create` fails for any reason, `install` falls back to a
// launcher in the user's Startup folder (no admin, no scheduled task) and
// starts the daemon immediately; `start`/`stop`/`restart`/`status`/
// `uninstall` all recognise that mode. Same three-part `status` shape as the
// launchd branch.
// ---------------------------------------------------------------------------

/** The Task Scheduler task name. Exported for read-only probes (doctor,
 *  the onboarding daemon step's `schtasks /Query`). */
export const SCHTASKS_TASK_NAME = "agentproto-daemon"

/** Where `daemon install` writes the Windows launcher. */
export function schtasksTaskScriptPath(home: string = homedir()): string {
  return join(home, ".agentproto", `${SCHTASKS_TASK_NAME}.cmd`)
}

/** Which Windows backend the verbs use: a per-user Task Scheduler task, or
 *  the Startup-folder fallback used when `schtasks /Create` is refused (a
 *  managed enterprise account under group policy). */
export type WinDaemonMode = "schtasks" | "startup-fallback"

/** The user's Startup folder. `%APPDATA%` is the normal source; the
 *  `<home>/AppData/Roaming` fallback keeps the path derivable from an
 *  injected home (tests) with no dependency on this host's environment. */
export function winStartupDir(
  home: string = homedir(),
  appData: string | undefined = process.env.APPDATA,
): string {
  const roaming = appData ?? join(home, "AppData", "Roaming")
  return join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
}

/** The hidden launcher the fallback drops in the user's Startup folder. */
export function winStartupScriptPath(
  home: string = homedir(),
  appData: string | undefined = process.env.APPDATA,
): string {
  return join(winStartupDir(home, appData), `${SCHTASKS_TASK_NAME}.vbs`)
}

export function winLegacyStartupScriptPath(home?: string, appData?: string): string {
  return join(winStartupDir(home, appData), `${SCHTASKS_TASK_NAME}.cmd`)
}

/** Run the existing daemon launcher with its window hidden. */
export function renderWinStartupShim(launcherPath: string): string {
  const script = launcherPath.replace(/"/g, '""')
  return `Set shell = CreateObject("WScript.Shell")\r\nshell.Run Chr(34) & "${script}" & Chr(34), 0, False\r\n`
}

async function findWinStartupScript(home: string, appData?: string): Promise<string | undefined> {
  for (const path of [winStartupScriptPath(home, appData), winLegacyStartupScriptPath(home, appData)]) {
    if (await fs.access(path).then(() => true, () => false)) return path
  }
  return undefined
}

export async function detectWinDaemonMode(
  home: string = homedir(),
  appData?: string,
): Promise<WinDaemonMode> {
  return await findWinStartupScript(home, appData) ? "startup-fallback" : "schtasks"
}

/** Injectable sync step ahead of `kickstart` — see the PATH self-heal
 *  section above. */
export type SchtasksFn = (args: string[]) => Promise<LaunchctlResult>

/** The Windows twin of {@link PathSyncFn}: rewrite the launcher's baked
 *  `set "PATH=..."` line when the login PATH changed. Injectable so tests
 *  never spawn a shell or touch a real launcher. */
export type WinPathSyncFn = (home: string) => Promise<boolean>

/** Rewrite `agentproto-daemon.cmd` with a fresh PATH before `schtasks /Run`
 *  when it changed. Best-effort: a missing launcher (never installed) is a
 *  no-op, and any failure is swallowed so `start`/`restart` never block on
 *  it. Reads the rest of the launcher back so only the PATH line changes. */
export async function refreshWinLauncherPathIfNeeded(opts: {
  home: string
  freshPath: string | null
  writeFile?: (path: string, data: string) => Promise<void>
  readFile?: (path: string) => Promise<string>
}): Promise<boolean> {
  const scriptPath = schtasksTaskScriptPath(opts.home)
  const read = opts.readFile ?? ((path: string) => fs.readFile(path, "utf8"))
  let current: string
  try {
    current = await read(scriptPath)
  } catch {
    return false
  }
  if (opts.freshPath === null) return false
  const currentPath = extractWinLauncherPath(current)
  // Unlike the plist/unit (where no PATH line means "nothing installed"),
  // a launcher with no PATH line is exactly the stale case: install never
  // bakes one, so the first start/restart is what adds it.
  if (currentPath !== null && !pathNeedsRefresh(currentPath, opts.freshPath)) return false
  // Replace (or insert) exactly the PATH line, keeping argv/cd/chcp intact.
  const pathLine = `set "PATH=${opts.freshPath.replace(/"/g, '""')}"`
  // Replacer FUNCTIONS, not strings: a PATH entry containing `$&`, `$$`,
  // `$'` … would otherwise be read as a replacement directive and corrupted.
  const next = currentPath === null
    ? current.replace(/^(chcp[^\n]*\n)/m, m => `${m}${pathLine}\n`)
    : current.replace(/^set "PATH=[^\n]*"$/m, () => pathLine)
  if (next === current) return false
  const writeFile = opts.writeFile ?? ((path, data) => fs.writeFile(path, data, "utf8"))
  await writeFile(scriptPath, next)
  return true
}

/** Pull the `set "PATH=..."` value out of a rendered launcher, or `null`
 *  when it has none (an install that inherited the logon PATH). */
export function extractWinLauncherPath(script: string): string | null {
  const m = script.match(/^set "PATH=([^\n]*)"$/m)
  return m && m[1] !== undefined ? m[1] : null
}

/** Real wiring for {@link refreshWinLauncherPathIfNeeded}: probe the logon
 *  session's PATH (cmd.exe) and rewrite the launcher if it changed. Never
 *  throws. */
async function defaultWinPathSync(home: string): Promise<boolean> {
  const freshPath = await computeFreshDaemonPath(undefined, "win32").catch(() => null)
  return refreshWinLauncherPathIfNeeded({ home, freshPath })
}

/** The /TR payload for a task whose payload is a single launcher path —
 *  double-quoted (Task Scheduler stores it verbatim; the outer quoting is
 *  what keeps paths with spaces intact). Pure — unit-tested without real
 *  schtasks. */
export function renderSchtasksTr(commandPath: string): string {
  return `"${commandPath.replace(/"/g, '\\"')}"`
}

/** The launcher .cmd's body: quoted argv + merged stdout/stderr redirection
 *  into `~/.agentproto/daemon.log` (the plist equivalents are
 *  StandardOutPath/StandardErrorPath). Pure — unit-tested without real cmd.
 *
 *  Win field test (BOOTSTRAP P3, 2026-09-30): Task Scheduler ran the task
 *  from `C:\Windows\System32` (no working directory in `schtasks /TR`), so
 *  the daemon tried to create `.agentproto/runtime.json` under System32 and
 *  died EPERM. The first line therefore `cd /d`s to a writable home before
 *  anything execs: the configured `daemon.workspace` when one is set,
 *  `%USERPROFILE%` (expanded by cmd at run time — never a hardcoded path)
 *  otherwise.
 *
 *  Non-ASCII paths (a Windows user profile such as `MathildeDugué`): the file
 *  is written as UTF-8, but cmd.exe parses a batch file through the console
 *  code page (OEM 850 on a Western install), so UTF-8 bytes in the node/CLI
 *  paths would be read as mojibake and the launch would fail. Switching the
 *  console to 65001 before those lines are parsed is what makes the UTF-8
 *  file self-consistent; no BOM, which cmd would treat as part of the first
 *  command. */
export function renderWinDaemonScript(
  argv: readonly string[],
  logPath: string,
  cwd?: string,
  /** Fresh PATH to bake in (`set "PATH=..."`), the Windows twin of the
   *  plist's EnvironmentVariables.PATH / the unit's Environment=PATH. Omitted
   *  ⇒ the task inherits the logon session's PATH, so a tool installed after
   *  logon is invisible until the next logon. */
  path?: string,
): string {
  const q = (a: string): string =>
    a.includes(" ") || a.includes('"') ? `"${a.replace(/"/g, '""')}"` : a
  const cdLine = cwd
    ? `cd /d "${cwd.replace(/"/g, '""')}"`
    : `cd /d "%USERPROFILE%"`
  const pathLine = path ? `set "PATH=${path.replace(/"/g, '""')}"\n` : ""
  return `@echo off\nchcp 65001 > nul\n${cdLine}\n${pathLine}${argv.map(q).join(" ")} >> "${logPath}" 2>&1\n`
}

/** True when an effective PowerShell execution policy refuses script shims.
 *  Stock Windows ships `Restricted`, which makes a bare `agentproto` fail
 *  because PowerShell resolves it to `agentproto.ps1` first ("running
 *  scripts is disabled on this system"). `AllSigned` is just as fatal for
 *  the unsigned npm shim. Pure — unit-tested without PowerShell. */
export function winExecutionPolicyBlocksScripts(
  policy: string | null | undefined,
): boolean {
  const effective = policy?.trim().toLowerCase()
  return effective === "restricted" || effective === "allsigned"
}

/** Rewrite a plain `agentproto ...` hint to the `.cmd` shim when the
 *  policy blocks scripts. The `.cmd` shim is a batch file and needs no
 *  script policy. Pure; used for install, start and restart hints alike. */
export function winDaemonShimCommand(
  command: string,
  policy: string | null | undefined,
): string {
  if (!winExecutionPolicyBlocksScripts(policy)) return command
  // Already the shim (an onboarding fix can be rendered twice): don't turn
  // it into `agentproto.cmd.cmd`.
  if (/^agentproto\.cmd(?:\s|$)/.test(command)) return command
  return command.replace(/^agentproto(?=\s|$)/, "agentproto.cmd")
}

/** The `daemon install` command a Windows user should be told to run. Pure. */
export function winDaemonInstallCommand(
  policy: string | null | undefined,
): string {
  return winDaemonShimCommand("agentproto daemon install", policy)
}

/** The probe behind policy-aware hints. Shared by the `daemon` verb and the
 *  onboarding step so both ask the same executable with the same flags. */
export const WIN_EXECUTION_POLICY_PROBE = {
  cmd: "powershell.exe",
  args: ["-NoProfile", "-NonInteractive", "-Command", "Get-ExecutionPolicy"] as const,
}

/** Read the EFFECTIVE PowerShell execution policy (no `-Scope`, so GPO
 *  scopes count — that is what decides whether a bare `agentproto` runs).
 *  Best-effort: any probe failure yields `null`, and callers keep the plain
 *  command rather than guessing. Never throws. */
export function readWinExecutionPolicy(): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (value: string | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(value)
    }
    const child = spawn(
      WIN_EXECUTION_POLICY_PROBE.cmd,
      [...WIN_EXECUTION_POLICY_PROBE.args],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    )
    let stdout = ""
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    timer = setTimeout(() => {
      child.kill()
      done(stdout.trim() || null)
    }, 3_000)
    timer.unref()
    child.on("error", () => done(null))
    child.on("exit", () => done(stdout.trim() || null))
  })
}

function schtasks(args: string[]): Promise<LaunchctlResult> {
  return new Promise(resolve => {
    const child = spawn("schtasks", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout?.setEncoding("utf8").on("data", c => (stdout += c))
    child.stderr?.setEncoding("utf8").on("data", c => (stderr += c))
    child.on("error", err => resolve({ code: 127, stdout, stderr: err.message }))
    child.on("exit", code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

/** What `status` shows for the `/health` probe (Windows). `pid` is the
 *  running daemon's, when the body exposes one. */
export interface WinHealthSummary {
  health: string
  release: string | null
  pid: number | null
}

/** Single `/health` + release-check pass for `status`, injectable so the
 *  status tests never hit the network. */
export type WinHealthProbeFn = () => Promise<WinHealthSummary>

/** Injectable deps for the Windows verbs, mirroring {@link LinuxDeps} so
 *  tests never touch a real schtasks, Startup folder or network.
 *  The Startup fallback reuses {@link ServeSpawnFn} from the Linux branch. */
export interface WinDeps {
  /** Home override (launcher + runtime.json live under it). */
  home?: string
  /** `%APPDATA%` override for the Startup folder. */
  appData?: string
  health?: HealthFetchFn
  probeAttempts?: number
  /** Spawn the detached fallback serve; resolves its pid or `null`. */
  spawnServe?: ServeSpawnFn
  /** Kill a process tree by pid (`taskkill /T /F` by default). */
  killTree?: (pid: number) => Promise<number>
  /** The daemon PID recorded in runtime.json. */
  readDaemonPid?: () => Promise<number | null>
  /** Delay before post-kill re-probes (tests set 0). */
  releaseDelayMs?: number
  /** Single `/health` pass for `status`. */
  probeHealth?: WinHealthProbeFn
}

/** Write the hidden Startup-folder shim that calls the existing `.cmd` launcher.
 *  Returns its path. */
async function writeWinStartupFallback(opts: {
  home: string
  appData?: string
  launcherPath: string
}): Promise<string> {
  const startupPath = winStartupScriptPath(opts.home, opts.appData)
  await fs.mkdir(dirname(startupPath), { recursive: true })
  await fs.writeFile(startupPath, "\ufeff" + renderWinStartupShim(opts.launcherPath), "utf16le")
  try {
    await unlinkStartupScript(winLegacyStartupScriptPath(opts.home, opts.appData))
  } catch (error) {
    await unlinkStartupScript(startupPath).catch(() => undefined)
    throw error
  }
  return startupPath
}

async function unlinkStartupScript(path: string): Promise<void> {
  await fs.unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}

/** Best-effort removal of both Startup launcher formats. */
async function removeWinStartupFallback(home: string, appData?: string): Promise<void> {
  await Promise.all([winStartupScriptPath(home, appData), winLegacyStartupScriptPath(home, appData)]
    .map(path => unlinkStartupScript(path).catch(() => undefined)))
}

/** Fallback `start`/`restart`: spawn a detached `serve` through the same
 *  launcher argv the `.cmd` uses (double-fork semantics via
 *  `detached: true` + `unref()` in {@link spawnDetachedServe}). A healthy
 *  daemon already answering `/health` is left alone. */
async function startDetachedWinDaemon(
  deps: WinDeps,
  probeAttempts: number,
  verb: "started" | "restarted",
  fallbackHealth: HealthFetchFn,
): Promise<number> {
  const home = deps.home ?? homedir()
  const health = deps.health ?? fallbackHealth
  const spawnServe = deps.spawnServe ?? spawnDetachedServe
  const cfg = await loadConfig()
  const p = paths(home)

  const existing = await health().catch(() => null)
  if (existing) {
    process.stdout.write(`agentproto daemon: already running (startup fallback)\n`)
    printLifecycleInfo(verb, existing)
    return 0
  }

  await fs.mkdir(dirname(p.log), { recursive: true })
  // The startup-fallback launcher can't be re-rendered through schtasks, so
  // the self-heal for this mode is the spawn env itself: the detached serve
  // gets the login session's PATH, not this CLI's ambient one.
  const freshPath = await computeFreshDaemonPath(undefined, "win32").catch(() => null)
  const pid = await spawnServe({
    fullArgv: [...p.argv, ...buildServeArgv(cfg)],
    cwd: cfg.daemon?.workspace ?? home,
    logPath: p.log,
    ...(freshPath ? { path: freshPath } : {}),
  })
  if (pid === null) {
    process.stderr.write(
      `agentproto daemon ${verb}: failed to spawn a detached serve (startup fallback)\n` +
        `  Run \`agentproto serve\` in a terminal to see why.\n`,
    )
    return 1
  }
  process.stdout.write(`agentproto daemon: startup fallback: spawned detached serve (pid ${pid})\n`)
  printLifecycleInfo(verb, await waitForHealth(health, probeAttempts, 300))
  return 0
}

/** Fallback `stop`: kill the detached daemon's process tree (the same
 *  `/health` pid -> runtime.json pid resolution as the schtasks path). A
 *  daemon that is not answering is already stopped. */
async function stopDetachedWinDaemon(deps: WinDeps): Promise<number> {
  const home = deps.home ?? homedir()
  const health = deps.health ?? fetchHealth
  const killTree = deps.killTree ?? taskkillTree
  const readPid = deps.readDaemonPid ?? (() => readHomeRuntimePid(home))
  const delay = deps.releaseDelayMs ?? 500
  const wait = (): Promise<void> =>
    delay > 0 ? new Promise(r => setTimeout(r, delay)) : Promise.resolve()

  const running = await health().catch(() => null)
  if (!running) {
    process.stdout.write(`agentproto daemon: no detached daemon answering (startup fallback)\n`)
    return 0
  }
  const pid = running.pid ?? (await readPid())
  if (pid === null || pid === undefined) {
    process.stderr.write(
      `agentproto daemon stop: startup fallback daemon is answering but no pid found\n` +
        `  (kill it manually; check what owns the daemon port)\n`,
    )
    return 1
  }
  const killCode = await killTree(pid)
  if (killCode !== 0) {
    process.stderr.write(
      `agentproto daemon stop: taskkill /PID ${pid} exited ${killCode} (startup fallback)\n`,
    )
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    await wait()
    if (!(await health().catch(() => null))) {
      process.stdout.write(
        `agentproto daemon stop: killed pid ${pid} tree (startup fallback port released)\n`,
      )
      return 0
    }
  }
  process.stderr.write(
    `agentproto daemon stop: killed pid ${pid} but the port is still answering (startup fallback)\n` +
      `  check what owns the port and kill it manually\n`,
  )
  return 1
}

export async function runWinInstall(
  args: readonly string[] = [],
  schtasksFn: SchtasksFn = schtasks,
  /** Home override — tests point this at a temp dir so no real launcher is
   *  ever written. */
  home: string = homedir(),
  deps: WinDeps = {},
): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { "dry-run": { type: "boolean" } },
  })
  const cfg = await loadConfig()
  const p = paths(home)
  const scriptPath = schtasksTaskScriptPath(home)
  // Bake the login session's PATH in at install time (best-effort, `null`
  // when it can't be probed ⇒ no set line, the task inherits the logon PATH).
  // start/restart refresh it later via refreshWinLauncherPathIfNeeded. Skipped
  // on --dry-run (which only prints the script) so it never probes a shell.
  const installPath = values["dry-run"]
    ? null
    : await computeFreshDaemonPath(undefined, "win32").catch(() => null)
  const script = renderWinDaemonScript(
    [...p.argv, ...buildServeArgv(cfg)],
    p.log,
    // Working directory for the launcher (see renderWinDaemonScript's doc —
    // System32 default breaks runtime.json). Explicit workspace wins;
    // otherwise %USERPROFILE% expanded at run time by cmd.
    cfg.daemon?.workspace,
    installPath ?? undefined,
  )
  const create = [
    "/Create", "/TN", SCHTASKS_TASK_NAME,
    // Per-user task under HKCU, runs at logon, overwrite any previous one.
    // Normally no elevation is required, but group policy on a managed
    // enterprise account can still refuse /Create, which the Startup-folder
    // fallback below handles.
    "/SC", "ONLOGON", "/F",
    "/TR", renderSchtasksTr(scriptPath),
  ]

  if (values["dry-run"]) {
    process.stdout.write(
      `# Would install a service running:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null, "win32")}\n` +
        `# Would write ${scriptPath}:\n\n${script}\n# schtasks ${create.join(" ")}\n# schtasks /Run /TN ${SCHTASKS_TASK_NAME}\n` +
        `# If schtasks /Create is refused (group policy), would fall back to a Startup-folder launcher at ${winStartupScriptPath(home, deps.appData)} and start a detached serve\n`,
    )
    return 0
  }

  await fs.mkdir(dirname(p.log), { recursive: true })
  try {
    // UTF-8 with no BOM: renderWinDaemonScript's `chcp 65001` makes cmd read
    // the same encoding back, and a BOM would corrupt its first command.
    await fs.writeFile(scriptPath, script, "utf8")
  } catch (err) {
    process.stderr.write(
      `agentproto daemon install: failed to write launcher: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
  process.stdout.write(`agentproto daemon: wrote ${scriptPath}\n`)
  process.stdout.write(
    `agentproto daemon: service will run:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null, "win32")}`,
  )

  const created = await schtasksFn(create)
  if (created.code !== 0) {
    // A per-user ONLOGON task normally needs no elevation, but a managed
    // enterprise account can still be denied `schtasks /Create` by group
    // policy ("Access is denied", localized FR/EN or OEM mojibake; the
    // exit code is the only reliable signal). Fall back to a launcher in
    // the user's Startup folder: no admin, no scheduled task. Then start
    // the daemon now so install leaves a running daemon, not only a
    // next-logon promise.
    process.stderr.write(
      `agentproto daemon install: schtasks create failed (exit ${created.code}); ` +
        `a group policy may block per-user scheduled tasks\n` +
        `  falling back to a Startup-folder launcher (no admin, no scheduled task)\n`,
    )
    let startupPath: string
    try {
      startupPath = await writeWinStartupFallback({
        home,
        appData: deps.appData,
        launcherPath: scriptPath,
      })
    } catch (err) {
      process.stderr.write(
        `agentproto daemon install: failed to write the Startup-folder launcher: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 1
    }
    process.stdout.write(
      `agentproto daemon: registered a Startup-folder launcher at ${startupPath} ` +
        `(auto-start at logon, no admin required)\n`,
    )
    return startDetachedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? 20,
      "started",
      deps.health ?? fetchHealth,
    )
  }
  // A task won this time: drop any stale fallback shim from an earlier
  // install so the two start mechanisms never coexist.
  await removeWinStartupFallback(home, deps.appData)
  const started = await schtasksFn(["/Run", "/TN", SCHTASKS_TASK_NAME])
  if (started.code !== 0) {
    process.stderr.write(
      `agentproto daemon install: task registered but schtasks start failed (exit ${started.code})\n${started.stderr}\n`,
    )
    return 1
  }
  process.stdout.write(
    `agentproto daemon: registered as a scheduled task at logon and started. Tail logs: agentproto daemon logs\n`,
  )
  return 0
}

/** Fold case, strip accents/diacritics and collapse punctuation so the same
 *  signature matches an English, a French and an OEM-mojibake message. */
function normalizeSchtasksText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

/** The `schtasks /Query` messages that mean the task is simply gone. Kept
 *  deliberately narrow: any other non-zero exit (access denied, service
 *  down, another user's task) must surface as an error, not as success. */
const SCHTASKS_TASK_ABSENT_TEXT = [
  /cannot find the file specified/,
  /specified task .* does not exist/,
  /ne peut pas trouver le fichier/,
  /nom de tache .* n existe pas/,
  /tache specifiee .* n existe pas/,
]

/** True only when a failed `/Query` reports the task itself as missing. The
 *  exit code alone cannot tell "not found" from "access denied" (schtasks
 *  uses 1 for both), so the normalized stderr is the discriminator. */
export function winSchtasksTaskAbsent(result: LaunchctlResult): boolean {
  if (result.code === 0) return false
  const text = normalizeSchtasksText(result.stderr)
  return SCHTASKS_TASK_ABSENT_TEXT.some(re => re.test(text))
}

export async function runWinUninstall(
  schtasksFn: SchtasksFn = schtasks,
  deps: WinDeps = {},
): Promise<number> {
  const home = deps.home ?? homedir()
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    const stopCode = await stopDetachedWinDaemon(deps)
    try {
      await unlinkStartupScript(winStartupScriptPath(home, deps.appData))
      await unlinkStartupScript(winLegacyStartupScriptPath(home, deps.appData))
      process.stdout.write("agentproto daemon: removed the Startup launcher\n")
    } catch (err) {
      process.stderr.write(
        `agentproto daemon uninstall: failed to remove the Startup launcher: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 1
    }
    return stopCode
  }

  // Idempotent: ask the scheduler first. `/Query` exits 0 iff the task
  // exists, whatever the display language. A non-zero exit is NOT proof of
  // absence (access denied and a dead service share it), so only the known
  // "task does not exist" messages are treated as already uninstalled;
  // anything else fails and shows the original stderr.
  const query = await schtasksFn(["/Query", "/TN", SCHTASKS_TASK_NAME])
  if (query.code !== 0) {
    if (winSchtasksTaskAbsent(query)) {
      await removeWinStartupFallback(home, deps.appData)
      process.stdout.write(
        `agentproto daemon: scheduled task ${SCHTASKS_TASK_NAME} already absent\n`,
      )
      return 0
    }
    process.stderr.write(
      `agentproto daemon uninstall: cannot query scheduled task ${SCHTASKS_TASK_NAME} (exit ${query.code})\n${query.stderr}\n`,
    )
    return 1
  }
  // Best-effort stop first — a task mid-run can't be deleted cleanly.
  await schtasksFn(["/End", "/TN", SCHTASKS_TASK_NAME])
  const out = await schtasksFn(["/Delete", "/TN", SCHTASKS_TASK_NAME, "/F"])
  if (out.code !== 0) {
    process.stderr.write(
      `agentproto daemon uninstall: schtasks delete failed (exit ${out.code})\n${out.stderr}\n`,
    )
    return 1
  }
  await removeWinStartupFallback(home, deps.appData)
  process.stdout.write(`agentproto daemon: removed scheduled task ${SCHTASKS_TASK_NAME}\n`)
  return 0
}

export async function runWinStart(
  schtasksFn: SchtasksFn = schtasks,
  health: HealthFetchFn = fetchHealth,
  probeAttempts = 20,
  readPolicy: () => Promise<string | null> = readWinExecutionPolicy,
  deps: WinDeps = {},
  syncPath: WinPathSyncFn = defaultWinPathSync,
): Promise<number> {
  const home = deps.home ?? homedir()
  // Sync first in BOTH modes: the launcher the logon task/shim runs is what
  // carries the PATH, so refresh it before the daemon is (re)started.
  await syncPath(home).catch(() => false)
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    return startDetachedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? probeAttempts,
      "started",
      deps.health ?? health,
    )
  }
  const out = await schtasksFn(["/Run", "/TN", SCHTASKS_TASK_NAME])
  if (out.code !== 0) {
    // The exit code is the signal — schtasks' message is localized and in the
    // OEM code page, so echoing it just shows mojibake. The actionable hint
    // is the `.cmd` shim whenever the PowerShell policy blocks the `.ps1` one.
    const install = winDaemonInstallCommand(await readPolicy())
    process.stderr.write(
      `agentproto daemon start: schtasks /Run exited ${out.code}\n` +
        `  Run \`${install}\` first.\n`,
    )
    return out.code
  }
  printLifecycleInfo("started", await waitForHealth(health, probeAttempts, 300))
  return 0
}

export async function runWinRestart(
  schtasksFn: SchtasksFn = schtasks,
  health: HealthFetchFn = fetchHealth,
  probeAttempts = 20,
  readPolicy: () => Promise<string | null> = readWinExecutionPolicy,
  deps: WinDeps = {},
  syncPath: WinPathSyncFn = defaultWinPathSync,
): Promise<number> {
  const home = deps.home ?? homedir()
  await syncPath(home).catch(() => false)
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    const stopCode = await stopDetachedWinDaemon({ ...deps, home, health: deps.health ?? health })
    if (stopCode !== 0) return stopCode
    return startDetachedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? probeAttempts,
      "restarted",
      deps.health ?? health,
    )
  }
  // /End fails harmlessly when the task isn't mid-run; /Run always relaunches.
  await schtasksFn(["/End", "/TN", SCHTASKS_TASK_NAME])
  const out = await schtasksFn(["/Run", "/TN", SCHTASKS_TASK_NAME])
  if (out.code !== 0) {
    const install = winDaemonInstallCommand(await readPolicy())
    process.stderr.write(
      `agentproto daemon restart: schtasks /Run exited ${out.code}\n` +
        `  Run \`${install}\` first.\n`,
    )
    return out.code
  }
  printLifecycleInfo("restarted", await waitForHealth(health, probeAttempts, 300))
  return 0
}

/** Synchronous app-stop surgery: `schtasks /End` reports the task ended,
 *  but (WIN11 field test 2026-09-30, BOOTSTRAP P3 item 3) the node child it
 *  spawned keeps LISTENING on the daemon port — a later `start` reuses the
 *  task and the new code never loads. After `/End`, therefore: probe
 *  `/health`, and if the port still answers, kill the recorded PID tree
 *  (`taskkill /PID <pid> /T /F` — win32 only) and re-probe. Everything is
 *  injectable so the tests never touch schtasks, taskkill, or the network. */
export type WinStopDeps = WinDeps

/** One `taskkill /PID <pid> /T /F` — kills the node daemon AND its whole
 *  child tree. No port killer, SO_REUSEADDR, or task-snapshot parsing: the
 *  recorded pid is the authority, matching how `start`/`/health` report it. */
async function taskkillTree(pid: number): Promise<number> {
  return new Promise(resolve => {
    const child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    })
    child.on("error", () => resolve(127))
    child.on("exit", code => resolve(code ?? 1))
  })
}

/** The `pid` field of the serve daemon's home runtime.json — `null` when
 *  missing/malformed/absent-pid. Keep the read bounded: one JSON parse,
 *  never a config load (this must work even when the daemon is wedged). */
async function readHomeRuntimePid(home: string = homedir()): Promise<number | null> {
  try {
    const raw = await fs.readFile(
      join(home, ".agentproto", "runtime.json"),
      "utf8",
    )
    const parsed = JSON.parse(raw) as { pid?: unknown }
    return typeof parsed.pid === "number" ? parsed.pid : null
  } catch {
    return null
  }
}

export async function runWinStop(
  schtasksFn: SchtasksFn = schtasks,
  deps: WinStopDeps = {},
): Promise<number> {
  const home = deps.home ?? homedir()
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    return stopDetachedWinDaemon({ ...deps, home })
  }
  const out = await schtasksFn(["/End", "/TN", SCHTASKS_TASK_NAME])
  if (out.code !== 0) {
    process.stderr.write(
      `agentproto daemon stop: ${out.stderr || "schtasks exited " + out.code}\n`,
    )
    return out.code
  }
  process.stdout.write("agentproto daemon: task ended\n")

  const health = deps.health ?? fetchHealth
  const killTree = deps.killTree ?? taskkillTree
  const readPid = deps.readDaemonPid ?? (() => readHomeRuntimePid(home))
  const delay = deps.releaseDelayMs ?? 500
  const wait = (): Promise<void> =>
    delay > 0 ? new Promise(r => setTimeout(r, delay)) : Promise.resolve()

  // Verify the port is actually released — /End doesn't kill children.
  const leftover = await health()
  if (leftover) {
    const pid = leftover.pid ?? (await readPid())
    if (pid === null || pid === undefined) {
      process.stderr.write(
        `agentproto daemon stop: task ended but port still answering and no pid found\n` +
          `  (already-listening daemon on the port? — kill it manually)\n`,
      )
      return 0
    }
    const killCode = await killTree(pid)
    if (killCode !== 0) {
      process.stderr.write(
        `agentproto daemon stop: taskkill /PID ${pid} exited ${killCode}\n`,
      )
    }
    // Give the socket a beat to release, then check — up to 3 attempts.
    for (let attempt = 0; attempt < 3; attempt++) {
      await wait()
      if (!(await health())) {
        process.stdout.write(
          `agentproto daemon stop: killed pid ${pid} tree (port released)\n`,
        )
        return 0
      }
    }
    process.stderr.write(
      `agentproto daemon stop: killed pid ${pid} but port still answering\n` +
        `  check what owns the port and kill it manually\n`,
    )
  }
  return 0
}

/** Single `/health` + release-check pass for the Windows `status` verb.
 *  Injectable so status tests never hit the network. */
async function probeWinHealth(): Promise<WinHealthSummary> {
  const cfg = await loadConfig()
  const port = cfg.daemon?.port ?? 18790
  const bind = cfg.daemon?.bind ?? "127.0.0.1"
  try {
    const res = await fetch(`http://${bind}:${port}/health`, {
      signal: AbortSignal.timeout(800),
    })
    if (!res.ok) return { health: `HTTP ${res.status}`, release: null, pid: null }
    const body = (await res.json().catch(() => ({}))) as {
      workspace?: string
      uptimeMs?: number
      version?: string | null
      build?: DaemonHealthInfo["build"]
      pid?: number
    }
    const health =
      `ok${body.version ? ` · v${body.version}` : ""}${renderBuild(body.build)}` +
      ` · workspace=${body.workspace ?? "?"} · up ${humaniseUptime(body.uptimeMs ?? 0)}`
    const buildSource: ReleaseBuildSource = body.build?.source === "workspace" ? "workspace" : "tarball"
    const release = await renderReleaseStatus(body.version ?? null, buildSource)
    return { health, release, pid: typeof body.pid === "number" ? body.pid : null }
  } catch {
    return { health: "unreachable", release: null, pid: null }
  }
}

export async function runWinStatus(
  schtasksFn: SchtasksFn = schtasks,
  deps: WinDeps = {},
): Promise<number> {
  const home = deps.home ?? homedir()
  const mode = await detectWinDaemonMode(home, deps.appData)
  const p = paths(home)
  const cfg = await loadConfig()
  const port = cfg.daemon?.port ?? 18790
  const bind = cfg.daemon?.bind ?? "127.0.0.1"
  const summary = await (deps.probeHealth ?? probeWinHealth)()

  let head: string
  let ok: boolean
  if (mode === "startup-fallback") {
    const startupPath = await findWinStartupScript(home, deps.appData)
    const installed = startupPath !== undefined
    const running = summary.pid !== null || summary.health.startsWith("ok")
    head =
      `agentproto daemon status\n` +
      `  mode:      startup fallback (auto-start at logon via the Startup folder, not a scheduled task)\n` +
      `  startup:   ${installed ? `present (${startupPath})` : "absent"}\n` +
      `  process:   ${running ? `running${summary.pid !== null ? ` (pid ${summary.pid})` : ""}` : "not running"}\n`
    ok = installed && running
  } else {
    // 1. task registered? (`schtasks /Query /TN <name>` exits 0 iff found.)
    const query = await schtasksFn(["/Query", "/TN", SCHTASKS_TASK_NAME])
    const installed = query.code === 0
    // Task Scheduler prints a `Status:` line ("Ready", "Running", …); grab it
    // best-effort so an output-format change degrades to just the state word.
    const status = query.stdout.match(/^\s*Status:\s*(\S.*)$/m)?.[1]?.trim() ?? null
    head =
      `agentproto daemon status\n` +
      `  task:      ${installed ? "registered" : "not registered"} (${SCHTASKS_TASK_NAME})\n` +
      `  schtasks:  ${installed ? (status ?? "registered") : "not registered"}\n`
    ok = installed
  }

  process.stdout.write(
    head +
      `  /health:   ${summary.health}  (http://${bind}:${port})\n` +
      `  release:   ${summary.release ?? "unknown"}\n` +
      `  config:    ${CONFIG_FILE_PATH()}\n` +
      `  logs:      ${p.log}\n`,
  )
  try {
    const buf = await fs.readFile(p.log, "utf8")
    const tail = buf.split("\n").slice(-6).join("\n").trim()
    if (tail) {
      process.stdout.write(`\n  recent logs:\n${indent(tail, "    ")}\n`)
    }
  } catch {
    /* no log yet */
  }
  return ok ? 0 : 1
}
