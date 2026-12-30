/**
 * Windows branch of `agentproto daemon`: a per-user Task Scheduler task,
 * with a Startup-folder fallback when `schtasks /Create` is refused.
 * Both paths run the same hidden WScript supervisor: it launches the
 * generated `.cmd` launcher without a console window, restarts a crashed
 * daemon with exponential backoff, and stays stopped after an explicit
 * `daemon stop` until `start`/`restart`/`install` clears the stop marker.
 * Moved out of `../daemon.ts`, which re-exports the public names.
 */

import { daemonServiceEnv, filterDaemonEnv } from "./environment.js"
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
  waitForHealth,
  type DaemonHealthInfo,
  type HealthFetchFn,
  type LaunchctlResult,
  type ServeSpawnFn,
} from "../daemon.js"
import { resolveDaemonPort } from "../../daemon-target.js"

// ---------------------------------------------------------------------------
// Windows (schtasks + hidden supervisor)
//
// No plist on Windows — the equivalent generated file is
// `~/.agentproto/agentproto-daemon.cmd`, a one-line cmd launcher whose args
// come out of the same `buildServeArgv(cfg)` snapshot launchd's
// `ProgramArguments` uses. It carries the captured PATH and daemon.env like
// the plist, `cd /d`s to a writable directory, and merges stdout+stderr into
// `~/.agentproto/daemon.log` (serve rotates that file in place).
//
// Task Scheduler and the Startup folder both launch a hidden `.vbs`
// supervisor through `wscript.exe` (never the `.cmd` directly, which would
// open a visible console window). The supervisor runs the `.cmd` with window
// style 0 (hidden) and waits for it. A crash (non-zero exit) is retried with
// exponential backoff (2 s doubling to 60 s, reset after a stable 60 s run);
// a clean exit-0 stays settled like launchd's SuccessfulExit=false. An
// explicit `daemon stop` writes `~/.agentproto/agentproto-daemon.stopped` so
// the supervisor exits and never resurrects the daemon until `start`,
// `restart` or `install` removes the marker.
//
// A per-user ONLOGON task under HKCU normally needs no elevation, BUT a
// managed enterprise account can still be refused by group policy ("Access
// is denied"). When `schtasks /Create` fails for any reason, `install` falls
// back to a hidden supervisor in the user's Startup folder (no admin, no
// scheduled task) and starts the daemon immediately. `start`/`stop`/
// `restart`/`status`/`uninstall` all recognise that mode. Same three-part
// `status` shape as the launchd branch.
// ---------------------------------------------------------------------------

/** The Task Scheduler task name. Exported for read-only probes (doctor,
 *  the onboarding daemon step's `schtasks /Query`). */
export const SCHTASKS_TASK_NAME = "agentproto-daemon"

/** Where `daemon install` writes the Windows launcher. */
export function schtasksTaskScriptPath(home: string = homedir()): string {
  return join(home, ".agentproto", `${SCHTASKS_TASK_NAME}.cmd`)
}

/** Where the Task Scheduler mode keeps the hidden supervisor script. */
export function winSupervisorScriptPath(home: string = homedir()): string {
  return join(home, ".agentproto", `${SCHTASKS_TASK_NAME}.vbs`)
}

/** The explicit-stop marker: its presence tells the supervisor to exit (and
 *  not restart) until `start`/`restart`/`install` clears it. */
export function winStopMarkerPath(home: string = homedir()): string {
  return join(home, ".agentproto", `${SCHTASKS_TASK_NAME}.stopped`)
}

/** Supervisor restart backoff: first retry after 2 s, doubling to 60 s. */
export const WIN_SUPERVISOR_INITIAL_DELAY_MS = 2_000
export const WIN_SUPERVISOR_MAX_DELAY_MS = 60_000
/** A run at least this long resets the backoff to its initial delay. */
export const WIN_SUPERVISOR_STABLE_MS = 60_000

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

/** The hidden supervisor launcher the fallback drops in the user's Startup
 *  folder. */
export function winStartupScriptPath(
  home: string = homedir(),
  appData: string | undefined = process.env.APPDATA,
): string {
  return join(winStartupDir(home, appData), `${SCHTASKS_TASK_NAME}.vbs`)
}

