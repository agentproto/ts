/**
 * Unit tests for the deterministic app-service process runner
 * (app-service-process.ts): registry adoption (no PTY, no LLM adapter), the
 * structured-vs-legacy command resolution, backoff-capped restarts, durable
 * log draining, and the process-group cleanup (uninstall / boot re-ensure).
 * The group-kill + log tests spawn REAL processes; everything else uses an
 * injectable child/clock seam and carries no OS processes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import EventEmitter from "node:events"
import { PassThrough } from "node:stream"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import {
  startAppServiceProcess,
  isAppServiceSupervised,
  registerAppServiceSupervisor,
  stopAppServiceSupervisor,
  resolveServiceCommand,
  killServiceProcess,
  appServiceLogPath,
  DEFAULT_APP_SERVICE_RESTART_POLICY,
  readProcessStartTicks,
  parsePsLstart,
  assessRecordedServicePid,
  cleanupLegacyServicePidFile,
} from "../apps/service-process.js"
import { stderrTailLines, trackServiceStderr } from "../apps/service-exit-report.js"
import { SESSION_ID_ENV, APP_ID_ENV, APP_DATA_DIR_ENV, createSessionsRegistry } from "../sessions/sessions.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { AppService } from "@agentproto/app"

const APP_ID = "@test/proc-app"

/** Fake children still reach the real `killServiceProcess` on `stop()`, which
 *  signals `-pid` and `pid`. Keep their pids above any OS ceiling (Linux
 *  pid_max is at most 2^22) so the signal can never land on a live process:
 *  a low fake pid like 10000 can be a sibling vitest worker on a CI runner. */
const FAKE_PID_BASE = 2_000_000_000
const MAX_OS_PID = 4_194_304

/** Wait until the spawned child has exec'd its target: /proc/<pid>/cmdline
 *  still names this test runner between spawn() returning and exec completing,
 *  so the legacy-pid verifier can otherwise read the parent's command line. */
async function waitForChildCmdline(pid: number | undefined, expected: string): Promise<void> {
  if (pid === undefined) throw new Error("child process did not start")
  await vi.waitFor(
    () => expect(readFileSync(`/proc/${pid}/cmdline`, "utf8")).toContain(expected),
    { timeout: 5_000, interval: 10 },
  )
}

/** Minimal fake ChildProcess: enough for registry.register (event emitter +
 *  pid) and for the runner's exit/error wiring — NO OS process. */
function fakeChild(pid: number): ChildProcess & { emitExit: (code?: number) => void } {
  const child = new EventEmitter() as unknown as ChildProcess & { emitExit: (code?: number) => void }
  ;(child as { pid: number }).pid = pid
  ;(child as { killed: boolean }).killed = false
  child.emitExit = (code = 0) => {
    child.emit("exit", code, null)
  }
  return child
}

interface Fixture {
  registry: SessionsRegistry
  spawned: Array<{ pid: number; child: ChildProcess & { emitExit: (code?: number) => void } }>
  exit: (n: number, code?: number) => void
  restarts: number[]
  queue: Array<{ delayMs: number; fire: () => void }>
  respawns: Array<{ attempt: number; sessionId: string; pid: number | undefined }>
  errors: string[]
  spawnEnvs: Array<Record<string, string>>
}

function startFixture(opts?: {
  service?: AppService
  policy?: Partial<typeof DEFAULT_APP_SERVICE_RESTART_POLICY>
  logFile?: string
  dir?: string
  env?: Record<string, string>
  appDataDir?: string
  singleAttempt?: Parameters<typeof startAppServiceProcess>[0]["singleAttempt"]
}): { fx: Fixture; start: () => ReturnType<typeof startAppServiceProcess> } {
  const registry = createSessionsRegistry({ persist: false })
  const fx: Fixture = {
    registry,
    spawned: [],
    exit: (n, code) => fx.spawned[n]?.child.emitExit(code),
    restarts: [],
    queue: [],
    respawns: [],
    errors: [],
    spawnEnvs: [],
  }
  const start = () =>
    startAppServiceProcess({
      registry,
      appId: APP_ID,
      dir: opts?.dir ?? "/apps/proc-app",
      service: opts?.service ?? { name: "web", command: "node", args: ["server.js"] },
      ...(opts?.policy ? { restart: opts.policy } : {}),
      ...(opts?.logFile !== undefined ? { logFile: opts.logFile } : {}),
      ...(opts?.env !== undefined ? { env: opts.env } : {}),
      ...(opts?.appDataDir !== undefined ? { appDataDir: opts.appDataDir } : {}),
      ...(opts?.singleAttempt !== undefined ? { singleAttempt: opts.singleAttempt } : {}),
      spawnChild: (_spec, o) => {
        void _spec
        const pid = FAKE_PID_BASE + fx.spawned.length
        const child = fakeChild(pid)
        fx.spawned.push({ pid, child })
        fx.spawnEnvs.push(o.env)
        return child
      },
      schedule: (fn, delayMs) => {
        fx.restarts.push(delayMs)
        let canceled = false
        const entry = {
          delayMs,
          fire: () => {
            if (!canceled) fn()
          },
        }
        fx.queue.push(entry)
        return () => {
          canceled = true
        }
      },
      now: () => 10_000_000_000 + fx.restarts.length * 1000,
      onRespawn: (attempt, info) =>
        fx.respawns.push({ attempt, sessionId: info.sessionId, pid: info.pid }),
      onError: message => fx.errors.push(message),
    })
  return { fx, start }
}

