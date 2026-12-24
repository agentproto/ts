/**
 * `agentproto daemon` lifecycle hardening: the crash-only KeepAlive in the
 * generated plist, plus the idempotent `start` (kickstart, no -k) vs the
 * force-cycle `restart` (kickstart -k). `runStart`/`runRestart` take an
 * injectable launchctl runner so we assert the exact argv without spawning a
 * real `launchctl`; `renderPlist` is pure so we assert its output directly.
 *
 * Every `runStart`/`runRestart` call below passes an explicit `noSyncPath`
 * stub for the 4th (PATH self-heal) argument. The real default
 * (`selfHealDaemonPath`) reads/writes the ACTUAL
 * `~/Library/LaunchAgents/sh.agentproto.plist` on whatever machine runs this
 * suite — on a dev box that has ever run `agentproto daemon install`, that
 * file exists for real, so leaving it unstubbed would let a test run rewrite
 * a real launchd job definition. Never rely on the default here.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import {
  renderPlist,
  runStart,
  runRestart,
  runStop,
  type DaemonHealthInfo,
  type DaemonStopStats,
  type PathSyncFn,
} from "../commands/daemon.js"

const HEALTH: DaemonHealthInfo = {
  url: "http://127.0.0.1:18790",
  version: "0.31.0",
  pid: 12345,
  node: "/usr/local/bin/node",
  entry: "/opt/agentproto/cli.mjs",
  workspace: "/work/space",
  uptimeMs: 2_000,
}

const fakeHealth = async (): Promise<DaemonHealthInfo | null> => HEALTH
const noHealth = async (): Promise<DaemonHealthInfo | null> => null

/** Successive /health answers (the last one repeats). `start` probes once
 *  BEFORE the kickstart to learn the outgoing pid, so a start test that
 *  expects a boot begins with `null`. */
function healthSequence(
  ...items: Array<DaemonHealthInfo | null>
): () => Promise<DaemonHealthInfo | null> {
  let i = 0
  return async () => items[Math.min(i++, items.length - 1)] ?? null
}
/** A fresh sequence per test: the closure's cursor must not leak. */
const freshHealth = () => healthSequence(null, HEALTH)

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    })
  return { chunks, restore: () => spy.mockRestore() }
}

/** Never touches real files/launchctl — see the file-level note above. */
const noSyncPath: PathSyncFn = async () => false

function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    })
  return { chunks, restore: () => spy.mockRestore() }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("renderPlist KeepAlive", () => {
  const plist = renderPlist({
    label: "sh.agentproto",
    fullArgv: ["/usr/bin/node", "/path/cli.mjs", "serve"],
    logPath: "/home/u/.agentproto/daemon.log",
    path: "/usr/local/bin:/usr/bin:/bin",
    workingDirectory: "/Users/u",
  })

  it("emits a crash-only KeepAlive dict (SuccessfulExit false)", () => {
    expect(plist).toContain("<key>KeepAlive</key>")
    expect(plist).toMatch(
      /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>\s*<\/dict>/,
    )
  })

  it("no longer emits the always-restart `KeepAlive: true` form", () => {
    expect(plist).not.toMatch(/<key>KeepAlive<\/key>\s*<true\/>/)
  })
})

