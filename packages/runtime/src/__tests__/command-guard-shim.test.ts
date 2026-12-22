/**
 * Tests for the command guard PATH shims (command-guard-shim.ts).
 *
 * The shim is a self-contained script, so it is generated into a temp dir and
 * driven against a FAKE package manager (a `/bin/sh` script that records its
 * argv). No real pnpm/npm/yarn runs and nothing heavy is executed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import {
  COMMAND_GUARD_BINARIES,
  commandGuardHookEnv,
  commandGuardInstalled,
  ensureCommandGuardShims,
  parseCommandGuardMode,
  withCommandGuardEnv,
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

function baseEnv(env: Record<string, string>): Record<string, string> {
  return {
    PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
    HOME: home,
    AGENTPROTO_COMMAND_GUARD_HOME: home,
    AGENTPROTO_SESSION_ID: "sess_test",
    // Deterministic memory: healthy unless a test says otherwise.
    AGENTPROTO_COMMAND_GUARD_MEMORY: "10,60",
    AGENTPROTO_COMMAND_GUARD_POLL_MS: "50",
    ...env,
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

/** Plant a held slot `i` owned by `pid`. */
function plantSlot(i: number, pid: number): void {
  const dir = i === 0 ? SLOT_BASE() : `${SLOT_BASE()}.${i}`
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "info.json"), JSON.stringify({ pid, startedAt: "2026-01-01T00:00:00.000Z", cwd: "/elsewhere", token: "t", command: "pnpm build" }))
}

