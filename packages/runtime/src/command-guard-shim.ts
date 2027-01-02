/**
 * Command guard: PATH shims that queue heavy local commands machine-wide.
 *
 * Why: nothing else stops many concurrent agent sessions from each running a
 * heavy command (install, full build, full type-check, unscoped test suite)
 * on the same machine and driving it into swap. A PATH shim is the one seam
 * every harness shares: whichever CLI runs the agent, its shell resolves
 * `pnpm` (or `turbo`, `tsc`...) to the shim before the real binary.
 *
 * Shimmed names: {@link COMMAND_GUARD_BINARIES} (package managers, `npx`, and
 * the build tools `turbo`, `tsup`, `tsc`, `vitest`), plus, on macOS,
 * {@link COMMAND_GUARD_CHROME_BINARIES}, `chrome-headless-shell` and `open`
 * (see the Chrome refusal below). The daemon puts the shim
 * dir first on the PATH of every agent session AND of every worktree
 * `setup`/`depsCmd` hook it launches ({@link commandGuardHookEnv}), so a
 * bootstrap build queues like any other (those hooks run with the broad
 * policy set to `queue`, so the workspace-wide build is held, never refused).
 * `command_execute`, app UI builds and, through an opt-in hook, Claude Desktop
 * sessions use the same folder; `command-guard/env.ts` holds their env.
 *
 * Behaviour (the shim is a self-contained CommonJS program, node built-ins
 * only, no daemon round-trip, so it answers even when the daemon is down):
 *   - classify the command (`command-guard/classify.ts`); only a heavy one is
 *     ever held. Scoped work stays light: one glob-free `--filter`, explicit
 *     file arguments, `vitest --project`, `turbo` run from a package dir.
 *   - "saturated" = any of: the 1-minute load average exceeds
 *     {@link COMMAND_GUARD_LOAD_PER_CORE} per core; memory is exhausted. On
 *     Linux that means swap and available RAM are both past
 *     {@link HOST_MEM_PRESSURE_LIMITS}; on macOS swap is reported only (it grows
 *     on demand and stays high after a spike) and the free percentage from
 *     `memory_pressure` decides against the same RAM limit. These are the
 *     limits `agentproto host health` grades `mem pressure` CRIT on, measured
 *     in the shim with the shared parsers of `command-guard/memory-probe.ts`.
 *     A probe that fails counts as healthy (fail-open). The host-guard marker
 *     (`host-guard/state.json`) never holds a command: it is armed for causes
 *     unrelated to load or memory, and stays armed long after they clear. Its
 *     verdict is only journaled.
 *   - N slots machine-wide (`command-guard/machine-slots.mjs`, the same lock `pnpm gate`
 *     uses; a killed holder's slot is reclaimed, never leaked).
 *   - three modes: `off` (pass through, no journal), `observe` (journal only,
 *     the shipped default) and `active`: a heavy command on a saturated host,
 *     or with every slot taken, WAITS (one stderr line naming the reason and
 *     the holders, repeated every 30 s), re-checking health each poll, up to
 *     the max wait, then exits {@link COMMAND_GUARD_REFUSED_EXIT_CODE}.
 *   - a non-install command started under an admitted one passes without a slot.
 *     The shim sets {@link COMMAND_GUARD_ADMITTED_ENV} in its child env for
 *     compatibility, but never trusts that marker as proof (a session can forge
 *     it). Nested admission is proven host-side: a live slot/overflow holder or
 *     a shim-written admission record under the baked home whose pid is an
 *     ancestor. When `ps` fails that lookup cannot be made: the command passes,
 *     journaled.
 *   - a broad command (workspace-wide build / test / check-types, see
 *     `command-guard/classify.ts`) is refused at once in active mode, with no
 *     wait: that work belongs on CI. The message names what stays allowed
 *     (one package, one test file, a dependency-graph build).
 *     An operator exception still lets one through, journaled.
 *     Observe mode journals it as `would-deny`.
 *   - Chrome is refused, not queued: a session whose spawn says its sandbox
 *     cannot start Chrome ({@link COMMAND_GUARD_CHROME_BLOCKED_ENV}, set by the
 *     harness from the adapter's own confinement) gets one stderr line naming
 *     the daemon tool to call instead, the guard's refusal code, and the name
 *     alone in the journal. No wait, no slot, no operator exception, and the
 *     mode does not soften it: this is a refusal, not a load decision. It
 *     covers the five app-bundle names every channel ships under, `open` on a
 *     Chrome bundle, and — when the session's own sandbox stops even the
 *     headless shell — `chrome-headless-shell`. A path typed by hand, and
 *     Playwright's `channel: "chrome"`, are not seen here (a PATH shim sees
 *     names); for those, the browser still aborts at launch as before. The
 *     marker is session env, so a session that clears it is back to that.
 *   - an exception is a file the operator writes in the daemon's home
 *     (`command-guard/exceptions/`, never the home named by the env), bound to
 *     the session's process: it applies only when that pid is above the
 *     command. The env grants nothing ({@link COMMAND_GUARD_ALLOW_ENV} is
 *     ignored). Not a security boundary: an unconfined shell running as the
 *     same user can write there, or skip the shim altogether.
 *   - the guard's mode and home are read from the daemon's baked home, never
 *     from the session's environment: a session cannot lift the guard by
 *     setting AGENTPROTO_COMMAND_GUARD=off or pointing the guard at another
 *     home. The host config file is the source of truth for mode.
 *   - a bypass (a command under an exception) never waits. It takes a normal
 *     slot when one is free, else one of {@link COMMAND_GUARD_OVERFLOW_SLOTS}
 *     overflow slots, a separate pool that delays nobody and only makes the
 *     bypass visible; with that pool full too it runs without a slot. (An
 *     install only skips the host-pressure check and still queues.)
 *   - every heavy decision is appended to `<home>/command-guard/journal.jsonl`
 *     (rotated): command, session, caller, cwd, filters, class, verdict, load,
 *     memory, slot, wait seconds, decision. Targeted commands are journaled as
 *     `pass`, with no memory or `ps` probe. A `phase: "waiting"` line marks the
 *     start of a wait, a `phase: "finished"` line the end of the command, with
 *     its duration. Never the full argv nor environment values.
 *   - active installs acquire one additional quota shared by guard homes under
 *     the same OS account. An install started by an install that already holds
 *     the quota reuses it instead of waiting, so its ancestor can finish.
 *   - internal shim errors fail open, journaled as `error`, except while
 *     enforcing install admission.
 *
 * Settings: every one of them is read from a HOST config file in the baked home
 * (`<home>/command-guard/<name>`, one line, then the default). The session being
 * judged controls its own environment, so nothing that could lift or move a
 * control is taken from there; the files are host-owned and apply to running
 * sessions:
 *   - mode: `mode` / `observe`
 *   - slots: `slots` / {@link COMMAND_GUARD_DEFAULT_SLOTS}
 *   - host-pressure wait, seconds: `host-wait` /
 *     {@link COMMAND_GUARD_DEFAULT_HOST_WAIT_SEC} (0 = refuse at once). A
 *     saturated host rarely recovers within minutes, so this wait is short;
 *     only slot queues wait up to the max wait below.
 *   - max wait, seconds: `max-wait` / {@link COMMAND_GUARD_DEFAULT_MAX_WAIT_SEC}
 *     (0 = refuse at once)
 *   - top-level wait, seconds: `top-wait` / no ceiling.
 *
 *     The three waits are CEILINGS. A caller may ask for a SHORTER one through
 *     {@link COMMAND_GUARD_TOP_WAIT_ENV} / {@link COMMAND_GUARD_MAX_WAIT_ENV} /
 *     {@link COMMAND_GUARD_HOST_WAIT_ENV} (a session's own command must end
 *     before its harness's tool timeout; an app build before its own timeout)
 *     and the shim keeps the smaller value. It can never ask for a LONGER one,
 *     so a session cannot use those variables to keep its command waiting past
 *     what the host allows. The shim drops the top wait from its child env, so
 *     inner tasks keep the ceiling, and ignores it for installs.
 *   - broad commands: `broad` / {@link COMMAND_GUARD_DEFAULT_BROAD} (`deny`
 *     refuses at once, `queue` treats them like any other heavy command)
 *   - heavy packages: `heavy-packages` /
 *     {@link COMMAND_GUARD_DEFAULT_HEAVY_PACKAGES} (names separated by commas or
 *     spaces; `none` for no package): their type checks take a slot even when
 *     scoped by a `--filter`
 *   - load and memory: `load` (`<load1>,<cores>`) and `memory`
 *     (`<swap%>,<available%>[,<kernel level>]`) replace the measured facts
 *     (tests, and an operator pinning a threshold); the OS is measured when the
 *     file is absent. Both are host-only for the same reason as the policy
 *     above: a session that could fake a calm host would defeat saturation.
 *
 * Limits (by design): an absolute path, `corepack`, an alias, or a tool that a
 * package script resolves from `node_modules/.bin` is not seen by the shim;
 * those run inside an admitted package-manager command anyway.
 */

import { realpathSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"

import { agentprotoHome } from "./agentproto-home.js"
import { commandGuardClassifier } from "./command-guard/classify.js"
import {
  COMMAND_GUARD_ADMITTED_ENV,
  COMMAND_GUARD_CALLER_ENV,
  COMMAND_GUARD_EXCEPTIONS_DIR,
  COMMAND_GUARD_HOME_ENV,
  COMMAND_GUARD_MAX_WAIT_ENV,
  COMMAND_GUARD_MODE_ENV,
  COMMAND_GUARD_REFUSED_EXIT_CODE,
  COMMAND_GUARD_SESSION_TOP_WAIT_SEC,
  COMMAND_GUARD_TOP_WAIT_ENV,
  commandGuardInstalled,
  type CommandGuardMode,
} from "./command-guard/env.js"
import { assembleShimPath, defaultGhShimBaseDir } from "./git/shim-path.js"
import { HOST_MEM_PRESSURE_LIMITS, hostMemoryParsers } from "./command-guard/memory-probe.js"
import { DEFAULT_POLL_MS, DEFAULT_WAIT_TIMEOUT_MS, machineSlotKit } from "./command-guard/machine-slots.mjs"
import { SESSION_ID_ENV } from "./sessions/contract.js"

export * from "./command-guard/env.js"

/** Names the guard shims: package managers, `npx`, and the heavy build tools. */
export const COMMAND_GUARD_BINARIES = ["pnpm", "npm", "yarn", "npx", "turbo", "tsup", "tsc", "vitest"] as const

/**
 * Session env the harness sets when its sandbox cannot start Chrome: `app` (the
 * Chrome app bundles abort here, the downloaded headless shell runs) or `all`
 * (the adapter confines its own commands, so nothing called Chrome runs). Absent
 * — every other session — the shims are transparent pass-throughs.
 *
 * Written by `sandboxChromeEnv` in `@agentproto/harness`, which owns what Chrome
 * a spawn can run (`sandbox-chrome.ts`); the value is embedded in the shim
 * script below, so the two packages carry the name.
 */
export const COMMAND_GUARD_CHROME_BLOCKED_ENV = "AGENTPROTO_CHROME_BLOCKED"

/** Every name the system Chrome app bundle ships under, one channel each. */
export const COMMAND_GUARD_CHROME_BINARIES = [
  "google-chrome",
  "google-chrome-stable",
  "chrome",
  "chromium",
  "chromium-browser",
] as const

/** The headless shell: refused too when the session's own sandbox stops it. */
export const COMMAND_GUARD_CHROME_HEADLESS_BINARY = "chrome-headless-shell"

/** Shimmed on macOS to refuse the Chrome app bundles `open` can launch. */
export const COMMAND_GUARD_OPEN_BINARY = "open"

/**
 * What a refused Chrome launch answers: what to call instead, and what to say
 * when that tool is not there. No path, no flag, and no promise of a browser
 * this session does not have.
 */
export const COMMAND_GUARD_CHROME_REFUSAL =
  "No Chrome is launched from this session: its sandbox cannot start one, and macOS shows the operator a crash dialog. " +
  "For a screenshot or a PDF call the daemon tool page_render (source: a page in your working directory or an http(s) address, " +
  "format: png or pdf, out: a file name); it renders outside the sandbox and answers the file's path. " +
  "If page_render is not in your tool list, or it answers render:unavailable, say so and stop."

/**
 * Whether an `open` command line asks macOS to launch a Chrome app bundle: `-a`
 * with one of its names or the bundle path, `-b` with its identifier, or the
 * bundle path on its own. Read from the arguments only — they are never
 * journaled, and what comes after `--args` belongs to the launched app.
 */
export function opensChromeBundle(args: readonly string[]): boolean {
  const names = /^(?:google chrome(?: (?:beta|dev|canary))?|chromium)(?:\.app)?$/i
  const paths = /(?:^|[/\\])(?:google chrome(?: (?:beta|dev|canary))?|chromium)\.app(?:[/\\]|$)/i
  const bundleIds = /^(?:com\.google\.chrome(?:\.(?:beta|dev|canary))?|org\.chromium\.chromium)$/i
  const chrome = (value: string): boolean => {
    const v = value.trim()
    return v.length > 0 && (names.test(v) || paths.test(v))
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === "--args") return false
    const value = args[i + 1]
    if (arg === "-a") {
      // A flag's own value is never a bundle path on its own.
      if (value !== undefined) {
        if (chrome(value)) return true
        i++
      }
      continue
    }
    if (arg === "-b") {
      if (value !== undefined) {
        if (bundleIds.test(value.trim())) return true
        i++
      }
      continue
    }
    if (arg.startsWith("-")) continue
    if (chrome(arg)) return true
  }
  return false
}

/** Ignored by the shim (the session it watches can set it); read only to say so in a refusal. */
export const COMMAND_GUARD_ALLOW_ENV = "AGENTPROTO_COMMAND_GUARD_ALLOW"
/** Env hop counter: every run of the guard hands depth + 1 to its child. */
export const COMMAND_GUARD_DEPTH_ENV = "AGENTPROTO_COMMAND_GUARD_DEPTH"
/** Env override of {@link COMMAND_GUARD_DEFAULT_MAX_DEPTH} (tests, tuning). */
export const COMMAND_GUARD_MAX_DEPTH_ENV = "AGENTPROTO_COMMAND_GUARD_MAX_DEPTH"
/**
 * Guard runs allowed in one process chain. Legitimate nesting (pnpm -> turbo
 * -> pnpm -> tsc) stays far below; a deeper chain means another PATH wrapper
 * re-runs the guard, and the guard refuses instead of looping until the host
 * runs out of pids.
 */
export const COMMAND_GUARD_DEFAULT_MAX_DEPTH = 32
/** Former test knob, IGNORED: the shim reads `load` (`<load1>,<cores>`) from the host config
 *  dir, so a session cannot fake a calm host. Kept exported so the name stays documented. */
export const COMMAND_GUARD_LOAD_ENV = "AGENTPROTO_COMMAND_GUARD_LOAD"
/** Former test knob, IGNORED: the shim reads `memory` from the host config dir (same reason
 *  as {@link COMMAND_GUARD_LOAD_ENV}). */
export const COMMAND_GUARD_MEMORY_ENV = "AGENTPROTO_COMMAND_GUARD_MEMORY"
/** Former env knob, IGNORED: the shim reads `slots` from the host config dir. */
export const COMMAND_GUARD_SLOTS_ENV = "AGENTPROTO_COMMAND_GUARD_SLOTS"
/** Slots for bypasses that find no normal slot free. */
export const COMMAND_GUARD_OVERFLOW_SLOTS = 4
/** Former env knob, IGNORED: the shim reads `host-wait` from the host config dir, and takes
 *  this variable only as a SHORTER ceiling when a caller sets it. */
export const COMMAND_GUARD_HOST_WAIT_ENV = "AGENTPROTO_COMMAND_GUARD_HOST_WAIT"
/** Short bounded wait on host pressure: the long wait is for slot queues only. */
export const COMMAND_GUARD_DEFAULT_HOST_WAIT_SEC = 20
export type CommandGuardBroadPolicy = "deny" | "queue"
/** Workspace-wide builds and suites run on CI: refused at once by default. */
export const COMMAND_GUARD_DEFAULT_BROAD: CommandGuardBroadPolicy = "deny"
/** Packages whose type check alone weighs as much as a build. */
export const COMMAND_GUARD_DEFAULT_HEAVY_PACKAGES: readonly string[] = ["@agentproto/runtime"]
/** Former env knob, IGNORED: the shim reads `poll-ms` from the host config dir. */
export const COMMAND_GUARD_POLL_MS_ENV = "AGENTPROTO_COMMAND_GUARD_POLL_MS"
/** Journal size (bytes) past which the shim rotates to `<file>.1`. */
export const COMMAND_GUARD_MAX_BYTES_ENV = "AGENTPROTO_COMMAND_GUARD_MAX_BYTES"
export const COMMAND_GUARD_DEFAULT_MAX_BYTES = 8 * 1024 * 1024
/** Load per core above which the host counts as saturated. */
export const COMMAND_GUARD_LOAD_PER_CORE = 1.5
/** Heavy commands allowed to run at once, machine-wide. */
export const COMMAND_GUARD_DEFAULT_SLOTS = 2
/** Default max wait: the same foreground wait `pnpm gate` uses. */
export const COMMAND_GUARD_DEFAULT_MAX_WAIT_SEC = Math.round(DEFAULT_WAIT_TIMEOUT_MS / 1000)