/** The legacy visible-console Startup launcher, removed on migration. */
export function winLegacyStartupScriptPath(home?: string, appData?: string): string {
  return join(winStartupDir(home, appData), `${SCHTASKS_TASK_NAME}.cmd`)
}

/** VBScript string literal escaping (`"` → `""`). Pure. */
function vbsString(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

export interface WinSupervisorScriptOptions {
  /** The generated `.cmd` launcher (argv, PATH, env, redirection). */
  launcherPath: string
  /** Presence of this file stops the supervisor before the next launch. */
  stopMarkerPath: string
  /** Appended to only on crash-restart lines; daemon output stays in the
   *  redirected `.cmd` stream where serve rotates it. */
  logPath: string
  initialDelayMs?: number
  maxDelayMs?: number
  stableMs?: number
}

/**
 * The hidden WScript supervisor body. Pure — unit-tested without WSH.
 *
 * It runs the launcher through `%ComSpec% /d /c` with window style 0 (so
 * neither cmd nor node nor console children inherit a visible window), waits
 * for the process, and on a non-zero exit sleeps with exponential backoff
 * before retrying. Exit code 0 is settled (a redundant `serve` exits 0 when a
 * healthy daemon already owns the port). The stop marker is checked before
 * launch, after exit and during the backoff sleep (250 ms slices) so an
 * explicit stop wins over a crash loop.
 */
export function renderWinSupervisorScript(opts: WinSupervisorScriptOptions): string {
  const initialDelayMs = Math.max(250, Math.floor(opts.initialDelayMs ?? WIN_SUPERVISOR_INITIAL_DELAY_MS))
  const maxDelayMs = Math.max(initialDelayMs, Math.floor(opts.maxDelayMs ?? WIN_SUPERVISOR_MAX_DELAY_MS))
  const stableSeconds = Math.max(1, Math.ceil((opts.stableMs ?? WIN_SUPERVISOR_STABLE_MS) / 1000))
  return [
    WIN_SUPERVISOR_VERSION_MARKER,
    "Option Explicit",
    "Dim shell, fso, launcher, stopMarker, logFile, launchCommand, exitCode, startedAt, restartDelayMs",
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `launcher = ${vbsString(opts.launcherPath)}`,
    `stopMarker = ${vbsString(opts.stopMarkerPath)}`,
    `logFile = ${vbsString(opts.logPath)}`,
    `restartDelayMs = ${initialDelayMs}`,
    'launchCommand = Chr(34) & shell.ExpandEnvironmentStrings("%ComSpec%") & Chr(34) & " /d /c " & Chr(34) & Chr(34) & launcher & Chr(34) & Chr(34)',
    // A supervisor that STARTS (logon, `start`, `restart`) means the user wants
    // the daemon: a stop from an earlier session no longer holds. Only a stop
    // that arrives while this supervisor runs (checked below) ends it.
    "On Error Resume Next",
    "If fso.FileExists(stopMarker) Then fso.DeleteFile stopMarker, True",
    "On Error GoTo 0",
    "Do",
    "  If fso.FileExists(stopMarker) Then WScript.Quit 0",
    "  startedAt = Now",
    "  exitCode = shell.Run(launchCommand, 0, True)",
    "  If fso.FileExists(stopMarker) Then WScript.Quit 0",
    "  If exitCode = 0 Then WScript.Quit 0",
    `  If DateDiff("s", startedAt, Now) >= ${stableSeconds} Then restartDelayMs = ${initialDelayMs}`,
    '  WriteLog "supervisor: daemon exited with code " & exitCode & "; restarting in " & (restartDelayMs \\ 1000) & "s"',
    "  SleepChecked restartDelayMs",
    "  restartDelayMs = restartDelayMs * 2",
    `  If restartDelayMs > ${maxDelayMs} Then restartDelayMs = ${maxDelayMs}`,
    "Loop",
    "Sub SleepChecked(ms)",
    "  Dim remaining, slice",
    "  remaining = ms",
    "  Do While remaining > 0",
    "    If fso.FileExists(stopMarker) Then WScript.Quit 0",
    "    slice = 250",
    "    If remaining < slice Then slice = remaining",
    "    WScript.Sleep slice",
    "    remaining = remaining - slice",
    "  Loop",
    "End Sub",
    "Sub WriteLog(message)",
    "  On Error Resume Next",
    "  Dim stream",
    "  Err.Clear",
    "  Set stream = fso.OpenTextFile(logFile, 8, True)",
    "  If Err.Number = 0 Then",
    "    stream.WriteLine Now & \" \" & message",
    "    stream.Close",
    "  End If",
    "End Sub",
    "",
  ].join("\r\n")
}

/** Identifies the current hidden supervisor body (as opposed to the legacy
 *  simple Startup `.vbs` shim, which waited False and had no restart loop).
 *  Used to migrate an existing install in place. */
export const WIN_SUPERVISOR_VERSION_MARKER = "' agentproto-daemon supervisor v3"

/** True when `text` is the current supervised hidden launcher. */
export function isCurrentWinSupervisorScript(text: string): boolean {
  return text.replace(/^\uFEFF/, "").includes(WIN_SUPERVISOR_VERSION_MARKER)
}

/** Render the hidden supervisor for the daemon launcher under `home`. */
export function renderWinSupervisorForHome(home: string, launcherPath: string): string {
  return renderWinSupervisorScript({
    launcherPath,
    stopMarkerPath: winStopMarkerPath(home),
    logPath: paths(home).log,
  })
}

/** Run the existing daemon launcher with its window hidden (supervised,
 *  with crash-restart backoff and the explicit-stop marker). Kept as the
 *  public name older callers/tests used; the paths default alongside the
 *  launcher (`<dir>/agentproto-daemon.stopped` and `<dir>/daemon.log`). */
export function renderWinStartupShim(launcherPath: string): string {
  const sep = launcherPath.includes("\\") ? "\\" : "/"
  const dir = launcherPath.replace(/[\\/][^\\/]*$/, "")
  return renderWinSupervisorScript({
    launcherPath,
    stopMarkerPath: `${dir}${sep}${SCHTASKS_TASK_NAME}.stopped`,
    logPath: `${dir}${sep}daemon.log`,
  })
}

/** Decode a file that may be UTF-16LE with BOM (VBScript written for WSH) or
 *  UTF-8 (batch launchers). */
function decodeWinScript(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le")
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "")
}

