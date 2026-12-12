/**
 * Command guard — PATH shims for `pnpm`, `npm` and `yarn`.
 *
 * Why: nothing stops many concurrent agent sessions from each running a heavy
 * package-manager command (install, full build, full type-check, unscoped test
 * suite) on the same machine. The host-guard cron reaps idle sessions after
 * the fact; `pnpm gate` only protects callers that choose it. A PATH shim is
 * the one seam every harness shares: whichever CLI runs the agent, its shell
 * resolves `pnpm` to the shim before the real binary.
 *
 * Behaviour (the shim is a self-contained CommonJS program, node built-ins
 * only, no daemon round-trip, so it answers even when the daemon is down):
 *   - classify the sub-command; only a "heavy" one is ever refused:
 *     install / i / add / ci, build, tsc, check-types, gate, and `test` with
 *     no package filter and no file argument. A command scoped to one package
 *     (`--filter x test|build|check-types`) or to a file is NOT heavy.
 *   - "saturated" = the host-guard marker (`host-guard/state.json`) holds an
 *     unexpired WARN/CRIT verdict, OR the 1-minute load average exceeds 1.5
 *     per core. The same two signals `scripts/gate.mjs` refuses on.
 *   - three modes: `off` (shim passes through, no journal), `observe`
 *     (journal only, the shipped default) and `active` (heavy + saturated =
 *     exit 1 with a short message).
 *   - every decision is appended to `<home>/command-guard/journal.jsonl`
 *     (rotated): command shape, session id, verdict, load, decision.
 *   - fail-open: any shim error runs the real binary.
 *
 * Mode resolution inside the shim, first hit wins: env
 * `AGENTPROTO_COMMAND_GUARD`, then the file `<home>/command-guard/mode`, then
 * `observe`. Switching mode is therefore a one-line file write that applies to
 * running sessions too.
 *
 * Limits (by design): the shim only sees a package manager resolved through
 * PATH. An absolute path, `npx`, `corepack`, an alias, or a binary that pnpm
 * itself resolves from `node_modules/.bin` (tsc, vitest, turbo) is not seen.
 * A nested call inside an already admitted command passes (and is journaled)
 * rather than being refused halfway through a build.
 */

import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { agentprotoHome } from "./agentproto-home.js"
import { assembleShimPath, defaultGhShimBaseDir } from "./gh-provenance-shim.js"
import { SESSION_ID_ENV } from "./sessions/contract.js"

/** Package managers the guard shims. */
export const COMMAND_GUARD_BINARIES = ["pnpm", "npm", "yarn"] as const

/** Env override of the mode (session or daemon level). */
export const COMMAND_GUARD_MODE_ENV = "AGENTPROTO_COMMAND_GUARD"
/** Env override of the agentproto home the shim reads/writes (tests, sandboxes). */
export const COMMAND_GUARD_HOME_ENV = "AGENTPROTO_COMMAND_GUARD_HOME"
/** Env: `<reason>` lets one command through, journaled with the reason. */
export const COMMAND_GUARD_ALLOW_ENV = "AGENTPROTO_COMMAND_GUARD_ALLOW"
/** Env marker the shim sets for the real binary: nested calls are not re-judged. */
export const COMMAND_GUARD_ADMITTED_ENV = "AGENTPROTO_COMMAND_GUARD_ADMITTED"
/** Test-only: `<load1>,<cores>` replaces the measured load. */
export const COMMAND_GUARD_LOAD_ENV = "AGENTPROTO_COMMAND_GUARD_LOAD"
/** Journal size (bytes) past which the shim rotates to `<file>.1`. */
export const COMMAND_GUARD_MAX_BYTES_ENV = "AGENTPROTO_COMMAND_GUARD_MAX_BYTES"
export const COMMAND_GUARD_DEFAULT_MAX_BYTES = 8 * 1024 * 1024
/** Load per core above which a heavy command is refused. */
export const COMMAND_GUARD_LOAD_PER_CORE = 1.5

export type CommandGuardMode = "off" | "observe" | "active"
export const DEFAULT_COMMAND_GUARD_MODE: CommandGuardMode = "observe"

/** Parse a mode token; `enforce` is accepted as an alias of `active`. */
export function parseCommandGuardMode(raw: string | undefined): CommandGuardMode | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === "off" || v === "0" || v === "false") return "off"
  if (v === "observe" || v === "observation") return "observe"
  if (v === "active" || v === "enforce" || v === "on" || v === "1") return "active"
  return undefined
}