export const DEFAULT_COMMAND_GUARD_MODE: CommandGuardMode = "observe"

/** Where the shim keeps its mode file, settings, slots and journal. */
export function defaultCommandGuardDir(): string {
  return join(agentprotoHome(), "command-guard")
}

/**
 * Render the shim program. One script serves every name: it reads the binary
 * from its own file name.
 */
export function renderCommandGuardShimScript(opts: { nodePath: string; home: string }): string {
  return String.raw`#!${opts.nodePath}
"use strict"
// GENERATED by @agentproto/runtime (command-guard-shim.ts). Do not edit by
// hand: the daemon rewrites this on boot.
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")
const { statSync, realpathSync, readFileSync, mkdirSync, appendFileSync, renameSync } = fs

const SESSION_ID_ENV = ${JSON.stringify(SESSION_ID_ENV)}
const MODE_ENV = ${JSON.stringify(COMMAND_GUARD_MODE_ENV)}
const HOME_ENV = ${JSON.stringify(COMMAND_GUARD_HOME_ENV)}
const ALLOW_ENV = ${JSON.stringify(COMMAND_GUARD_ALLOW_ENV)}
const ADMITTED_ENV = ${JSON.stringify(COMMAND_GUARD_ADMITTED_ENV)}
const DEPTH_ENV = ${JSON.stringify(COMMAND_GUARD_DEPTH_ENV)}
const MAX_DEPTH_ENV = ${JSON.stringify(COMMAND_GUARD_MAX_DEPTH_ENV)}
const DEFAULT_MAX_DEPTH = ${COMMAND_GUARD_DEFAULT_MAX_DEPTH}
const MAX_WAIT_ENV = ${JSON.stringify(COMMAND_GUARD_MAX_WAIT_ENV)}
const HOST_WAIT_ENV = ${JSON.stringify(COMMAND_GUARD_HOST_WAIT_ENV)}
const TOP_WAIT_ENV = ${JSON.stringify(COMMAND_GUARD_TOP_WAIT_ENV)}
const CALLER_ENV = ${JSON.stringify(COMMAND_GUARD_CALLER_ENV)}
const EXCEPTIONS_DIR = ${JSON.stringify(COMMAND_GUARD_EXCEPTIONS_DIR)}
const CHROME_BLOCKED_ENV = ${JSON.stringify(COMMAND_GUARD_CHROME_BLOCKED_ENV)}
const CHROME_BINARIES = ${JSON.stringify(COMMAND_GUARD_CHROME_BINARIES)}
const CHROME_HEADLESS_NAME = ${JSON.stringify(COMMAND_GUARD_CHROME_HEADLESS_BINARY)}
const OPEN_BINARY = ${JSON.stringify(COMMAND_GUARD_OPEN_BINARY)}
const CHROME_REFUSAL = ${JSON.stringify(COMMAND_GUARD_CHROME_REFUSAL)}
const REFUSED_EXIT_CODE = ${COMMAND_GUARD_REFUSED_EXIT_CODE}
const OVERFLOW_SLOTS = ${COMMAND_GUARD_OVERFLOW_SLOTS}
const DEFAULT_HOST_WAIT_SEC = ${COMMAND_GUARD_DEFAULT_HOST_WAIT_SEC}
const DEFAULT_BROAD = ${JSON.stringify(COMMAND_GUARD_DEFAULT_BROAD)}
const DEFAULT_HEAVY_PACKAGES = ${JSON.stringify(COMMAND_GUARD_DEFAULT_HEAVY_PACKAGES)}
const MAX_BYTES_ENV = ${JSON.stringify(COMMAND_GUARD_MAX_BYTES_ENV)}
const DEFAULT_MAX_BYTES = ${COMMAND_GUARD_DEFAULT_MAX_BYTES}
const LOAD_PER_CORE = ${COMMAND_GUARD_LOAD_PER_CORE}
const MEM_LIMITS = ${JSON.stringify(HOST_MEM_PRESSURE_LIMITS)}
const DEFAULT_SLOTS = ${COMMAND_GUARD_DEFAULT_SLOTS}
const DEFAULT_MAX_WAIT_SEC = ${COMMAND_GUARD_DEFAULT_MAX_WAIT_SEC}
const DEFAULT_POLL_MS = ${DEFAULT_POLL_MS}
const BAKED_HOME = ${JSON.stringify(opts.home)}

// Shared implementations, embedded from their single source in the runtime.
// Group liveness, for slot reclamation. Same rule as the ancestry probe below:
// the ps binary is an ABSOLUTE path, because a ps binary the session put first on
// PATH could report a live holder's group as empty and get its slot reclaimed
// (over-admission), or make an empty one look alive (starvation). Where no
// absolute ps answers, /proc answers on Linux. As before, anything unprovable
// counts as LIVE: a slot is only taken over once its group is provably empty.
function groupHasLiveMembers(group, excludePid) {
  const ps = resolvePsPath()
  // No ps on this host at all: /proc answers (Linux). A ps that is there but
  // did not answer is a failure, and a failure counts as LIVE: only a proven
  // empty group is reclaimed, and an operator's broken ps-path must not be
  // silently replaced by another source.
  if (!ps) return procGroupHasLiveMembers(group, excludePid)
  try {
    const result = spawnSync(ps, ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8", timeout: 2000 })
    if (result.status !== 0) return true
    return String(result.stdout || "").trim().split("\n").some(line => {
      const [pid, pgid, status] = line.trim().split(/\s+/)
      return Number(pgid) === group && Number(pid) !== excludePid && Number(pid) !== result.pid && !String(status || "").startsWith("Z")
    })
  } catch { return true }
}

// The same question from the kernel, on a host with no ps at all: each
// /proc/<pid>/stat carries the process group (field 5) and its state (field 3).
// true (fail closed) where /proc is absent (macOS) or unreadable, so an
// unprovable group is never reclaimed.
function procGroupHasLiveMembers(group, excludePid) {
  try {
    if (!fs.existsSync("/proc/self/stat")) return true
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue
      const pid = Number(name)
      if (pid === excludePid || pid === process.pid) continue
      let stat
      try { stat = readFileSync("/proc/" + name + "/stat", "utf8") } catch { continue }
      // Fields counted from the last ")" of the comm field: 0 is state, 2 pgrp.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)
      if (Number(rest[2]) === group && !String(rest[0] || "").startsWith("Z")) return true
    }
    return false
  } catch { return true }
}
const slotKit = (${machineSlotKit.toString()})(fs, path, groupHasLiveMembers)
const memParsers = (${hostMemoryParsers.toString()})()
const classifier = (${commandGuardClassifier.toString()})(fs, path)
const opensChromeBundle = ${opensChromeBundle.toString()}

function realOf(p) {
  try { return realpathSync(p) } catch { return p }
}
const NAME = path.basename(process.argv[1] || "pnpm")
const shimDir = __dirname
const args = process.argv.slice(2)

function findReal() {
  const selfReal = realOf(shimDir)
  for (const d of (process.env.PATH || "").split(path.delimiter)) {
    if (!d) continue
    const candidate = path.join(d, NAME)
    try { if (!statSync(candidate).isFile()) continue } catch { continue }
    if (realOf(d) === selfReal) continue
    // heavy-gate's shim dir hands back to this guard when it has not run yet:
    // picking it as the real binary makes the two exec each other forever.
    if (/[\\/]\.agentproto[\\/]heavy-gate[\\/]bin$/.test(d)) continue
    return candidate
  }
  return null
}

let releaseSlot = function () {}
// The journaled decision of the command about to run; closed by a finished line.
let execution = null
const elapsedMs = () => Number(process.hrtime.bigint() / 1000000n)
// 75 is a refusal ("not run, try again later"); a guard failure keeps 1.
function deny(reason) {
  const file = process.env.AGENTPROTO_WORKTREE_ADMISSION_RESULT
  if (file) appendFileSync(file, JSON.stringify({ outcome: "denied", reason: reason }) + "\n")
  process.exit(reason === "admission_error" || reason === "unsupported_process_group" ? 1 : REFUSED_EXIT_CODE)
}
const ADMISSION_STATUS_ENV = "AGENTPROTO_WORKTREE_ADMISSION_STATUS"
const ADMISSION_GATE_ENV = "AGENTPROTO_WORKTREE_ADMISSION_GATE"
const admissionToken = process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2)
function writeAdmissionStatus(state) {
  const file = process.env[ADMISSION_STATUS_ENV]
  if (!file) return
  try { appendFileSync(file, JSON.stringify({ state: state, token: admissionToken }) + "\n") } catch { /* status is advisory */ }
}
async function waitForAdmissionGate() {
  const base = process.env[ADMISSION_GATE_ENV]
  if (!base) return true
  const gate = base + "." + admissionToken
  for (;;) {
    try {
      const decision = readFileSync(gate, "utf8").trim()
      if (decision === "go") return true
      if (decision === "deny") return false
    } catch { /* not opened yet */ }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
const INSTALL_WORKER_ENV = "AGENTPROTO_INSTALL_WORKER"
// Legacy: nested-install proof is host-side now (install lease / install-tagged
// admission record owned by an ancestor). The name is kept only to strip it from
// the base and worker env, so a session that exports it cannot make its own
// value reach a subprocess of ours.
const INSTALL_OWNER_ENV = "AGENTPROTO_INSTALL_OWNER_PID"
const INSTALL_PPID_ENV = "AGENTPROTO_INSTALL_PPID"
const installWorker = Boolean(process.send && process.env[INSTALL_WORKER_ENV] === "1")
let runningInstall = false
let cancellingInstall = false
if (installWorker) {
  const cancel = () => {
    if (cancellingInstall) return
    cancellingInstall = true
    if (!runningInstall) process.exit(1)
    // The IPC channel closes even when SIGKILL prevents the outer shim from
    // forwarding signals. Keep the worker alive to escalate for descendants.
    process.kill(-process.pid, "SIGTERM")
    setTimeout(() => process.kill(-process.pid, "SIGKILL"), 4000)
  }
  process.on("disconnect", cancel)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, cancel)
  if (!process.connected) cancel()
}

function startInstallWorker() {
  // The worker is its own process group. Its lease remains on disk until
  // both the worker and the package manager's process group have exited.
  const workerEnv = { ...process.env, [INSTALL_WORKER_ENV]: "1", [INSTALL_PPID_ENV]: String(process.ppid) }
  delete workerEnv[INSTALL_OWNER_ENV]
  const worker = spawn(process.execPath, process.argv.slice(1), {
    detached: true,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: workerEnv,
  })
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => worker.kill(signal))
  }
  worker.on("error", err => {
    process.stderr.write("agentproto command guard: cannot start install worker: " + err.message + "\n")
    deny("admission_error")
  })
  worker.on("exit", code => {
    process.exitCode = code == null ? 1 : code
  })
}

function run(real, env) {
  const started = elapsedMs()
  const finished = (code, signal) => {
    if (execution) journal({ ...execution, phase: "finished", runMs: elapsedMs() - started, exitCode: code, signal: signal })
  }
  if (installWorker) {
    runningInstall = true
    const child = spawn(real, args, { stdio: "inherit", env: env })
    const finish = (code, signal) => {
      if (cancellingInstall) return
      if (groupHasLiveMembers(process.pid, process.pid)) {
        setTimeout(() => finish(code, signal), 100)
        return
      }
      finished(code, signal)
      try { releaseSlot() } catch { /* the heavy slot is reclaimed when the worker exits */ }
      process.exit(code == null ? 1 : code)
    }
    child.on("error", err => {
      process.stderr.write("agentproto command guard: cannot run " + NAME + ": " + err.message + "\n")
      finish(127, null)
    })
    child.on("exit", finish)
    return
  }
  const r = spawnSync(real, args, { stdio: "inherit", env: env })
  try { releaseSlot() } catch { /* the slot is reclaimed once this pid is gone */ }
  finished(r.error ? 127 : r.status, r.signal)
  if (r.error) {
    process.stderr.write("agentproto command guard: cannot run " + NAME + ": " + r.error.message + "\n")
    process.exit(127)
  }
  if (r.signal) { try { process.kill(process.pid, r.signal) } catch { /* fall through */ } process.exit(1) }
  process.exit(typeof r.status === "number" ? r.status : 1)
}

// The guard reads host config from the baked home only. HOME_ENV is ignored:
// a session could point it at a forged home whose mode is "off".
const home = BAKED_HOME
const guardDir = path.join(home, "command-guard")

// Chrome refused here, before anything else (the mode included): a launch by one
// of these names aborts in this session's sandbox and macOS shows the operator a
// crash dialog. One line, the guard's refusal code, and the name only in the
// journal — no wait, no slot, no exception: the session was told what to call.
const chromeRefused = (function () {
  const level = String(process.env[CHROME_BLOCKED_ENV] || "").trim().toLowerCase()
  if (level !== "app" && level !== "all") return null
  if (CHROME_BINARIES.indexOf(NAME) >= 0) return NAME
  if (level === "all" && NAME === CHROME_HEADLESS_NAME) return NAME
  if (NAME === OPEN_BINARY && opensChromeBundle(args)) return NAME
  return null
})()
if (chromeRefused) {
  journal({
    t: new Date().toISOString(),
    session: process.env[SESSION_ID_ENV] || null,
    caller: process.env[CALLER_ENV] || null,
    cwd: currentDir(),
    ppid: process.ppid,
    command: chromeRefused,
    decision: "deny",
    reasonCode: "chrome",
  })
  process.stderr.write(
    "agentproto command guard: refused " + (NAME === OPEN_BINARY ? "open of a Chrome app bundle" : NAME) + ". " +
    CHROME_REFUSAL + "\n"
  )
  process.exit(REFUSED_EXIT_CODE)
}

const real = findReal()
if (!real) {
  process.stderr.write("agentproto command guard: real '" + NAME + "' not found on PATH\n")
  process.exit(127)
}

// Loop breaker, before anything else (mode included): a guard re-run by
// another wrapper on PATH would otherwise spawn one process per hop forever.
const depth = Math.max(0, Math.floor(Number(process.env[DEPTH_ENV]) || 0)) + 1
const maxDepth = Math.max(1, Math.floor(Number(process.env[MAX_DEPTH_ENV]) || DEFAULT_MAX_DEPTH))
if (depth > maxDepth) {
  process.stderr.write(
    "agentproto command guard: recursion detected (depth " + depth + " > " + maxDepth + ") for " + NAME +
    ": another wrapper on PATH (" + real + ") runs the guard again. Make that wrapper call the next binary on PATH, not the guard, or remove it.\n"
  )
  process.exit(126)
}
const baseEnv = Object.assign({}, process.env)
baseEnv[DEPTH_ENV] = String(depth)
delete baseEnv[INSTALL_WORKER_ENV]
delete baseEnv[INSTALL_PPID_ENV]
delete baseEnv[INSTALL_OWNER_ENV]
// Meant for the command the session runs itself, never for what it starts.
delete baseEnv[TOP_WAIT_ENV]

function readSetting(file) {
  try { return readFileSync(path.join(guardDir, file), "utf8").trim() } catch { return "" }
}

function resolveMode() {
  const norm = function (raw) {
    const v = String(raw || "").trim().toLowerCase()
    if (v === "off" || v === "0" || v === "false") return "off"
    if (v === "observe" || v === "observation") return "observe"
    if (v === "active" || v === "enforce" || v === "on" || v === "1") return "active"
    return null
  }
  // Host config only (file in the baked home). The session env can set MODE_ENV
  // to "off" and would otherwise disable the guard: never trust it.
  return norm(readSetting("mode")) || "observe"
}

// Policy settings: host config file only (session env is never trusted).
function intSetting(file, def, min) {
  const raw = readSetting(file)
  const v = String(raw == null ? "" : raw).trim()
  if (/^\d+$/.test(v) && Number(v) >= min) return Number(v)
  return def
}

// A wait CEILING. The host file sets it; a caller may pass a smaller one in the
// environment (a session's own command must end before its harness's tool
// timeout, an app build before its own timeout) and gets the smaller of the
// two. Never the larger: the session controls its env, so an env value that
// could lengthen a wait would let it sit past what the host allows.
function capSec(envName, ceilingSec) {
  const raw = String(process.env[envName] == null ? "" : process.env[envName]).trim()
  if (!/^\d+$/.test(raw)) return ceilingSec
  return Math.min(ceilingSec, Number(raw))
}

function heavyPackages() {
  const raw = readSetting("heavy-packages")
  const names = String(raw == null ? "" : raw).split(/[\s,]+/).filter(Boolean)
  if (names.length > 0) return names[0] === "none" ? [] : names
  return DEFAULT_HEAVY_PACKAGES
}

function broadPolicy() {
  const v = readSetting("broad").trim().toLowerCase()
  if (v === "deny" || v === "queue") return v
  return DEFAULT_BROAD
}

// Journal only: the marker never holds a command (see the header).
function hostVerdict(now) {
  try {
    const st = JSON.parse(readFileSync(path.join(home, "host-guard", "state.json"), "utf8"))
    const exp = Date.parse(st && st.expiresAt)
    if (st && (st.verdict === "CRIT" || st.verdict === "WARN") && Number.isFinite(exp) && exp > now) return st.verdict
  } catch { /* unreadable marker: not armed */ }
  return "OK"
}

// Top memory consumers ("name pid MB"), best effort, for the refusal message.
function topConsumers(n) {
  try {
    const ps = resolvePsPath()
    if (!ps) return []
    const r = spawnSync(ps, ["-A", "-o", "pid=,rss=,comm="], { encoding: "utf8", timeout: 2000 })
    const rows = []
    for (const line of String(r.stdout || "").split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
      if (m) rows.push({ pid: m[1], kb: Number(m[2]), name: path.basename(m[3].trim()) })
    }
    rows.sort(function (a, b) { return b.kb - a.kb })
    return rows.slice(0, n).map(function (x) { return x.name + " (pid " + x.pid + ", " + Math.round(x.kb / 1024) + " Mo)" })
  } catch { return [] }
}

function loadFacts() {
  const forced = readSetting("load")
  if (forced) {
    const p = forced.split(",")
    const l = Number(p[0]); const c = Number(p[1])
    if (Number.isFinite(l) && Number.isFinite(c) && c > 0) return { load1: l, cores: c }
  }
  return { load1: os.loadavg()[0], cores: Math.max(1, os.cpus().length) }
}

// { swapPercent, memAvailablePercent, level } or null when it cannot be
// measured. level: the macOS kernel's own pressure level (1 normal, 2 warning,
// 4 critical), journaled only; null elsewhere.
function memoryFacts() {
  const forced = readSetting("memory")
  if (forced) {
    const p = forced.split(",")
    const s = Number(p[0]); const a = Number(p[1])
    if (Number.isFinite(s) && Number.isFinite(a)) return { swapPercent: s, memAvailablePercent: a, level: Number(p[2]) || null, source: process.platform === "darwin" ? "memory_pressure" : "meminfo" }
  }
  try {
    if (process.platform === "linux") {
      const m = memParsers.meminfo(readFileSync("/proc/meminfo", "utf8"))
      if (!m || !m.totalBytes) return null
      // No swap configured: the swap leg is already exhausted.
      const swapPercent = m.swapTotalBytes ? (m.swapUsedBytes / m.swapTotalBytes) * 100 : 100
      return { swapPercent: swapPercent, memAvailablePercent: (m.availableBytes / m.totalBytes) * 100, level: null, source: "meminfo" }
    }
    if (process.platform === "darwin") {
      const opt = { encoding: "utf8", timeout: 2000 }
      const sysctl = String(spawnSync("sysctl", ["-n", "vm.swapusage", "kern.memorystatus_vm_pressure_level"], opt).stdout || "")
      const sw = memParsers.swapUsage(sysctl)
      const level = /^\d+$/m.exec(sysctl)
      const total = os.totalmem()
      const pressureText = String(spawnSync("memory_pressure", [], opt).stdout || "")
      let freePercent = memParsers.memoryPressureFreePercent(pressureText)
      let source = "memory_pressure"
      if (freePercent === undefined) {
        const avail = memParsers.vmStatAvailable(String(spawnSync("vm_stat", [], opt).stdout || ""))
        if (avail !== undefined && total) { freePercent = (avail / total) * 100; source = "vm_stat" }
      }
      // Swap is reported only on macOS, so it must not gate the memory check
      // (a failed sysctl probe leaves swapPercent null, not memory unmeasured).
      if (freePercent === undefined || !total) return null
      const swapPercent = sw ? (sw.totalBytes > 0 ? (sw.usedBytes / sw.totalBytes) * 100 : 100) : null
      return { swapPercent: swapPercent, memAvailablePercent: freePercent, level: level ? Number(level[0]) : null, source: source }
    }
  } catch { /* fail-open: unmeasured memory never saturates */ }
  return null
}

function health(now) {
  const verdict = hostVerdict(now)
  const f = loadFacts()
  const perCore = f.load1 / f.cores
  const mem = memoryFacts()
  const reasons = []
  const codes = []
  if (perCore > LOAD_PER_CORE) {
    codes.push("load")
    reasons.push("charge " + perCore.toFixed(1) + " par coeur")
  }
  if (mem && memParsers.memoryExhausted(mem.swapPercent, mem.memAvailablePercent, MEM_LIMITS, process.platform)) {
    codes.push("memory")
    if (process.platform === "darwin") {
      const freeLabel = mem.source === "vm_stat" ? "vm_stat" : "memory_pressure free"
      reasons.push("mémoire libre (" + freeLabel + ") " + mem.memAvailablePercent.toFixed(1) + "% (<= " + MEM_LIMITS.memAvailablePercent + "%)")
    } else {
      reasons.push("mémoire épuisée (swap " + Math.round(mem.swapPercent ?? 0) + "%, RAM dispo " + mem.memAvailablePercent.toFixed(1) + "%)")
    }
  }
  return { verdict: verdict, perCore: perCore, mem: mem, reasons: reasons, codes: codes, saturated: reasons.length > 0 }
}

function resolvePsPath() {
  const configured = readSetting("ps-path")
  // none says this host has no usable ps: the kernel's own tables are then the
  // source (Linux), and a host without /proc fails closed. Any other value is the
  // absolute path to run, and a path that does not answer is a FAILURE — it is
  // never replaced by another source behind the operator's back.
  if (configured === "none") return null
  if (configured) return configured
  return ["/bin/ps", "/usr/bin/ps"].find(function (p) { return fs.existsSync(p) }) || null
}

// Pids above this process (parent, grandparent...), for nested detection.
// The ps binary is always an ABSOLUTE path ({@link resolvePsPath}): a ps binary
// the session put first on PATH could claim any live holder as this command's
// ancestor. On a host with no ps at all the kernel's own parent links answer
// (/proc, Linux); a ps that exists but does not answer, and a host with neither,
// leave the ancestry unknown — null, which every caller treats as "no nested
// proof".
function ancestorPids(psPath) {
  // No ps on this host at all: /proc answers (Linux). A ps that is there but
  // did not answer is a failure, and a failure means the ancestry is unknown
  // (fail closed) — never a quiet substitute for an operator's ps-path.
  if (!psPath) return procAncestorPids()
  try {
    const r = spawnSync(psPath, ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2000 })
    if (r.status !== 0) return null
    const parent = new Map()
    for (const line of String(r.stdout || "").split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)/.exec(line)
      if (m) parent.set(Number(m[1]), Number(m[2]))
    }
    if (parent.size === 0) return null
    const out = new Set()
    let pid = process.ppid
    for (let i = 0; i < 128 && pid > 1 && !out.has(pid); i++) { out.add(pid); pid = parent.get(pid) || 0 }
    return out
  } catch { return null }
}

// Ancestors on a host with no ps at all (NixOS, minimal containers):
// /proc/<pid>/status carries PPid. null where /proc is absent (macOS).
// Reached only when resolvePsPath() found nothing — not as a substitute for a
// ps that is configured but broken.
function procAncestorPids() {
  try {
    if (!fs.existsSync("/proc/self/status")) return null
    const out = new Set()
    let pid = process.ppid
    for (let i = 0; i < 128 && pid > 1 && !out.has(pid); i++) {
      out.add(pid)
      const m = /^PPid:\s*(\d+)$/m.exec(readFileSync("/proc/" + pid + "/status", "utf8"))
      pid = m ? Number(m[1]) : 0
    }
    return out.size > 0 ? out : null
  } catch { return null }
}

// Identity of a process, so a recycled pid cannot inherit its predecessor's
// admission: the pid's own start time, prefixed by the source that produced it.
// Read the same way at write and at read time, so two tokens are comparable.
// null when it cannot be read — an unprovable identity never counts as a match.
function processStartToken(pid) {
  try {
    if (fs.existsSync("/proc/" + pid + "/stat")) {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8")
      // Field 22, starttime. comm (field 2) may hold spaces and parens, so
      // fields are counted from the last ")" instead of from the start.
      const started = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19]
      if (started) return "proc:" + started
      return null
    }
  } catch { return null }
  const ps = resolvePsPath()
  if (!ps) return null
  try {
    const r = spawnSync(ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 })
    const v = String(r.stdout == null ? "" : r.stdout).trim()
    return r.status === 0 && v ? "ps:" + v : null
  } catch { return null }
}

// The reason of the operator's exception covering this command, or null. From
// the daemon's home and the real process tree only: nothing here is taken from
// the env, the session being watched controls it (hence ps by absolute path).
function operatorException(now) {
  const dir = path.join(BAKED_HOME, "command-guard", EXCEPTIONS_DIR)
  const live = []
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        const e = JSON.parse(readFileSync(path.join(dir, name), "utf8"))
        if (e && e.pid > 1 && typeof e.reason === "string" && e.reason && Date.parse(e.expiresAt) > now) live.push(e)
      } catch { /* unreadable: no exception */ }
    }
  } catch { return null }
  if (live.length === 0) return null
  const up = ancestorPids(resolvePsPath())
  const found = up && live.find(function (e) { return up.has(e.pid) })
  return found ? found.reason : null
}

const ADMISSIONS_DIR = "admissions"

function admissionsDir() {
  return path.join(BAKED_HOME, "command-guard", ADMISSIONS_DIR)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return Boolean(err && err.code === "EPERM") }
}

const ADMISSION_TMP_MAX_AGE_MS = 10 * 60 * 1000

function liveAdmissions() {
  const dir = admissionsDir()
  const live = []
  const now = Date.now()
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      // Sibling of the atomic write, left when its writer died between write and
      // rename: it proves nothing, and only a sweep keeps the dir bounded.
      if (name.endsWith(".tmp")) {
        try { if (now - fs.statSync(file).mtimeMs > ADMISSION_TMP_MAX_AGE_MS) fs.unlinkSync(file) } catch { /* already gone */ }
        continue
      }
      if (!name.endsWith(".json")) continue
      try {
        const e = JSON.parse(readFileSync(file, "utf8"))
        const started = e && typeof e.startedAt === "string" ? Date.parse(e.startedAt) : NaN
        const tooOld = !Number.isFinite(started) || (now - started > 24 * 60 * 60 * 1000)
        const alive = e && e.pid > 1 && (e.pid === process.pid || pidAlive(e.pid))
        // Alive is not enough: a pid recycled inside the 24h window would
        // inherit the record and claim a nesting it does not have. The recorded
        // start time must still be this pid's start time.
        const sameProcess = alive && typeof e.procStarted === "string" && e.procStarted !== "" &&
          e.procStarted === processStartToken(e.pid)
        if (sameProcess && !tooOld) { live.push(e); continue }
        // Dead, stale or identity mismatch: gc opportunistically (a SIGKILLed
        // shim leaks its file).
        try { fs.unlinkSync(file) } catch { /* already gone */ }
      } catch {
        // Unreadable/corrupt: not a proof; remove to avoid unbounded buildup.
        try { fs.unlinkSync(file) } catch { /* ignore */ }
      }
    }
  } catch { /* no dir */ }
  return live
}

// Record that this admitted shim process is running a heavy command. Written in
// the daemon's baked home (host-owned), never in a session-named home. Nested
// commands prove they run under an admitted one by finding this pid above them;
// the ADMITTED env marker is not trusted because a session can set it.
function writeAdmission(pid, facts) {
  const dir = admissionsDir()
  const file = path.join(dir, pid + "-" + facts.attempt + ".json")
  const payload = JSON.stringify({ pid: pid, command: facts.command, session: facts.session, startedAt: facts.t, procStarted: processStartToken(pid), attempt: facts.attempt, kind: facts.class || null }) + "\n"
  try {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = file + "." + process.pid + ".tmp"
    fs.writeFileSync(tmp, payload)
    fs.renameSync(tmp, file)
  } catch {
    try { fs.unlinkSync(file + "." + process.pid + ".tmp") } catch { /* ignore */ }
    return function () {}
  }
  return function () { try { fs.unlinkSync(file) } catch { /* already gone */ } }
}

// How a refused session asks: the operator decides, from their own terminal.
function exceptionHelp() {
  const session = process.env[SESSION_ID_ENV]
  return (session
    ? "Exception: ask the operator to run, from their own terminal: agentproto host guard-exception --session " + session + " --reason <why>."
    : "Exception: only for a daemon session, granted by the operator (agentproto host guard-exception).") +
    (process.env[ALLOW_ENV] ? " " + ALLOW_ENV + " is ignored." : "")
}

function journal(rec) {
  try {
    mkdirSync(guardDir, { recursive: true })
    const file = path.join(guardDir, "journal.jsonl")
    try {
      const max = Number(process.env[MAX_BYTES_ENV]) || DEFAULT_MAX_BYTES
      if (statSync(file).size > max) renameSync(file, file + ".1")
    } catch { /* missing file or rotation failure: append */ }
    appendFileSync(file, JSON.stringify(rec) + "\n")
  } catch { /* fail-open: the journal never touches the command */ }
}

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* no wait available */ }
}

let mode = "observe"
try { mode = resolveMode() } catch { mode = "observe" }
if (mode === "off") run(real, baseEnv)

const admittedEnv = Object.assign({}, baseEnv)
admittedEnv[ADMITTED_ENV] = "1"
let childEnv = baseEnv

function currentDir() {
  try { return process.cwd() } catch { return null }
}

// Journal fields known before any probe. Of the command line, only the verb and
// the filter values: argv and environment values may carry secrets.
function commandFacts(start, attempt, c) {
  const caller = process.env[CALLER_ENV]
  return {
    t: new Date(start).toISOString(),
    session: process.env[SESSION_ID_ENV] || null,
    caller: caller ? caller.slice(0, 80) : null,
    cwd: currentDir(),
    // An install is judged by a worker: report the parent of the outer shim.
    ppid: Number(installWorker && process.env[INSTALL_PPID_ENV]) || process.ppid,
    command: !c ? NAME : c.verb.split(" ")[0] === NAME ? c.verb : NAME + " " + c.verb,
    class: c ? c.kind : null,
    filters: classifier.filters(args).slice(0, 20).map(function (f) { return f.slice(0, 200) }),
    mode: mode,
    attempt: attempt,
  }
}

async function admitAndRun() {
  let enforcingInstall = false
  const start = Date.now()
  const token = process.pid + "-" + start + "-" + Math.random().toString(36).slice(2)
  let c = null
  try {
    const queuedAt = elapsedMs()
    c = classifier.classify(NAME, args, process.cwd(), {
      watchDefault: Boolean(process.stdout.isTTY && process.stdin.isTTY) && !process.env.CI,
      heavyPackages: heavyPackages(),
    })
    if (c.kind === "targeted") {
      // Never held: no memory probe, no ps, two appended lines.
      const f = loadFacts()
      execution = { ...commandFacts(start, token, c), loadPerCore: Math.round((f.load1 / f.cores) * 100) / 100, decision: "pass" }
      journal(execution)
    } else if (classifier.isHeavy(c)) {
      const install = c.kind === "install"
      enforcingInstall = install && mode === "active"
      const resultFile = process.env.AGENTPROTO_WORKTREE_ADMISSION_RESULT
      let refused = false
      try { refused = Boolean(resultFile) && statSync(resultFile).size > 0 } catch { /* no result file: nothing was refused */ }
      if (refused) process.exit(REFUSED_EXIT_CODE)
      if (enforcingInstall && process.platform === "win32") {
        process.stderr.write("agentproto command guard: install admission requires process-group support\n")
        deny("unsupported_process_group")
      }
      const facts = commandFacts(start, token, c)
      const command = facts.command
      const session = facts.session
      // The shim's own pid proves admission to nested descendants. Never trust a
      // session-supplied owner pid (a session could set it to its own ancestor).
      const admissionPid = process.pid > 1 ? process.pid : 0
      const slots = intSetting("slots", DEFAULT_SLOTS, 1)
      // top-wait bounds only the top-level session command (depth 1), not
      // inner commands started by it.
      const topWaitSec = (install || depth > 1) ? Infinity : capSec(TOP_WAIT_ENV, intSetting("top-wait", Infinity, 0))
      const maxWaitMs = Math.min(topWaitSec, capSec(MAX_WAIT_ENV, intSetting("max-wait", DEFAULT_MAX_WAIT_SEC, 0))) * 1000
      const hostWaitMs = Math.min(maxWaitMs, capSec(HOST_WAIT_ENV, intSetting("host-wait", DEFAULT_HOST_WAIT_SEC, 0)) * 1000)
      const pollMs = intSetting("poll-ms", DEFAULT_POLL_MS, 10)
      const paths = slotKit.slotPaths(path.join(guardDir, "slot-locks", "slot"), slots)
      const overflowPaths = slotKit.slotPaths(path.join(guardDir, "slot-locks", "overflow"), OVERFLOW_SLOTS)
      const installPaths = [path.join(os.homedir(), ".agentproto-install-admission", "lease")]

      // An install started by an install that already holds the quota is
      // re-entrant: it runs inside that quota instead of waiting on it. Proof is
      // host-side only (a live install-quota lease or an admission record tagged
      // as install, owned by an ancestor). AGENTPROTO_INSTALL_OWNER_PID is
      // session-controlled and ignored.
      let nestedInstall = false
      if (enforcingInstall && !installWorker) {
        const up = ancestorPids(resolvePsPath())
        if (up) {
          const installOwners = slotKit.liveHolders(installPaths, Date.now())
          nestedInstall = installOwners.some(function (x) { return up.has(x.pid) }) ||
            liveAdmissions().some(function (a) { return a.kind === "install" && up.has(a.pid) })
        }
        // Unknown ancestry (no absolute ps / ps failed): fail closed (do not skip
        // install admission). No PATH lookup.
      }
      if (enforcingInstall && !installWorker && !nestedInstall) {
        startInstallWorker()
        return
      }
      childEnv = admittedEnv
      const processGroup = installWorker ? process.pid : 0
      const reason = operatorException(Date.now())
      let decision = null
      let slot = null
      let overflow = null
      let h = null
      let holders = []
      let waitReason = ""
      let reasonCode = null
      let limitMs = maxWaitMs

      // A nested command is one started under a command this guard already
      // admitted. The only trusted proof is host-side: a live slot / overflow
      // holder, or an admission record written by the shim, whose pid is above
      // this process. The ADMITTED_ENV marker is set for children but NEVER
      // grants admission on its own: a session could set it to unblock itself.
      if (nestedInstall) decision = "nested"
      else if (!install) {
        holders = slotKit.liveHolders(paths, Date.now())
        const owners = holders.concat(slotKit.liveHolders(overflowPaths, Date.now()))
        const admissions = liveAdmissions()
        if (owners.length > 0 || admissions.length > 0) {
          const up = ancestorPids(resolvePsPath())
          // Unknown ancestry (no absolute ps / ps failed): fail closed, no PATH
          // lookup. Nested bypass requires proven host-side ancestry.
          if (up && (owners.some(function (x) { return up.has(x.pid) }) || admissions.some(function (a) { return up.has(a.pid) }))) {
            decision = "nested"
          }
        }
      }

      // Workspace-wide work belongs on CI: refused at once, no slot, no wait.
      let broadDenied = false
      if (decision === null && c.broad && !reason && broadPolicy() === "deny") {
        reasonCode = "broad"
        if (mode === "active") { decision = "deny"; broadDenied = true }
        else decision = "would-deny"
      }

      const record = function (outcome) {
        const waitMs = elapsedMs() - queuedAt
        return {
          ...facts,
          verdict: h ? h.verdict : null,
          loadPerCore: h ? Math.round(h.perCore * 100) / 100 : null,
          swapPercent: h && h.mem ? (h.mem.swapPercent === null ? null : Math.round(h.mem.swapPercent)) : null,
          memAvailablePercent: h && h.mem ? Math.round(h.mem.memAvailablePercent * 10) / 10 : null,
          memPressureLevel: h && h.mem ? h.mem.level : null,
          memSource: h && h.mem ? h.mem.source : null,
          reasons: h ? h.codes : [],
          slot: slot,
          slots: slots,
          holders: holders.length,
          waitSec: Math.round(waitMs / 100) / 10,
          waitMs: waitMs,
          reasonCode: reasonCode,
          decision: outcome,
          ...(overflow ? { overflow: overflow } : {}),
          ...(c.broad ? { broad: true } : {}),
        }
      }

      let lastNotice = -1
      let slept = false
      let announcedWait = false
      while (decision === null) {
        const now = Date.now()
        h = health(now)
        if (mode !== "active") {
          holders = slotKit.liveHolders(paths, now)
          decision = h.saturated ? "would-deny" : holders.length >= slots ? "would-queue" : "allow"
          break
        }
        if (h.saturated) {
          reasonCode = "host_pressure"
          waitReason = "machine saturée (" + h.reasons.join(", ") + ")"
        }
        if (!h.saturated || reason) {
          const got = slotKit.acquireFirstFree(paths, token, now, { command: command, session: session })
          if (got.index >= 0) {
            releaseSlot = function () { slotKit.releaseSlot(got.path, token) }
            // The class lease and the heavy lease are held together only while running.
            const quota = install ? slotKit.acquireFirstFree(installPaths, token, now, { command, session, installQuota: true, processGroup }) : null
            if (!quota || quota.index >= 0) {
              slot = got.index
              decision = h.saturated ? "bypass" : slept ? "queued" : "allow"
              break
            }
            releaseSlot()
            releaseSlot = function () {}
            reasonCode = "install_quota"
            waitReason = "une installation est déjà en cours"
          } else {
            holders = got.holders
            reasonCode = "heavy_slots"
            waitReason = holders.length + " commande(s) lourde(s) déjà en cours sur " + slots + " place(s)"
          }
        } else {
          holders = slotKit.liveHolders(paths, now)
        }
        if (reason && !install) {
          decision = "bypass"
          const extra = slotKit.acquireFirstFree(overflowPaths, token, now, { command: command, session: session })
          overflow = extra.index >= 0 ? "held" : "full"
          if (extra.index >= 0) {
            slot = extra.index
            releaseSlot = function () { slotKit.releaseSlot(extra.path, token) }
          } else if (admissionPid > 1) {
            // No slot to hold the lease on: record the admission in the
            // host-owned dir so a nested command still proves this one.
            releaseSlot = writeAdmission(admissionPid, facts)
          }
          break
        }
        const waited = elapsedMs() - queuedAt
        // Host pressure rarely clears within minutes: wait briefly, then refuse.
        limitMs = reasonCode === "host_pressure" ? hostWaitMs : maxWaitMs
        if (waited >= limitMs) { decision = "deny"; break }
        const tick = Math.floor(waited / 30000)
        if (tick !== lastNotice) {
          lastNotice = tick
          process.stderr.write(
            "agentproto command guard: " + command + " en attente : " + waitReason +
            ". Détenteurs : " + (holders.length ? slotKit.describeHolders(holders) : "aucun") +
            ". Attendu " + Math.round(waited / 1000) + " s sur " + Math.round(limitMs / 1000) + " s max.\n"
          )
        }
        if (!announcedWait) {
          announcedWait = true
          writeAdmissionStatus("waiting")
          // Written now: a killed waiter never reaches its decision line.
          journal({ ...record("waiting"), phase: "waiting" })
        }
        const delay = Math.min(pollMs, Math.max(1, limitMs - waited))
        if (installWorker) await new Promise(resolve => setTimeout(resolve, delay))
        else sleepMs(delay)
        slept = true
      }

      const rec = record(decision)
      // Kept for every accepted command: on a calm host the decision is "allow".
      if (reason && decision !== "deny") rec.reason = String(reason).slice(0, 200)
      if ((decision === "allow" || decision === "queued") && admissionPid > 1) {
        const releaseAdmission = writeAdmission(admissionPid, facts)
        const releaseHeld = releaseSlot
        releaseSlot = function () { try { releaseAdmission() } finally { releaseHeld() } }
      }
      journal(rec)
      if (broadDenied) {
        process.stderr.write(
          "agentproto command guard: refusé : " + command + " construit ou teste tout le workspace. " +
          "Ce travail tourne sur la CI : pousse ta branche et lis la CI. " +
          "Restent permis : un paquet (--filter <paquet> build, test ou check-types), un fichier de test, " +
          "et les dépendances d'un paquet (turbo run build --filter <paquet>^...). " +
          exceptionHelp() + "\n"
        )
        deny(reasonCode)
      }
      if (decision === "deny") {
        if (announcedWait) writeAdmissionStatus("done")
        if (reasonCode === "host_pressure" && h) {
          const top = topConsumers(5)
          const memoryDetail = h.codes.indexOf("memory") >= 0 && h.mem
            ? (process.platform === "darwin"
                ? "Mémoire libre (" + (h.mem.source === "vm_stat" ? "vm_stat" : "memory_pressure") + ") : " + h.mem.memAvailablePercent.toFixed(1) + "%. "
                : "Mémoire : swap " + Math.round(h.mem.swapPercent ?? 0) + "%, RAM dispo " + h.mem.memAvailablePercent.toFixed(1) + "%. ")
            : ""
          process.stderr.write(
            "agentproto command guard: refusé après " + Math.round(limitMs / 1000) + " s : " + command + " (" + waitReason + "). " +
            memoryDetail +
            (top.length ? "Principaux consommateurs : " + top.join(", ") + ". " : "") +
            "Libère de la mémoire (ferme des sessions ou des processus orphelins), ou pousse ta branche et lis la CI. " +
            "Les tests ciblés (--filter <paquet> test, un fichier de test) restent permis. " +
            exceptionHelp() + "\n"
          )
        } else process.stderr.write(
          "agentproto command guard: refusé après " + Math.round(limitMs / 1000) + " s d'attente : " + command + " (" + waitReason + "). " +
          (h && h.saturated ? "Machine saturée : pousse ta branche et lis la CI. " : "Réessaie plus tard ou pousse ta branche et lis la CI. ") +
          "Les tests ciblés (--filter <paquet> test, un fichier de test) restent permis.\n"
        )
        deny(reasonCode)
      }
      if (announcedWait && decision !== "would-deny") {
        writeAdmissionStatus("admitted")
        if (!(await waitForAdmissionGate())) deny("admission_error")
      }
      execution = rec
    }
  } catch (error) {
    if (enforcingInstall) {
      try { releaseSlot() } finally {
        process.stderr.write("agentproto command guard: admission failed: " + error.message + "\n")
        try { deny("admission_error") } finally { process.exit(1) }
      }
    }
    // Only an enforced install fails closed; every other command keeps the
    // guard's fail-open behavior.
    try {
      execution = { ...commandFacts(start, token, c), decision: "error", error: String((error && (error.code || error.name)) || error).slice(0, 80) }
      journal(execution)
    } catch { /* fail-open: the journal never touches the command */ }
  }

  run(real, childEnv)
}

admitAndRun()
`
}

