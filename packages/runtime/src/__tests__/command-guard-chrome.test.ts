/**
 * Chrome refusal in the command guard shims (command-guard-shim.ts).
 *
 * A session whose sandbox cannot start Chrome aborts at launch, and macOS shows
 * the operator a crash dialog for it. The shim refuses the launch instead, with
 * one line naming the tool to call. The shim is rendered into a temp dir and
 * driven against FAKE stand-ins (a `/bin/sh` script that records its argv): no
 * Chrome is installed, launched or needed here.
 *
 * The contract values below (the shim names, the marker variable and its two
 * levels) are written as literals on purpose: they are what the harness and the
 * PATH see, so the test pins them rather than the identifiers behind them.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

import { ensureCommandGuardShims } from "../command-guard-shim.js"

/** Chrome names the shim refuses; each one, launched by name, is the crash. */
const CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chrome", "chromium", "chromium-browser"]
/** Set by the harness on a spawn whose own sandbox cannot start Chrome. */
const BLOCKED_ENV = "AGENTPROTO_CHROME_BLOCKED"
/** A fake binary every passthrough case can be handed to. */
const FAKE_BINARIES = [...CHROME_NAMES, "chrome-headless-shell", "open"]

let root: string
let home: string
let realDir: string
let shimDir: string
let calls: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "cg-chrome-"))
  home = join(root, "home")
  realDir = join(root, "real")
  calls = join(root, "calls.log")
  mkdirSync(home, { recursive: true })
  mkdirSync(realDir, { recursive: true })
  for (const name of FAKE_BINARIES) {
    const p = join(realDir, name)
    writeFileSync(p, `#!/bin/sh\necho "${name} $@" >> "${calls}"\nexit 0\n`)
    chmodSync(p, 0o755)
  }
  // Rendered for macOS: the Chrome and `open` shims only exist on that host, and
  // the machine running this file may be either.
  shimDir = await ensureCommandGuardShims({
    baseDir: join(root, "shims"),
    nodePath: process.execPath,
    home,
    platform: "darwin",
  })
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
    // Deterministic health: the refusal must not depend on the load anyway.
    AGENTPROTO_COMMAND_GUARD_MEMORY: "10,60",
    AGENTPROTO_COMMAND_GUARD_POLL_MS: "50",
    ...env,
  }
}

/** Run one shim by name; `ran` tells whether a real binary was handed over. */
function run(
  name: string,
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stderr: string; ran: boolean } {
  if (existsSync(calls)) rmSync(calls)
  const r = spawnSync(join(shimDir, name), args, { encoding: "utf8", env: baseEnv(env) })
  return { status: r.status, stderr: String(r.stderr ?? ""), ran: existsSync(calls) }
}