describe("agentproto daemon start (idempotent) vs restart (force-cycle)", () => {
  it("start uses `kickstart` WITHOUT -k and reports started", async () => {
    const calls: string[][] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    })
    const out = captureStdout()
    const code = await runStart(fakeLaunchctl, freshHealth(), 20, noSyncPath)
    out.restore()

    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(["kickstart", expect.stringContaining("sh.agentproto")])
    expect(calls[0]).not.toContain("-k")
    expect(out.chunks.join("")).toContain("started")
  })

  it("restart uses `kickstart -k` and reports restarted", async () => {
    const calls: string[][] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    })
    const out = captureStdout()
    const code = await runRestart(
      fakeLaunchctl,
      healthSequence(HEALTH, { ...HEALTH, pid: 42424 }),
      20,
      noSyncPath,
    )
    out.restore()

    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    const args = calls[0] ?? []
    expect(args[0]).toBe("kickstart")
    expect(args[1]).toBe("-k")
    expect(args[2]).toContain("sh.agentproto")
    expect(out.chunks.join("")).toContain("restarted")
  })

  it("restart reads the old pid before the plist reload and skips kickstart when reloaded", async () => {
    const calls: string[][] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      calls.push(args)
      return { code: 1, stdout: "", stderr: `unexpected launchctl call: ${args.join(" ")}` }
    })
    const OLD: DaemonHealthInfo = { ...HEALTH, pid: 32273 }
    const NEW: DaemonHealthInfo = { ...HEALTH, pid: 42424 }
    const seenBeforePid: Array<number | null | undefined> = []
    const syncPath = vi.fn(async (_run: unknown, opts?: { beforePid?: number | null }) => {
      seenBeforePid.push(opts?.beforePid)
      return true
    })
    const out = captureStdout()
    try {
      const code = await runRestart(
        fakeLaunchctl,
        healthSequence(OLD, NEW),
        5,
        syncPath as PathSyncFn,
        1,
        1,
        undefined,
        async () => {},
      )
      expect(code).toBe(0)
      const text = out.chunks.join("")
      expect(text).toContain("restarted")
      expect(text).toContain("pid 42424")
      expect(text).not.toContain("pid 32273")
    } finally {
      out.restore()
    }
    // The reload (bootout -> bootstrap) already started the replacement; a
    // kickstart -k afterwards would kill it again.
    expect(calls).toHaveLength(0)
    expect(seenBeforePid).toEqual([32273])
  })

  it("restart waits for the reload/bootstrap to finish before reporting", async () => {
    let finishBootstrap!: () => void
    const bootstrapGate = new Promise<void>((resolve) => {
      finishBootstrap = resolve
    })
    const events: string[] = []
    let bootedOut!: () => void
    const bootoutSeen = new Promise<void>((resolve) => {
      bootedOut = resolve
    })
    const syncPath: PathSyncFn = async () => {
      events.push("bootout")
      bootedOut()
      await bootstrapGate
      events.push("bootstrap")
      return true
    }
    const OLD: DaemonHealthInfo = { ...HEALTH, pid: 32273 }
    const NEW: DaemonHealthInfo = { ...HEALTH, pid: 42424 }
    const out = captureStdout()
    let resolved = false
    try {
      const run = runRestart(
        async () => ({ code: 0, stdout: "", stderr: "" }),
        healthSequence(OLD, NEW),
        5,
        syncPath,
        1,
        1,
        undefined,
        async () => {},
      ).then((code) => {
        resolved = true
        events.push("resolved")
        return code
      })
      // Wait for the event itself (the bootout), then give the restart a few turns of the loop to resolve too early, which it must not.
      await bootoutSeen
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
      expect(events).toEqual(["bootout"])
      expect(resolved).toBe(false)
      finishBootstrap()
      expect(await run).toBe(0)
      expect(events).toEqual(["bootout", "bootstrap", "resolved"])
    } finally {
      out.restore()
    }
  })

  it("start surfaces a non-zero launchctl exit with an install hint", async () => {
    const fakeLaunchctl = vi.fn(async () => ({
      code: 5,
      stdout: "",
      stderr: "No such service",
    }))
    const errSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true)
    const code = await runStart(fakeLaunchctl, noHealth, 1, noSyncPath, undefined, async () => {})
    errSpy.mockRestore()
    expect(code).toBe(5)
  })

  it("start recovers a missing launchd job (113) by bootstrapping then retrying kickstart", async () => {
    const calls: string[][] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      calls.push(args)
      if (args[0] === "kickstart") {
        const kickstartCalls = calls.filter((c) => c[0] === "kickstart").length
        if (kickstartCalls === 1) return { code: 113, stdout: "", stderr: "Could not find service" }
        return { code: 0, stdout: "", stderr: "" }
      }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" }
      return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
    })
    const out = captureStdout()
    const code = await runStart(fakeLaunchctl, freshHealth(), 20, noSyncPath, undefined, async () => {})
    out.restore()

    expect(code).toBe(0)
    expect(calls.map((c) => c[0])).toEqual(["kickstart", "bootstrap", "kickstart"])
    expect(out.chunks.join("")).toContain("started")
  })

  it("restart retries a transient kickstart busy state (37 then 0)", async () => {
    const calls: string[][] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      calls.push(args)
      if (args[0] === "kickstart") {
        const kickstartCalls = calls.filter((c) => c[0] === "kickstart").length
        if (kickstartCalls === 1) return { code: 37, stdout: "", stderr: "Operation already in progress" }
        return { code: 0, stdout: "", stderr: "" }
      }
      return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
    })
    const out = captureStdout()
    const code = await runRestart(
      fakeLaunchctl,
      fakeHealth,
      20,
      noSyncPath,
      500,
      5000,
      undefined,
      async () => {},
    )
    out.restore()

    expect(code).toBe(0)
    expect(calls.map((c) => c[0])).toEqual(["kickstart", "kickstart"])
    expect(out.chunks.join("")).toContain("restarted")
  })
})