function underTempDir(dir: string): boolean {
  const real = (p: string): string => { try { return realpathSync(p) } catch { return resolve(p) } }
  const target = resolve(dir)
  return [tmpdir(), real(tmpdir())].some(t => target === t || target.startsWith(t + sep))
}

// Memoize per (dir, node, home, platform) so repeated spawns don't rewrite the files.
const shimsCache = new Map<string, Promise<string>>()

/** The names one host gets a shim for: the Chrome and `open` ones are macOS-only. */
function commandGuardShimNames(platform: NodeJS.Platform): string[] {
  const names: string[] = [...COMMAND_GUARD_BINARIES]
  if (platform !== "darwin") return names
  return [
    ...names,
    COMMAND_GUARD_CHROME_HEADLESS_BINARY,
    ...COMMAND_GUARD_CHROME_BINARIES,
    COMMAND_GUARD_OPEN_BINARY,
  ]
}

/**
 * Ensure the shim directory holds executable `pnpm`, `npm` and `yarn` guards
 * (next to the `gh` shim) and return its absolute path. Idempotent per process.
 */
export function ensureCommandGuardShims(opts: {
  baseDir?: string
  nodePath?: string
  home?: string
  /** Host the shims are written for; tests render the macOS set on any host. */
  platform?: NodeJS.Platform
} = {}): Promise<string> {
  const baseDir = opts.baseDir ?? defaultGhShimBaseDir()
  // A test run must never install shims outside a temp dir: they would land in
  // the developer's real ~/.agentproto/shims and shadow their real tools.
  if (process.env.VITEST && !underTempDir(baseDir)) {
    return Promise.reject(new Error(`command guard: refusing to write shims to ${baseDir} from a test run`))
  }
  const nodePath = opts.nodePath ?? process.execPath
  const home = opts.home ?? agentprotoHome()
  const platform = opts.platform ?? process.platform
  const key = `${baseDir} ${nodePath} ${home} ${platform}`
  const cached = shimsCache.get(key)
  if (cached) return cached
  const task = (async () => {
    await mkdir(baseDir, { recursive: true })
    const script = renderCommandGuardShimScript({ nodePath, home })
    for (const name of commandGuardShimNames(platform)) {
      const p = join(baseDir, name)
      await writeFile(p, script, "utf8")
      await chmod(p, 0o755)
    }
    return resolve(baseDir)
  })()
  shimsCache.set(key, task)
  task.catch(() => shimsCache.delete(key))
  return task
}

