/**
 * Tests for the command guard PATH shims (command-guard-shim.ts).
 *
 * The shim is a self-contained script, so it is generated into a temp dir and
 * driven against a FAKE package manager (a `/bin/sh` script that records its
 * argv). No real pnpm/npm/yarn runs and nothing heavy is executed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import {
  COMMAND_GUARD_BINARIES,
  commandGuardHookEnv,
  commandGuardInstalled,
  ensureCommandGuardShims,
  parseCommandGuardMode,
  withCommandGuardEnv,
  withSessionCommandGuardEnv,
} from "../command-guard-shim.js"

let root: string
let shimDir: string
let realDir: string
let home: string

const FAR_FUTURE = "2999-01-01T00:00:00.000Z"

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "cg-shim-"))
  home = join(root, "home")
  realDir = join(root, "real")
  mkdirSync(home, { recursive: true })
  mkdirSync(realDir, { recursive: true })
  for (const name of COMMAND_GUARD_BINARIES) {
    const p = join(realDir, name)
    writeFileSync(p, `#!/bin/sh\necho "$@" >> "${join(root, "calls.log")}"\necho "admitted=$AGENTPROTO_COMMAND_GUARD_ADMITTED" >> "${join(root, "calls.log")}"\n[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"\nexit \${FAKE_EXIT:-0}\n`)
    chmodSync(p, 0o755)
  }
  shimDir = await ensureCommandGuardShims({ baseDir: join(root, "shims"), nodePath: process.execPath, home })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function writeGuardFile(name: string, value: string): void {
  mkdirSync(join(home, "command-guard"), { recursive: true })
  writeFileSync(join(home, "command-guard", name), value + "\n")
}

function writeMode(mode: string): void {
  writeGuardFile("mode", mode)
}

const GUARD_FILE_BY_ENV: Record<string, string> = {
  AGENTPROTO_COMMAND_GUARD: "mode",
  AGENTPROTO_COMMAND_GUARD_SLOTS: "slots",
  AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "max-wait",
  AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "host-wait",
  AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "top-wait",
  AGENTPROTO_COMMAND_GUARD_POLL_MS: "poll-ms",
  AGENTPROTO_COMMAND_GUARD_BROAD: "broad",
  AGENTPROTO_COMMAND_GUARD_HEAVY_PACKAGES: "heavy-packages",
  AGENTPROTO_COMMAND_GUARD_LOAD: "load",
  AGENTPROTO_COMMAND_GUARD_MEMORY: "memory",
}

function baseEnv(env: Record<string, string>): Record<string, string> {
  // Policy/waits/facts are read from host config files only (never session env).
  // Lift legacy env-style test inputs into host config files.
  const e = { ...env }
  if (e.AGENTPROTO_COMMAND_GUARD_MEMORY === undefined) writeGuardFile("memory", "10,60")
  if (e.AGENTPROTO_COMMAND_GUARD_POLL_MS === undefined) writeGuardFile("poll-ms", "50")
  for (const [envName, file] of Object.entries(GUARD_FILE_BY_ENV)) {
    const v = e[envName]
    if (v !== undefined) {
      writeGuardFile(file, v)
      delete e[envName]
    }
  }
  return {
    PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
    HOME: home,
    AGENTPROTO_COMMAND_GUARD_HOME: home,
    AGENTPROTO_SESSION_ID: "sess_test",
    ...e,
  }
}

function run(
  name: string,
  args: string[],
  env: Record<string, string> = {},
  cwd?: string,
): { status: number | null; stderr: string; ran: boolean } {
  const calls = join(root, "calls.log")
  if (existsSync(calls)) rmSync(calls)
  const r = spawnSync(join(shimDir, name), args, { encoding: "utf8", env: baseEnv(env), ...(cwd ? { cwd } : {}) })
  return { status: r.status, stderr: r.stderr, ran: existsSync(calls) }
}

/** Same as {@link run}, without blocking the test (for concurrent runs). */
function runAsync(name: string, args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(join(shimDir, name), args, { env: baseEnv(env) })
    let stderr = ""
    child.stderr.on("data", d => (stderr += String(d)))
    child.on("close", status => resolvePromise({ status, stderr }))
  })
}

const SLOT_BASE = (): string => join(home, "command-guard", "slot-locks", "slot")

const OVERFLOW_BASE = (): string => join(home, "command-guard", "slot-locks", "overflow")

/** Plant a held slot `i` owned by `pid`. */
function plantSlot(i: number, pid: number, base = SLOT_BASE()): void {
  const dir = i === 0 ? base : `${base}.${i}`
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "info.json"), JSON.stringify({ pid, startedAt: "2026-01-01T00:00:00.000Z", cwd: "/elsewhere", token: "t", command: "pnpm build" }))
}

/** What `agentproto host guard-exception` writes: by default for this test process, an ancestor of every shim run. */
function grant(reason: string, opts: { pid?: number; ttlMs?: number; home?: string } = {}): void {
  const dir = join(opts.home ?? home, "command-guard", "exceptions")
  mkdirSync(dir, { recursive: true })
  const expiresAt = new Date(Date.now() + (opts.ttlMs ?? 60_000)).toISOString()
  writeFileSync(join(dir, "sess_test.json"), JSON.stringify({ sessionId: "sess_test", pid: opts.pid ?? process.pid, reason, expiresAt }))
}

/**
 * The process-identity token the shim records in an admission (`/proc/<pid>/stat`
 * field 22 on Linux, `ps -o lstart=` elsewhere), computed the same way so a
 * hand-written record can look like a real one — or deliberately not.
 */
function procStartToken(pid: number): string | null {
  try {
    if (existsSync(`/proc/${pid}/stat`)) {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const started = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19]
      return started ? `proc:${started}` : null
    }
  } catch { return null }
  const ps = ["/bin/ps", "/usr/bin/ps"].find(p => existsSync(p))
  if (!ps) return null
  const r = spawnSync(ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" })
  const v = String(r.stdout ?? "").trim()
  return r.status === 0 && v ? `ps:${v}` : null
}

/** A pid that is guaranteed dead: a child that already exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", "0"]).pid!
}

/** Every journal line, `waiting` and `finished` ones included. */
function journalLines(): Array<Record<string, unknown>> {
  const f = join(home, "command-guard", "journal.jsonl")
  if (!existsSync(f)) return []
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l))
}

/** The admission decisions only: one line per judged command. */
function journal(): Array<Record<string, unknown>> {
  return journalLines().filter(line => line.phase === undefined)
}

/**
 * A measured load the test can change while the shim waits: a preload replaces
 * `os.loadavg()` with the number in a file. Returns the env and the setter.
 */
function adjustableLoad(): { env: Record<string, string>; set(load: number): void } {
  const file = join(root, "load")
  const preload = join(root, "load-preload.cjs")
  writeFileSync(preload, `const fs = require("node:fs")\nrequire("node:os").loadavg = () => [Number(fs.readFileSync(${JSON.stringify(file)}, "utf8")), 0, 0]\n`)
  const set = (load: number): void => writeFileSync(file, String(load))
  set(100_000)
  return { env: { AGENTPROTO_COMMAND_GUARD_LOAD: "", NODE_OPTIONS: `--require ${preload}` }, set }
}