/** Every journal line the shims appended. */
function journal(): Array<Record<string, unknown>> {
  const file = join(home, "command-guard", "journal.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
}

describe("a session whose own sandbox cannot start Chrome", () => {
  it("refuses every Chrome name with one line naming the tool to call", () => {
    for (const name of CHROME_NAMES) {
      const r = run(name, [], { [BLOCKED_ENV]: "all" })
      expect(r.status, name).toBe(75)
      expect(r.stderr, name).toContain("page_render")
      expect(r.stderr, name).toContain("render:unavailable")
      // What it must not do: hand out a binary, a path or flags to try instead.
      expect(r.stderr, name).not.toContain("--headless")
      expect(r.stderr, name).not.toContain(".app")
      expect(r.ran, name).toBe(false)
    }
  })

  it("refuses the headless shell too only when the session cannot run it either", () => {
    const all = run("chrome-headless-shell", ["--version"], { [BLOCKED_ENV]: "all" })
    expect(all.status).toBe(75)
    expect(all.stderr).toContain("page_render")
    expect(all.ran).toBe(false)

    // Confined by the daemon, the shell runs: only the app bundles are refused.
    const app = run("chrome-headless-shell", ["--version"], { [BLOCKED_ENV]: "app" })
    expect(app.status).toBe(0)
    expect(app.ran).toBe(true)
  })

  it("refuses open on a Chrome app bundle, in each of its five channels", () => {
    const chromeOpenings = [
      ["-a", "Google Chrome"],
      ["-a", "Google Chrome Beta"],
      ["-a", "Google Chrome Dev"],
      ["-a", "Google Chrome Canary"],
      ["-a", "Chromium"],
      ["-b", "com.google.Chrome"],
      ["-b", "org.chromium.Chromium"],
      ["-n", "-a", "Google Chrome"],
      ["/Applications/Google Chrome.app"],
      ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--headless"],
    ]
    for (const args of chromeOpenings) {
      const r = run("open", args, { [BLOCKED_ENV]: "app" })
      expect(r.status, args.join(" ")).toBe(75)
      expect(r.stderr, args.join(" ")).toContain("page_render")
      expect(r.ran, args.join(" ")).toBe(false)
    }
  })

  it("passes an open that has nothing to do with Chrome", () => {
    for (const args of [
      ["https://example.com/report.html"],
      ["."],
      ["-a", "TextEdit"],
      ["-t", "notes.txt"],
      ["-R", "shot.png"],
      // Everything after --args is the launched app's own command line.
      ["--args", "-a", "Google Chrome"],
    ]) {
      const r = run("open", args, { [BLOCKED_ENV]: "app" })
      expect(r.status, args.join(" ")).toBe(0)
      expect(r.ran, args.join(" ")).toBe(true)
    }
  })

  it("records the name it refused, never the arguments", () => {
    const r = run("chrome", ["--user-data-dir=/tmp/a-secret-profile", "--token=hunter2"], { [BLOCKED_ENV]: "app" })
    expect(r.status).toBe(75)
    const lines = journal()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ command: "chrome", decision: "deny", reasonCode: "chrome", session: "sess_test" })
    const raw = readFileSync(join(home, "command-guard", "journal.jsonl"), "utf8")
    expect(raw).not.toContain("a-secret-profile")
    expect(raw).not.toContain("hunter2")
  })

  it("answers at once on a saturated host, instead of queueing like a heavy command", () => {
    const r = run("chrome", [], {
      [BLOCKED_ENV]: "app",
      AGENTPROTO_COMMAND_GUARD: "active",
      AGENTPROTO_COMMAND_GUARD_LOAD: "80,8",
      AGENTPROTO_COMMAND_GUARD_HOST_WAIT: "30",
    })
    expect(r.status).toBe(75)
    expect(r.stderr).toContain("page_render")
    expect(r.stderr).not.toContain("attente")
    // No waiting line either: the refusal is not a queue.
    expect(journal().map(line => line.phase)).not.toContain("waiting")
  })

  it("refuses in observe mode too: it is a refusal, not a load decision", () => {
    const r = run("chrome", [], { [BLOCKED_ENV]: "app", AGENTPROTO_COMMAND_GUARD: "observe" })
    expect(r.status).toBe(75)
    expect(r.ran).toBe(false)
  })
})

describe("a session whose sandbox can start Chrome", () => {
  it("hands every Chrome name over to the real binary and journals nothing", () => {
    for (const name of [...CHROME_NAMES, "chrome-headless-shell"]) {
      const r = run(name, ["--version"])
      expect(r.status, name).toBe(0)
      expect(r.ran, name).toBe(true)
    }
    expect(journal()).toEqual([])
  })

  it("passes open -a Chrome through, so the operator's own browser still opens", () => {
    const r = run("open", ["-a", "Google Chrome"])
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })

  it("ignores a marker it does not know", () => {
    const r = run("chrome", [], { [BLOCKED_ENV]: "sometimes" })
    expect(r.status).toBe(0)
    expect(r.ran).toBe(true)
  })
})

describe("shim install", () => {
  it("adds the Chrome and open shims on macOS only", async () => {
    for (const name of [...CHROME_NAMES, "chrome-headless-shell", "open"]) {
      expect(existsSync(join(shimDir, name)), name).toBe(true)
    }
    const linux = await ensureCommandGuardShims({
      baseDir: join(root, "linux-shims"),
      nodePath: process.execPath,
      home,
      platform: "linux",
    })
    expect(existsSync(join(linux, "pnpm"))).toBe(true)
    for (const name of [...CHROME_NAMES, "chrome-headless-shell", "open"]) {
      expect(existsSync(join(linux, name)), name).toBe(false)
    }
  })
})