describe("resolveServiceCommand", () => {
  it("prefers the structured form and passes argv verbatim (no shell)", () => {
    const res = resolveServiceCommand(
      { name: "web", command: "node", args: ["server.js", "--port", "4321"], cwd: "server" },
      "/apps/a",
    )
    expect(res).toMatchObject({
      ok: true,
      shell: false,
      spec: { argv: ["node", "server.js", "--port", "4321"], cwd: "/apps/a/server" },
    })
  })

  it("routes a legacy entry through sh -c (same group, still deterministic)", () => {
    const res = resolveServiceCommand({ name: "web", entry: "node server.js" }, "/apps/a")
    expect(res).toMatchObject({
      ok: true,
      shell: true,
      spec: { argv: ["sh", "-c", "node server.js"], cwd: "/apps/a" },
    })
  })

  it("absolute cwd passes through; both/neither of entry+command is an error", () => {
    expect(resolveServiceCommand({ name: "w", command: "x", cwd: "/abs" }, "/apps/a").ok).toBe(true)
    const both = resolveServiceCommand(
      { name: "w", command: "x", entry: "y" } as unknown as AppService,
      "/apps/a",
    )
    expect(both.ok).toBe(false)
    const neither = resolveServiceCommand({ name: "w" } as unknown as AppService, "/apps/a")
    expect(neither.ok).toBe(false)
  })
})

describe("startAppServiceProcess — deterministic managed process in the registry", () => {
  it("spawns the command, registers a kind:'command' row with label/origin/argv/cwd/pid, and no agent session exists", () => {
    const { fx, start } = startFixture()
    const res = start()
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const { handle } = res
    expect(fx.spawned).toHaveLength(1)
    // Env injection: the session/app identity vars are set (assign-last).
    expect(fx.spawnEnvs[0]?.[SESSION_ID_ENV]).toBe(handle.sessionId)
    expect(fx.spawnEnvs[0]?.[APP_ID_ENV]).toBe(APP_ID)
    expect(handle.pid).toBe(FAKE_PID_BASE)
    const desc = fx.registry.get(handle.sessionId)!
    expect(desc).toBeDefined()
    expect(desc.kind).toBe("command")
    expect(desc.pty).toBeUndefined()
    expect(desc.status).toBe("running")
    expect(desc.pid).toBe(FAKE_PID_BASE)
    expect(desc.label).toBe(`app:${APP_ID}:service:web`)
    expect(desc.origin).toBe(`app-service:${APP_ID}`)
    expect(desc.argv).toEqual(["node", "server.js"])
    expect(desc.cwd).toBe("/apps/proc-app")
    // No LLM adapter session anywhere in the registry.
    expect(fx.registry.list().filter(d => d.kind === "agent-cli")).toHaveLength(0)
  })

  it("flips the row to exited with the child's exit code (non-restart-capable spawn)", () => {
    const { fx, start } = startFixture({ policy: { maxAttempts: 0 } })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    fx.exit(0, 7)
    const desc = fx.registry.get(res.handle.sessionId)
    expect(desc?.status).toBe("exited")
    expect(desc?.exitCode).toBe(7)
  })

  it("stamps AGENTPROTO_APP_DATA_DIR beside the identity vars (AIP-53 data plan), shadowing the ambient env", () => {
    const dataDir = "/data-root/%40test%2Fproc-app"
    const ambient = process.env.AGENTPROTO_APP_DATA_DIR
    process.env.AGENTPROTO_APP_DATA_DIR = "/ambient/wrong-root"
    try {
      const { fx, start } = startFixture({ appDataDir: dataDir })
      const res = start()
      if (!res.ok) throw new Error(res.error)
      expect(fx.spawnEnvs[0]?.[APP_DATA_DIR_ENV]).toBe(dataDir)
      expect(fx.spawnEnvs[0]?.[SESSION_ID_ENV]).toBe(res.handle.sessionId)
      expect(fx.spawnEnvs[0]?.[APP_ID_ENV]).toBe(APP_ID)
    } finally {
      if (ambient === undefined) delete process.env.AGENTPROTO_APP_DATA_DIR
      else process.env.AGENTPROTO_APP_DATA_DIR = ambient
    }
  })

  it("sets no AGENTPROTO_APP_DATA_DIR when no data dir was handed over", () => {
    const ambient = process.env.AGENTPROTO_APP_DATA_DIR
    delete process.env.AGENTPROTO_APP_DATA_DIR
    try {
      const { fx, start } = startFixture()
      const res = start()
      if (!res.ok) throw new Error(res.error)
      expect(APP_DATA_DIR_ENV in (fx.spawnEnvs[0] ?? {})).toBe(false)
    } finally {
      if (ambient !== undefined) process.env.AGENTPROTO_APP_DATA_DIR = ambient
    }
  })
})