describe("agentproto daemon start/restart — lifecycle info block", () => {
  const okLaunchctl = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }))

  it("prints version, pid, bin, url, workspace and log path from /health", async () => {
    const out = captureStdout()
    await runStart(okLaunchctl, freshHealth(), 20, noSyncPath)
    out.restore()
    const text = out.chunks.join("")
    expect(text).toContain("version:   0.31.0 · pid 12345 · up 2s")
    expect(text).toContain("bin:       /usr/local/bin/node /opt/agentproto/cli.mjs")
    expect(text).toContain("url:       http://127.0.0.1:18790")
    expect(text).toContain("workspace: /work/space")
    expect(text).toContain("logs:")
  })

  it("degrades to a hint when the daemon never answers /health", async () => {
    const out = captureStdout()
    await runRestart(okLaunchctl, noHealth, 1, noSyncPath)
    out.restore()
    expect(out.chunks.join("")).toContain("not answering /health yet")
  })
})

describe("agentproto daemon start — fresh pid validation", () => {
  const OLD: DaemonHealthInfo = { ...HEALTH, pid: 32273, uptimeMs: 23_220_000 }
  const NEW: DaemonHealthInfo = { ...HEALTH, pid: 42424, uptimeMs: 900 }

  it("does not accept the outgoing daemon's pid as a successful start", async () => {
    const calls: string[][] = []
    const run = vi.fn(async (args: string[]) => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    })
    const out = captureStdout()
    const err = captureStderr()
    try {
      const code = await runStart(run, async () => OLD, 3, noSyncPath, undefined, async () => {})
      expect(code).toBe(1)
      // The stale daemon is never printed as "started".
      expect(out.chunks.join("")).not.toContain("pid 32273")
      expect(err.chunks.join("")).toContain("previous pid 32273")
      expect(err.chunks.join("")).toContain("still answering")
    } finally {
      out.restore()
      err.restore()
    }
    expect(calls.filter((c) => c[0] === "kickstart")).toHaveLength(1)
  })

  it("says the previous daemon is gone when it exited without a replacement", async () => {
    const out = captureStdout()
    const err = captureStderr()
    try {
      const code = await runStart(
        vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
        healthSequence(OLD, OLD, OLD, OLD, null),
        3,
        noSyncPath,
        undefined,
        async () => {},
      )
      expect(code).toBe(1)
      expect(out.chunks.join("")).not.toContain("pid 32273")
      expect(err.chunks.join("")).toContain("previous pid 32273")
      expect(err.chunks.join("")).toContain("is gone")
      expect(err.chunks.join("")).not.toContain("still answering")
    } finally {
      out.restore()
      err.restore()
    }
  })

  it("restart does not print the outgoing daemon's pid as the restarted daemon", async () => {
    const out = captureStdout()
    try {
      const code = await runRestart(
        vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
        async () => OLD,
        2,
        noSyncPath,
        1,
        1,
        undefined,
        async () => {},
      )
      expect(code).toBe(0)
      expect(out.chunks.join("")).not.toContain("pid 32273")
    } finally {
      out.restore()
    }
  })

  it("accepts a new pid once the old daemon is gone", async () => {
    const out = captureStdout()
    try {
      const code = await runStart(
        vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
        healthSequence(OLD, OLD, NEW),
        3,
        noSyncPath,
        undefined,
        async () => {},
      )
      expect(code).toBe(0)
      const text = out.chunks.join("")
      expect(text).toContain("started")
      expect(text).toContain("pid 42424")
      expect(text).not.toContain("pid 32273")
    } finally {
      out.restore()
    }
  })

  it("accepts the pid booted by a plist reload (syncPath true)", async () => {
    // A reload can boot the new daemon before we look: its pid is NOT stale.
    const syncPath = vi.fn(async () => true)
    const out = captureStdout()
    try {
      const code = await runStart(
        vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
        healthSequence(OLD, NEW),
        3,
        syncPath,
        undefined,
        async () => {},
      )
      expect(code).toBe(0)
      expect(syncPath).toHaveBeenCalled()
      const text = out.chunks.join("")
      expect(text).toContain("started")
      expect(text).toContain("pid 42424")
    } finally {
      out.restore()
    }
  })

  it("leaves an already-healthy daemon alone (idempotent, never kicks it)", async () => {
    const calls: string[][] = []
    const run = vi.fn(async (args: string[]) => {
      calls.push(args)
      return {
        code: 0,
        stdout: args[0] === "print" ? "    pid = 12345\n" : "",
        stderr: "",
      }
    })
    const out = captureStdout()
    try {
      const code = await runStart(run, fakeHealth, 3, noSyncPath, undefined, async () => {})
      expect(code).toBe(0)
      const text = out.chunks.join("")
      expect(text).toContain("already running")
      expect(text).toContain("pid 12345")
    } finally {
      out.restore()
    }
    expect(calls.map((c) => c[0])).toEqual(["print"])
  })
})