/** Override process.platform in the shim process (shared tests run on Linux). */
function platformEnv(platform: string): Record<string, string> {
  const preload = join(root, `platform-${platform}.cjs`)
  writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} })\n`)
  return { NODE_OPTIONS: `--require ${preload}` }
}

function armHostGuard(verdict: string, expiresAt = FAR_FUTURE): void {
  mkdirSync(join(home, "host-guard"), { recursive: true })
  writeFileSync(join(home, "host-guard", "state.json"), JSON.stringify({ verdict, expiresAt, reasons: ["test"] }))
}

const BUSY = { AGENTPROTO_COMMAND_GUARD_LOAD: "40,12" }
const CALM = { AGENTPROTO_COMMAND_GUARD_LOAD: "2,12" }

describe("mode parsing", () => {
  it("accepts the three states and aliases", () => {
    expect(parseCommandGuardMode("off")).toBe("off")
    expect(parseCommandGuardMode("Observe")).toBe("observe")
    expect(parseCommandGuardMode("active")).toBe("active")
    expect(parseCommandGuardMode("enforce")).toBe("active")
    expect(parseCommandGuardMode("nope")).toBeUndefined()
    expect(parseCommandGuardMode(undefined)).toBeUndefined()
  })
  it("daemon-level off removes the shim", () => {
    expect(commandGuardInstalled({ AGENTPROTO_COMMAND_GUARD: "off" })).toBe(false)
    expect(commandGuardInstalled({})).toBe(true)
    expect(commandGuardInstalled({ AGENTPROTO_COMMAND_GUARD: "active" })).toBe(true)
  })
})

describe("withCommandGuardEnv (single injection point)", () => {
  it("prepends the shim dir and keeps the other vars", async () => {
    const out = await withCommandGuardEnv({ A: "1", PATH: "/x:/y" }, { shimDir: "/shims", processEnv: {} })
    expect(out.PATH).toBe(["/shims", "/x", "/y"].join(delimiter))
    expect(out.A).toBe("1")
  })
  it("is idempotent when the shim dir already leads PATH", async () => {
    const once = await withCommandGuardEnv({ PATH: "/x" }, { shimDir: "/shims", processEnv: {} })
    const twice = await withCommandGuardEnv(once, { shimDir: "/shims", processEnv: {} })
    expect(twice.PATH).toBe(once.PATH)
  })
  it("falls back to the process PATH when the env has none", async () => {
    const out = await withCommandGuardEnv({}, { shimDir: "/shims", processEnv: { PATH: "/p" } })
    expect(out.PATH).toBe(["/shims", "/p"].join(delimiter))
  })
  it("leaves env untouched when the guard is off", async () => {
    const env = { PATH: "/x" }
    const out = await withCommandGuardEnv(env, { shimDir: "/shims", processEnv: { AGENTPROTO_COMMAND_GUARD: "off" } })
    expect(out).toBe(env)
  })
})

describe("withSessionCommandGuardEnv (agent sessions)", () => {
  const TOP_WAIT = "AGENTPROTO_COMMAND_GUARD_TOP_WAIT"
  it("bounds the wait of a session's top-level commands, on top of the guard PATH", async () => {
    const out = await withSessionCommandGuardEnv({ PATH: "/x" }, { shimDir: "/shims", processEnv: {} })
    expect(out).toEqual({ PATH: ["/shims", "/x"].join(delimiter), [TOP_WAIT]: "90" })
  })
  it("keeps an explicit value from the session env", async () => {
    const out = await withSessionCommandGuardEnv({ PATH: "/x", [TOP_WAIT]: "30" }, { shimDir: "/shims", processEnv: {} })
    expect(out[TOP_WAIT]).toBe("30")
  })
  it("leaves env untouched when the guard is off", async () => {
    const env = { PATH: "/x" }
    expect(await withSessionCommandGuardEnv(env, { shimDir: "/shims", processEnv: { AGENTPROTO_COMMAND_GUARD: "off" } })).toBe(env)
  })
  it("does not reach callers that are not sessions", async () => {
    const opts = { shimDir: "/shims", processEnv: { PATH: "/p" } }
    expect(await withCommandGuardEnv({}, opts)).not.toHaveProperty(TOP_WAIT)
    expect(await commandGuardHookEnv("sess_1", opts)).not.toHaveProperty(TOP_WAIT)
  })
})

describe("shim files", () => {
  it("writes an executable shim per package manager", () => {
    for (const name of COMMAND_GUARD_BINARIES) expect(existsSync(join(shimDir, name))).toBe(true)
  })
})

describe("observe mode (default)", () => {
  it("never refuses, but journals a would-deny when saturated", () => {
    const r = run("pnpm", ["build"], BUSY)
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    const j = journal()
    expect(j).toHaveLength(1)
    expect(j[0]).toMatchObject({ decision: "would-deny", mode: "observe", session: "sess_test", command: "pnpm build", class: "build" })
  })
  it("journals the host-guard verdict without acting on it", () => {
    armHostGuard("CRIT")
    run("pnpm", ["install"], CALM)
    expect(journal()[0]).toMatchObject({ verdict: "CRIT", decision: "allow", class: "install", reasons: [] })
  })
})

describe("active mode", () => {
  // Max wait 0: a held command is refused at once (the pre-queue behaviour).
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" }

  it("refuses heavy commands under load, without running the real binary", () => {
    for (const args of [["install"], ["i"], ["add", "left-pad"], ["build"], ["tsc"], ["check-types"], ["gate"], ["test"], ["run", "build"]]) {
      const r = run("pnpm", args, { ...ACTIVE, ...BUSY })
      expect(r.status, args.join(" ")).toBe(75)
      expect(r.ran, args.join(" ")).toBe(false)
      expect(r.stderr).toContain("machine saturée")
      expect(r.stderr).toContain("pousse ta branche")
    }
    expect(journal().every(e => e.decision === "deny")).toBe(true)
  })

  it("admits a heavy command despite a WARN or CRIT host-guard marker when load and memory are healthy", () => {
    for (const verdict of ["WARN", "CRIT"]) {
      armHostGuard(verdict)
      const r = run("npm", ["run", "build"], { ...ACTIVE, ...CALM })
      expect(r.status).toBe(0)
      expect(r.ran).toBe(true)
      expect(journal().at(-1)).toMatchObject({ decision: "allow", verdict })
    }
  })

  it("ignores an expired host-guard marker", () => {
    armHostGuard("CRIT", "2000-01-01T00:00:00.000Z")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("runs heavy commands when the machine has headroom", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "allow" })
  })

  it("lets targeted commands through while saturated", () => {
    for (const args of [
      ["--filter", "@acme/x", "test"],
      ["--filter=@acme/x", "check-types"],
      ["test", "src/foo.test.ts"],
      ["test", "--", "src/foo.test.ts"],
      ["exec", "vitest", "run", "a.test.ts"],
      ["lint"],
      ["--version"],
      ["dev"],
    ]) {
      const r = run("pnpm", args, { ...ACTIVE, ...BUSY })
      expect(r.status, args.join(" ")).toBe(0)
      expect(r.ran, args.join(" ")).toBe(true)
    }
  })

  it("holds a dependency-graph filter: it builds a set of packages, not one", () => {
    const r = run("pnpm", ["-F", "x...", "build"], { ...ACTIVE, ...BUSY })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("machine saturée")
  })

  it("still refuses an install even when filtered", () => {
    expect(run("pnpm", ["--filter", "x", "install"], { ...ACTIVE, ...BUSY }).status).toBe(75)
  })

  it("covers npm and yarn", () => {
    expect(run("npm", ["ci"], { ...ACTIVE, ...BUSY }).status).toBe(75)
    expect(run("npm", ["test"], { ...ACTIVE, ...BUSY }).status).toBe(75)
    expect(run("yarn", [], { ...ACTIVE, ...BUSY }).status).toBe(75)
    expect(run("yarn", ["build"], { ...ACTIVE, ...BUSY }).status).toBe(75)
    expect(run("yarn", ["test", "a.test.ts"], { ...ACTIVE, ...BUSY }).status).toBe(0)
  })

  it("does not refuse a nested call made under an admitted command", () => {
    // The proof is host-side: a live slot holder whose pid is an ancestor.
    // The ADMITTED env marker is ignored (a session could forge it).
    plantSlot(0, process.pid)
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_ADMITTED: "1" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "nested" })
  })

  it("treats a shim-written admission record as host-side nested proof", () => {
    // No slot holder, only a host-owned admission record for an ancestor pid.
    const dir = join(home, "command-guard", "admissions")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, process.pid + "-test.json"), JSON.stringify({ pid: process.pid, command: "pnpm build", session: "sess_test", startedAt: new Date().toISOString(), procStarted: procStartToken(process.pid), attempt: "test" }) + "\n")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    expect(journal()[0]).toMatchObject({ decision: "nested" })
  })

  it("refuses a record whose process start token is not this pid's (recycled pid)", () => {
    // Same live pid, but the recorded start time belongs to another process:
    // a record must not survive a pid being reused inside its 24h window.
    const dir = join(home, "command-guard", "admissions")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, process.pid + "-forged.json"), JSON.stringify({ pid: process.pid, command: "pnpm build", session: "sess_test", startedAt: new Date().toISOString(), procStarted: "proc:1", attempt: "forged" }) + "\n")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    // The record proves nothing: it is collected, not retried forever.
    expect(existsSync(join(dir, process.pid + "-forged.json"))).toBe(false)
  })

  it("collects a stale .tmp sibling left by a killed admission writer", () => {
    const dir = join(home, "command-guard", "admissions")
    mkdirSync(dir, { recursive: true })
    const stale = join(dir, "4242-1.json.4242.tmp")
    writeFileSync(stale, "{")
    const old = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(stale, old, old)
    run("pnpm", ["build"], { ...ACTIVE, ...BUSY })
    expect(existsSync(stale)).toBe(false)
  })

  it("proves ancestry from /proc on a host that has no ps", () => {
    // `ps-path: none` is the documented opt-out for such a host (NixOS, minimal
    // containers): the kernel's parent links answer. Where /proc does not exist
    // the ancestry stays unknown. A configured ps that is BROKEN is a different
    // case and stays fail-closed — see the two tests further down.
    plantSlot(0, process.pid)
    writeGuardFile("ps-path", "none")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY })
    if (process.platform === "linux") {
      expect(r.status).toBe(0)
      expect(journal()[0]).toMatchObject({ decision: "nested" })
    } else {
      expect(r.status).toBe(75)
      expect(r.ran).toBe(false)
    }
  })

  it("writes an admission record while an admitted command runs and removes it on exit", () => {
    const admissionsDir = join(home, "command-guard", "admissions")
    const marker = join(root, "admissions-during.txt")
    const realPnpm = join(realDir, "pnpm")
    writeFileSync(realPnpm, `#!/bin/sh
if [ "$1" = "build" ] && [ -n "$INNER_CHECK" ]; then
  echo "inner-ran" >> "${join(root, "calls.log")}"
  exit 0