describe("restart with backoff and cap", () => {
  it("respawns with exponential backoff, then gives up after maxAttempts in the window", () => {
    const { fx, start } = startFixture({
      policy: { baseDelayMs: 100, factor: 2, maxDelayMs: 10_000, maxAttempts: 3, windowMs: 60_000 },
    })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    // Attempt 1 dies → restart scheduled at 100ms.
    fx.exit(0, 1)
    expect(fx.restarts).toEqual([100])
    fx.queue[0]?.fire()
    expect(fx.spawned).toHaveLength(2)
    // Attempt 2 dies → 200ms backoff.
    fx.exit(1, 2)
    expect(fx.restarts).toEqual([100, 200])
    fx.queue[1]?.fire()
    expect(fx.spawned).toHaveLength(3)
    // Attempt 3 dies → the cap (3) is reached: no further schedule, no spawn.
    fx.exit(2, 3)
    expect(fx.restarts).toEqual([100, 200])
    expect(fx.spawned).toHaveLength(3)
    expect(fx.errors).toHaveLength(1)
    expect(fx.errors[0]).toContain("gave up after 3 exits")
    // Every attempt landed in the registry (each shows up in the session list).
    const rows = fx.registry.list().filter(d => d.origin === `app-service:${APP_ID}`)
    expect(rows).toHaveLength(3)
    // onRespawn tracked every live attempt (the store stays pointed at the last).
    expect(fx.respawns.map(r => r.attempt)).toEqual([0, 1, 2])
  })

  it("stop() cancels the pending restart after an exit (row keeps its exit state)", () => {
    const { fx, start } = startFixture()
    const res = start()
    if (!res.ok) throw new Error(res.error)
    fx.exit(0, 5)
    expect(fx.queue).toHaveLength(1)
    return res.handle.stop().then(() => {
      // Firing the canceled timer must be a no-op.
      fx.queue.map(q => q.fire())
      expect(fx.spawned).toHaveLength(1)
      expect(res.handle.disposed).toBe(true)
      const desc = fx.registry.get(res.handle.sessionId)
      expect(desc?.status).toBe("exited")
    })
  })

  it("stop() on a live service kills the registry row", () => {
    const { fx, start } = startFixture()
    const res = start()
    if (!res.ok) throw new Error(res.error)
    return res.handle.stop().then(() => {
      const desc = fx.registry.get(res.handle.sessionId)
      expect(desc?.status).toBe("killed")
      expect(fx.spawned).toHaveLength(1)
    })
  })

  it("stop() on a fake child never signals a pid a real process could own", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
    })
    try {
      const { start } = startFixture()
      const res = start()
      if (!res.ok) throw new Error(res.error)
      await res.handle.stop()
      expect(kill).toHaveBeenCalled()
      for (const [pid] of kill.mock.calls) expect(Math.abs(pid)).toBeGreaterThan(MAX_OS_PID)
    } finally {
      kill.mockRestore()
    }
  })

  it("maxDelayMs caps the backoff", async () => {
    const { fx, start } = startFixture({
      policy: { baseDelayMs: 1000, factor: 2, maxDelayMs: 2000, maxAttempts: 5, windowMs: 60_000 },
    })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    fx.exit(0, 1)
    fx.queue[0]?.fire()
    fx.exit(1, 2)
    fx.queue[1]?.fire()
    fx.exit(2, 3)
    // 1000 → 2000 → capped at 2000 (not 4000).
    expect(fx.restarts).toEqual([1000, 2000, 2000])
  })
})

