/**
 * Unit tests for the node-pty spawn-helper self-heal + spawn-failure
 * diagnostics in ../util/pty-factory.ts.
 *
 * These exercise the pure helpers against a FIXTURE node-pty layout (a temp
 * dir with a fake `spawn-helper`) — no real node-pty, no real PTY spawn — so
 * they're deterministic and independent of how the running install's own
 * prebuilt binary happens to be permissioned.
 *
 * Root note: `chmod` under uid 0 is meaningless (root passes X_OK
 * unconditionally), so the repair/enrich cases that hinge on a NON-executable
 * file are skipped when the test runs as root (CI runners are not root).
 */

import { describe, expect, it } from "vitest"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  describeSpawnFailure,
  ensureSpawnHelperExecutable,
  loadNodePtyFactory,
  spawnHelperCandidates,
  wrapNodePtyProcess,
  type NodePtyProcess,
} from "../util/pty-factory.js"

const isRoot = typeof process.getuid === "function" && process.getuid() === 0

function withFixture(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "nodepty-fixture-"))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Write a fake spawn-helper at `abs` with the given mode. */
function writeHelper(abs: string, mode: number): void {
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, "#!/bin/sh\nexit 0\n")
  chmodSync(abs, mode)
}

const hasExecBit = (p: string): boolean => (statSync(p).mode & 0o111) !== 0

