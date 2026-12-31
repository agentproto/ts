import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  launchdBackend,
  parseLaunchdDisabled,
  parseWinTaskEnabled,
  runAutostart,
  systemdBackend,
  winBackend,
  withLaunchdEnabled,
  type CmdFn,
  type CmdResult,
} from "../commands/daemon/autostart.js"
import {
  clearStopMarker,
  collectDaemonStatus,
  DAEMON_CONTRACT_VERSION,
  hasStopMarker,
  stopMarkerFile,
  writeCliJson,
  writeStopMarker,
  type ServiceProbe,
  type StatusDeps,
} from "../commands/daemon/contract.js"
import { daemonEnvStatusLine, fetchDaemonEnvStatus } from "../commands/daemon/contract-wiring.js"
import { ensureDaemon, STOPPED_BY_USER_MESSAGE, type EnsureDaemonDeps } from "../commands/ensure-daemon.js"

const ok = (stdout = ""): CmdResult => ({ code: 0, stdout, stderr: "" })

/** Records every call; `answers` maps the first args to a result. */
function recorder(answers: Record<string, CmdResult> = {}): { fn: CmdFn; calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    fn: async args => {
      calls.push(args)
      return answers[args[0]!] ?? ok()
    },
  }
}

describe("stop marker and cli.json", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ap-contract-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("writes, reads and clears the marker, under the name the Windows supervisor watches", async () => {
    expect(await hasStopMarker(dir)).toBe(false)
    expect(await writeStopMarker(dir)).toBe(true)
    expect(stopMarkerFile(dir)).toBe(join(dir, "agentproto-daemon.stopped"))
    expect(await hasStopMarker(dir)).toBe(true)
    await clearStopMarker(dir)
    expect(await hasStopMarker(dir)).toBe(false)
    await clearStopMarker(dir) // idempotent
  })

  it("writes cli.json with the node, the CLI entry, the version and the contract number", async () => {
    expect(await writeCliJson(dir, { node: "/n/node", cli: "/n/cli.mjs", version: "9.9.9" })).toBe(true)
    const body = JSON.parse(await readFile(join(dir, "cli.json"), "utf8"))
    expect(body).toMatchObject({ schema: 1, node: "/n/node", cli: "/n/cli.mjs", version: "9.9.9", contract: DAEMON_CONTRACT_VERSION })
    expect(typeof body.writtenAt).toBe("string")
  })

  it("reports false instead of throwing when the home cannot be written", async () => {
    await writeFile(join(dir, "blocker"), "a file, not a directory")
    expect(await writeCliJson(join(dir, "blocker", "home"), { cli: "/x" })).toBe(false)
  })
})