describe("durable log file", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-service-log-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("appends child stdout/stderr to the log file", async () => {
    const logFile = appServiceLogPath(dir, "web")
    const registry = createSessionsRegistry({ persist: false })
    const res = startAppServiceProcess({
      registry,
      appId: APP_ID,
      dir,
      service: {
        name: "web",
        command: "node",
        args: ["-e", "console.log('hello-log'); console.error('err-log')"],
      },
      logFile,
      restart: { maxAttempts: 0 },
    })
    if (!res.ok) throw new Error(res.error)
    let done = false
    for (let i = 0; i < 150 && !done; i++) {
      await new Promise(r => setTimeout(r, 20))
      if (!existsSync(logFile)) continue
      const txt = await readFile(logFile, "utf8")
      done = txt.includes("hello-log") && txt.includes("err-log")
    }
    const text = await readFile(logFile, "utf8")
    expect(text).toContain("hello-log")
    expect(text).toContain("err-log")
    await res.handle.stop()
  }, 15_000)

  it("keeps stderr written after stdout has already closed", async () => {
    const logFile = appServiceLogPath(dir, "web")
    const registry = createSessionsRegistry({ persist: false })
    const res = startAppServiceProcess({
      registry,
      appId: APP_ID,
      dir,
      service: {
        name: "web",
        command: "node",
        // stdout reaches EOF first; stderr is written 200 ms later.
        args: [
          "-e",
          "console.log('hello-log'); require('node:fs').closeSync(1); setTimeout(() => console.error('err-log'), 200)",
        ],
      },
      logFile,
      restart: { maxAttempts: 0 },
    })
    if (!res.ok) throw new Error(res.error)
    let text = ""
    for (let i = 0; i < 500 && !text.includes("err-log"); i++) {
      await new Promise(r => setTimeout(r, 20))
      if (existsSync(logFile)) text = await readFile(logFile, "utf8")
    }
    expect(text).toContain("hello-log")
    expect(text).toContain("err-log")
    await res.handle.stop()
  }, 15_000)
})

describe("cleanup kills the process group", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-service-kill-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("stop() reaps the service and its grandchildren (detached group leader)", async () => {
    // The (legacy-form) service forks its own grandchild and writes its pid to
    // a file — the exact tree shape an owner/pipe-only cleanup leaks.
    const registry = createSessionsRegistry({ persist: false })
    const res = startAppServiceProcess({
      registry,
      appId: APP_ID,
      dir,
      service: {
        name: "web",
        entry:
          `node -e "const cp=require('node:child_process');const fs=require('node:fs');` +
          `const c=cp.spawn('sleep',['300']);fs.writeFileSync(process.env.GRAND_PID_FILE,String(c.pid));` +
          `setInterval(()=>{},60000)"`,
      },
      env: { GRAND_PID_FILE: join(dir, "grand.pid") },
      restart: { maxAttempts: 0 },
    })
    if (!res.ok) throw new Error(res.error)
    const pidFile = join(dir, "grand.pid")
    let grand: number | undefined
    for (let i = 0; i < 100 && grand === undefined; i++) {
      await new Promise(r => setTimeout(r, 50))
      try {
        grand = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10)
      } catch {
        // not written yet
      }
    }
    expect(grand).toBeGreaterThan(0)
    expect(() => process.kill(grand!, 0)).not.toThrow()
    await res.handle.stop()
    await new Promise(r => setTimeout(r, 100))
    // The whole group is dead — not just the node leader.
    expect(() => process.kill(grand!, 0)).toThrow()
  }, 30_000)

  it("killServiceProcess is a no-op for a stale/invalid pid", async () => {
    await expect(killServiceProcess(undefined)).resolves.toBeUndefined()
    await expect(killServiceProcess(1_999_999_999)).resolves.toBeUndefined()
  })
})

