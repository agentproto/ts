/**
 * `agentproto daemon start|restart` PATH self-heal: `install` bakes the
 * plist's `EnvironmentVariables.PATH` once, from the installing invocation's
 * `process.env.PATH`. A CLI installed afterwards (e.g. `uv tool install
 * mistral-vibe`, landing in `~/.local/bin` via a line only sourced for
 * interactive shells) was invisible to the daemon forever — even across
 * `daemon restart` — because `kickstart` alone never re-renders the plist.
 *
 * These tests cover the pure/testable core of the fix:
 *   - `computeDaemonPath`  — dedup + append well-known extra bin dirs
 *   - `pathNeedsRefresh`   — the "only rewrite if changed" gate
 *   - `refreshPlistPathIfNeeded` — gating + rewrite + re-bootstrap, with
 *     the plist XML, freshly-computed PATH, `writeFile`, and `launchctl`
 *     runner all passed in explicitly, so nothing here ever touches a real
 *     file or spawns a real process.
 *
 * `probeLoginShellPath`/`selfHealDaemonPath` (the real IO wiring) are
 * exercised only implicitly, through `runStart`/`runRestart`'s injectable
 * `syncPath` parameter in daemon-lifecycle.test.ts — never with their
 * defaults, since a dev box that ever ran `agentproto daemon install` has a
 * REAL `~/Library/LaunchAgents/sh.agentproto.plist` this suite must not
 * touch.
 */

import { describe, it, expect } from "vitest"
import { homedir } from "node:os"
import {
  computeDaemonPath,
  computeFreshDaemonPath,
  pathNeedsRefresh,
  refreshPlistPathIfNeeded,
  renderPlist,
  EXTRA_PATH_DIRS,
} from "../commands/daemon.js"

describe("computeDaemonPath", () => {
  it("dedups a `:`-joined PATH, preserving first-seen order", () => {
    const out = computeDaemonPath("/usr/bin:/bin:/usr/bin:/bin:/opt/x", [])
    expect(out).toBe("/usr/bin:/bin:/opt/x")
  })

  it("drops empty segments (leading/trailing/double colons)", () => {
    const out = computeDaemonPath(":/usr/bin::/bin:", [])
    expect(out).toBe("/usr/bin:/bin")
  })

  it("appends extra dirs not already present, existing entries win (no dupes)", () => {
    const out = computeDaemonPath("/usr/bin:/opt/homebrew/bin", [
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ])
    expect(out).toBe("/usr/bin:/opt/homebrew/bin:/usr/local/bin")
  })

  it("expands a leading `~` in extra dirs against homedir()", () => {
    const out = computeDaemonPath("/usr/bin", ["~/.local/bin", "~/.cargo/bin"])
    expect(out).toBe(`/usr/bin:${homedir()}/.local/bin:${homedir()}/.cargo/bin`)
  })

  it("defaults to EXTRA_PATH_DIRS (~/.local/bin, /opt/homebrew/bin, /usr/local/bin, ~/.cargo/bin)", () => {
    const out = computeDaemonPath("/usr/bin")
    expect(out).toBe(
      [
        "/usr/bin",
        `${homedir()}/.local/bin`,
        "/opt/homebrew/bin",
        "/usr/local/bin",
        `${homedir()}/.cargo/bin`,
      ].join(":"),
    )
    // Sanity: the exported default list itself hasn't drifted from the doc.
    expect(EXTRA_PATH_DIRS).toEqual([
      "~/.local/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "~/.cargo/bin",
    ])
  })

  it("splits and joins on a custom separator (Windows `;`)", () => {
    const out = computeDaemonPath(
      "C:\\Windows;C:\\Users\\u\\bin;C:\\Windows",
      ["C:\\extra"],
      ";",
    )
    expect(out).toBe("C:\\Windows;C:\\Users\\u\\bin;C:\\extra")
  })

  it("is idempotent — running it twice on its own output changes nothing", () => {
    const once = computeDaemonPath("/usr/bin:/bin")
    const twice = computeDaemonPath(once)
    expect(twice).toBe(once)
  })
})

