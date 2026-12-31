/**
 * `daemon stop|restart|uninstall` ownership guard: they act on the one
 * per-user service, so a process under another HOME (an isolated test daemon)
 * must never take it down by accident — it stops only its own HOME's daemon,
 * by pid, and `--force-service` cannot cross HOMEs.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import {
  evaluateServiceOwnership,
  isServiceHome,
  parseServiceHome,
  parseServicePort,
  pickHomeDaemon,
  renderStopTrace,
  resolveCurrentDaemonHome,
  runDaemon,
  stopHomeDaemon,
  type HomeDaemon,
  type StopTrace,
} from "../commands/daemon.js"

const SAME = {
  currentHome: "/Users/me",
  serviceHome: "/Users/me",
  currentPort: 18790,
  servicePort: 18790,
}

function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("evaluateServiceOwnership", () => {
  it("allows the service's own HOME and port", () => {
    expect(evaluateServiceOwnership("stop", SAME)).toEqual({ kind: "service" })
  })

  it("routes to this HOME's daemon (never the service) when HOME differs", () => {
    const decision = evaluateServiceOwnership("stop", { ...SAME, currentHome: "/tmp/test-home" })
    expect(decision.kind).toBe("local")
    if (decision.kind !== "local") return
    expect(decision.message).toMatch(/not the HOME of the installed service/)
    expect(decision.message).toMatch(/by pid/)
  })

  it("--force-service does not cross HOMEs", () => {
    const decision = evaluateServiceOwnership("stop", {
      ...SAME,
      currentHome: "/tmp/test-home",
      forceService: true,
    })
    expect(decision.kind).toBe("local")
    if (decision.kind !== "local") return
    expect(decision.message).toMatch(/--force-service cannot cross HOMEs/)
  })

  it("accepts the ~/.agentproto form of the service HOME (AGENTPROTO_HOME)", () => {
    expect(
      evaluateServiceOwnership("stop", { ...SAME, currentHome: "/Users/me/.agentproto" }),
    ).toEqual({ kind: "service" })
  })

  it("refuses a different port unless --force-service", () => {
    const decision = evaluateServiceOwnership("restart", { ...SAME, currentPort: 18791 })
    expect(decision.kind).toBe("refuse")
    if (decision.kind !== "refuse") return
    expect(decision.message).toMatch(/port 18791/)
    expect(decision.message).toMatch(/--force-service/)
    expect(
      evaluateServiceOwnership("restart", { ...SAME, currentPort: 18791, forceService: true }),
    ).toEqual({ kind: "service" })
  })

  it("never treats an unknown port as a mismatch (no explicit target, or no readable definition)", () => {
    expect(evaluateServiceOwnership("stop", { ...SAME, currentPort: null })).toEqual({
      kind: "service",
    })
    expect(evaluateServiceOwnership("stop", { ...SAME, servicePort: null })).toEqual({
      kind: "service",
    })
  })

  it("puts the real port in the pkill hint", () => {
    const decision = evaluateServiceOwnership("stop", { ...SAME, currentPort: 18791 })
    expect(decision.kind === "refuse" ? decision.message : "").toMatch(
      /pkill -f "serve --port 18791"/,
    )
  })
})

describe("isServiceHome", () => {
  it("accepts the home itself and its .agentproto state dir", () => {
    expect(isServiceHome("/Users/me", "/Users/me")).toBe(true)
    expect(isServiceHome("/Users/me/.agentproto", "/Users/me")).toBe(true)
  })
  it("rejects another home or state dir", () => {
    expect(isServiceHome("/tmp/lf-home", "/Users/me")).toBe(false)
    expect(isServiceHome("/Users/other", "/Users/me")).toBe(false)
  })
})

describe("resolveCurrentDaemonHome", () => {
  it("resolves like agentprotoHome(): $AGENTPROTO_HOME, else the OS home", () => {
    expect(resolveCurrentDaemonHome(undefined, "/Users/me")).toBe("/Users/me")
    expect(resolveCurrentDaemonHome("  ", "/Users/me")).toBe("/Users/me")
    expect(resolveCurrentDaemonHome("/tmp/h", "/Users/me")).toBe("/tmp/h")
  })
  it("cannot be moved by $HOME alone (Windows USERPROFILE mismatch)", () => {
    // The function does not read process.env.HOME at all: on Windows a HOME
    // override must not route the stop to another registry than the one the
    // service check inspected.
    const previous = process.env.HOME
    process.env.HOME = "/tmp/override"
    try {
      expect(resolveCurrentDaemonHome(undefined, "/Users/me")).toBe("/Users/me")
    } finally {
      if (previous === undefined) delete process.env.HOME
      else process.env.HOME = previous
    }
  })
})

describe("parseServicePort", () => {
  it("reads the port from a launchd plist, a systemd unit and a flag=value form", () => {
    expect(parseServicePort("<string>--port</string>\n    <string>18795</string>")).toBe(18795)
    expect(parseServicePort("ExecStart=/usr/bin/node cli.mjs serve --port 18796 --bind x")).toBe(18796)
    expect(parseServicePort("serve --port=18797")).toBe(18797)
  })
  it("reads ExecStart even when a unit environment value contains a port flag", () => {
    expect(parseServicePort('Environment="EXAMPLE_FLAG=--port 10000"\nExecStart=node cli.mjs serve --port 18796')).toBe(18796)
  })

  it("returns null when the definition carries no port", () => {
    expect(parseServicePort("<string>serve</string>")).toBeNull()
  })
})

describe("parseServiceHome", () => {
  it("reads HOME from a launchd plist and a systemd unit", () => {
    expect(
      parseServiceHome(
        "<key>EnvironmentVariables</key>\n<dict>\n<key>HOME</key><string>/Users/me</string>\n</dict>",
      ),
    ).toBe("/Users/me")
    expect(parseServiceHome('[Service]\nEnvironment="HOME=/home/u"\n')).toBe("/home/u")
  })
  it("skips the unit's PATH line and decodes both renderers' escaping", () => {
    expect(
      parseServiceHome('Environment=/usr/bin:/bin\nEnvironment="HOME=/home/a b"\n'),
    ).toBe("/home/a b")
    expect(
      parseServiceHome("<key>HOME</key><string>/Users/a&amp;b</string>"),
    ).toBe("/Users/a&b")
    expect(
      parseServiceHome('Environment="HOME=/home/a\\\\b\\"c"\n'),
    ).toBe('/home/a\\b"c')
  })
  it("returns null when the definition declares no HOME", () => {
    expect(parseServiceHome("@echo off\nnode cli.mjs serve\n")).toBeNull()
  })
})

const entry = (port: number, pid: number, mtimeMs: number): HomeDaemon => ({
  url: `http://127.0.0.1:${port}`,
  port,
  pid,
  path: `/h/daemons/${port}.json`,
  mtimeMs,
})

describe("pickHomeDaemon", () => {
  it("prefers the requested port, else the newest", () => {
    const entries = [entry(18800, 2, 20), entry(18799, 1, 10)]
    expect(pickHomeDaemon(entries, 18799)?.pid).toBe(1)
    expect(pickHomeDaemon(entries, 12345)?.pid).toBe(2)
    expect(pickHomeDaemon(entries)?.pid).toBe(2)
    expect(pickHomeDaemon([], 18799)).toBeNull()
  })
})

describe("renderStopTrace", () => {
  it("names the requester, the parent command, the HOME and the target", () => {
    const line = renderStopTrace({
      verb: "stop",
      stateDir: "/tmp/h/daemon.log",
      currentHome: "/tmp/h",
      target: "pid 4242 (port 18799)",
      requesterPid: 111,
      parentPid: 222,
      parentCommand: "zsh -c agentproto daemon stop",
      now: () => new Date("2026-12-19T05:40:43.000Z"),
    })
    expect(line).toMatch(/^2026-12-19T05:40:43\.000Z /)
    expect(line).toContain("requested by pid 111")
    expect(line).toContain("parent 222 (zsh -c agentproto daemon stop)")
    expect(line).toContain("home /tmp/h")
    expect(line).toContain("target pid 4242 (port 18799)")
  })
})

describe("stopHomeDaemon", () => {
  const base = { currentHome: "/tmp/h", stateDir: "/tmp/h", preferredPort: null }

  it("signals this HOME's daemon by pid and traces the stop", async () => {
    const killed: Array<[number, string]> = []
    const traces: StopTrace[] = []
    const out = captureStdout()
    const code = await stopHomeDaemon("stop", {
      ...base,
      entries: async () => [entry(18799, 4242, 1)],
      kill: (pid, signal) => killed.push([pid, signal]),
      gather: async url => {
        expect(url).toBe("http://127.0.0.1:18799")
        return { uptimeMs: 1_000, version: "1.0.0", sessions: 1, tokensIn: 10, tokensOut: 2 }
      },
      appendTrace: async t => {
        traces.push(t)
      },
    })
    out.restore()
    expect(code).toBe(0)
    expect(killed).toEqual([[4242, "SIGTERM"]])
    expect(traces[0]?.target).toBe("pid 4242 (port 18799)")
    expect(out.chunks.join("")).toContain("SIGTERM sent to pid 4242")
  })

  it("is a no-op success when this HOME has no daemon", async () => {
    const out = captureStdout()
    const code = await stopHomeDaemon("stop", { ...base, entries: async () => [] })
    out.restore()
    expect(code).toBe(0)
    expect(out.chunks.join("")).toContain("nothing to stop")
  })

  it("treats a daemon that already exited as stopped", async () => {
    const out = captureStdout()
    const code = await stopHomeDaemon("stop", {
      ...base,
      entries: async () => [entry(18799, 4242, 1)],
      kill: () => {
        const err = new Error("gone") as NodeJS.ErrnoException
        err.code = "ESRCH"
        throw err
      },
      gather: async () => null,
      appendTrace: async () => {},
    })
    out.restore()
    expect(code).toBe(0)
    expect(out.chunks.join("")).toContain("already gone")
  })

  it("refuses to signal anything when the state dir is the installed service's HOME", async () => {
    const killed: number[] = []
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const code = await stopHomeDaemon("stop", {
      currentHome: "/Users/me",
      stateDir: "/Users/me/.agentproto",
      serviceHome: "/Users/me",
      entries: async () => [entry(18790, 999, 1)],
      kill: pid => killed.push(pid),
    })
    err.mockRestore()
    expect(code).toBe(1)
    expect(killed).toEqual([])
  })
})

describe("runDaemon guard wiring", () => {
  const realHome = process.env.HOME
  const realAgentprotoHome = process.env.AGENTPROTO_HOME
  afterEach(() => {
    process.env.HOME = realHome
    if (realAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = realAgentprotoHome
    vi.restoreAllMocks()
  })

  it("routes AGENTPROTO_HOME pointing away from the service to this HOME's daemon", async () => {
    process.env.AGENTPROTO_HOME = "/tmp/agentproto-test-state-does-not-exist"
    const out = captureStdout()
    try {
      expect(await runDaemon(["stop"])).toBe(0)
    } finally {
      out.restore()
    }
    expect(out.chunks.join("")).toMatch(/not the HOME of the installed service/)
    expect(out.chunks.join("")).toMatch(/nothing to stop/)
  })

  it("never acts on the service when HOME differs from the OS user's", async () => {
    process.env.HOME = "/tmp/agentproto-test-home-does-not-exist"
    delete process.env.AGENTPROTO_HOME
    const out = captureStdout()
    try {
      for (const verb of ["stop", "restart", "uninstall"]) {
        expect(await runDaemon([verb])).toBe(0)
      }
    } finally {
      out.restore()
    }
    expect(out.chunks.join("")).toMatch(/Leaving the service alone/)
  })
})