describe("parsePsLstart (macOS start-time identity)", () => {
  it("parses a C-locale lstart line to epoch seconds, ignoring padding", () => {
    const expected = Math.floor(new Date("Thu Oct 29 02:07:01 2026").getTime() / 1000)
    expect(parsePsLstart("Thu Oct 29 02:07:01 2026")).toBe(expected)
    expect(parsePsLstart("  Thu Oct 29 02:07:01 2026  \n")).toBe(expected)
    expect(parsePsLstart("Thu Oct  9 02:07:01 2026")).toBe(
      Math.floor(new Date("Thu Oct 9 02:07:01 2026").getTime() / 1000),
    )
  })

  it("returns undefined for empty or unparsable output", () => {
    expect(parsePsLstart("")).toBeUndefined()
    expect(parsePsLstart("   \n")).toBeUndefined()
    expect(parsePsLstart("not a date")).toBeUndefined()
  })

  it.skipIf(process.platform !== "darwin")("reads this process' own start second via ps", () => {
    const ticks = readProcessStartTicks(process.pid)
    const startedAt = Math.floor(Date.now() / 1000 - process.uptime())
    expect(ticks).toBeDefined()
    expect(Math.abs(ticks! - startedAt)).toBeLessThanOrEqual(2)
  })
})

describe("recorded-pid identity assessment (audit F-4)", () => {
  it("assessRecordedServicePid verdicts", async () => {
    // invalid pid → never signal
    expect(assessRecordedServicePid(undefined, 123)).toEqual({ kill: false, reason: expect.any(String) })
    expect(assessRecordedServicePid(-5, 123)).toEqual({ kill: false, reason: expect.any(String) })
    // a LIVE pid of a process we just spawned: match kill, mismatch skip
    const child = spawn("sleep", ["10"], { stdio: "ignore" })
    try {
      const ticks = readProcessStartTicks(child.pid!)
      expect(ticks).toBeGreaterThan(0)
      expect(assessRecordedServicePid(child.pid!, ticks)).toMatchObject({ kill: true })
      expect(assessRecordedServicePid(child.pid!, ticks! + 1)).toMatchObject({ kill: false })
      // stamped record, pid gone (dead): cannot verify → skip
      expect(assessRecordedServicePid(1_999_999_999, 42)).toMatchObject({ kill: false })
    } finally {
      child.kill("SIGKILL")
    }
  })

  it("startAppServiceProcess records start ticks (onLinux /proc available)", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const result = startAppServiceProcess({
      registry,
      appId: "@x/y",
      dir: "/tmp",
      service: { name: "web", entry: "sleep 10" },
    })
    expect(result.ok).toBe(true)
    const handle = (result as { handle: { pid: number; startTicks?: number; stop(): Promise<void> } }).handle
    const ticks = readProcessStartTicks(handle.pid)
    try {
      if (ticks !== undefined) {
        expect(handle.startTicks).toBe(ticks)
      } else {
        // non-/proc platform: skip
      }
    } finally {
      await handle.stop()
    }
  })
})

describe("deliberate kill cancels supervision", () => {
  it("registry.kill of the live attempt row never respawns", () => {
    const { fx, start } = startFixture()
    const res = start()
    if (!res.ok) throw new Error(res.error)
    const id = res.handle.sessionId
    expect(fx.registry.kill(id, "SIGTERM", "operator-stopped")).toBe(true)
    fx.exit(0, 143)
    expect(fx.restarts).toEqual([])
    expect(fx.spawned).toHaveLength(1)
    expect(res.handle.disposed).toBe(true)
  })

  it("registry.kill during the restart-backoff gap never respawns", () => {
    const { fx, start } = startFixture({
      policy: { baseDelayMs: 100, factor: 2, maxAttempts: 5, windowMs: 60_000 },
    })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    const id = res.handle.sessionId
    // The child dies, scheduling a restart; the row is already terminal.
    fx.exit(0, 1)
    expect(fx.restarts).toEqual([100])
    expect(fx.registry.get(id)?.status).toBe("exited")
    // An operator kill lands inside the backoff window — the row is retired,
    // not resurrected by the timer.
    expect(fx.registry.kill(id, "SIGTERM", "operator-stopped")).toBe(true)
    fx.queue[0]?.fire()
    expect(fx.spawned).toHaveLength(1)
    expect(res.handle.disposed).toBe(true)
    expect(fx.respawns.map(r => r.attempt)).toEqual([0])
  })
})