async function pathExists(path: string): Promise<boolean> {
  return await fs.access(path).then(() => true, () => false)
}

/** Write a VBScript as UTF-16LE with BOM so WSH reads non-ASCII user paths
 *  (accents in the Windows profile) correctly. */
async function writeWinVbs(path: string, body: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, "\uFEFF" + body, "utf16le")
}

/** Ensure `path` holds the current supervisor body; rewrites a missing or
 *  legacy shim. Returns whether the file was written. */
async function ensureWinSupervisorAt(path: string, body: string): Promise<boolean> {
  try {
    const current = decodeWinScript(await fs.readFile(path))
    if (isCurrentWinSupervisorScript(current)) return false
  } catch {
    /* missing or unreadable — rewrite below */
  }
  await writeWinVbs(path, body)
  return true
}

/** Write the supervisor for `launcherPath` under `home` and, when
 *  `startup` is set, the Startup-folder copy; the legacy visible Startup
 *  `.cmd` is removed so only one autostart launcher remains. */
async function ensureWinSupervisorFiles(
  home: string,
  launcherPath: string,
  opts: { appData?: string; startup?: boolean } = {},
): Promise<{ supervisorPath: string; startupPath?: string }> {
  const supervisorPath = winSupervisorScriptPath(home)
  const body = renderWinSupervisorForHome(home, launcherPath)
  await ensureWinSupervisorAt(supervisorPath, body)
  if (!opts.startup) return { supervisorPath }
  const startupPath = winStartupScriptPath(home, opts.appData)
  // Always rewrite the Startup copy: an older simple shim (Wait=False, no
  // restart loop) must be replaced in place, not left beside the supervisor.
  await writeWinVbs(startupPath, body)
  try {
    await unlinkStartupScript(winLegacyStartupScriptPath(home, opts.appData))
  } catch (error) {
    await unlinkStartupScript(startupPath).catch(() => undefined)
    throw error
  }
  return { supervisorPath, startupPath }
}

/** Best-effort copy of a legacy Startup `.cmd` launcher into the central
 *  `~/.agentproto/agentproto-daemon.cmd` path so a fallback install made
 *  before that path existed can migrate without re-running `install`. */