describe("collectDaemonStatus", () => {
  const service = (over: Partial<ServiceProbe> = {}): ServiceProbe => ({
    manager: "launchd",
    installed: true,
    managerPid: null,
    autostart: true,
    ...over,
  })
  const deps = (over: Partial<StatusDeps> = {}): StatusDeps => ({
    platform: "darwin",
    config: async () => ({ port: 18790, bind: "127.0.0.1" }),
    health: async () => null,
    probeService: async () => service(),
    runtimePid: async () => null,
    isAlive: () => false,
    stoppedByUser: async () => false,
    uiAppId: () => "@agentproto/session-chat",
    cli: { node: "/n/node", entry: "/n/cli.mjs", version: "2.3.0" },
    ...over,
  })

  it("includes the authenticated names-only status and omits the field for an older daemon", async () => {
    const url = "http://127.0.0.1:18790"
    const token = async () => "fixture-token"
    const doFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      applied: ["EXAMPLE_A"], stale: ["EXAMPLE_MISSING"], extra: "private-fixture-value",
    })).mockResolvedValueOnce(new Response("", { status: 404 }))
    const statusDeps = deps({
      health: async () => ({ pid: 42 }),
      daemonEnv: endpoint => fetchDaemonEnvStatus(endpoint, token, doFetch),
    })
    const running = await collectDaemonStatus(statusDeps)
    expect(doFetch).toHaveBeenCalledWith(`${url}/daemon/env-status`, expect.objectContaining({
      headers: { authorization: "Bearer fixture-token" }, redirect: "error",
    }))
    expect(running.daemonEnv).toEqual({ applied: ["EXAMPLE_A"], stale: ["EXAMPLE_MISSING"] })
    expect(JSON.stringify(running)).not.toContain("private-fixture-value")
    const line = daemonEnvStatusLine(running.daemonEnv, "linux")
    expect(line).toContain("EXAMPLE_MISSING")
    expect(line).toContain("agentproto daemon restart")
    expect(daemonEnvStatusLine(running.daemonEnv, "win32")).toContain(
      "Run `agentproto daemon install`, then `agentproto daemon restart`.",
    )
    expect(line).not.toContain("private-fixture-value")
    expect(daemonEnvStatusLine({ applied: ["EXAMPLE_A"], stale: [] })).toBe("")
    const old = await collectDaemonStatus(statusDeps)
    expect(old).not.toHaveProperty("daemonEnv")
    expect(daemonEnvStatusLine(old.daemonEnv)).toBe("")
  })

  it("running: version, pid, interface address", async () => {
    const doc = await collectDaemonStatus(deps({ health: async () => ({ version: "2.3.0", pid: 42 }) }))
    expect(doc).toMatchObject({
      schema: 1,
      contract: DAEMON_CONTRACT_VERSION,
      state: "running",
      version: "2.3.0",
      pid: 42,
      port: 18790,
      serviceInstalled: true,
      serviceManager: "launchd",
      autostart: true,
      uiUrl: "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui/",
    })
  })

  it("a wildcard bind still gives an address a browser can open", async () => {
    const doc = await collectDaemonStatus(
      deps({ config: async () => ({ port: 1, bind: "0.0.0.0" }), health: async () => ({ pid: 1 }) }),
    )
    expect(doc.uiUrl).toBe("http://127.0.0.1:1/apps/@agentproto/session-chat/ui/")
  })

  it("brackets an IPv6 bind in the address", async () => {
    const doc = await collectDaemonStatus(deps({ config: async () => ({ port: 5, bind: "::1" }), health: async () => ({ pid: 1 }) }))
    expect(doc.url).toBe("http://[::1]:5")
    expect(doc.uiUrl).toBe("http://[::1]:5/apps/@agentproto/session-chat/ui/")
  })

  it("unresponsive: a live process and a silent /health is not 'stopped'", async () => {
    const doc = await collectDaemonStatus(
      deps({ probeService: async () => service({ managerPid: 77 }), isAlive: pid => pid === 77 }),
    )
    expect(doc).toMatchObject({ state: "unresponsive", pid: 77, uiUrl: null })
  })

  it("unresponsive from runtime.json when the manager knows no pid", async () => {
    const doc = await collectDaemonStatus(deps({ runtimePid: async () => 5, isAlive: () => true }))
    expect(doc.state).toBe("unresponsive")
  })

  it("a dead recorded pid does not count", async () => {
    const doc = await collectDaemonStatus(deps({ runtimePid: async () => 5, isAlive: () => false }))
    expect(doc.state).toBe("stopped")
  })

  it("stopped when installed, not-installed when nothing exists", async () => {
    expect((await collectDaemonStatus(deps())).state).toBe("stopped")
    const none = await collectDaemonStatus(
      deps({ probeService: async () => service({ manager: "none", installed: false, autostart: null }) }),
    )
    expect(none).toMatchObject({ state: "not-installed", autostart: null })
  })

  it("carries the stop marker", async () => {
    expect((await collectDaemonStatus(deps({ stoppedByUser: async () => true }))).stoppedByUser).toBe(true)
  })
})