/**
 * The ONE injection point for the command guard. Every code path that starts
 * an agent process (spawn, restart, lazy resume, judges, inbound watchers,
 * workflow steps) passes the env it is about to hand the adapter through it,
 * by way of {@link withSessionCommandGuardEnv}, and uses the result. Returns a copy with the shimmed PATH; returns
 * `env` unchanged when the guard is off at daemon level or the shim can't be
 * prepared (a regulation aid, never a reason to block a spawn).
 */
export async function withCommandGuardEnv(
  env: Record<string, string>,
  opts: { basePath?: string; processEnv?: NodeJS.ProcessEnv; shimDir?: string } = {},
): Promise<Record<string, string>> {
  const processEnv = opts.processEnv ?? process.env
  if (!commandGuardInstalled(processEnv)) return env
  try {
    const shimDir = opts.shimDir ?? (await ensureCommandGuardShims())
    const basePath = opts.basePath ?? env.PATH ?? processEnv.PATH ?? ""
    return { ...env, PATH: assembleShimPath(shimDir, basePath) }
  } catch {
    return env
  }
}

/**
 * {@link withCommandGuardEnv} for the process of an agent SESSION (spawn,
 * restart, resume, judge, workflow step...): also bounds how long a command the
 * session runs itself may wait ({@link COMMAND_GUARD_TOP_WAIT_ENV}). Callers
 * that are not sessions have no such tool timeout and must not use it.
 */