async function ensureWinLauncherForMigration(home: string, appData?: string): Promise<boolean> {
  const launcherPath = schtasksTaskScriptPath(home)
  if (await pathExists(launcherPath)) return true
  const legacy = winLegacyStartupScriptPath(home, appData)
  let buf: Buffer
  try {
    buf = await fs.readFile(legacy)
  } catch {
    return false
  }
  const text = decodeWinScript(buf)
  await fs.mkdir(dirname(launcherPath), { recursive: true })
  await fs.writeFile(launcherPath, text, "utf8")
  await unlinkStartupScript(legacy)
  return true
}

/** Prepare the hidden Startup-folder supervisor for `home`, migrating a
 *  legacy `.cmd` / simple `.vbs` in place. Returns `ok: false` when there is
 *  no launcher to supervise (the caller tells the user to run `install`). */
async function ensureWinStartupFallbackFiles(
  home: string,
  appData?: string,
): Promise<{ ok: boolean; startupPath: string }> {
  const startupPath = winStartupScriptPath(home, appData)
  if (!(await ensureWinLauncherForMigration(home, appData))) {
    return { ok: false, startupPath }
  }
  await ensureWinSupervisorFiles(home, schtasksTaskScriptPath(home), { appData, startup: true })
  return { ok: true, startupPath }
}

async function writeWinStopMarker(home: string): Promise<void> {
  const marker = winStopMarkerPath(home)
  await fs.mkdir(dirname(marker), { recursive: true })
  await fs.writeFile(marker, "explicitly stopped by agentproto daemon\n", "utf8")
}