describe("cleanupLegacyServicePidFile (pre-managed-process upgrade)", () => {
  let dir: string
  let child: ReturnType<typeof spawn> | undefined
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-service-legacy-"))
    await mkdir(join(dir, "services"), { recursive: true })
  })
  afterEach(async () => {
    child?.kill("SIGKILL")
    child = undefined
    await rm(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform !== "linux")("kills a verified matching legacy pid and removes the file", async () => {
    child = spawn("sleep", ["30"], { stdio: "ignore" })
    await waitForChildCmdline(child.pid, "sleep")
    const file = join(dir, "services", "web.pid")
    await writeFile(file, String(child.pid))
    const result = await cleanupLegacyServicePidFile(dir, "web", "sleep")
    expect(result).toMatchObject({ killed: true })
    expect(existsSync(file)).toBe(false)
    // Poll for the signal to land — don't race the child's own `exit` event.
    let alive = true
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(child!.pid!, 0)
        await new Promise(r => setTimeout(r, 20))
      } catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
  })

  it.skipIf(process.platform !== "linux")("keeps the file when a live pid does not match the entry", async () => {
    child = spawn("sleep", ["30"], { stdio: "ignore" })
    await waitForChildCmdline(child.pid, "sleep")
    const file = join(dir, "services", "web.pid")
    await writeFile(file, String(child.pid))
    const result = await cleanupLegacyServicePidFile(dir, "web", "not-this-command-xyz")
    expect(result).toMatchObject({ killed: false })
    expect(result.reason).toContain("does not match")
    expect(existsSync(file)).toBe(true)
    expect(() => process.kill(child!.pid!, 0)).not.toThrow()
  })
})

describe("startAppServiceProcess: AGENTPROTO_PUBLIC_URL (AIP-53 expose)", () => {
  const saved = process.env.AGENTPROTO_PUBLIC_URL
  afterEach(() => {
    if (saved === undefined) delete process.env.AGENTPROTO_PUBLIC_URL
    else process.env.AGENTPROTO_PUBLIC_URL = saved
  })

  it("an exposed service gets its own origin on every restart; any other never inherits the daemon's", () => {
    process.env.AGENTPROTO_PUBLIC_URL = "https://daemon-leak.example.test"
    const exposed = startFixture({ env: { AGENTPROTO_PUBLIC_URL: "https://session-chat.example.test" } })
    expect(exposed.start().ok).toBe(true)
    exposed.fx.exit(0, 1)
    exposed.fx.queue[0]!.fire()
    expect(exposed.fx.spawnEnvs.map(e => e.AGENTPROTO_PUBLIC_URL)).toEqual([
      "https://session-chat.example.test",
      "https://session-chat.example.test",
    ])

    const plain = startFixture()
    expect(plain.start().ok).toBe(true)
    expect(plain.fx.spawnEnvs[0]).not.toHaveProperty("AGENTPROTO_PUBLIC_URL")
  })
})

describe("startAppServiceProcess: variables only the host sets for a call", () => {
  const NAMES = ["AGENTPROTO_APP_CALL_TOKEN", "AGENTPROTO_CALLER_SESSION_ID", "AGENTPROTO_APP_APPROVAL_ID"]
  afterEach(() => vi.unstubAllEnvs())

  it("a service never inherits one from the daemon's environment, on any restart, and keeps the other variables", () => {
    for (const n of NAMES) vi.stubEnv(n, "invented-in-the-daemons-environment")
    vi.stubEnv("AGENTPROTO_OTHER_SETTING", "kept")
    const { fx, start } = startFixture()
    expect(start().ok).toBe(true)
    fx.exit(0, 1)
    fx.queue[0]!.fire()
    expect(fx.spawnEnvs).toHaveLength(2)
    for (const env of fx.spawnEnvs) {
      for (const n of NAMES) expect(env, n).not.toHaveProperty(n)
      expect(env.AGENTPROTO_OTHER_SETTING).toBe("kept")
    }
  })

  it("a service is never a call: a reserved name in the environment handed to it never arrives, another name does", () => {
    const given = Object.fromEntries([...NAMES, "AGENTPROTO_CALLER_APP_ID", "AGENTPROTO_CALLER_APP_PROVED"].map(n => [n, "invented-in-deps-env"]))
    const { fx, start } = startFixture({ env: { ...given, SVC_SETTING: "kept" } })
    expect(start().ok).toBe(true)
    for (const n of Object.keys(given)) expect(fx.spawnEnvs[0], n).not.toHaveProperty(n)
    expect(fx.spawnEnvs[0]!.SVC_SETTING).toBe("kept")
  })
})