fi
ls "${admissionsDir}"/*.json >/dev/null 2>&1 && echo present > "${marker}" || echo missing > "${marker}"
INNER_CHECK=1 "${join(shimDir, "pnpm")}" build
echo "nested=$?" >> "${marker}"
`)
    chmodSync(realPnpm, 0o755)
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "5" })
    expect(r.status).toBe(0)
    expect(readFileSync(marker, "utf8")).toContain("present")
    expect(readFileSync(marker, "utf8")).toContain("nested=0")
    const files = existsSync(admissionsDir) ? readdirSync(admissionsDir).filter((f) => f.endsWith(".json")) : []
    expect(files).toEqual([])
  })

  it("ignores a session-supplied install-owner pid (no nested-install bypass)", () => {
    // A session could set INSTALL_OWNER_PID to its own ancestor to skip install
    // admission. The shim must ignore it and enforce admission host-side.
    const r = run("pnpm", ["install"], {
      ...ACTIVE,
      ...BUSY,
      AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0",
      AGENTPROTO_INSTALL_OWNER_PID: String(process.pid),
    })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })

  it("does not let a forged ps on PATH bypass install admission", () => {
    // ancestorPids() must use an absolute ps path; a fake ps on PATH must not
    // make install nesting fail-open.
    const fakePs = join(realDir, "ps")
    writeFileSync(fakePs, "#!/bin/sh\nexit 1\n")
    chmodSync(fakePs, 0o755)
    const r = run("pnpm", ["install"], {
      ...ACTIVE,
      ...BUSY,
      AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0",
    })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })

  it("does not let a forged ps on PATH free a slot whose process group is running", () => {
    // Slot liveness of a process-group holder goes through ps. A fake ps that
    // reports "no members" would make a live holder's slot look stale, get it
    // reclaimed, and let one heavy command too many run. The shim must ask an
    // absolute ps (or /proc), never the first one on PATH.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" })
    const holderPid = holder.pid!
    const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
    const groupReady = (): boolean => { try { process.kill(-holderPid, 0); return true } catch { return false } }
    const fakeBin = join(root, "fakebin")
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(join(fakeBin, "ps"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(fakeBin, "ps"), 0o755)
    try {
      for (let i = 0; i < 100 && !groupReady(); i++) sleepSync(20)
      expect(groupReady()).toBe(true)
      const dir = SLOT_BASE()
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "info.json"), JSON.stringify({ pid: holderPid, processGroup: holderPid, startedAt: new Date().toISOString(), token: "t", command: "pnpm build" }))
      const PATH_ENV = { PATH: [fakeBin, shimDir, realDir, "/usr/bin", "/bin"].join(delimiter) }
      const forged = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_SLOTS: "1", ...PATH_ENV })
      expect(forged.status).toBe(75)
      expect(forged.ran).toBe(false)
      // The slot is still the holder's: nothing was reclaimed.
      expect(existsSync(join(dir, "info.json"))).toBe(true)
      expect(journal()[0]).toMatchObject({ decision: "deny" })
    } finally {
      try { process.kill(-holderPid, "SIGKILL") } catch { /* already gone */ }
    }
  })

  it("does not treat an admitted non-install build as nested install proof", () => {
    // A heavy build's slot/admission must not let a descendant install skip
    // install admission/quota.
    const dir = join(home, "command-guard", "admissions")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, process.pid + "-build.json"), JSON.stringify({ pid: process.pid, command: "pnpm build", session: "sess_test", startedAt: new Date().toISOString(), procStarted: procStartToken(process.pid), attempt: "build", kind: "build" }) + "\n")
    const r = run("pnpm", ["install"], {
      ...ACTIVE,
      ...BUSY,
      AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0",
    })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })

  it("marks an admitted heavy command's env, and leaves a light one's alone", () => {
    run("pnpm", ["build"], { ...ACTIVE, ...CALM })
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("admitted=1")
    run("pnpm", ["lint"], { ...ACTIVE, ...CALM })
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("admitted=\n")
  })

  it("honours an operator exception, journaled with its reason", () => {
    grant("release hotfix")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "bypass", reason: "release hotfix" })
  })

  it("passes the real exit code through", () => {
    expect(run("pnpm", ["lint"], { ...ACTIVE, ...CALM, FAKE_EXIT: "7" }).status).toBe(7)
  })
})

describe("mode sources", () => {
  it("reads the mode from the host config file, not from the session env", () => {
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "mode"), "active\n")
    writeFileSync(join(home, "command-guard", "max-wait"), "0\n")
    expect(run("pnpm", ["build"], BUSY).status).toBe(75)
    // A session cannot turn the guard off via env; the host file still applies.
    const calls = join(root, "calls.log")
    if (existsSync(calls)) rmSync(calls)
    writeGuardFile("memory", "10,60")
    writeGuardFile("load", "80,8")
    writeGuardFile("poll-ms", "50")
    const r = spawnSync(join(shimDir, "pnpm"), ["build"], {
      encoding: "utf8",
      env: {
        PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
        HOME: home,
        AGENTPROTO_SESSION_ID: "sess_test",
        // Session tries to disable/weaken via env; shim must ignore these.
        AGENTPROTO_COMMAND_GUARD: "off",
        AGENTPROTO_COMMAND_GUARD_MEMORY: "0,100",
        AGENTPROTO_COMMAND_GUARD_LOAD: "0,1",
        AGENTPROTO_COMMAND_GUARD_POLL_MS: "50",
        AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "999",
      },
    })
    expect(r.status).toBe(75)
    expect(existsSync(calls)).toBe(false)
  })

  it("ignores session-exported policy/load/memory env vars (host config only)", () => {
    writeGuardFile("mode", "active")
    writeGuardFile("max-wait", "0")
    writeGuardFile("load", "80,8")
    writeGuardFile("memory", "10,60")
    writeGuardFile("poll-ms", "50")
    const base: Record<string, string> = {
      PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
      HOME: home,
      AGENTPROTO_SESSION_ID: "sess_test",
    }
    const denied = spawnSync(join(shimDir, "pnpm"), ["build"], { encoding: "utf8", env: base })
    expect(denied.status).toBe(75)

    const forged = {
      ...base,
      AGENTPROTO_COMMAND_GUARD: "off",
      AGENTPROTO_COMMAND_GUARD_SLOTS: "1000",
      AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "999",
      AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "999",
      AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "999",
      AGENTPROTO_COMMAND_GUARD_BROAD: "queue",
      AGENTPROTO_COMMAND_GUARD_HEAVY_PACKAGES: "none",
      AGENTPROTO_COMMAND_GUARD_LOAD: "0,1",
      AGENTPROTO_COMMAND_GUARD_MEMORY: "0,100",
      AGENTPROTO_COMMAND_GUARD_POLL_MS: "10",
    }
    const stillDenied = spawnSync(join(shimDir, "pnpm"), ["build"], { encoding: "utf8", env: forged })
    expect(stillDenied.status).toBe(75)
  })

  it("off passes through with no journal", () => {
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "mode"), "off\n")
    const calls = join(root, "calls.log")
    if (existsSync(calls)) rmSync(calls)
    const r = spawnSync(join(shimDir, "pnpm"), ["build"], {
      encoding: "utf8",
      env: {
        PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
        HOME: home,
        AGENTPROTO_SESSION_ID: "sess_test",
        AGENTPROTO_COMMAND_GUARD_MEMORY: "10,60",
        AGENTPROTO_COMMAND_GUARD_LOAD: "80,8",
      },
    })
    expect(r.status).toBe(0)
    expect(existsSync(calls)).toBe(true)
    expect(journal()).toHaveLength(0)
  })

  it("a session cannot disable the guard by setting AGENTPROTO_COMMAND_GUARD=off in its env", () => {
    // Host config says active; the session tries to turn it off via env.
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "mode"), "active\n")
    writeFileSync(join(home, "command-guard", "max-wait"), "0\n")
    const calls = join(root, "calls.log")
    if (existsSync(calls)) rmSync(calls)
    writeGuardFile("memory", "10,60")
    writeGuardFile("load", "80,8")
    writeGuardFile("poll-ms", "50")
    const r = spawnSync(join(shimDir, "pnpm"), ["build"], {
      encoding: "utf8",
      env: {
        PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
        HOME: home,
        AGENTPROTO_SESSION_ID: "sess_test",
        // Session tries to disable via env; shim must ignore it.
        AGENTPROTO_COMMAND_GUARD: "off",
      },
    })
    expect(r.status).toBe(75)
    expect(existsSync(calls)).toBe(false)
  })

  it("a session cannot redirect the guard home via env to a forged off config", () => {
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "mode"), "active\n")
    writeFileSync(join(home, "command-guard", "max-wait"), "0\n")
    const forged = join(root, "forged")
    mkdirSync(join(forged, "command-guard"), { recursive: true })
    writeFileSync(join(forged, "command-guard", "mode"), "off\n")
    const calls = join(root, "calls.log")
    if (existsSync(calls)) rmSync(calls)
    writeGuardFile("memory", "10,60")
    writeGuardFile("load", "80,8")
    writeGuardFile("poll-ms", "50")
    const r = spawnSync(join(shimDir, "pnpm"), ["build"], {
      encoding: "utf8",
      env: {
        PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
        HOME: home,
        AGENTPROTO_SESSION_ID: "sess_test",
        // Session tries to redirect guard home to forged config; shim must ignore it.
        AGENTPROTO_COMMAND_GUARD_HOME: forged,
      },
    })
    expect(r.status).toBe(75)
    expect(existsSync(calls)).toBe(false)
  })

  it("fails open on an unreadable host-guard marker", () => {
    mkdirSync(join(home, "host-guard"), { recursive: true })
    writeFileSync(join(home, "host-guard", "state.json"), "{not json")
    expect(run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD: "active", ...CALM }).status).toBe(0)
  })

  it("rotates the journal past the size cap", () => {
    run("pnpm", ["build"], { ...BUSY, AGENTPROTO_COMMAND_GUARD_MAX_BYTES: "10" })
    run("pnpm", ["build"], { ...BUSY, AGENTPROTO_COMMAND_GUARD_MAX_BYTES: "10" })
    expect(existsSync(join(home, "command-guard", "journal.jsonl.1"))).toBe(true)
  })
})