/** A pid that is guaranteed dead: a child that already exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", "0"]).pid!
}

function journal(): Array<Record<string, unknown>> {
  const f = join(home, "command-guard", "journal.jsonl")
  if (!existsSync(f)) return []
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l))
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
  it("journals the host-guard verdict", () => {
    armHostGuard("CRIT")
    run("pnpm", ["install"], CALM)
    expect(journal()[0]).toMatchObject({ verdict: "CRIT", decision: "would-deny", class: "install" })
  })
})

describe("active mode", () => {
  // Max wait 0: a held command is refused at once (the pre-queue behaviour).
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0" }

  it("refuses heavy commands under load, without running the real binary", () => {
    for (const args of [["install"], ["i"], ["add", "left-pad"], ["build"], ["tsc"], ["check-types"], ["gate"], ["test"], ["run", "build"]]) {
      const r = run("pnpm", args, { ...ACTIVE, ...BUSY })
      expect(r.status, args.join(" ")).toBe(1)
      expect(r.ran, args.join(" ")).toBe(false)
      expect(r.stderr).toContain("machine saturée")
      expect(r.stderr).toContain("pousse ta branche")
    }
    expect(journal().every(e => e.decision === "deny")).toBe(true)
  })

  it("refuses on a WARN or CRIT host-guard verdict even with low load", () => {
    for (const verdict of ["WARN", "CRIT"]) {
      armHostGuard(verdict)
      const r = run("npm", ["run", "build"], { ...ACTIVE, ...CALM })
      expect(r.status).toBe(1)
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
    expect(r.status).toBe(1)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("machine saturée")
  })

  it("still refuses an install even when filtered", () => {
    expect(run("pnpm", ["--filter", "x", "install"], { ...ACTIVE, ...BUSY }).status).toBe(1)
  })

  it("covers npm and yarn", () => {
    expect(run("npm", ["ci"], { ...ACTIVE, ...BUSY }).status).toBe(1)
    expect(run("npm", ["test"], { ...ACTIVE, ...BUSY }).status).toBe(1)
    expect(run("yarn", [], { ...ACTIVE, ...BUSY }).status).toBe(1)
    expect(run("yarn", ["build"], { ...ACTIVE, ...BUSY }).status).toBe(1)
    expect(run("yarn", ["test", "a.test.ts"], { ...ACTIVE, ...BUSY }).status).toBe(0)
  })

  it("does not refuse a nested call made under an admitted command", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_ADMITTED: "1" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "nested" })
  })

  it("marks an admitted heavy command's env, and leaves a light one's alone", () => {
    run("pnpm", ["build"], { ...ACTIVE, ...CALM })
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("admitted=1")
    run("pnpm", ["lint"], { ...ACTIVE, ...CALM })
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("admitted=\n")
  })

  it("honours a journaled bypass reason", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...BUSY, AGENTPROTO_COMMAND_GUARD_ALLOW: "release hotfix" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "bypass", reason: "release hotfix" })
  })

  it("passes the real exit code through", () => {
    expect(run("pnpm", ["lint"], { ...ACTIVE, ...CALM, FAKE_EXIT: "7" }).status).toBe(7)
  })
})

describe("mode sources", () => {
  it("reads the mode file when the env has none, and env wins over it", () => {
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "mode"), "active\n")
    writeFileSync(join(home, "command-guard", "max-wait"), "0\n")
    expect(run("pnpm", ["build"], BUSY).status).toBe(1)
    expect(run("pnpm", ["build"], { ...BUSY, AGENTPROTO_COMMAND_GUARD: "observe" }).status).toBe(0)
  })

  it("off passes through with no journal", () => {
    const r = run("pnpm", ["build"], { ...BUSY, AGENTPROTO_COMMAND_GUARD: "off" })
    expect(r.status).toBe(0)
    expect(journal()).toHaveLength(0)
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

  it("counts swap and RAM exhausted together as saturated", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_MEMORY: "96,3" })
    expect(r.status).toBe(1)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("mémoire épuisée")
    expect(journal()[0]).toMatchObject({ decision: "deny", swapPercent: 96, memAvailablePercent: 3 })
  })

  it("does not count high swap alone (macOS keeps swap after a spike)", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_MEMORY: "96,40" })
    expect(r.status).toBe(0)
    expect(journal()[0]).toMatchObject({ decision: "allow" })
  })
})

describe("queue", () => {
  const QUEUE = { AGENTPROTO_COMMAND_GUARD: "active", AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "30", AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "30", ...CALM }

  it("refuses a saturated host after the short host wait, not the long max wait, with the cause and the bypass", () => {
    armHostGuard("CRIT")
    const t0 = Date.now()
    const r = run("pnpm", ["build"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "480", AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "1" })
    expect(Date.now() - t0).toBeLessThan(8000)
    expect(r.status).toBe(1)
    expect(r.ran).toBe(false)
    expect(r.stderr).toContain("host-guard CRIT")
    expect(r.stderr).toContain("Raisons host-guard : test")
    expect(r.stderr).toContain("swap 10%")
    expect(r.stderr).toContain("AGENTPROTO_COMMAND_GUARD_ALLOW=<raison>")
    expect(journal()[0]).toMatchObject({ decision: "deny", reasonCode: "host_pressure" })
  })

  it("refuses at once on host pressure when host-wait is 0", () => {
    armHostGuard("CRIT")
    const t0 = Date.now()
    const r = run("pnpm", ["build"], { ...QUEUE, AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "0" })
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r.status).toBe(1)
    expect(journal()[0]).toMatchObject({ decision: "deny", reasonCode: "host_pressure" })
  })

  it("waits on a saturated host and runs once health recovers", async () => {
    armHostGuard("CRIT")
    const pending = runAsync("pnpm", ["build"], QUEUE)
    await new Promise(r => setTimeout(r, 700))
    rmSync(join(home, "host-guard", "state.json"))
    const r = await pending
    expect(r.status).toBe(0)
    expect(r.stderr).toContain("en attente")
    expect(r.stderr).toContain("host-guard CRIT")
    const j = journal()
    expect(j).toHaveLength(1)
    expect(j[0]).toMatchObject({ decision: "queued", slot: 0 })
    expect(j[0]!.waitSec as number).toBeGreaterThan(0)
  })

  it("announces waiting/admitted to worktree provisioning and only runs once its gate opens", async () => {
    armHostGuard("CRIT")
    const status = join(root, "admission-status.jsonl")
    const gateBase = join(root, "admission-gate")
    const env = {
      ...QUEUE,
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
    rmSync(join(home, "host-guard", "state.json"))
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
    armHostGuard("CRIT")
    const status = join(root, "admission-empty-status.jsonl")
    const gateBase = join(root, "admission-empty-gate")
    const env = {
      ...QUEUE,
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
    rmSync(join(home, "host-guard", "state.json"))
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
      expect(r.status).toBe(1)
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
      const denied = run("npm", ["install"], {
        ...QUEUE,
        AGENTPROTO_COMMAND_GUARD_HOME: join(root, "other-guard"),
        AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "0",
      })
      expect(denied.status).toBe(1)
      expect(denied.ran).toBe(false)
      expect(denied.stderr).toContain("une installation est déjà en cours")
    } finally {
      if (pid) process.kill(pid, "SIGKILL")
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
      const followup = await runAsync("npm", ["install"], {
        ...QUEUE,
        AGENTPROTO_COMMAND_GUARD_HOME: join(root, "other-guard"),
        AGENTPROTO_COMMAND_GUARD_MAX_WAIT: "8",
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
    const env = { ...QUEUE, AGENTPROTO_COMMAND_GUARD_SLOTS: "2" }
    const installs = Array.from({ length: 4 }, (_, index) =>
      runAsync("pnpm", ["install"], {
        ...env,
        AGENTPROTO_COMMAND_GUARD_HOME: join(root, "guard-" + index),
        FAKE_SLEEP: "0.2",
      }),
    )
    expect((await Promise.all(installs)).map(result => result.status)).toEqual([0, 0, 0, 0])
    const records = installs.flatMap((_, index) =>
      readFileSync(join(root, "guard-" + index, "command-guard", "journal.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line)),
    )
    expect(records.some(record => record.decision === "queued")).toBe(true)
    expect(records.filter(record => record.phase === "finished")).toHaveLength(4)
  })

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
      expect(run("pnpm", ["build"], { AGENTPROTO_COMMAND_GUARD: "active", ...CALM }).status).toBe(1)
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
      expect(r.status, `${name} ${args.join(" ")}`).toBe(1)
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
    expect(run("turbo", ["run", "build"], ACTIVE, repo).status).toBe(1)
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
    expect(r.status).toBe(1)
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

  it("AGENTPROTO_COMMAND_GUARD_ALLOW lets one through", () => {
    const r = run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_ALLOW: "release dry run" }, ws)
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("policy queue (env or file) treats broad like any heavy command", () => {
    expect(run("pnpm", ["build"], { ...ACTIVE, ...CALM, AGENTPROTO_COMMAND_GUARD_BROAD: "queue" }, ws).ran).toBe(true)
    mkdirSync(join(home, "command-guard"), { recursive: true })
    writeFileSync(join(home, "command-guard", "broad"), "queue\n")
    expect(run("pnpm", ["build"], { ...ACTIVE, ...CALM }, ws).ran).toBe(true)
  })

  it("a broad command nested under an admitted one is not refused", () => {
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
  it("puts the shim dir first on PATH and carries the session id", async () => {
    const env = await commandGuardHookEnv("sess_1", { shimDir: "/shims", processEnv: { PATH: "/p" } })
    // The bootstrap build is workspace wide: it queues, it is never refused.
    expect(env).toEqual({
      AGENTPROTO_SESSION_ID: "sess_1",
      AGENTPROTO_COMMAND_GUARD_BROAD: "queue",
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
  ])("%s hands the adapter env through withCommandGuardEnv", file => {
    const src = readFileSync(join(SRC, file), "utf8")
    const specifier = file.includes("/") ? "../command-guard-shim.js" : "./command-guard-shim.js"
    expect(src).toContain(`from "${specifier}"`)
    expect(src).toMatch(/env: (await )?withCommandGuardEnv\(|return withCommandGuardEnv\(/)
  })
})