/** Where the shim keeps its mode file and journal. */
export function defaultCommandGuardDir(): string {
  return join(agentprotoHome(), "command-guard")
}

/**
 * The daemon-side switch: `off` in the daemon's own env removes the shim from
 * the PATH of every session spawned afterwards. Any other value (or none)
 * installs it; the shim then resolves its own mode at each call.
 */
export function commandGuardInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseCommandGuardMode(env[COMMAND_GUARD_MODE_ENV]) !== "off"
}

/**
 * Render the shim program. One script serves all three names: it reads the
 * package manager from its own file name.
 */
export function renderCommandGuardShimScript(opts: { nodePath: string; home: string }): string {
  return String.raw`#!${opts.nodePath}
"use strict"
// GENERATED by @agentproto/runtime (command-guard-shim.ts). Do not edit by
// hand: the daemon rewrites this on boot.
const { spawnSync } = require("node:child_process")
const { statSync, realpathSync, readFileSync, mkdirSync, appendFileSync, renameSync } = require("node:fs")
const path = require("node:path")
const os = require("node:os")

const SESSION_ID_ENV = ${JSON.stringify(SESSION_ID_ENV)}
const MODE_ENV = ${JSON.stringify(COMMAND_GUARD_MODE_ENV)}
const HOME_ENV = ${JSON.stringify(COMMAND_GUARD_HOME_ENV)}
const ALLOW_ENV = ${JSON.stringify(COMMAND_GUARD_ALLOW_ENV)}
const ADMITTED_ENV = ${JSON.stringify(COMMAND_GUARD_ADMITTED_ENV)}
const LOAD_ENV = ${JSON.stringify(COMMAND_GUARD_LOAD_ENV)}
const MAX_BYTES_ENV = ${JSON.stringify(COMMAND_GUARD_MAX_BYTES_ENV)}
const DEFAULT_MAX_BYTES = ${COMMAND_GUARD_DEFAULT_MAX_BYTES}
const LOAD_PER_CORE = ${COMMAND_GUARD_LOAD_PER_CORE}
const BAKED_HOME = ${JSON.stringify(opts.home)}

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
    return candidate
  }
  return null
}

function run(real, env) {
  const r = spawnSync(real, args, { stdio: "inherit", env: env })
  if (r.error) {
    process.stderr.write("agentproto command guard: cannot run " + NAME + ": " + r.error.message + "\n")
    process.exit(127)
  }
  if (r.signal) { try { process.kill(process.pid, r.signal) } catch { /* fall through */ } process.exit(1) }
  process.exit(typeof r.status === "number" ? r.status : 1)
}

const real = findReal()
if (!real) {
  process.stderr.write("agentproto command guard: real '" + NAME + "' not found on PATH\n")
  process.exit(127)
}

const home = process.env[HOME_ENV] || BAKED_HOME
const guardDir = path.join(home, "command-guard")

function resolveMode() {
  const norm = function (raw) {
    const v = String(raw || "").trim().toLowerCase()
    if (v === "off" || v === "0" || v === "false") return "off"
    if (v === "observe" || v === "observation") return "observe"
    if (v === "active" || v === "enforce" || v === "on" || v === "1") return "active"
    return null
  }
  const fromEnv = norm(process.env[MODE_ENV])
  if (fromEnv) return fromEnv
  try {
    const fromFile = norm(readFileSync(path.join(guardDir, "mode"), "utf8"))
    if (fromFile) return fromFile
  } catch { /* no mode file: default */ }
  return "observe"
}

// Heavy classes: install, build, tsc, check-types, gate, unscoped test.
const INSTALL = ["install", "i", "add", "ci"]
const SCOPED_OK = ["build", "test", "check-types"]
const VALUE_FLAGS = ["--filter", "-F", "-C", "--dir", "--prefix", "--cwd", "--registry"]
function classify(argv) {
  let filtered = false
  let recursive = false
  const words = []
  const extra = []
  let afterDashes = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (afterDashes) { if (!a.startsWith("-")) extra.push(a); continue }
    if (a === "--") { afterDashes = true; continue }
    if (a.startsWith("-")) {
      if (a === "--filter" || a === "-F" || a.startsWith("--filter=")) filtered = true
      if (a === "-r" || a === "--recursive" || a === "--workspaces") recursive = true
      if (VALUE_FLAGS.indexOf(a) >= 0) i++
      continue
    }
    words.push(a)
  }
  let verb = words[0]
  if (verb === undefined) return { kind: NAME === "yarn" ? "install" : "none", verb: "(none)" }
  let args2 = words.slice(1)
  if (verb === "run" || verb === "run-script" || verb === "exec") {
    if (!words[1]) return { kind: "none", verb: verb }
    verb = words[1]
    args2 = words.slice(2)
  }
  if (verb === "t") verb = "test"
  if (INSTALL.indexOf(verb) >= 0) return { kind: "install", verb: verb }
  if (verb === "gate") return { kind: "gate", verb: verb }
  if (verb === "tsc") return { kind: "tsc", verb: verb }
  if (SCOPED_OK.indexOf(verb) >= 0) {
    const scoped = filtered && !recursive
    const fileArg = verb === "test" && (args2.length > 0 || extra.length > 0)
    return { kind: scoped || fileArg ? "targeted" : verb, verb: verb }
  }
  return { kind: "none", verb: verb }
}

function hostVerdict(now) {
  try {
    const st = JSON.parse(readFileSync(path.join(home, "host-guard", "state.json"), "utf8"))
    const exp = Date.parse(st && st.expiresAt)
    if (st && (st.verdict === "CRIT" || st.verdict === "WARN") && Number.isFinite(exp) && exp > now) return st.verdict
  } catch { /* unreadable marker: not armed */ }
  return "OK"
}

function loadFacts() {
  const forced = process.env[LOAD_ENV]
  if (forced) {
    const p = forced.split(",")
    const l = Number(p[0]); const c = Number(p[1])
    if (Number.isFinite(l) && Number.isFinite(c) && c > 0) return { load1: l, cores: c }
  }
  const cores = Math.max(1, os.cpus().length)
  return { load1: os.loadavg()[0], cores: cores }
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

let mode = "observe"
try { mode = resolveMode() } catch { mode = "observe" }
if (mode === "off") run(real, process.env)

const childEnv = Object.assign({}, process.env)
childEnv[ADMITTED_ENV] = "1"

try {
  const now = Date.now()
  const c = classify(args)
  const heavy = c.kind !== "none" && c.kind !== "targeted"
  const nested = process.env[ADMITTED_ENV] === "1"
  const verdict = hostVerdict(now)
  const f = loadFacts()
  const perCore = f.load1 / f.cores
  const saturated = verdict !== "OK" || perCore > LOAD_PER_CORE
  const reason = process.env[ALLOW_ENV]
  let decision = "allow"
  if (nested) decision = "nested"
  else if (heavy && saturated) {
    if (reason) decision = "bypass"
    else decision = mode === "active" ? "deny" : "would-deny"
  }
  if (heavy) {
    const rec = {
      t: new Date(now).toISOString(),
      session: process.env[SESSION_ID_ENV] || null,
      command: NAME + " " + c.verb,
      class: c.kind,
      mode: mode,
      verdict: verdict,
      loadPerCore: Math.round(perCore * 100) / 100,
      decision: decision,
    }
    if (reason && decision === "bypass") rec.reason = String(reason).slice(0, 200)
    journal(rec)
  }
  if (decision === "deny") {
    process.stderr.write(
      "agentproto command guard: machine saturée : pousse ta branche et lis la CI. " +
      "Refusé : " + NAME + " " + c.verb + " (host-guard " + verdict + ", charge " + perCore.toFixed(1) + " par coeur). " +
      "Les tests ciblés (--filter <paquet> test) restent permis.\n"
    )
    process.exit(1)
  }
} catch { /* fail-open: any shim error runs the real binary */ }

run(real, childEnv)
`
}

// Memoize per (dir, node, home) so repeated spawns don't rewrite the files.
const shimsCache = new Map<string, Promise<string>>()

/**
 * Ensure the shim directory holds executable `pnpm`, `npm` and `yarn` guards
 * (next to the `gh` shim) and return its absolute path. Idempotent per process.
 */
export function ensureCommandGuardShims(opts: {
  baseDir?: string
  nodePath?: string
  home?: string
} = {}): Promise<string> {
  const baseDir = opts.baseDir ?? defaultGhShimBaseDir()
  const nodePath = opts.nodePath ?? process.execPath
  const home = opts.home ?? agentprotoHome()
  const key = `${baseDir} ${nodePath} ${home}`
  const cached = shimsCache.get(key)
  if (cached) return cached
  const task = (async () => {
    await mkdir(baseDir, { recursive: true })
    const script = renderCommandGuardShimScript({ nodePath, home })
    for (const name of COMMAND_GUARD_BINARIES) {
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
 * workflow steps) passes the env it is about to hand the adapter through this
 * function and uses the result. Returns a copy with the shimmed PATH; returns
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