describe("computeFreshDaemonPath", () => {
  it("joins with `;` on win32 and `:` elsewhere", async () => {
    const win = await computeFreshDaemonPath(async () => "C:\\a;C:\\b", "win32")
    const posix = await computeFreshDaemonPath(async () => "/a:/b", "linux")
    expect(win.split(";").slice(0, 2)).toEqual(["C:\\a", "C:\\b"])
    expect(posix.split(":").slice(0, 2)).toEqual(["/a", "/b"])
  })

  it("falls back to process.env.PATH when the probe returns null", async () => {
    const out = await computeFreshDaemonPath(async () => null, "linux")
    expect(out).toBe(computeDaemonPath(process.env.PATH ?? "", EXTRA_PATH_DIRS, ":"))
  })

  it("on Windows keeps only the home-relative extra dirs (no POSIX absolutes)", async () => {
    const out = await computeFreshDaemonPath(async () => "C:\\Windows", "win32")
    const parts = out.split(";")
    expect(parts).not.toContain("/opt/homebrew/bin")
    expect(parts).not.toContain("/usr/local/bin")
    expect(parts.some(p => p.endsWith(".cargo\\bin") || p.endsWith("bin"))).toBe(true)
  })
})

describe("pathNeedsRefresh", () => {
  it("is false when there's no current plist PATH to refresh (nothing installed)", () => {
    expect(pathNeedsRefresh(null, "/usr/bin:/bin")).toBe(false)
  })

  it("is false when current already equals fresh", () => {
    expect(pathNeedsRefresh("/usr/bin:/bin", "/usr/bin:/bin")).toBe(false)
  })

  it("is true when current differs from fresh", () => {
    expect(pathNeedsRefresh("/usr/bin", "/usr/bin:/Users/u/.local/bin")).toBe(true)
  })
})