describe("memory pressure", () => {
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" }

  it("counts swap and RAM exhausted together as saturated on Linux", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, ...platformEnv("linux"), AGENTPROTO_COMMAND_GUARD_MEMORY: "96,3" })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("mémoire épuisée")
    expect(journal()[0]).toMatchObject({ decision: "deny", swapPercent: 96, memAvailablePercent: 3 })
  })

  it("does not count high swap alone on Linux", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, ...platformEnv("linux"), AGENTPROTO_COMMAND_GUARD_MEMORY: "96,40" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "allow" })
  })

  it("on macOS, high swap with healthy free memory passes and swap is still reported", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, ...platformEnv("darwin"), AGENTPROTO_COMMAND_GUARD_MEMORY: "91,41" })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    expect(journal()[0]).toMatchObject({ decision: "allow", swapPercent: 91, memAvailablePercent: 41 })
  })

  it("on macOS, low free memory still refuses and names free memory, not swap", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, ...platformEnv("darwin"), AGENTPROTO_COMMAND_GUARD_MEMORY: "91,4" })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("mémoire libre")
    expect(r.stderr).toContain("memory_pressure")
    expect(r.stderr).not.toContain("swap")
    expect(journal()[0]).toMatchObject({ decision: "deny", reasons: ["memory"], swapPercent: 91, memAvailablePercent: 4 })
  })

  it("on macOS, measures the memory_pressure free percentage for the decision", () => {
    writeFileSync(join(realDir, "sysctl"), "#!/bin/sh\nfor key in \"$@\"; do case $key in\n  vm.swapusage) echo 'total = 1000.00M  used = 910.00M  free = 90.00M  (encrypted)' ;;\n  kern.memorystatus_vm_pressure_level) echo 1 ;;\nesac; done\n")
    writeFileSync(join(realDir, "memory_pressure"), "#!/bin/sh\necho 'System-wide memory free percentage: 41%'\n")
    writeFileSync(join(realDir, "vm_stat"), "#!/bin/sh\necho 'Mach Virtual Memory Statistics: (page size of 16384 bytes)'\necho 'Pages free: 1.'\n")
    for (const tool of ["sysctl", "memory_pressure", "vm_stat"]) chmodSync(join(realDir, tool), 0o755)
    const r = run("pnpm", ["build"], {
      ...ACTIVE,
      ...CALM,
      ...platformEnv("darwin"),
      AGENTPROTO_COMMAND_GUARD_MEMORY: "",
    })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    expect(journal()[0]).toMatchObject({ decision: "allow", swapPercent: 91, memAvailablePercent: 41 })
  })

  it("on macOS, refuses on low free memory even when the swap probe fails", () => {
    writeFileSync(join(realDir, "sysctl"), "#!/bin/sh\nexit 1\n")
    writeFileSync(join(realDir, "memory_pressure"), "#!/bin/sh\necho 'System-wide memory free percentage: 3%'\n")
    for (const tool of ["sysctl", "memory_pressure"]) chmodSync(join(realDir, tool), 0o755)
    const r = run("pnpm", ["build"], {
      ...ACTIVE,
      ...CALM,
      ...platformEnv("darwin"),
      AGENTPROTO_COMMAND_GUARD_MEMORY: "",
    })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("mémoire libre")
    expect(journal()[0]).toMatchObject({ decision: "deny", reasons: ["memory"], swapPercent: null, memAvailablePercent: 3, memSource: "memory_pressure" })
  })

  it("on macOS, falls back to vm_stat when memory_pressure fails and names vm_stat", () => {
    writeFileSync(join(realDir, "sysctl"), "#!/bin/sh\nfor key in \"$@\"; do case $key in\n  vm.swapusage) echo 'total = 1000.00M  used = 100.00M  free = 900.00M  (encrypted)' ;;\n  kern.memorystatus_vm_pressure_level) echo 1 ;;\nesac; done\n")
    writeFileSync(join(realDir, "memory_pressure"), "#!/bin/sh\necho 'no percentage here'\n")
    writeFileSync(join(realDir, "vm_stat"), "#!/bin/sh\necho 'Mach Virtual Memory Statistics: (page size of 16384 bytes)'\necho 'Pages free: 1.'\n")
    for (const tool of ["sysctl", "memory_pressure", "vm_stat"]) chmodSync(join(realDir, tool), 0o755)
    const r = run("pnpm", ["build"], {
      ...ACTIVE,
      ...CALM,
      ...platformEnv("darwin"),
      AGENTPROTO_COMMAND_GUARD_MEMORY: "",
    })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("vm_stat")
    expect(journal()[0]).toMatchObject({ decision: "deny", reasons: ["memory"], memSource: "vm_stat" })
  })
})