describe("startAppServiceProcess: singleAttempt (on-demand activation)", () => {
  const exits: Array<{ sessionId: string; deliberate: boolean }> = []
  // Own service name: the module-level supervisor registry is shared by the
  // keep-alive tests above, which leave their `web` runners registered.
  const SERVICE: AppService = { name: "single-web", command: "node", args: ["server.js"] }
  const singleAttempt = { onExit: (info: { sessionId: string; deliberate: boolean }) => void exits.push(info) }
  afterEach(() => void (exits.length = 0))

  it("reports an unexpected exit once, and never schedules a restart", () => {
    const { fx, start } = startFixture({ singleAttempt, service: SERVICE })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    const id = res.handle.sessionId
    fx.exit(0, 1)
    expect(exits).toEqual([{ sessionId: id, deliberate: false }])
    expect(fx.restarts).toEqual([])
    expect(fx.spawned).toHaveLength(1)
    expect(fx.errors).toEqual([])
  })

  it("does not take the supervisor slot of <appId>:<name>", async () => {
    const { start } = startFixture({ singleAttempt, service: SERVICE })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    expect(isAppServiceSupervised(APP_ID, SERVICE.name)).toBe(false)
    expect(await stopAppServiceSupervisor(APP_ID, SERVICE.name)).toBe(false)
    // ...so a host can hold it without the runner stopping it.
    const host = { sessionId: "", pid: undefined, startTicks: undefined, disposed: false, stop: async () => undefined }
    const unregister = registerAppServiceSupervisor(APP_ID, SERVICE.name, host)
    expect(isAppServiceSupervised(APP_ID, SERVICE.name)).toBe(true)
    unregister()
    expect(isAppServiceSupervised(APP_ID, SERVICE.name)).toBe(false)
  })

  it("stop() is not an exit: onExit stays silent", async () => {
    const { fx, start } = startFixture({ singleAttempt, service: SERVICE })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    await res.handle.stop()
    fx.exit(0, 143)
    expect(exits).toEqual([])
  })

  it("flags an operator kill of the row as deliberate", () => {
    const { fx, start } = startFixture({ singleAttempt, service: SERVICE })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    const id = res.handle.sessionId
    expect(fx.registry.kill(id, "SIGTERM", "operator-stopped")).toBe(true)
    fx.exit(0, 143)
    expect(exits).toEqual([{ sessionId: id, deliberate: true }])
  })

  it("reports a spawn error (ENOENT) as an exit", () => {
    const { fx, start } = startFixture({ singleAttempt, service: SERVICE })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    fx.spawned[0]!.child.emit("error", new Error("spawn node ENOENT"))
    expect(exits).toHaveLength(1)
    expect(fx.restarts).toEqual([])
  })
})