async function clearWinStopMarker(home: string): Promise<void> {
  try {
    await fs.unlink(winStopMarkerPath(home))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

/** True when a Task Scheduler XML definition runs the hidden WScript
 *  supervisor rather than a visible `.cmd` / old launcher. Match `wscript.exe`
 *  (not a bare `wscript` substring, which a user profile path can contain)
 *  or the generated supervisor filename. */
export function winTaskDefinitionUsesSupervisor(xml: string): boolean {
  const text = xml.replace(/\u0000/g, "").toLowerCase()
  return text.includes("wscript.exe") || text.includes("agentproto-daemon.vbs")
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

/** The /TR payload for the hidden WScript supervisor. Task Scheduler stores
 *  a single command string; `wscript.exe` has no console of its own and
 *  `//B` suppresses WSH dialogs, while the supervisor's `Shell.Run(..., 0)`
 *  hides the launcher `.cmd` and every console child. The vbs path is quoted
 *  so paths with spaces work. Pure — unit-tested without real schtasks. */
export function renderSchtasksTr(supervisorPath: string): string {
  return `wscript.exe //B //Nologo "${supervisorPath.replace(/"/g, '\\"')}"`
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
  /** Extra `daemon.env` variables (same filtering as the plist/unit: PATH and
   *  HOME are always inherited, keys must be valid env names, values are
   *  single-line). Windows-only: values containing `"` or `%` are also dropped
   *  because cmd `set "K=V"` cannot preserve them literally (embedded quotes
   *  are not un-doubled, and `%VAR%` is expanded at runtime). */
  env?: Record<string, string>,
  redactEnv = false,
): string {
  const q = (a: string): string =>
    a.includes(" ") || a.includes('"') ? `"${a.replace(/"/g, '""')}"` : a
  const cdLine = cwd
    ? `cd /d "${cwd.replace(/"/g, '""')}"`
    : `cd /d "%USERPROFILE%"`
  const pathLine = path ? `set "PATH=${path.replace(/"/g, '""')}"\n` : ""
  const envLines = Object.entries(filterDaemonEnv(env, "win32"))
    .filter(([, value]) => !/[\r\n"%]/.test(value))
    .map(([key, value]) => `set "${key}=${redactEnv ? "[redacted]" : value}"\n`)
    .join("")
  return `@echo off\nchcp 65001 > nul\n${cdLine}\n${pathLine}${envLines}${argv.map(q).join(" ")} >> "${logPath}" 2>&1\n`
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

export function schtasks(args: string[]): Promise<LaunchctlResult> {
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

/** Launch a hidden WScript supervisor detached (`wscript.exe //B //Nologo
 *  "<script>"`), the same action the scheduled task runs. Injectible so
 *  tests never spawn a real wscript. */
export type WinSupervisorSpawnFn = (scriptPath: string) => Promise<number | null>

/** Inject a helper that starts the visible daemon directly. Kept for
 *  append-only compatibility with older injections; production always
 *  runs the hidden supervisor (which hides the launcher `.cmd` too). */
export interface WinDeps {
  /** Home override (launcher + runtime.json live under it). */
  home?: string
  /** `%APPDATA%` override for the Startup folder. */
  appData?: string
  health?: HealthFetchFn
  probeAttempts?: number
  /** Start the hidden fallback supervisor; resolves its pid or `null`. */
  spawnSupervisor?: WinSupervisorSpawnFn
  /** Legacy injectable fallback used by older tests; production launches
   *  the hidden supervisor instead. */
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

function defaultSpawnWinSupervisor(scriptPath: string): Promise<number | null> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("wscript.exe", ["//B", "//Nologo", scriptPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      })
    } catch {
      resolve(null)
      return
    }
    child.on("error", () => resolve(null))
    child.unref()
    resolve(typeof child.pid === "number" ? child.pid : null)
  })
}

/** Write the hidden Startup-folder supervisor that runs the existing `.cmd`
 *  launcher. Returns its path. Also refreshes the central supervisor copy
 *  and removes the legacy visible Startup `.cmd` if present. */
async function writeWinStartupFallback(opts: {
  home: string
  appData?: string
  launcherPath: string
}): Promise<string> {
  const { startupPath } = await ensureWinSupervisorFiles(opts.home, opts.launcherPath, {
    appData: opts.appData,
    startup: true,
  })
  if (!startupPath) throw new Error("failed to write Startup supervisor")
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

/** Best-effort removal of every generated Windows launcher/supervisor file.
 *  The stop marker is intentionally left behind so a still-exiting supervisor
 *  can never resurrect a daemon after uninstall; install/start clear it. */
async function removeWinGeneratedFiles(home: string, appData?: string): Promise<void> {
  await Promise.all([
    winStartupScriptPath(home, appData),
    winLegacyStartupScriptPath(home, appData),
    winSupervisorScriptPath(home),
    schtasksTaskScriptPath(home),
  ].map(path => unlinkStartupScript(path).catch(() => undefined)))
}

/** Fallback `start`/`restart`: launch the same hidden supervisor the
 *  Startup folder runs. A healthy daemon already answering `/health` is left
 *  alone so `start` stays idempotent. */
async function startSupervisedWinDaemon(
  deps: WinDeps,
  probeAttempts: number,
  verb: "started" | "restarted",
  fallbackHealth: HealthFetchFn,
  startupPath: string,
): Promise<number> {
  const home = deps.home ?? homedir()
  const health = deps.health ?? fallbackHealth
  const p = paths(home)

  const existing = await health().catch(() => null)
  if (existing) {
    process.stdout.write(`agentproto daemon: already running (startup fallback)\n`)
    printLifecycleInfo(verb, existing)
    return 0
  }

  await fs.mkdir(dirname(p.log), { recursive: true })
  let pid: number | null
  let legacyServe = false
  if (deps.spawnSupervisor) {
    pid = await deps.spawnSupervisor(startupPath)
  } else if (deps.spawnServe) {
    // Backward-compatible test/embedding injection: still refreshes the
    // supervisor files above, but starts serve through the injected spawner.
    legacyServe = true
    const cfg = await loadConfig()
    const freshPath = await computeFreshDaemonPath(undefined, "win32").catch(() => null)
    pid = await deps.spawnServe({
      fullArgv: [...p.argv, ...buildServeArgv(cfg)],
      cwd: cfg.daemon?.workspace ?? home,
      logPath: p.log,
      ...(freshPath ? { path: freshPath } : {}),
    })
  } else {
    pid = await defaultSpawnWinSupervisor(startupPath)
  }
  if (pid === null) {
    process.stderr.write(
      (legacyServe
        ? `agentproto daemon ${verb}: failed to spawn a detached serve (startup fallback)\n` +
          `  Run \`agentproto serve\` in a terminal to see why.\n`
        : `agentproto daemon ${verb}: failed to start the hidden supervisor (startup fallback)\n` +
          `  Run \`agentproto daemon install\` to rewrite the launcher.\n`),
    )
    return 1
  }
  process.stdout.write(
    legacyServe
      ? `agentproto daemon: startup fallback: spawned detached serve (pid ${pid})\n`
      : `agentproto daemon: startup fallback: started hidden supervisor (pid ${pid})\n`,
  )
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

/** Ensure a scheduled task install uses the hidden supervisor (migrating an
 *  old task whose action was the `.cmd` launcher, and old Startup files). */
async function migrateWinTaskIfNeeded(opts: {
  home: string
  appData?: string
  schtasksFn: SchtasksFn
}): Promise<{ ok: boolean; migrated: boolean; code?: number; stderr?: string }> {
  const launcherPath = schtasksTaskScriptPath(opts.home)
  if (!(await pathExists(launcherPath))) return { ok: true, migrated: false }
  const supervisorPath = winSupervisorScriptPath(opts.home)
  try {
    await ensureWinSupervisorAt(
      supervisorPath,
      renderWinSupervisorForHome(opts.home, launcherPath),
    )
  } catch (err) {
    return {
      ok: false,
      migrated: false,
      stderr: `failed to write ${supervisorPath}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const query = await opts.schtasksFn(["/Query", "/TN", SCHTASKS_TASK_NAME, "/XML"])
  // No registered task: leave registration to `install`, and let `/Run`
  // surface the normal "not registered" hint.
  if (query.code !== 0) return { ok: true, migrated: false }
  const usesSupervisor = winTaskDefinitionUsesSupervisor(query.stdout)
  if (usesSupervisor) return { ok: true, migrated: false }
  const created = await opts.schtasksFn([
    "/Create", "/TN", SCHTASKS_TASK_NAME,
    "/SC", "ONLOGON", "/F",
    "/TR", renderSchtasksTr(supervisorPath),
  ])
  if (created.code !== 0) {
    return { ok: false, migrated: false, code: created.code, stderr: created.stderr }
  }
  await removeWinStartupFallback(opts.home, opts.appData)
  return { ok: true, migrated: true }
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
  const supervisorPath = winSupervisorScriptPath(home)
  // Bake the login session's PATH in at install time (best-effort, `null`
  // when it can't be probed ⇒ no set line, the task inherits the logon PATH).
  // start/restart refresh it later via refreshWinLauncherPathIfNeeded. Skipped
  // on --dry-run (which only prints the script) so it never probes a shell.
  const installPath = values["dry-run"]
    ? null
    : await computeFreshDaemonPath(undefined, "win32").catch(() => null)
  const env = daemonServiceEnv(cfg)
  const script = renderWinDaemonScript(
    [...p.argv, ...buildServeArgv(cfg)],
    p.log,
    // Working directory for the launcher (see renderWinDaemonScript's doc —
    // System32 default breaks runtime.json). Explicit workspace wins;
    // otherwise %USERPROFILE% expanded at run time by cmd.
    cfg.daemon?.workspace,
    installPath ?? undefined,
    env,
    values["dry-run"],
  )
  const create = [
    "/Create", "/TN", SCHTASKS_TASK_NAME,
    // Per-user task under HKCU, runs at logon, overwrite any previous one.
    // The action is the hidden wscript supervisor (never the .cmd directly):
    // wscript has no console and the supervisor runs cmd/node with style 0.
    "/SC", "ONLOGON", "/F",
    "/TR", renderSchtasksTr(supervisorPath),
  ]

  if (values["dry-run"]) {
    process.stdout.write(
      `# Would install a service running:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null, "win32")}\n` +
        `# Would write ${scriptPath} and ${supervisorPath}:\n\n${script}\n# schtasks ${create.join(" ")}\n# schtasks /Run /TN ${SCHTASKS_TASK_NAME}\n` +
        `# If schtasks /Create is refused (group policy), would fall back to a Startup-folder supervisor at ${winStartupScriptPath(home, deps.appData)}\n`,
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
  try {
    await ensureWinSupervisorAt(supervisorPath, renderWinSupervisorForHome(home, scriptPath))
  } catch (err) {
    process.stderr.write(
      `agentproto daemon install: failed to write supervisor: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
  if (!(await clearWinStopMarkerOrReport("install", home))) return 1
  process.stdout.write(`agentproto daemon: wrote ${scriptPath}\n`)
  process.stdout.write(`agentproto daemon: wrote ${supervisorPath}\n`)
  process.stdout.write(
    `agentproto daemon: service will run:\n${renderServiceTarget(p.argv[0], process.argv[1] ?? null, "win32")}`,
  )

  const created = await schtasksFn(create)
  if (created.code !== 0) {
    // A per-user ONLOGON task normally needs no elevation, but a managed
    // enterprise account can still be denied `schtasks /Create` by group
    // policy ("Access is denied", localized FR/EN or OEM mojibake; the
    // exit code is the only reliable signal). Fall back to a supervisor in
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
      `agentproto daemon: registered a Startup-folder supervisor at ${startupPath} ` +
        `(auto-start at logon, no admin required)\n`,
    )
    return startSupervisedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? 20,
      "started",
      deps.health ?? fetchHealth,
      startupPath,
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
  try {
    await writeWinStopMarker(home)
  } catch (err) {
    process.stderr.write(
      `agentproto daemon uninstall: failed to write the stop marker: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    const stopCode = await stopDetachedWinDaemon({ ...deps, home })
    try {
      await removeWinGeneratedFiles(home, deps.appData)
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
      await removeWinGeneratedFiles(home, deps.appData)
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
  await removeWinGeneratedFiles(home, deps.appData)
  process.stdout.write(`agentproto daemon: removed scheduled task ${SCHTASKS_TASK_NAME}\n`)
  return 0
}

async function clearWinStopMarkerOrReport(verb: string, home: string): Promise<boolean> {
  try {
    await clearWinStopMarker(home)
    return true
  } catch (err) {
    process.stderr.write(
      `agentproto daemon ${verb}: failed to clear the stop marker: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    )
    return false
  }
}

async function writeWinStopMarkerOrReport(verb: string, home: string): Promise<boolean> {
  try {
    await writeWinStopMarker(home)
    return true
  } catch (err) {
    process.stderr.write(
      `agentproto daemon ${verb}: failed to write the stop marker: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    )
    return false
  }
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
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    let files: { ok: boolean; startupPath: string }
    try {
      files = await ensureWinStartupFallbackFiles(home, deps.appData)
    } catch (err) {
      process.stderr.write(
        `agentproto daemon start: failed to update the Startup supervisor: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 1
    }
    if (!files.ok) {
      const install = winDaemonInstallCommand(await readPolicy())
      process.stderr.write(
        `agentproto daemon start: startup fallback launcher is missing\n` +
          `  Run \`${install}\` first.\n`,
      )
      return 1
    }
    // Sync after migration so a launcher copied from a legacy Startup `.cmd`
    // also gets the fresh login PATH before the supervisor starts it.
    await syncPath(home).catch(() => false)
    if (!(await clearWinStopMarkerOrReport("start", home))) return 1
    return startSupervisedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? probeAttempts,
      "started",
      deps.health ?? health,
      files.startupPath,
    )
  }
  // Sync first in task mode: the launcher the logon task runs is what carries
  // the PATH, so refresh it before the daemon is (re)started.
  await syncPath(home).catch(() => false)
  const migration = await migrateWinTaskIfNeeded({ home, appData: deps.appData, schtasksFn })
  if (!migration.ok) {
    process.stderr.write(
      `agentproto daemon start: failed to migrate scheduled task to the hidden supervisor (exit ${migration.code ?? 1})\n` +
        (migration.stderr ? `${migration.stderr}\n` : ""),
    )
    return migration.code ?? 1
  }
  if (!(await clearWinStopMarkerOrReport("start", home))) return 1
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

/** After `/End`, make sure the node child really released the port (the
 *  WIN11 field test showed `/End` alone leaves it listening). Returns true
 *  when nothing answers `/health` (or the old daemon was killed). */
async function releaseWinProcessTree(opts: {
  home: string
  health: HealthFetchFn
  killTree: (pid: number) => Promise<number>
  readPid: () => Promise<number | null>
  delayMs: number
  verb: string
}): Promise<boolean> {
  const wait = (): Promise<void> =>
    opts.delayMs > 0 ? new Promise(r => setTimeout(r, opts.delayMs)) : Promise.resolve()
  const leftover = await opts.health().catch(() => null)
  if (!leftover) return true
  const pid = leftover.pid ?? (await opts.readPid())
  if (pid === null || pid === undefined) {
    process.stderr.write(
      `agentproto daemon ${opts.verb}: task ended but port still answering and no pid found\n` +
        `  (already-listening daemon on the port? — kill it manually)\n`,
    )
    return false
  }
  const killCode = await opts.killTree(pid)
  if (killCode !== 0) {
    process.stderr.write(
      `agentproto daemon ${opts.verb}: taskkill /PID ${pid} exited ${killCode}\n`,
    )
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    await wait()
    if (!(await opts.health().catch(() => null))) {
      process.stdout.write(
        `agentproto daemon ${opts.verb}: killed pid ${pid} tree (port released)\n`,
      )
      return true
    }
  }
  process.stderr.write(
    `agentproto daemon ${opts.verb}: killed pid ${pid} but port still answering\n` +
      `  check what owns the port and kill it manually\n`,
  )
  return false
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
  if ((await detectWinDaemonMode(home, deps.appData)) === "startup-fallback") {
    // Stop marker first: the old supervisor must not restart the daemon we
    // are about to kill, while restart itself clears the marker below.
    if (!(await writeWinStopMarkerOrReport("restart", home))) return 1
    const stopCode = await stopDetachedWinDaemon({ ...deps, home, health: deps.health ?? health })
    if (stopCode !== 0) return stopCode
    let files: { ok: boolean; startupPath: string }
    try {
      files = await ensureWinStartupFallbackFiles(home, deps.appData)
    } catch (err) {
      process.stderr.write(
        `agentproto daemon restart: failed to update the Startup supervisor: ` +
          `${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 1
    }
    if (!files.ok) {
      const install = winDaemonInstallCommand(await readPolicy())
      process.stderr.write(
        `agentproto daemon restart: startup fallback launcher is missing\n` +
          `  Run \`${install}\` first.\n`,
      )
      return 1
    }
    await syncPath(home).catch(() => false)
    if (!(await clearWinStopMarkerOrReport("restart", home))) return 1
    return startSupervisedWinDaemon(
      { ...deps, home },
      deps.probeAttempts ?? probeAttempts,
      "restarted",
      deps.health ?? health,
      files.startupPath,
    )
  }
  await syncPath(home).catch(() => false)
  if (!(await writeWinStopMarkerOrReport("restart", home))) return 1
  // /End fails harmlessly when the task isn't mid-run; /Run always relaunches.
  await schtasksFn(["/End", "/TN", SCHTASKS_TASK_NAME])
  const healthFn = deps.health ?? health
  const killTree = deps.killTree ?? taskkillTree
  const readPid = deps.readDaemonPid ?? (() => readHomeRuntimePid(home))
  const released = await releaseWinProcessTree({
    home,
    health: healthFn,
    killTree,
    readPid,
    delayMs: deps.releaseDelayMs ?? 500,
    verb: "restart",
  })
  if (!released) return 1
  const migration = await migrateWinTaskIfNeeded({ home, appData: deps.appData, schtasksFn })
  if (!migration.ok) {
    process.stderr.write(
      `agentproto daemon restart: failed to migrate scheduled task to the hidden supervisor (exit ${migration.code ?? 1})\n` +
        (migration.stderr ? `${migration.stderr}\n` : ""),
    )
    return migration.code ?? 1
  }
  if (!(await clearWinStopMarkerOrReport("restart", home))) return 1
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
export async function readHomeRuntimePid(home: string = homedir()): Promise<number | null> {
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
  // Write the stop marker BEFORE ending anything: it is what keeps the
  // supervisor from restarting the daemon after an explicit stop (even when
  // `/health` is unreachable or `/End` reports the task already gone).
  if (!(await writeWinStopMarkerOrReport("stop", home))) return 1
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
  let port = cfg.daemon?.port ?? 18790
  try {
    port = resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
  } catch {
    /* invalid env override: fall back to config/default for the probe */
  }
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
  let port = cfg.daemon?.port ?? 18790
  try {
    port = resolveDaemonPort({ env: process.env, ...(typeof cfg.daemon?.port === "number" ? { configPort: cfg.daemon.port } : {}) }).port
  } catch {
    /* invalid env override: fall back to config/default for the probe */
  }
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