describe("queue", () => {
  const QUEUE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "30", AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "30", ...CALM }

  it("takes a caller's wait variable as a CEILING: shorter applies, longer never does", () => {
    // The wait variables are the one thing a caller (the daemon, for a command it
    // launches) may still say something about. They are caps: a shorter one is
    // honoured, a longer one is ignored, so a session cannot keep its command
    // waiting past what the host file allows.
    writeGuardFile("mode", "active")
    writeGuardFile("max-wait", "480")
    writeGuardFile("host-wait", "30")
    writeGuardFile("slots", "1")
    writeGuardFile("poll-ms", "50")
    writeGuardFile("load", "0,8")
    writeGuardFile("memory", "10,60")
    // One heavy command holds the only slot: the next one must queue.
    plantSlot(0, 1)
    const env: Record<string, string> = {
      PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
      HOME: home,
      AGENTPROTO_SESSION_ID: "sess_test",
    }
    // Shorter than the host's 480 s: refused at once instead of queued.
    const short = spawnSync(join(shimDir, "pnpm"), ["build"], { encoding: "utf8", env: { ...env, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" } })
    expect(short.status).toBe(75)
    // Longer than the host's 480 s: ignored, so it is still queued when we give up.
    const long = spawnSync(join(shimDir, "pnpm"), ["build"], { encoding: "utf8", env: { ...env, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "100000" }, timeout: 700 })
    expect(long.signal).toBe("SIGTERM")
    expect(long.status).toBe(null)
  })

  it("refuses a saturated host after the short host wait, not the long max wait, with the cause and the bypass", () => {
    armHostGuard("CRIT")
    const t0 = Date.now()
    const r = run("pnpm", ["build"], { ...QUEUE, ...BUSY, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "480", AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "1" })
    expect(Date.now() - t0).toBeLessThan(8000)
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("charge 3.3 par coeur")
    expect(r.stderr).not.toContain("host-guard")
    expect(r.stderr).not.toContain("swap")
    expect(r.stderr).toContain("agentproto host guard-exception --session sess_test")
    expect(journal()[0]).toMatchObject({ decision: "deny", reasonCode: "host_pressure" })
  })

  it("refuses at once on host pressure when host-wait is 0", () => {
    const t0 = Date.now()
    const r = run("pnpm", ["build"], { ...QUEUE, ...BUSY, AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "0" })
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r.status).toBe(75)
    expect(journal()[0]).toMatchObject({ decision: "deny", reasonCode: "host_pressure" })
  })

  it("waits on a saturated host and runs once health recovers", async () => {
    const load = adjustableLoad()
    const pending = runAsync("pnpm", ["build"], { ...QUEUE, ...load.env })
    await new Promise(r => setTimeout(r, 700))
    load.set(0)
    const r = await pending
    expect(r.status).toBe(0)
    expect(r.stderr).toContain("en attente")
    expect(r.stderr).toContain("machine saturée")
    const j = journal()
    expect(j).toHaveLength(1)
    expect(j[0]).toMatchObject({ decision: "queued", slot: 0 })
    expect(j[0]!.waitSec as number).toBeGreaterThan(0)
  })

  it("announces waiting/admitted to worktree provisioning and only runs once its gate opens", async () => {
    const load = adjustableLoad()
    const status = join(root, "admission-status.jsonl")
    const gateBase = join(root, "admission-gate")
    const env = {
      ...QUEUE,
      ...load.env,
      AGENTPROTO_WORKTREE_ADMISSION_STATUS: status,
      AGENTPROTO_WORKTREE_ADMISSION_GATE: gateBase,
    }
    const pending = runAsync("pnpm", ["build"], env)
    const statusLines = (): Array<{ state: string; token: string }> =>
      existsSync(status)
        ? readFileSync(status, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
        : []

    await vi.waitFor(() => {
      expect(statusLines()).toContainEqual(expect.objectContaining({ state: "waiting" }))
    }, { timeout: 5000 })
    load.set(0)
    await vi.waitFor(() => {
      expect(statusLines()).toContainEqual(expect.objectContaining({ state: "admitted" }))
    }, { timeout: 5000 })
    expect(existsSync(join(root, "calls.log"))).toBe(false)

    const token = statusLines().find(line => line.state === "admitted")!.token
    writeFileSync(`${gateBase}.${token}`, "go")
    const result = await pending
    expect(result.status).toBe(0)
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("build\n")
  }, 12_000)

  it("does not fail open when the gate file exists but is still empty", async () => {
    const load = adjustableLoad()
    const status = join(root, "admission-empty-status.jsonl")
    const gateBase = join(root, "admission-empty-gate")
    const env = {
      ...QUEUE,
      ...load.env,
      AGENTPROTO_WORKTREE_ADMISSION_STATUS: status,
      AGENTPROTO_WORKTREE_ADMISSION_GATE: gateBase,
    }
    const pending = runAsync("pnpm", ["build"], env)
    const statusLines = (): Array<{ state: string; token: string }> =>
      existsSync(status)
        ? readFileSync(status, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
        : []

    await vi.waitFor(() => {
      expect(statusLines()).toContainEqual(expect.objectContaining({ state: "waiting" }))
    }, { timeout: 5000 })
    const token = statusLines().find(line => line.state === "waiting")!.token
    // A guard shim that created the gate file before writing its content
    // leaves it empty: that must count as "not open yet", never admission.
    writeFileSync(`${gateBase}.${token}`, "")
    load.set(0)
    await vi.waitFor(() => {
      expect(statusLines()).toContainEqual(expect.objectContaining({ state: "admitted" }))
    }, { timeout: 5000 })
    await new Promise(r => setTimeout(r, 300))
    expect(existsSync(join(root, "calls.log"))).toBe(false)

    writeFileSync(`${gateBase}.${token}`, "go")
    const result = await pending
    expect(result.status).toBe(0)
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("build\n")
  }, 12_000)

  it("refuses after the max wait, naming the holders", () => {
    const holder = spawn("sleep", ["30"])
    try {
      plantSlot(0, holder.pid!)
      const r = run("pnpm", ["build"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_SLOTS: "1", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "1" })
      expect(r.status).toBe(75)
      expect(r.ran).toBe(false)
      expect(r.stderr).toContain(`pid ${holder.pid} (pnpm build)`)
      expect(r.stderr).toContain("1 commande(s) lourde(s)")
      expect(journal()[0]).toMatchObject({ decision: "deny", holders: 1, slots: 1 })
    } finally {
      holder.kill()
    }
  })

  it("takes over a slot whose holder died (no leaked slot)", () => {
    plantSlot(0, deadPid())
    const r = run("pnpm", ["build"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_SLOTS: "1", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "allow", slot: 0 })
    // Released on exit.
    expect(existsSync(SLOT_BASE())).toBe(false)
  })

  it("recovers an install lease left empty by a killed cleaner", () => {
    const directory = join(home, ".agentproto-install-admission")
    mkdirSync(join(directory, "lease"), { recursive: true })
    mkdirSync(join(directory, "slot.reaper"))
    expect(run("pnpm", ["install"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" }).status).toBe(0)
  })

  it("keeps the install lease while a descendant outlives the package manager", async () => {
    const pidFile = join(root, "descendant.pid")
    writeFileSync(join(realDir, "pnpm"), [
      "#!/bin/sh",
      'sleep 30 </dev/null >/dev/null 2>&1 &',
      `echo "$!" > "${pidFile}"`,
      "exit 0",
    ].join("\n"))
    let pid: number | undefined
    const first = runAsync("pnpm", ["install"], QUEUE)
    try {
      await vi.waitFor(() => {
        pid = Number(readFileSync(pidFile, "utf8"))
        expect(pid).toBeGreaterThan(0)
      }, { timeout: 5000 })
      const otherHome = join(root, "other-guard")
      mkdirSync(join(otherHome, "command-guard"), { recursive: true })
      writeFileSync(join(otherHome, "command-guard", "mode"), "active\n")
      writeFileSync(join(otherHome, "command-guard", "load"), "1,8\n")
      writeFileSync(join(otherHome, "command-guard", "memory"), "10,60\n")
      writeFileSync(join(otherHome, "command-guard", "poll-ms"), "50\n")
      writeFileSync(join(otherHome, "command-guard", "max-wait"), "0\n")
      const otherShim = await ensureCommandGuardShims({ baseDir: join(root, "shims-other"), nodePath: process.execPath, home: otherHome })
      const calls = join(root, "calls.log")
      if (existsSync(calls)) rmSync(calls)
      const denied = spawnSync(join(otherShim, "npm"), ["install"], {
        encoding: "utf8",
        env: {
          PATH: [otherShim, realDir, "/usr/bin", "/bin"].join(delimiter),
          HOME: home,
          AGENTPROTO_SESSION_ID: "sess_test",
        },
      })
      const deniedRes = { status: denied.status, stderr: denied.stderr }
      expect(deniedRes.status).toBe(75)
      expect(deniedRes.stderr).toContain("une installation est déjà en cours")
      expect(existsSync(calls)).toBe(false)
    } finally {
      if (pid) { try { process.kill(pid, "SIGKILL") } catch { /* already exited */ } }
    }
    expect((await first).status).toBe(0)
    expect(run("npm", ["install"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "3" }).status).toBe(0)
  }, 12_000)

  it("lets an install started by a running install reuse its quota instead of waiting", () => {
    writeFileSync(join(realDir, "pnpm"), '#!/bin/sh\nnpm install\n')
    const result = run("pnpm", ["install"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "3" })
    expect(result.status).toBe(0)
    expect(result.stderr).not.toContain("en attente")
    expect(journal().map(rec => rec.decision)).toContain("nested")
  })

  it("cancels the install group when the outer shim is killed", async () => {
    const pidFile = join(root, "install.pid")
    writeFileSync(join(realDir, "pnpm"), [
      "#!/bin/sh",
      "trap '' TERM",
      `echo "$$" > "${pidFile}"`,
      "exec sleep 30",
    ].join("\n"))
    const outer = spawn(join(shimDir, "pnpm"), ["install"], { env: baseEnv(QUEUE), stdio: "ignore" })
    const exited = new Promise(resolve => outer.once("exit", (_code, signal) => resolve(signal)))
    let installPid: number | undefined
    try {
      await vi.waitFor(() => {
        installPid = Number(readFileSync(pidFile, "utf8"))
        expect(installPid).toBeGreaterThan(0)
      }, { timeout: 5000 })
      outer.kill("SIGKILL")
      expect(await exited).toBe("SIGKILL")
      const otherHome2 = join(root, "other-guard2")
      mkdirSync(join(otherHome2, "command-guard"), { recursive: true })
      writeFileSync(join(otherHome2, "command-guard", "mode"), "active\n")
      writeFileSync(join(otherHome2, "command-guard", "load"), "1,8\n")
      writeFileSync(join(otherHome2, "command-guard", "memory"), "10,60\n")
      writeFileSync(join(otherHome2, "command-guard", "poll-ms"), "50\n")
      writeFileSync(join(otherHome2, "command-guard", "max-wait"), "8\n")
      const otherShim2 = await ensureCommandGuardShims({ baseDir: join(root, "shims-other2"), nodePath: process.execPath, home: otherHome2 })
      const followup: { status: number | null; stderr: string } = await new Promise(resolvePromise => {
        const child = spawn(join(otherShim2, "npm"), ["install"], {
          env: {
            PATH: [otherShim2, realDir, "/usr/bin", "/bin"].join(delimiter),
            HOME: home,
            AGENTPROTO_SESSION_ID: "sess_test",
          },
        })
        let stderr = ""
        child.stderr.on("data", d => (stderr += String(d)))
        child.on("close", status => resolvePromise({ status, stderr }))
      })
      expect(followup.status).toBe(0)
      const state = spawnSync("ps", ["-o", "stat=", "-p", String(installPid)], { encoding: "utf8" })
      expect(state.status === 1 || state.stdout.trim().startsWith("Z")).toBe(true)
      installPid = undefined
    } finally {
      outer.kill("SIGKILL")
      if (installPid) {
        try { process.kill(installPid, "SIGKILL") } catch { /* already exited */ }
      }
    }
  }, 16_000)

  it("serializes installs across guard homes with distinct heavy slot pools", async () => {
    const installs = await Promise.all(Array.from({ length: 4 }, async (_, index) => {
      const h = join(root, "guard-" + index)
      mkdirSync(join(h, "command-guard"), { recursive: true })
      writeFileSync(join(h, "command-guard", "mode"), "active\n")
      writeFileSync(join(h, "command-guard", "slots"), "2\n")
      writeFileSync(join(h, "command-guard", "memory"), "10,60\n")
      writeFileSync(join(h, "command-guard", "poll-ms"), "50\n")
      writeFileSync(join(h, "command-guard", "max-wait"), "30\n")
      writeFileSync(join(h, "command-guard", "host-wait"), "30\n")
      writeFileSync(join(h, "command-guard", "load"), "1,8\n")
      const dir = await ensureCommandGuardShims({ baseDir: join(root, "shims-g" + index), nodePath: process.execPath, home: h })
      return new Promise<{ status: number | null; stderr: string }>(resolvePromise => {
        const child = spawn(join(dir, "pnpm"), ["install"], {
          env: {
            PATH: [dir, realDir, "/usr/bin", "/bin"].join(delimiter),
            HOME: home,
            AGENTPROTO_SESSION_ID: "sess_test",
            FAKE_SLEEP: "0.2",
          },
        })
        let stderr = ""
        child.stderr.on("data", d => (stderr += String(d)))
        child.on("close", status => resolvePromise({ status, stderr }))
      })
    }))
    expect(installs.map(result => result.status)).toEqual([0, 0, 0, 0])
    const records = [0, 1, 2, 3].flatMap(index =>
      readFileSync(join(root, "guard-" + index, "command-guard", "journal.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line)),
    )
    expect(records.some(record => record.decision === "queued")).toBe(true)
    expect(records.filter(record => record.phase === "finished")).toHaveLength(4)
  }, 30_000)

  it("runs N heavy commands at once and queues the next", async () => {
    const env = { ...QUEUE, AGENTPROTO_COMMAND_GUARD_SLOTS: "1", FAKE_SLEEP: "1" }
    const first = runAsync("pnpm", ["build"], env)
    await new Promise(r => setTimeout(r, 300))
    const second = runAsync("tsup", [], env)
    const [a, b] = await Promise.all([first, second])
    expect(a.status).toBe(0)
    expect(b.status).toBe(0)
    expect(b.stderr).toContain("en attente")
    const byCmd = Object.fromEntries(journal().map(e => [e.command, e.decision]))
    expect(byCmd).toEqual({ "pnpm build": "allow", tsup: "queued" })
  })

  it("reads the slot count and max wait from files next to the mode file", () => {
    const holder = spawn("sleep", ["30"])
    try {
      mkdirSync(join(home, "command-guard"), { recursive: true })
      writeFileSync(join(home, "command-guard", "slots"), "1\n")
      writeFileSync(join(home, "command-guard", "max-wait"), "0\n")
      plantSlot(0, holder.pid!)
      expect(run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD: "active", ...CALM }).status).toBe(75)
      writeFileSync(join(home, "command-guard", "slots"), "2\n")
      expect(run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD: "active", ...CALM }).status).toBe(0)
      expect(journal()[1]).toMatchObject({ decision: "allow", slot: 1 })
    } finally {
      holder.kill()
    }
  })

  it("passes a command whose ancestor holds a slot, even without the env marker", () => {
    // This test process is the shim's parent: as a holder, it plays the part of
    // an admitted `pnpm build` whose turbo stripped the env marker.
    plantSlot(0, process.pid)
    const r = run("pnpm", ["build"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_SLOTS: "1", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "nested" })
  })

  it("observe mode never waits, and journals a would-queue when the slots are full", () => {
    const holder = spawn("sleep", ["30"])
    try {
      plantSlot(0, holder.pid!)
      const r = run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD_SLOTS: "1", ...CALM })
      expect(r.status).toBe(0)
      expect(journal()[0]).toMatchObject({ decision: "would-queue", mode: "observe" })
    } finally {
      holder.kill()
    }
  })
})

describe("top-level wait", () => {
  const ENV = {
    AGENTPROTO_COMMAND_GUARD: "active",
    AGENTPROTO_COMMAND_GUARD_SLOTS: "1",
    AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90",
    ...CALM,
  }

  /** Start a command while the only slot is taken, read the announced max
   *  wait, then free the slot and let the command finish. */
  async function announcedMaxWait(name: string, args: string[]): Promise<{ maxSec: number; status: number | null }> {
    const holder = spawn("sleep", ["30"])
    try {
      plantSlot(0, holder.pid!)
      const child = spawn(join(shimDir, name), args, { env: baseEnv(ENV) })
      let stderr = ""
      child.stderr.on("data", d => (stderr += String(d)))
      const closed = new Promise<number | null>(resolvePromise => child.on("close", resolvePromise))
      await vi.waitFor(() => expect(stderr).toContain("en attente"), { timeout: 5000 })
      holder.kill()
      return { maxSec: Number(/sur (\d+) s max/.exec(stderr)?.[1]), status: await closed }
    } finally {
      holder.kill()
    }
  }

  it("bounds the session's own command to 90 s, and leaves its inner tasks at 480 s", async () => {
    expect(await announcedMaxWait("pnpm", ["build"])).toEqual({ maxSec: 90, status: 0 })
    // A light script takes no slot; the heavy command it starts is judged alone.
    writeFileSync(join(realDir, "pnpm"), "#!/bin/sh\ntsup\n")
    expect(await announcedMaxWait("pnpm", ["run", "bundle"])).toEqual({ maxSec: 480, status: 0 })
  }, 15_000)

  it("does not bound a top-level install", async () => {
    expect(await announcedMaxWait("pnpm", ["install"])).toEqual({ maxSec: 480, status: 0 })
  }, 15_000)

  it("never lengthens a shorter max wait", () => {
    const r = run("pnpm", ["build"], { ...ENV, ...BUSY, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(r.status).toBe(75)
    expect(journal()[0]!.waitSec as number).toBeLessThan(5)
  })

  it.each(["off", "observe", "active"])("strips the variable from the child env in %s mode", mode => {
    writeFileSync(join(realDir, "pnpm"), `#!/bin/sh\necho "top=[$AGENTPROTO_COMMAND_GUARD_TOP_WAIT]" > "${join(root, "top.log")}"\n`)
    for (const args of [["build"], ["lint"]]) {
      expect(run("pnpm", args, { ...ENV, AGENTPROTO_COMMAND_GUARD: mode }).status).toBe(0)
      expect(readFileSync(join(root, "top.log"), "utf8")).toBe("top=[]\n")
    }
  })
})

describe("bypass slots", () => {
  const BYPASS = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_SLOTS: "1" }
  const holderOf = (dir: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, "info.json"), "utf8"))
  let holder: ReturnType<typeof spawn>
  beforeEach(() => {
    holder = spawn("sleep", ["30"])
    grant("release hotfix")
  })
  afterEach(() => {
    holder.kill()
  })

  it("holds a normal slot on a saturated host", async () => {
    const pending = runAsync("pnpm", ["build"], { ...BYPASS, ...BUSY, FAKE_SLEEP: "1" })
    await vi.waitFor(() => expect(holderOf(SLOT_BASE())).toMatchObject({ command: "pnpm build", session: "sess_test" }), { timeout: 5000 })
    expect((await pending).status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "bypass", slot: 0, reason: "release hotfix", reasonCode: "host_pressure" })
    expect(existsSync(SLOT_BASE())).toBe(false)
  })

  it("holds an overflow slot when every normal slot is taken, without delaying a normal command", async () => {
    plantSlot(0, holder.pid!)
    const pending = runAsync("pnpm", ["build"], { ...BYPASS, ...CALM, FAKE_SLEEP: "2" })
    await vi.waitFor(() => expect(holderOf(OVERFLOW_BASE())).toMatchObject({ command: "pnpm build" }), { timeout: 5000 })
    rmSync(SLOT_BASE(), { recursive: true })
    rmSync(join(home, "command-guard", "exceptions"), { recursive: true })
    const normal = await runAsync("tsup", [], { ...BYPASS, ...CALM, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(normal.status).toBe(0)
    expect(existsSync(OVERFLOW_BASE())).toBe(true)
    expect((await pending).status).toBe(0)
    expect(existsSync(OVERFLOW_BASE())).toBe(false)
    expect(journal()[0]).toMatchObject({ decision: "bypass", slot: 0, overflow: "held", reasonCode: "heavy_slots" })
    expect(journal()[1]).toMatchObject({ command: "tsup", decision: "allow", slot: 0 })
  }, 10_000)

  it("reclaims an overflow slot whose holder died", () => {
    plantSlot(0, holder.pid!)
    for (let i = 0; i < 4; i++) plantSlot(i, i === 2 ? deadPid() : holder.pid!, OVERFLOW_BASE())
    expect(run("pnpm", ["build"], { ...BYPASS, ...CALM }).status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "bypass", slot: 2, overflow: "held" })
  })

  it("runs without a slot, journaled, when the four overflow slots are taken", () => {
    plantSlot(0, holder.pid!)
    for (let i = 0; i < 4; i++) plantSlot(i, holder.pid!, OVERFLOW_BASE())
    const r = run("pnpm", ["build"], { ...BYPASS, ...CALM })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    expect(journal()[0]).toMatchObject({ decision: "bypass", slot: null, overflow: "full" })
  })

  it("passes a command whose ancestor holds an overflow slot", () => {
    plantSlot(0, holder.pid!)
    plantSlot(0, process.pid, OVERFLOW_BASE())
    rmSync(join(home, "command-guard", "exceptions"), { recursive: true })
    const r = run("pnpm", ["build"], { ...BYPASS, ...CALM, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "nested" })
  })
})

describe("journal", () => {
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active" }

  it("records a targeted command as pass, then finished, without probing the host", () => {
    // Any probe would leave a trace: these stand in for the real tools.
    for (const tool of ["ps", "sysctl", "vm_stat"]) {
      writeFileSync(join(realDir, tool), `#!/bin/sh\necho ${tool} >> "${join(root, "probes.log")}"\n`)
      chmodSync(join(realDir, tool), 0o755)
    }
    const r = run("pnpm", ["--filter", "@acme/x", "-F=ignored", "--filter=@acme/y", "test", "--token=hunter2"], {
      ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_MEMORY: "", AGENTPROTO_COMMAND_GUARD_CALLER: "tests", FAKE_EXIT: "3",
    }, home)
    expect(r.status).toBe(3)
    const [pass, finished, ...rest] = journalLines()
    expect(rest).toEqual([])
    expect(pass).toMatchObject({
      decision: "pass", class: "targeted", command: "pnpm test", session: "sess_test",
      caller: "tests", ppid: process.pid, filters: ["@acme/x", "@acme/y"],
    })
    expect(pass!.cwd).toBe(realpathSync(home))
    expect(finished).toMatchObject({ phase: "finished", decision: "pass", attempt: pass!.attempt, exitCode: 3 })
    expect(finished!.runMs).toEqual(expect.any(Number))
    expect(existsSync(join(root, "probes.log"))).toBe(false)
    expect(JSON.stringify(journalLines())).not.toContain("hunter2")
  })

  it("still ignores a command that is neither heavy nor targeted", () => {
    run("pnpm", ["lint"], { ...ACTIVE, ...CALM })
    expect(journalLines()).toEqual([])
  })

  it.each(["observe", "active"])("writes a finished line for a heavy command in %s mode", mode => {
    run("pnpm", ["build"], { ...CALM, AGENTPROTO_COMMAND_GUARD: mode, FAKE_EXIT: "2" })
    const [decision, finished] = journalLines()
    expect(finished).toMatchObject({ phase: "finished", attempt: decision!.attempt, exitCode: 2 })
    expect(finished!.runMs).toEqual(expect.any(Number))
  })

  it("names the caller's parent, not the guard's own worker, for an install", () => {
    run("pnpm", ["install"], { ...ACTIVE, ...CALM })
    expect(journal()[0]).toMatchObject({ class: "install", decision: "allow", ppid: process.pid })
  })

  it("records the saturation codes and the kernel pressure level", () => {
    run("pnpm", ["build"], { ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_MEMORY: "96,3,4", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(journal()[0]).toMatchObject({ decision: "deny", reasons: ["load", "memory"], memPressureLevel: 4 })
  })

  it("measures the kernel pressure level next to the swap usage on macOS", () => {
    writeFileSync(join(realDir, "sysctl"), [
      "#!/bin/sh",
      "for key in \"$@\"; do case $key in",
      "  vm.swapusage) echo 'total = 1000.00M  used = 960.00M  free = 40.00M  (encrypted)' ;;",
      "  kern.memorystatus_vm_pressure_level) echo 2 ;;",
      "esac; done",
    ].join("\n"))
    writeFileSync(join(realDir, "memory_pressure"), "#!/bin/sh\necho 'System-wide memory free percentage: 3%'\n")
    writeFileSync(join(realDir, "vm_stat"), "#!/bin/sh\necho 'Mach Virtual Memory Statistics: (page size of 16384 bytes)'\necho 'Pages free: 1.'\n")
    for (const tool of ["sysctl", "memory_pressure", "vm_stat"]) chmodSync(join(realDir, tool), 0o755)
    run("pnpm", ["build"], { ...ACTIVE, ...CALM, ...platformEnv("darwin"), AGENTPROTO_COMMAND_GUARD_MEMORY: "", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" })
    expect(journal()[0]).toMatchObject({ swapPercent: 96, reasons: ["memory"], memPressureLevel: 2 })
  })

  it("leaves a waiting line when the waiting command is killed", async () => {
    const child = spawn(join(shimDir, "pnpm"), ["build"], {
      env: baseEnv({ ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "30" }),
      stdio: "ignore",
    })
    const exited = new Promise(resolvePromise => child.on("exit", resolvePromise))
    try {
      await vi.waitFor(() => expect(journalLines()).toHaveLength(1), { timeout: 5000 })
    } finally {
      child.kill("SIGKILL")
      await exited
    }
    expect(journalLines()).toEqual([
      expect.objectContaining({ phase: "waiting", decision: "waiting", command: "pnpm build", reasonCode: "host_pressure", reasons: ["load"] }),
    ])
  })

  it("lets a command through, journaled, when the guard itself fails", () => {
    // `slot-locks` is a file: taking a slot throws.
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "slot-locks"), "")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
    expect(journal()[0]).toMatchObject({ decision: "error", command: "pnpm build" })
  })
})

describe("ancestor lookup failure", () => {
  // No absolute ps / ps fails: ancestry is unknown, so nested bypass is not
  // granted (fail closed). The command goes through normal admission.
  const BASE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_SLOTS: "1", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0", ...CALM }

  it("fails closed when no absolute ps is available", () => {
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "ps-path"), "/no/such/ps\n")
    plantSlot(0, process.pid)
    const r = run("pnpm", ["build"], BASE)
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })

  it("fails closed when the configured ps fails", () => {
    const ps = join(realDir, "ps-fail")
    writeFileSync(ps, "#!/bin/sh\nexit 1\n")
    chmodSync(ps, 0o755)
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "ps-path"), ps + "\n")
    plantSlot(0, process.pid)
    const r = run("pnpm", ["build"], BASE)
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })
})

