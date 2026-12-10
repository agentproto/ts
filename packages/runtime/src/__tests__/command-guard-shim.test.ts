/**
 * Tests for the command guard PATH shims (command-guard-shim.ts).
 *
 * The shim is a self-contained script, so it is generated into a temp dir and
 * driven against a FAKE package manager (a `/bin/sh` script that records its
 * argv). No real pnpm/npm/yarn runs and nothing heavy is executed.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import {
  COMMAND_GUARD_BINARIES,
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
    writeFileSync(p, `#!/bin/sh\necho "$@" >> "${join(root, "calls.log")}"\necho "admitted=$AGENTPROTO_COMMAND_GUARD_ADMITTED" >> "${join(root, "calls.log")}"\nexit \${FAKE_EXIT:-0}\n`)
    chmodSync(p, 0o755)
  }
  shimDir = await ensureCommandGuardShims({ baseDir: join(root, "shims"), nodePath: process.execPath, home })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function run(
  name: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stderr: string; ran: boolean } {
  const calls = join(root, "calls.log")
  if (existsSync(calls)) rmSync(calls)
  const r = spawnSync(join(shimDir, name), args, {
    encoding: "utf8",
    env: {
      PATH: [shimDir, realDir, "/usr/bin", "/bin"].join(delimiter),
      AGENTPROTO_COMMAND_GUARD_HOME: home,
      AGENTPROTO_SESSION_ID: "sess_test",
      ...env,
    },
  })
  return { status: r.status, stderr: r.stderr, ran: existsSync(calls) }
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
  const ACTIVE = { AGENTPROTO_COMMAND_GUARD: "active" }

  it("refuses heavy commands under load, without running the real binary", () => {
    for (const args of [["install"], ["i"], ["add", "left-pad"], ["build"], ["tsc"], ["check-types"], ["gate"], ["test"], ["run", "build"], ["-r", "test"]]) {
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
      ["-F", "x...", "build"],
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

  it("marks the real binary's env as admitted", () => {
    run("pnpm", ["lint"], { ...ACTIVE, ...CALM })
    expect(readFileSync(join(root, "calls.log"), "utf8")).toContain("admitted=1")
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

describe("injection coverage", () => {
  const SRC = join(__dirname, "..")
  it.each([
    "session-spawn.ts",
    "session-restart-core.ts",
    "supervisor.ts",
    "inbound-watcher.ts",
    "sessions-registry-agent-host.ts",
    "index.ts",
  ])("%s hands the adapter env through withCommandGuardEnv", file => {
    const src = readFileSync(join(SRC, file), "utf8")
    expect(src).toContain('from "./command-guard-shim.js"')
    expect(src).toMatch(/env: (await )?withCommandGuardEnv\(|return withCommandGuardEnv\(/)
  })
})