describe("spawnHelperCandidates", () => {
  it("includes the platform+arch prebuild path and the build/Release path", () => {
    const cands = spawnHelperCandidates("/pkg/node-pty")
    expect(cands).toContain(
      join("/pkg/node-pty", "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    )
    expect(cands).toContain(join("/pkg/node-pty", "build", "Release", "spawn-helper"))
  })
})

describe("ensureSpawnHelperExecutable", () => {
  it.skipIf(isRoot)("restores +x on a 0644 prebuilt spawn-helper", () => {
    withFixture(dir => {
      const helper = spawnHelperCandidates(dir)[0]!
      writeHelper(helper, 0o644)
      expect(hasExecBit(helper)).toBe(false)

      const repaired = ensureSpawnHelperExecutable(dir)

      expect(repaired).toEqual([helper])
      expect(hasExecBit(helper)).toBe(true)
    })
  })

  it("leaves an already-executable helper untouched (nothing repaired)", () => {
    withFixture(dir => {
      const helper = spawnHelperCandidates(dir)[0]!
      writeHelper(helper, 0o755)
      expect(ensureSpawnHelperExecutable(dir)).toEqual([])
      expect(hasExecBit(helper)).toBe(true)
    })
  })

  it("no-ops when no spawn-helper is present", () => {
    withFixture(dir => {
      expect(ensureSpawnHelperExecutable(dir)).toEqual([])
    })
  })

  it.skipIf(isRoot)("repairs the build/Release layout too", () => {
    withFixture(dir => {
      const helper = join(dir, "build", "Release", "spawn-helper")
      writeHelper(helper, 0o644)
      expect(ensureSpawnHelperExecutable(dir)).toEqual([helper])
      expect(hasExecBit(helper)).toBe(true)
    })
  })
})

describe("describeSpawnFailure", () => {
  it.skipIf(isRoot)("names the non-executable helper + chmod fix for a posix_spawnp failure", () => {
    withFixture(dir => {
      const helper = spawnHelperCandidates(dir)[0]!
      writeHelper(helper, 0o644)

      const msg = describeSpawnFailure(new Error("posix_spawnp failed."), {
        command: "/bin/cat",
        cwd: "/work",
        nodePtyDir: dir,
      })

      expect(msg).toContain("/bin/cat")
      expect(msg).toContain("cwd /work")
      expect(msg).toContain("posix_spawnp failed.")
      expect(msg).toContain(helper)
      expect(msg).toContain("chmod +x")
    })
  })

  it("attaches command + cwd but no helper hint for an unrelated error", () => {
    withFixture(dir => {
      // An executable helper present — so even a posix_spawn error adds no hint.
      writeHelper(spawnHelperCandidates(dir)[0]!, 0o755)
      const msg = describeSpawnFailure(new Error("ENOENT: no such file"), {
        command: "/nope/bin",
        cwd: "/work",
        nodePtyDir: dir,
      })
      expect(msg).toContain("/nope/bin")
      expect(msg).toContain("ENOENT")
      expect(msg).not.toContain("chmod +x")
    })
  })

  it("adds no helper hint once the helper has been repaired (self-heal composes)", () => {
    withFixture(dir => {
      const helper = spawnHelperCandidates(dir)[0]!
      writeHelper(helper, isRoot ? 0o755 : 0o644)
      ensureSpawnHelperExecutable(dir) // now executable
      const msg = describeSpawnFailure(new Error("posix_spawnp failed."), {
        command: "/bin/cat",
        nodePtyDir: dir,
      })
      expect(msg).not.toContain("chmod +x")
    })
  })

  it("names the expected paths when the spawn-helper is missing", () => {
    withFixture(dir => {
      const msg = describeSpawnFailure(new Error("posix_spawnp failed."), {
        command: "/bin/cat",
        nodePtyDir: dir,
      })
      expect(msg).toContain("spawn-helper is missing")
      for (const helper of spawnHelperCandidates(dir)) expect(msg).toContain(helper)
    })
  })

  it("degrades gracefully when node-pty dir is unknown", () => {
    const msg = describeSpawnFailure(new Error("posix_spawnp failed."), {
      command: "/bin/cat",
      nodePtyDir: null,
    })
    expect(msg).toContain("/bin/cat")
    expect(msg).toContain("posix_spawnp failed.")
    expect(msg).not.toContain("chmod +x")
  })
})

type ExitEvent = { exitCode: number; signal?: number }

function fakeNodePty(opts: { rejectSignals?: boolean; failKill?: Error } = {}) {
  const killCalls: Array<string | undefined> = []
  const exitHandlers: Array<(evt: ExitEvent) => void> = []
  let failKill = opts.failKill
  const pty: NodePtyProcess = {
    pid: 4242,
    write() {},
    resize() {},
    kill(signal?: string) {
      killCalls.push(signal)
      if (opts.rejectSignals && signal) throw new Error("Signals not supported on windows.")
      if (failKill) {
        const err = failKill
        failKill = undefined
        throw err
      }
    },
    onData() {},
    onExit(handler) {
      exitHandlers.push(handler)
    },
  }
  return {
    pty,
    killCalls,
    emitExit(evt: ExitEvent = { exitCode: 0, signal: 0 }) {
      for (const handler of [...exitHandlers]) handler(evt)
    },
  }
}

describe("wrapNodePtyProcess", () => {
  it("on Windows, stops without a signal so node-pty closes the ConPTY", () => {
    const fake = fakeNodePty({ rejectSignals: true })
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: () => {} })

    expect(() => proc.kill("SIGTERM")).not.toThrow()
    expect(fake.killCalls).toEqual([undefined])
  })

  it("on Windows, releases the console when the process exits normally", () => {
    const fake = fakeNodePty({ rejectSignals: true })
    const logs: string[] = []
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: m => logs.push(m) })
    const exits: ExitEvent[] = []
    proc.onExit(evt => exits.push(evt))

    fake.emitExit({ exitCode: 0, signal: 0 })

    expect(fake.killCalls).toEqual([undefined])
    expect(exits).toEqual([{ exitCode: 0, signal: 0 }])
    expect(logs).toEqual([])
  })

  it("on Windows, a double stop calls the native kill only once", () => {
    const fake = fakeNodePty()
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: () => {} })

    proc.kill("SIGTERM")
    proc.kill("SIGKILL")
    proc.kill()
    fake.emitExit()

    expect(fake.killCalls).toEqual([undefined])
  })

  it("on Windows, stopping after a normal exit is a no-op", () => {
    const fake = fakeNodePty()
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: () => {} })

    fake.emitExit()
    proc.kill("SIGTERM")
    proc.kill()

    expect(fake.killCalls).toEqual([undefined])
  })

  it("on Windows, reports an exit-time stop failure instead of swallowing it", () => {
    const fake = fakeNodePty({ failKill: new Error("ConPTY close failed") })
    const logs: string[] = []
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: m => logs.push(m) })
    const exits: ExitEvent[] = []
    proc.onExit(evt => exits.push(evt))

    fake.emitExit()

    expect(fake.killCalls).toEqual([undefined])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("ConPTY close failed")
    expect(exits).toHaveLength(1)
  })

  it("propagates an explicit stop failure", () => {
    const fake = fakeNodePty({ failKill: new Error("kill failed") })
    const proc = wrapNodePtyProcess(fake.pty, { platform: "win32", log: () => {} })

    expect(() => proc.kill()).toThrow("kill failed")
  })

  it("keeps Linux and macOS signal forwarding and exit behavior unchanged", () => {
    for (const platform of ["linux", "darwin"] as const) {
      const fake = fakeNodePty()
      const logs: string[] = []
      const proc = wrapNodePtyProcess(fake.pty, { platform, log: m => logs.push(m) })
      const exits: ExitEvent[] = []
      proc.onExit(evt => exits.push(evt))

      proc.kill("SIGTERM")
      proc.kill("SIGKILL")
      fake.emitExit({ exitCode: 0, signal: 0 })

      expect(fake.killCalls).toEqual(["SIGTERM", "SIGKILL"])
      expect(exits).toEqual([{ exitCode: 0, signal: 0 }])
      expect(logs).toEqual([])
    }
  })
})

describe("loadNodePtyFactory", () => {
  it.each([
    ["ERR_DLOPEN_FAILED", "incompatible architecture", "broken"],
    ["ERR_MODULE_NOT_FOUND", "Cannot find package 'node-pty' imported from /cli.js", "not_installed"],
    ["MODULE_NOT_FOUND", "Cannot find module '../build/Release/pty.node'", "broken"],
  ])("logs and classifies %s: %s", async (code, message, state) => {
    const logs: string[] = []
    const result = await loadNodePtyFactory(log => logs.push(log), async () => {
      throw Object.assign(new Error(message), { code })
    })
    expect(result).toEqual({ state, error: message })
    expect(logs.join("\n")).toContain(message)
  })

  it("reports a module without a callable spawn export as broken", async () => {
    const result = await loadNodePtyFactory(() => {}, async () => ({}))
    expect(result).toEqual({ state: "broken", error: "node-pty does not export a callable spawn function" })
  })
})