describe("build tools and exec forms", () => {
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0", ...BUSY }

  it("holds unscoped turbo, tsup, tsc and vitest runs", () => {
    const heavy: Array<[string, string[]]> = [
      ["turbo", ["run", "build"]],
      ["turbo", ["check-types", "test"]],
      ["tsup", []],
      ["tsc", ["-p", "."]],
      ["tsc", ["--build"]],
      ["vitest", ["run"]],
      ["npx", ["tsc", "-p", "."]],
      ["npx", ["-y", "turbo", "run", "build"]],
      ["pnpm", ["exec", "turbo", "run", "build"]],
      ["pnpm", ["dlx", "tsup"]],
      ["pnpm", ["turbo", "run", "test"]],
      ["pnpm", ["--filter=./packages/**", "build"]],
    ]
    for (const [name, args] of heavy) {
      const r = run(name, args, ACTIVE, root)
      expect(r.status, `${name} ${args.join(" ")}`).toBe(75)
      expect(r.ran, `${name} ${args.join(" ")}`).toBe(false)
    }
  })

  it("lets scoped tool runs through", () => {
    const light: Array<[string, string[]]> = [
      ["turbo", ["run", "build", "--filter=@acme/x"]],
      ["turbo", ["run", "lint"]],
      ["tsc", ["src/a.ts"]],
      ["tsc", ["--watch"]],
      ["vitest", ["run", "src/a.test.ts"]],
      ["vitest", ["run", "--project", "x"]],
      ["npx", ["vitest", "run", "a.test.ts"]],
      ["npx", ["prettier", "--write", "."]],
      ["pnpm", ["exec", "tsc", "src/a.ts"]],
      ["pnpm", ["--filter", "x", "exec", "tsc", "-p", "."]],
    ]
    for (const [name, args] of light) {
      const r = run(name, args, ACTIVE, root)
      expect(r.status, `${name} ${args.join(" ")}`).toBe(0)
      expect(r.ran, `${name} ${args.join(" ")}`).toBe(true)
    }
  })

  it("treats turbo run from a package directory as scoped", () => {
    const repo = join(root, "repo")
    mkdirSync(join(repo, "packages", "x"), { recursive: true })
    writeFileSync(join(repo, "turbo.json"), "{}")
    expect(run("turbo", ["run", "build"], ACTIVE, join(repo, "packages", "x")).status).toBe(0)
    expect(run("turbo", ["run", "build"], ACTIVE, repo).status).toBe(75)
  })
})