describe("the daemon log says why a service died", () => {
  const warnings: string[] = []
  beforeEach(() => {
    warnings.length = 0
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warnings.push(args.join(" ")))
  })
  afterEach(() => vi.restoreAllMocks())

  async function runToExit(
    name: string,
    script: string,
    opts: Partial<Parameters<typeof startAppServiceProcess>[0]> = {},
  ): Promise<string> {
    const res = startAppServiceProcess({
      registry: createSessionsRegistry({ persist: false }),
      appId: APP_ID,
      dir: tmpdir(),
      service: { name, command: process.execPath, args: ["-e", script] },
      restart: { maxAttempts: 1 },
      ...opts,
    })
    if (!res.ok) throw new Error(res.error)
    const report = (): string | undefined => warnings.find(w => w.includes(`:${name}" exited`))
    await vi.waitFor(() => expect(report()).toBeDefined(), { timeout: 10_000, interval: 20 })
    return report()!
  }

  it("reports the exit code and the last stderr lines, and the give-up names the last exit", async () => {
    const report = await runToExit("why-code", "console.error('cannot open the database'); process.exitCode = 7")
    expect(report).toContain(`service "${APP_ID}:why-code" exited (code 7)`)
    expect(report).toContain("  | cannot open the database")
    expect(warnings.find(w => w.includes("gave up"))).toContain("last exit: code 7")
  }, 15_000)

  it("reports the signal that killed the service", async () => {
    expect(await runToExit("why-signal", "process.kill(process.pid, 'SIGKILL')")).toContain("exited (signal SIGKILL)")
  }, 15_000)

  it("reports a command that cannot be spawned", async () => {
    const report = await runToExit("why-enoent", "", { service: { name: "why-enoent", command: "no-such-command-here" } })
    expect(report).toContain("spawn no-such-command-here ENOENT")
  }, 15_000)

  it("reports the exit of an on-demand attempt too", async () => {
    const report = await runToExit("why-single", "console.error('port refused'); process.exitCode = 3", {
      singleAttempt: { onExit: () => undefined },
    })
    expect(report).toContain("(code 3)")
    expect(report).toContain("port refused")
  }, 15_000)

  it("still reports when a descendant keeps stderr open", async () => {
    const script =
      "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 'ignore', 'inherit'] }).unref();" +
      "console.error('parent gone'); process.exitCode = 4"
    const started = Date.now()
    expect(await runToExit("why-held", script)).toContain("parent gone")
    expect(Date.now() - started).toBeLessThan(2_900)
  }, 15_000)

  it("never shows the output of a service that receives credentials", async () => {
    const report = await runToExit("why-quiet", "console.error('private text'); process.exitCode = 5", { suppressOutput: true })
    expect(report).toContain("(code 5); stderr not captured")
    expect(warnings.join("\n")).not.toContain("private text")
  }, 15_000)

  it("says nothing when the service is stopped on purpose", async () => {
    const { fx, start } = startFixture({ service: { name: "why-stopped", command: "node" } })
    const res = start()
    if (!res.ok) throw new Error(res.error)
    await res.handle.stop()
    fx.exit(0, 143)
    expect(warnings).toEqual([])
  })

  it("bounds the text to its last lines", async () => {
    const report = await runToExit(
      "why-long",
      "for (let i = 0; i < 5000; i++) console.error('line ' + i); console.error('x'.repeat(5000)); console.error('the end')",
    )
    expect(report).toContain("  | the end")
    expect(report).not.toContain("line 100\n")
    expect(report.split("\n")).toHaveLength(21)
    expect(report.length).toBeLessThan(7_000)
  }, 15_000)

  it("masks secrets: values of the environment, known shapes, credentials in a URL", async () => {
    const script =
      "console.error('env ' + process.env.MY_SERVICE_TOKEN);" +
      "console.error('Authorization: Bearer abcdefghijklmnop');" +
      "console.error('connect postgres://admin:hunter2@db.local/main');" +
      "console.error('\\x1b[31mfatal\\x1b[0m'); process.exitCode = 1"
    const report = await runToExit("why-secret", script, { env: { MY_SERVICE_TOKEN: "plain-looking-value" } })
    for (const secret of ["plain-looking-value", "abcdefghijklmnop", "hunter2"]) expect(report).not.toContain(secret)
    expect(report).toContain("db.local/main")
    expect(report).toContain("  | fatal")
  }, 15_000)

  it("shows no piece of a secret whose start fell out of the kept text", () => {
    expect(stderrTailLines("rest-of-a-token\nthe reason", {}, true)).toEqual(["the reason"])
    expect(stderrTailLines("cut\nMIIkeybody\n-----END PRIVATE KEY-----\nthe reason", {}, true)).toEqual(["[redacted]", "the reason"])
    expect(stderrTailLines("one endless line", {}, true)).toEqual([])
  })

  it("masks a password variable, and a long value under any name, but keeps paths readable", () => {
    const env = { DB_PASS: "hunter2", MYSQL_PWD: "s3same", LICENSE: "abcd-efgh-ijkl-mnop", PWD: "/srv/apps/some-long-directory" }
    const text = "pass hunter2\npwd s3same\nlicense abcd-efgh-ijkl-mnop\nat /srv/apps/some-long-directory/server.js:3"
    expect(stderrTailLines(text, env)).toEqual([
      "pass <redacted>",
      "pwd <redacted>",
      "license <redacted>",
      "at /srv/apps/some-long-directory/server.js:3",
    ])
  })

  it("masks what is left of a multi-line secret or of a private key after a cut", () => {
    const env = { SIGNING_KEY: "first-part\nsecond-part\nthird-part" }
    expect(stderrTailLines("cut\nsecond-part\nthird-part\nthe reason", env, true)).toEqual(["<redacted>", "<redacted>", "the reason"])
    const body = `${"A1b/".repeat(16)}\n${"C2d+".repeat(16)}\nshortEnd==`
    expect(stderrTailLines(`cut\n${body}\nthe reason`, {}, true)).toEqual(["[redacted]", "the reason"])
    // Text between a cut key and a later whole one is kept.
    const whole = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"
    expect(stderrTailLines(`cut\nabc\n-----END PRIVATE KEY-----\nthe reason\n${whole}`, {}, true)).toEqual(["[redacted]", "the reason", "[redacted]"])
  })

  it("stops following stderr once the report is written, even if the pipe stays open", async () => {
    const child = fakeChild(FAKE_PID_BASE)
    const stderr = new PassThrough()
    ;(child as { stderr: unknown }).stderr = stderr
    const before = ["data", "end", "close"].map(e => stderr.listenerCount(e))
    const report = trackServiceStderr(child, {})
    stderr.write("the reason\n")
    const message = await new Promise<string>(resolve => report("exited", resolve))
    expect(message).toContain("  | the reason")
    expect(["data", "end", "close"].map(e => stderr.listenerCount(e))).toEqual(before)
  })
})