describe("agentproto daemon stop — lifetime summary", () => {
  it("gathers stats BEFORE the SIGTERM and prints uptime, sessions and tokens", async () => {
    const order: string[] = []
    const fakeLaunchctl = vi.fn(async (args: string[]) => {
      order.push("kill")
      expect(args).toEqual(["kill", "SIGTERM", expect.stringContaining("sh.agentproto")])
      return { code: 0, stdout: "", stderr: "" }
    })
    const gather = vi.fn(async (): Promise<DaemonStopStats> => {
      order.push("gather")
      return {
        uptimeMs: 11_520_000,
        version: "0.31.0",
        sessions: 17,
        tokensIn: 1_234_567,
        tokensOut: 340_000,
        unpricedTokens: 12_000,
        spentUsd: 4.31,
      }
    })
    const out = captureStdout()
    const code = await runStop(fakeLaunchctl, gather)
    out.restore()

    expect(code).toBe(0)
    expect(order).toEqual(["gather", "kill"])
    const text = out.chunks.join("")
    expect(text).toContain("SIGTERM sent")
    expect(text).toContain("ran:       3h12m · v0.31.0")
    expect(text).toContain("activity:  17 sessions · 1.2M in / 340k out tok · ~$4.31 est · 12k unpriced")
  })

  it("keeps the plain SIGTERM line when the daemon was already unreachable", async () => {
    const fakeLaunchctl = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }))
    const out = captureStdout()
    const code = await runStop(fakeLaunchctl, async () => null)
    out.restore()
    expect(code).toBe(0)
    const text = out.chunks.join("")
    expect(text).toContain("SIGTERM sent")
    expect(text).not.toContain("ran:")
  })
})