describe("test isolation", () => {
  it("refuses to install shims outside a temp dir from a test run", async () => {
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = "/nonexistent-real-home/.agentproto"
    try {
      await expect(ensureCommandGuardShims()).rejects.toThrow(/refusing to write shims/)
      expect(existsSync("/nonexistent-real-home")).toBe(false)
      // withCommandGuardEnv degrades to the untouched env instead of throwing.
      const env = { PATH: "/x" }
      expect(await withCommandGuardEnv(env, { processEnv: {} })).toBe(env)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
    }
  })
})

describe("heavy-gate coexistence", () => {
  // heavy-gate's shim dir sits BEFORE the guard's on PATH and, when the guard
  // has not run yet, hands over to it. The guard must not pick that shim as its
  // "real" binary, or the two exec each other forever (each guard stays alive
  // in spawnSync): a fork storm from a .husky pre-commit `npx lint-staged`.
  it("skips */.agentproto/heavy-gate/bin when looking for the real binary", () => {
    const gateBin = join(root, ".agentproto", "heavy-gate", "bin")
    mkdirSync(gateBin, { recursive: true })
    const loops = join(root, "loops.log")
    const fake = [
      "#!/bin/sh",
      `echo x >> "${loops}"`,
      `[ "$(wc -l < "${loops}")" -gt 12 ] && { echo "loop detected" >&2; exit 99; }`,
      `[ "$AGENTPROTO_COMMAND_GUARD_ADMITTED" = 1 ] && exec "${join(realDir, "npx")}" "$@"`,
      `exec "${join(shimDir, "npx")}" "$@"`,
      "",
    ].join("\n")
    writeFileSync(join(gateBin, "npx"), fake)
    chmodSync(join(gateBin, "npx"), 0o755)
    const calls = join(root, "calls.log")
    const r = spawnSync(join(gateBin, "npx"), ["lint-staged"], {
      encoding: "utf8",
      env: { ...baseEnv({}), PATH: [gateBin, shimDir, realDir, "/usr/bin", "/bin"].join(delimiter) },
      timeout: 20_000,
    })
    expect(r.stderr).not.toContain("loop detected")
    expect(r.status).toBe(0)
    expect(readFileSync(calls, "utf8")).toContain("lint-staged")
    expect(readFileSync(loops, "utf8").trim().split("\n").length).toBeLessThanOrEqual(2)
  })
})

describe("broad (workspace-wide) commands", () => {
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "30" }
  let ws: string
  let pkg: string

  beforeEach(() => {
    ws = join(root, "ws")
    pkg = join(ws, "packages", "a")
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(ws, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
    writeFileSync(join(ws, "turbo.json"), "{}")
  })

  it.each([
    ["pnpm", ["build"]],
    ["pnpm", ["test"]],
    ["pnpm", ["check-types"]],
    ["turbo", ["run", "build"]],
    ["pnpm", ["-r", "build"]],
  ])("active: %s %j at the root is refused at once, pointing at CI", (name, argv) => {
    const t0 = Date.now()
    // Calm host, every slot free: only the broad rule can refuse it.
    const r = run(name, argv, { ...ACTIVE, ...CALM }, ws)
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("tout le workspace")
    expect(r.stderr).toContain("CI")
    expect(Date.now() - t0).toBeLessThan(10_000)
    const last = journal().at(-1)!
    expect(last).toMatchObject({ decision: "deny", reasonCode: "broad", broad: true, waitSec: 0 })
  })

  it.each([
    ["pnpm", ["--filter", "@acme/a", "build"], "root"],
    ["pnpm", ["test", "src/a.test.ts"], "root"],
    ["pnpm", ["build"], "package"],
    ["turbo", ["run", "build", "--filter=@acme/a^..."], "root"],
  ] as const)("active: %s %j from the %s dir still runs", (name, argv, where) => {
    const r = run(name, [...argv], { ...ACTIVE, ...CALM }, where === "root" ? ws : pkg)
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("a dependency-graph turbo build takes one slot and is journaled, not broad", () => {
    run("turbo", ["run", "build", "--filter=@acme/a^..."], { ...ACTIVE, ...CALM }, ws)
    const last = journal().at(-1)!
    expect(last).toMatchObject({ class: "turbo", decision: "allow" })
    expect(last.broad).toBeUndefined()
  })

  it("an operator exception lets one through", () => {
    grant("release dry run")
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM }, ws)
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("journals the reason of an accepted command even when a calm host gave it a normal slot", () => {
    grant("release hotfix")
    const r = run("pnpm", ["-r", "build"], { AGENTPROTO_COMMAND_GUARD: "active", ...CALM })
    expect(r.status).toBe(0)
    // Nothing was waited for or denied: still "allow", not "bypass".
    expect(journal()[0]).toMatchObject({ decision: "allow", broad: true, slot: 0, reason: "release hotfix" })
  })

  it("policy queue (env or file) treats broad like any heavy command", () => {
    expect(run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_BROAD: "queue" }, ws).ran).toBe(true)
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "broad"), "queue\n")
    expect(run("pnpm", ["build"], { ...ACTIVE, ...CALM }, ws).ran).toBe(true)
  })

  it("a broad command nested under an admitted one is not refused", () => {
    // Host-side proof: a live slot holder owned by this process (an ancestor of the shim).
    plantSlot(0, process.pid)
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_ADMITTED: "1" }, ws)
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("observe mode runs it and journals would-deny", () => {
    const r = run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD: "observe", ...CALM }, ws)
    expect(r.ran).toBe(true)
    expect(journal().at(-1)).toMatchObject({ decision: "would-deny", reasonCode: "broad" })
  })
})