describe("refreshPlistPathIfNeeded — reload when rendered plist differs", () => {
  const fullArgv = ["/usr/bin/node", "/path/cli.mjs", "serve"]
  const logPath = "/home/u/.agentproto/daemon.log"
  const workingDirectory = "/home/u"

  function xmlWithPath(path: string): string {
    return renderPlist({ label: "sh.agentproto", fullArgv, logPath, path, workingDirectory })
  }

  it("no-ops when there's no currently-installed plist (currentXml null)", async () => {
    const run = async () => ({ code: 0, stdout: "", stderr: "" })
    let writeCalls = 0
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: null,
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/bin",
      workingDirectory,
      run,
      writeFile: async () => {
        writeCalls++
      },
    })
    expect(changed).toBe(false)
    expect(writeCalls).toBe(0)
  })

  it("no-ops (no write, no bootout/bootstrap) when the rendered plist is unchanged", async () => {
    const runCalls: string[][] = []
    const run = async (args: string[]) => {
      runCalls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    let writeCalls = 0
    const freshPath = "/usr/bin:/bin"
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath(freshPath),
      fullArgv,
      logPath,
      freshPath,
      workingDirectory,
      run,
      writeFile: async () => {
        writeCalls++
      },
    })
    expect(changed).toBe(false)
    expect(writeCalls).toBe(0)
    expect(runCalls).toHaveLength(0)
  })

  it("rewrites the plist and bootout-then-bootstraps when the PATH changed", async () => {
    const runCalls: string[][] = []
    const run = async (args: string[]) => {
      runCalls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    const writes: Array<{ path: string; data: string }> = []
    const freshPath = "/usr/bin:/bin:/Users/u/.local/bin"
    const plistPath = "/home/u/Library/LaunchAgents/sh.agentproto.plist"
    const changed = await refreshPlistPathIfNeeded({
      plistPath,
      currentXml: xmlWithPath("/usr/bin:/bin"),
      fullArgv,
      logPath,
      freshPath,
      workingDirectory,
      run,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })

    expect(changed).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.path).toBe(plistPath)
    expect(writes[0]?.data).toContain(
      "<key>PATH</key><string>/usr/bin:/bin:/Users/u/.local/bin</string>",
    )
    // bootout BEFORE bootstrap, in that order — matches runInstall's sequence.
    expect(runCalls).toHaveLength(2)
    expect(runCalls[0]?.[0]).toBe("bootout")
    expect(runCalls[0]?.[1]).toContain("sh.agentproto")
    expect(runCalls[1]?.[0]).toBe("bootstrap")
    expect(runCalls[1]?.[2]).toBe(plistPath)
  })

  it("reloads when workspace/env changed even if PATH is unchanged", async () => {
    const runCalls: string[][] = []
    const run = async (args: string[]) => {
      runCalls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    const writes: Array<{ path: string; data: string }> = []
    const freshPath = "/usr/bin:/bin"
    const plistPath = "/home/u/Library/LaunchAgents/sh.agentproto.plist"
    const changed = await refreshPlistPathIfNeeded({
      plistPath,
      currentXml: xmlWithPath(freshPath),
      fullArgv,
      logPath,
      freshPath,
      workingDirectory: "/work/ws",
      env: { FOO: "bar" },
      run,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })
    expect(changed).toBe(true)
    expect(writes[0]?.data).toContain("<key>WorkingDirectory</key><string>/work/ws</string>")
    expect(writes[0]?.data).toContain("<key>FOO</key><string>bar</string>")
    expect(runCalls.map((c) => c[0])).toEqual(["bootout", "bootstrap"])
  })

  it("preserves the rest of the plist (argv, log path, KeepAlive) across a rewrite", async () => {
    const run = async () => ({ code: 0, stdout: "", stderr: "" })
    const writes: Array<{ path: string; data: string }> = []
    await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/opt/homebrew/bin",
      workingDirectory,
      run,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })
    const rewritten = writes[0]?.data ?? ""
    expect(rewritten).toContain("<string>/usr/bin/node</string>")
    expect(rewritten).toContain("<string>/path/cli.mjs</string>")
    expect(rewritten).toContain("<string>serve</string>")
    expect(rewritten).toContain(`<string>${logPath}</string>`)
    expect(rewritten).toContain("<key>SuccessfulExit</key><false/>")
  })

  it("retries bootstrap when launchd reports a transient busy removal (37 then 0)", async () => {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") {
        const bootstrapCalls = calls.filter((c) => c[0] === "bootstrap").length
        if (bootstrapCalls === 1) {
          return { code: 37, stdout: "", stderr: "Operation already in progress" }
        }
        return { code: 0, stdout: "", stderr: "" }
      }
      if (args[0] === "print") return { code: 113, stdout: "", stderr: "Could not find service" }
      return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
    }
    const writes: Array<{ path: string; data: string }> = []
    const messages: string[] = []
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/Users/u/.local/bin",
      workingDirectory,
      run,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
      write: (text) => {
        messages.push(text)
      },
      sleep: async () => {},
    })

    expect(changed).toBe(true)
    expect(writes).toHaveLength(1)
    expect(calls.map((c) => c[0])).toEqual(["bootout", "bootstrap", "print", "bootstrap"])
    expect(messages.join("")).toContain("reloaded launchd job")
  })

  it("retries bootstrap through 5 (I/O error) then 37 (busy) before succeeding", async () => {
    const calls: string[][] = []
    let bootstrapCalls = 0
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") {
        bootstrapCalls++
        if (bootstrapCalls === 1) {
          return { code: 5, stdout: "", stderr: "Input/output error" }
        }
        if (bootstrapCalls === 2) {
          return { code: 37, stdout: "", stderr: "Operation already in progress" }
        }
        return { code: 0, stdout: "", stderr: "" }
      }
      if (args[0] === "print") return { code: 113, stdout: "", stderr: "Could not find service" }
      return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
    }
    const delays: number[] = []
    const messages: string[] = []
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/Users/u/.local/bin",
      workingDirectory,
      run,
      writeFile: async () => {},
      write: (text) => {
        messages.push(text)
      },
      // No real waiting; the recorded delays show the back-off grows.
      sleep: async (ms) => {
        delays.push(ms)
      },
      retryBackoff: 2,
    })

    expect(changed).toBe(true)
    expect(bootstrapCalls).toBe(3)
    expect(calls.map((c) => c[0])).toEqual([
      "bootout",
      "bootstrap",
      "bootstrap",
      "print",
      "bootstrap",
    ])
    expect(delays).toEqual([250, 500])
    expect(messages.join("")).toContain("reloaded launchd job")
  })

  it("waits for the outgoing daemon pid to exit before bootstrapping a slow shutdown", async () => {
    const timeline: string[] = []
    const delays: number[] = []
    let aliveChecks = 0
    const run = async (args: string[]) => {
      timeline.push(`launchctl:${args[0]}`)
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" }
      return { code: 113, stdout: "", stderr: "Could not find service" }
    }
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/Users/u/.local/bin",
      workingDirectory,
      run,
      writeFile: async () => {},
      write: () => {},
      oldPid: 4321,
      isPidAlive: (pid) => {
        expect(pid).toBe(4321)
        const alive = aliveChecks++ < 2
        timeline.push(`alive:${alive}`)
        return alive
      },
      sleep: async (ms) => {
        delays.push(ms)
        timeline.push(`sleep:${ms}`)
      },
    })

    expect(changed).toBe(true)
    expect(timeline).toEqual([
      "launchctl:bootout",
      "alive:true",
      "sleep:250",
      "alive:true",
      "sleep:250",
      "alive:false",
      "launchctl:bootstrap",
    ])
    expect(delays).toEqual([250, 250])
  })

  it("still bootstraps after the outgoing-pid wait expires", async () => {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" }
      return { code: 1, stdout: "", stderr: "unexpected" }
    }
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/Users/u/.local/bin",
      workingDirectory,
      run,
      writeFile: async () => {},
      write: () => {},
      oldPid: 4321,
      isPidAlive: () => true,
      oldPidWaitTimeoutMs: 0,
      sleep: async () => {},
    })
    expect(changed).toBe(true)
    expect(calls.map((c) => c[0])).toEqual(["bootout", "bootstrap"])
  })

  it("gives up after a bounded number of transient bootstrap attempts", async () => {
    let bootstrapCalls = 0
    const run = async (args: string[]) => {
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") {
        bootstrapCalls++
        return { code: 5, stdout: "", stderr: "Input/output error" }
      }
      return { code: 1, stdout: "", stderr: "unexpected" }
    }
    const err = { text: "" }
    const origErr = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown) => {
      err.text += String(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      const changed = await refreshPlistPathIfNeeded({
        plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
        currentXml: xmlWithPath("/usr/bin"),
        fullArgv,
        logPath,
        freshPath: "/usr/bin:/Users/u/.local/bin",
        workingDirectory,
        run,
        writeFile: async () => {},
        sleep: async () => {},
        retryAttempts: 3,
      })
      expect(changed).toBe(false)
    } finally {
      process.stderr.write = origErr
    }
    expect(bootstrapCalls).toBe(3)
    expect(err.text).toContain("bootstrap failed")
    expect(err.text).toContain("exit 5")
  })

  it("waits for bootout removal when bootout returns 37, then bootstraps", async () => {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === "bootout") {
        return { code: 37, stdout: "", stderr: "Operation already in progress" }
      }
      if (args[0] === "print") return { code: 113, stdout: "", stderr: "Could not find service" }
      if (args[0] === "bootstrap") return { code: 0, stdout: "", stderr: "" }
      return { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }
    }
    const messages: string[] = []
    const changed = await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: xmlWithPath("/usr/bin"),
      fullArgv,
      logPath,
      freshPath: "/usr/bin:/Users/u/.local/bin",
      workingDirectory,
      run,
      writeFile: async () => {},
      write: (text) => {
        messages.push(text)
      },
      sleep: async () => {},
    })

    expect(changed).toBe(true)
    expect(calls.map((c) => c[0])).toEqual(["bootout", "print", "bootstrap"])
    expect(messages.join("")).toContain("reloaded launchd job")
  })

  it("reports bootstrap failure and does not claim success", async () => {
    const run = async (args: string[]) => {
      if (args[0] === "bootout") return { code: 0, stdout: "", stderr: "" }
      if (args[0] === "bootstrap") return { code: 5, stdout: "", stderr: "Input/output error" }
      return { code: 1, stdout: "", stderr: "unexpected" }
    }
    const messages: string[] = []
    const err = { text: "" }
    const origErr = process.stderr.write.bind(process.stderr)
    const spy = (chunk: unknown) => {
      err.text += String(chunk)
      return true
    }
    process.stderr.write = spy as typeof process.stderr.write
    try {
      const changed = await refreshPlistPathIfNeeded({
        plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
        currentXml: xmlWithPath("/usr/bin"),
        fullArgv,
        logPath,
        freshPath: "/usr/bin:/Users/u/.local/bin",
        workingDirectory,
        run,
        writeFile: async () => {},
        write: (text) => {
          messages.push(text)
        },
        sleep: async () => {},
      })
      expect(changed).toBe(false)
    } finally {
      process.stderr.write = origErr
    }
    expect(messages.join("")).not.toContain("reloaded launchd job")
    expect(err.text).toContain("bootstrap failed")
    expect(err.text).toContain("exit 5")
  })
})