export async function withSessionCommandGuardEnv(
  env: Record<string, string>,
  opts: Parameters<typeof withCommandGuardEnv>[1] = {},
): Promise<Record<string, string>> {
  const guarded = await withCommandGuardEnv(env, opts)
  if (guarded === env) return env
  return { [COMMAND_GUARD_TOP_WAIT_ENV]: String(COMMAND_GUARD_SESSION_TOP_WAIT_SEC), ...guarded }
}

/**
 * Env overlay for the worktree `depsCmd` / `setup` hooks the daemon launches:
 * the same command guard PATH an agent session gets, plus the session id the
 * journal records, so a bootstrap `pnpm install && pnpm build` queues like any
 * other heavy command. Without the guard (daemon-level `off`) it only carries
 * the session id. Never throws.
 */
export async function commandGuardHookEnv(
  sessionId: string | undefined,
  opts: { processEnv?: NodeJS.ProcessEnv; shimDir?: string } = {},
): Promise<Record<string, string>> {
  // No broad-policy override here: the shim reads that policy from the host
  // config file only, because a command could otherwise lift the refusal for
  // itself. A bootstrap `pnpm install && pnpm build` at the worktree root is
  // workspace wide, so it queues when the host says `broad: queue` and is
  // refused when it says `deny` (the default) — see docs/cli/verbs/host.md.
  const base: Record<string, string> = {
    ...(sessionId ? { [SESSION_ID_ENV]: sessionId } : {}),
  }
  return withCommandGuardEnv(base, opts)
}