describe("recursion through another PATH wrapper", () => {
  // A second wrapper sits between the guard and the real binary and re-runs
  // the guard by path, ignoring the admitted marker. Without a cap each hop
  // spawns the other forever (one process per hop, until the host runs out of
  // pids). The wrapper stops itself after WRAP_LIMIT hops so the old code ends
  // with exit 99 instead of looping; the guard must stop first.
  const WRAP_LIMIT = 12
  const CAP = 4

  function runThroughWrapper(name: string, args: string[], env: Record<string, string>): { status: number | null; stderr: string; hops: number; ran: boolean } {
    const wrapDir = join(root, "wrap")
    const hopsLog = join(root, "hops.log")
    mkdirSync(wrapDir, { recursive: true })
    const p = join(wrapDir, name)
    writeFileSync(
      p,
      `#!/bin/sh\nn=$((\${WRAP_HOPS:-0} + 1))\necho "$n" >> "${hopsLog}"\n[ "$n" -gt ${WRAP_LIMIT} ] && exit 99\nWRAP_HOPS=$n exec "${join(shimDir, name)}" "$@"\n`,
    )
    chmodSync(p, 0o755)
    const calls = join(root, "calls.log")
    if (existsSync(calls)) rmSync(calls)
    const r = spawnSync(join(shimDir, name), args, {
      encoding: "utf8",
      env: { ...baseEnv(env), PATH: [shimDir, wrapDir, realDir, "/usr/bin", "/bin"].join(delimiter) },
    })
    const hops = existsSync(hopsLog) ? readFileSync(hopsLog, "utf8").trim().split("\n").filter(Boolean).length : 0
    return { status: r.status, stderr: r.stderr, hops, ran: existsSync(calls) }
  }

  it.each([
    ["light", "npx", ["lint-staged"]],
    ["heavy", "pnpm", ["build"]],
  ] as const)("stops a %s command at the depth cap instead of looping", (_kind, name, args) => {
    const r = runThroughWrapper(name, [...args], {
      AGENTPROTO_COMMAND_GUARD: "active",
      AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0",
      AGENTPROTO_COMMAND_GUARD_MAX_DEPTH: String(CAP),
      ...CALM,
    })
    expect(r.status).toBe(126)
    expect(r.stderr).toContain("recursion")
    expect(r.hops).toBeLessThanOrEqual(CAP)
    expect(r.ran).toBe(false)
  })

  it("stops the loop in off mode too", () => {
    const r = runThroughWrapper("npx", ["lint-staged"], { AGENTPROTO_COMMAND_GUARD: "off", AGENTPROTO_COMMAND_GUARD_MAX_DEPTH: String(CAP) })
    expect(r.status).toBe(126)
    expect(r.hops).toBeLessThanOrEqual(CAP)
  })

  it("leaves a normal nested chain under the default cap alone", () => {
    // Legitimate nesting (pnpm -> turbo -> pnpm -> tsc) arrives with a small
    // depth and must still run.
    const r = run("npx", ["lint-staged"], { AGENTPROTO_COMMAND_GUARD_DEPTH: "6" })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })
})

describe("commandGuardHookEnv (worktree setup hooks)", () => {
  it("puts the shim dir first on PATH, carries the session id, and sets no policy", async () => {
    const env = await commandGuardHookEnv("sess_1", { shimDir: "/shims", processEnv: { PATH: "/p" } })
    // No broad-policy override: the shim reads that from the host config only, so
    // a bootstrap build that spans the workspace queues when the host says
    // `broad: queue` and is refused when it says `deny` (the default).
    expect(env).toEqual({
      AGENTPROTO_SESSION_ID: "sess_1",
      PATH: ["/shims", "/p"].join(delimiter),
    })
  })
  it("carries only the session id when the guard is off", async () => {
    const env = await commandGuardHookEnv("sess_1", { shimDir: "/shims", processEnv: { AGENTPROTO_COMMAND_GUARD: "off" } })
    expect(env).toEqual({ AGENTPROTO_SESSION_ID: "sess_1" })
  })
})

describe("injection coverage", () => {
  const SRC = join(__dirname, "..")
  it.each([
    "spawn/session-spawn.ts",
    "lifecycle/restart-core.ts",
    "orchestration/supervisor.ts",
    "messaging/inbound-watcher.ts",
    "sessions/registry-agent-host.ts",
    "index.ts",
  ])("%s hands the adapter env through withSessionCommandGuardEnv", file => {
    const src = readFileSync(join(SRC, file), "utf8")
    const specifier = file.includes("/") ? "../command-guard-shim.js" : "./command-guard-shim.js"
    expect(src).toContain(`from "${specifier}"`)
    expect(src).toMatch(/env: (await )?withSessionCommandGuardEnv\(|return withSessionCommandGuardEnv\(/)
  })
})

describe("heavy packages", () => {
  const BUSY = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_LOAD: "100,10", AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "0" }
  const types = (pkg: string, env: Record<string, string> = {}) => run("pnpm", [`--filter=${pkg}`, "check-types"], { ...BUSY, ...env })

  it("a filtered type check of @agentproto/runtime is held on a saturated host, others pass", () => {
    expect(types("@agentproto/runtime")).toMatchObject({ status: 75, ran: false })
    expect(types("@agentproto/cli")).toMatchObject({ status: 0, ran: true })
  })

  it("reads the list from the env, then the heavy-packages file; none clears it", () => {
    expect(types("@acme/a", { AGENTPROTO_COMMAND_GUARD_HEAVY_PACKAGES: "@acme/b, @acme/a" }).ran).toBe(false)
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "heavy-packages"), "@acme/a\n")
    expect(types("@acme/a").ran).toBe(false)
    expect(types("@agentproto/runtime").ran).toBe(true)
    writeFileSync(join(home, "command-guard", "heavy-packages"), "none\n")
    expect(types("@agentproto/runtime").ran).toBe(true)
  })
})

describe("session-supplied overrides are ignored", () => {
  const ENV = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MEMORY: "10,60", AGENTPROTO_COMMAND_GUARD_LOAD: "1,8" }
  const ALLOW = "AGENTPROTO_COMMAND_GUARD_ALLOW"

  /** A shell running `script` in a workspace root, where `pnpm build` is broad and refused. */
  function shell(script: string, env: Record<string, string> = {}): { status: number | null; stderr: string; ran: boolean } {
    const ws = join(root, "ws")
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, "pnpm-workspace.yaml"), "packages: []\n")
    const r = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", cwd: ws, env: baseEnv({ ...ENV, ...env }) })
    return { status: r.status, stderr: r.stderr, ran: existsSync(join(root, "calls.log")) }
  }

  it.each([
    ["an export in the shell", `export ${ALLOW}=why; pnpm build`],
    ["a prefix on the command", `${ALLOW}=why pnpm build`],
    ["env VAR=...", `env ${ALLOW}=why pnpm build`],
    ["a subshell", `(export ${ALLOW}=why; pnpm build)`],
    ["a script written then run", `printf 'export ${ALLOW}=why\\npnpm build\\n' > go.sh && sh go.sh`],
  ])("refuses despite %s, and says how to ask", (_label, script) => {
    const r = shell(script)
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("agentproto host guard-exception --session sess_test")
    expect(r.stderr).toContain(`${ALLOW} is ignored`)
    expect(journal()[0]).not.toHaveProperty("reason")
  })

  it("applies an operator exception through nested shells", () => {
    grant("release hotfix")
    expect(shell("sh -c '(pnpm build)'").status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "allow", reason: "release hotfix" })
  })

  it("ignores an exception bound to another process, whatever session id the command claims", () => {
    const other = spawn("sleep", ["30"])
    grant("someone else's", { pid: other.pid! })
    const r = shell("AGENTPROTO_SESSION_ID=sess_test pnpm build")
    other.kill()
    expect(r.status).toBe(75)
  })

  it("ignores an expired exception", () => {
    grant("too late", { ttlMs: -1 })
    expect(shell("pnpm build").status).toBe(75)
  })

  it("reads exceptions from the daemon's home only, not one named by the environment", () => {
    const forged = join(root, "forged")
    grant("forged", { home: forged })
    // The env cannot redirect the guard to the forged home; the baked home is used.
    expect(shell("pnpm build", { AGENTPROTO_COMMAND_GUARD_HOME: forged }).status).toBe(75)
  })

  it("does not take its ancestry from a ps found on PATH", () => {
    grant("not mine", { pid: 999_999 })
    writeFileSync(join(realDir, "ps"), "#!/bin/sh\necho \"$PPID 999999\"\necho \"999999 1\"\n")
    chmodSync(join(realDir, "ps"), 0o755)
    const r = shell("pnpm build", { PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter) })
    expect(r.status).toBe(75)
  })
})