describe("launchd autostart (macOS)", () => {
  const LABEL = "sh.agentproto"
  const backend = (launchctl: CmdFn, plist = true) =>
    launchdBackend({ launchctl, label: LABEL, uid: 501, plistExists: async () => plist, parsePid: () => null })

  it("parses print-disabled in both output spellings", () => {
    expect(parseLaunchdDisabled(`\t"sh.agentproto" => disabled\n`, LABEL)).toBe(true)
    expect(parseLaunchdDisabled(`\t"sh.agentproto" => enabled\n`, LABEL)).toBe(false)
    expect(parseLaunchdDisabled(`\t"sh.agentproto" => true\n`, LABEL)).toBe(true)
    expect(parseLaunchdDisabled(`\t"other" => disabled\n`, LABEL)).toBeNull()
    expect(parseLaunchdDisabled(`\t"shXagentproto" => disabled\n`, LABEL)).toBeNull()
  })

  it("off then on only enable/disable the job: nothing is started, stopped, killed or booted", async () => {
    const r = recorder()
    const b = backend(r.fn)
    expect((await b.set(false)).ok).toBe(true)
    expect((await b.set(true)).ok).toBe(true)
    expect(r.calls).toEqual([
      ["disable", "gui/501/sh.agentproto"],
      ["enable", "gui/501/sh.agentproto"],
    ])
  })

  it("refuses when the service is not installed, without touching launchctl", async () => {
    const r = recorder()
    const res = await backend(r.fn, false).set(false)
    expect(res.ok).toBe(false)
    expect(r.calls).toEqual([])
  })

  it("probe reports autostart off from print-disabled", async () => {
    const r = recorder({ "print-disabled": ok(`\t"sh.agentproto" => disabled\n`), print: ok("pid = 123\n") })
    const b = launchdBackend({ launchctl: r.fn, label: LABEL, uid: 501, plistExists: async () => true, parsePid: () => 123 })
    expect(await b.probe()).toEqual({ manager: "launchd", installed: true, managerPid: 123, autostart: false })
  })

  it("start lifts the disable for the call and puts it back, even when the call throws", async () => {
    const r = recorder({ "print-disabled": ok(`\t"sh.agentproto" => disabled\n`) })
    const b = backend(r.fn)
    const seen: string[][] = []
    await b.withEnabled(async () => {
      seen.push(...r.calls.map(c => [...c]))
    })
    // enable happened before the body ran, disable after.
    expect(seen.at(-1)).toEqual(["enable", "gui/501/sh.agentproto"])
    expect(r.calls.at(-1)).toEqual(["disable", "gui/501/sh.agentproto"])

    const r2 = recorder({ "print-disabled": ok(`\t"sh.agentproto" => disabled\n`) })
    await expect(
      withLaunchdEnabled(r2.fn, "gui/501/sh.agentproto", async () => true, async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(r2.calls.at(-1)).toEqual(["disable", "gui/501/sh.agentproto"])
  })

  it("start leaves the flag alone when autostart is on", async () => {
    const r = recorder({ "print-disabled": ok(`\t"sh.agentproto" => enabled\n`) })
    await backend(r.fn).withEnabled(async () => undefined)
    expect(r.calls.map(c => c[0])).toEqual(["print-disabled"])
  })
})

describe("systemd autostart (Linux)", () => {
  const unit = "agentproto.service"
  const backend = (systemctl: CmdFn, usable = true) =>
    systemdBackend({ systemctl, unit, usable: async () => usable, pidfileAlive: async () => null })

  it("enable/disable without --now", async () => {
    const r = recorder()
    const b = backend(r.fn)
    await b.set(false)
    await b.set(true)
    expect(r.calls).toEqual([["disable", unit], ["enable", unit]])
    expect(r.calls.flat()).not.toContain("--now")
  })

  it("probe reads UnitFileState and MainPID", async () => {
    const r = recorder({ show: ok("LoadState=loaded\nMainPID=900\nUnitFileState=disabled\n") })
    expect(await backend(r.fn).probe()).toEqual({ manager: "systemd", installed: true, managerPid: 900, autostart: false })
  })

  it("an unknown unit is not installed", async () => {
    const r = recorder({ show: ok("LoadState=not-found\nMainPID=0\nUnitFileState=\n") })
    expect(await backend(r.fn).probe()).toMatchObject({ installed: false, autostart: null })
  })

  it("no systemd user session: unsupported, nothing changed", async () => {
    const r = recorder()
    const res = await backend(r.fn, false).set(false)
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/pidfile/)
    expect(r.calls).toEqual([])
  })
})

describe("scheduled-task autostart (Windows)", () => {
  const xml = (enabled: boolean) => `<Task><Settings><Enabled>${enabled}</Enabled></Settings></Task>`
  const backend = (schtasks: CmdFn, taskMode = true) =>
    winBackend({ schtasks, taskName: "agentproto-daemon", taskMode: async () => taskMode, startupInstalled: async () => true })

  it("reads <Settings><Enabled>, also from a UTF-16-decoded string", () => {
    expect(parseWinTaskEnabled(xml(false))).toBe(false)
    expect(parseWinTaskEnabled(xml(true))).toBe(true)
    expect(parseWinTaskEnabled("<\u0000T\u0000ask><Settings><Enabled>false</Enabled></Settings></Task>")).toBe(false)
    expect(parseWinTaskEnabled("nothing")).toBeNull()
  })

  it("off/on only /Change the task: no /End, no /Run", async () => {
    const r = recorder()
    const b = backend(r.fn)
    await b.set(false)
    await b.set(true)
    const changes = r.calls.filter(c => c[0] === "/Change")
    expect(changes).toEqual([
      ["/Change", "/TN", "agentproto-daemon", "/DISABLE"],
      ["/Change", "/TN", "agentproto-daemon", "/ENABLE"],
    ])
    expect(r.calls.map(c => c[0])).not.toContain("/End")
    expect(r.calls.map(c => c[0])).not.toContain("/Run")
  })

  it("start lifts a disabled task for the call, then disables it again", async () => {
    const r = recorder({ "/Query": ok(xml(false)) })
    await backend(r.fn).withEnabled(async () => undefined)
    const changes = r.calls.filter(c => c[0] === "/Change").map(c => c[3])
    expect(changes).toEqual(["/ENABLE", "/DISABLE"])
  })

  it("the Startup-folder fallback has no switch", async () => {
    const r = recorder()
    const res = await backend(r.fn, false).set(false)
    expect(res.ok).toBe(false)
    expect(r.calls).toEqual([])
    expect(await backend(r.fn, false).probe()).toMatchObject({ manager: "startup-folder", autostart: null })
  })
})

describe("runAutostart", () => {
  it("usage error on anything but on|off", async () => {
    const err: string[] = []
    const backend = { probe: vi.fn(), set: vi.fn(), withEnabled: vi.fn() }
    expect(await runAutostart([], backend as never, { out: () => {}, err: s => err.push(s) })).toBe(2)
    expect(await runAutostart(["maybe"], backend as never, { out: () => {}, err: s => err.push(s) })).toBe(2)
    expect(backend.set).not.toHaveBeenCalled()
    expect(err.join("")).toMatch(/on\|off/)
  })

  it("exit 1 and the message on stderr when the backend refuses", async () => {
    const err: string[] = []
    const backend = { probe: vi.fn(), set: vi.fn(async () => ({ ok: false, message: "nope\n" })), withEnabled: vi.fn() }
    expect(await runAutostart(["off"], backend as never, { out: () => {}, err: s => err.push(s) })).toBe(1)
    expect(err).toEqual(["nope\n"])
  })
})

describe("--ensure-daemon and the stop marker", () => {
  const BASE = "http://127.0.0.1:18790"
  const fake = (stopped: boolean): EnsureDaemonDeps => ({
    health: vi.fn(async () => false),
    launch: vi.fn(),
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => {}),
    sleep: vi.fn(async () => {}),
    now: () => 0,
    stoppedByUser: async () => stopped,
  })

  it("after a stop, a client that opens launches nothing and says why", async () => {
    const deps = fake(true)
    const res = await ensureDaemon(BASE, 20_000, deps)
    expect(res).toEqual({ ok: false, message: STOPPED_BY_USER_MESSAGE })
    expect(deps.launch).not.toHaveBeenCalled()
    expect(deps.acquireLock).not.toHaveBeenCalled()
  })

  it("a healthy daemon still wins over a stale marker", async () => {
    const deps = { ...fake(true), health: vi.fn(async () => true) }
    expect(await ensureDaemon(BASE, 20_000, deps)).toEqual({ ok: true, launched: false })
  })

  it("without the marker the daemon is launched as before", async () => {
    let up = false
    const deps = { ...fake(false), health: vi.fn(async () => up), launch: vi.fn(() => { up = true }) }
    expect(await ensureDaemon(BASE, 20_000, deps)).toEqual({ ok: true, launched: true })
  })
})
