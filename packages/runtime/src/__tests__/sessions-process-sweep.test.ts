/**
 * Ending a session takes down every process it left running: a grandchild
 * still attached under a command session's shell, and one the shell had
 * already detached (reparented to init, found again by the
 * `AGENTPROTO_SESSION_ID` marker it inherited), both ignoring SIGTERM. Covers
 * the explicit stop (`kill`), the idle reaper (`reapIdle`) and the daemon
 * shutdown (`shutdown`, synchronous), plus the pure selection rules.
 */

import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import type { ProcRow } from "../host/process-stats.js"
import {
  hiddenRootDescendants,
  selectSessionProcesses,
  sessionMarkerFrom,
  sweepEnvCandidates,
} from "../sessions/process-sweep.js"

const posix = process.platform !== "win32"

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
  // A SIGKILLed child of init can linger as a zombie for a moment: not alive.
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
  return ps.status === 0 && !ps.stdout.trim().startsWith("Z")
}

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (pred()) return true
    await new Promise(r => setTimeout(r, 50))
  }
  return pred()
}

async function readPid(file: string): Promise<number> {
  let pid = 0
  await waitFor(() => {
    try {
      pid = Number(readFileSync(file, "utf8").trim())
    } catch {
      pid = 0
    }
    return pid > 0
  }, 5000)
  if (!(pid > 0)) throw new Error(`no pid written to ${file}`)
  return pid
}

/** A node process that ignores SIGTERM, like a dev server or watcher that
 *  traps it. Node, not `sleep`: macOS hides the environment of Apple-signed
 *  binaries, and the leftovers this is about (vite, esbuild, tsx) are not. */
const SLEEPER_JS = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"

/** A sleeper started from a subshell that exits right away: reparented to
 *  init before the session ever ends, the way `cmd > log 2>&1 &` from an
 *  agent's shell leaves a dev server behind. */
function detachedSleeperScript(pidFile: string): string {
  return `( "${process.execPath}" -e "${SLEEPER_JS}" >/dev/null 2>&1 & echo $! > '${pidFile}' )`
}

function idleAgentSession(): AgentSessionLike {
  return {
    sessionId: "idle-session",
    // eslint-disable-next-line require-yield
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

describe.skipIf(!posix)("ending a session stops every process it left behind", () => {
  let tmp: string
  const started: number[] = []

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "session-sweep-"))
  })
  afterEach(() => {
    for (const pid of started.splice(0)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already gone, which is the point
      }
    }
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  /** Start, as session `sessionId` would have, a detached SIGTERM-ignoring
   *  sleeper carrying the session's env marker. */
  async function leaveDetachedSleeper(sessionId: string, name: string): Promise<number> {
    const pidFile = join(tmp, `${name}.pid`)
    const sh = spawn("sh", ["-c", detachedSleeperScript(pidFile)], {
      env: { ...process.env, AGENTPROTO_SESSION_ID: sessionId },
      stdio: "ignore",
    })
    await new Promise(r => sh.once("exit", r))
    const pid = await readPid(pidFile)
    started.push(pid)
    expect(isAlive(pid)).toBe(true)
    return pid
  }

  it("kill() of a command session reaps an attached and a detached grandchild that ignore SIGTERM", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const attachedFile = join(tmp, "attached.pid")
    const detachedFile = join(tmp, "detached.pid")
    const script = [
      detachedSleeperScript(detachedFile),
      `( trap '' TERM; exec sleep 120 ) >/dev/null 2>&1 & echo $! > '${attachedFile}'`,
      // The shell itself ignores SIGTERM too, like a package-manager wrapper.
      "trap '' TERM",
      "wait",
    ].join("\n")
    const desc = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["sh", "-c", script],
      cwd: tmp,
    })
    const attached = await readPid(attachedFile)
    const detached = await readPid(detachedFile)
    started.push(attached, detached, desc.pid as number)

    expect(registry.kill(desc.id)).toBe(true)

    expect(await waitFor(() => !isAlive(detached), 8000)).toBe(true)
    expect(await waitFor(() => !isAlive(attached), 8000)).toBe(true)
    expect(await waitFor(() => !isAlive(desc.pid as number), 8000)).toBe(true)
    registry.shutdown()
  }, 20_000)

  it("kill() reaps a detached sh wrapper and the node child under it", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgentSession(),
      adapterSlug: "fake",
    })
    const wrapper = join(tmp, "wrapper.sh")
    const childFile = join(tmp, "child.pid")
    const wrapperFile = join(tmp, "wrapper.pid")
    writeFileSync(
      wrapper,
      ["trap '' TERM", `"$NODE_BIN" -e "$SLEEPER_JS" &`, `echo $! > "$CHILD_PID_FILE"`, "wait", ""].join("\n"),
    )
    const sh = spawn("sh", ["-c", `( sh '${wrapper}' >/dev/null 2>&1 & echo $! > '${wrapperFile}' )`], {
      env: {
        ...process.env,
        AGENTPROTO_SESSION_ID: desc.id,
        NODE_BIN: process.execPath,
        SLEEPER_JS,
        CHILD_PID_FILE: childFile,
      },
      stdio: "ignore",
    })
    await new Promise(r => sh.once("exit", r))
    const wrapperPid = await readPid(wrapperFile)
    const childPid = await readPid(childFile)
    started.push(wrapperPid, childPid)

    expect(registry.kill(desc.id)).toBe(true)

    expect(await waitFor(() => !isAlive(childPid), 8000)).toBe(true)
    expect(await waitFor(() => !isAlive(wrapperPid), 8000)).toBe(true)
    registry.shutdown()
  }, 20_000)

  it("kill() of an agent session reaps what its shell detached, and nothing of another session", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgentSession(),
      adapterSlug: "fake",
    })
    const mine = await leaveDetachedSleeper(desc.id, "mine")
    const other = await leaveDetachedSleeper("sess_someone_else", "other")

    expect(registry.kill(desc.id)).toBe(true)

    expect(await waitFor(() => !isAlive(mine), 8000)).toBe(true)
    expect(isAlive(other)).toBe(true)
    registry.shutdown()
  }, 20_000)

  it("reapIdle() reaps what the session detached", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgentSession(),
      adapterSlug: "fake",
    })
    const leftover = await leaveDetachedSleeper(desc.id, "reaped")

    expect(registry.reapIdle(desc.id, 60_000)).toBe(true)

    expect(await waitFor(() => !isAlive(leftover), 8000)).toBe(true)
    registry.shutdown()
  }, 20_000)

  it("shutdown() reaps every live session's leftovers before returning", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const a = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgentSession(),
      adapterSlug: "fake",
    })
    const b = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      agentSession: idleAgentSession(),
      adapterSlug: "fake",
    })
    const leftA = await leaveDetachedSleeper(a.id, "a")
    const leftB = await leaveDetachedSleeper(b.id, "b")

    registry.shutdown()

    // Synchronous: SIGKILL is already sent when shutdown() returns; only
    // init's reaping of the zombie remains.
    expect(await waitFor(() => !isAlive(leftA) && !isAlive(leftB), 2000)).toBe(true)
  }, 20_000)
})

describe("selectSessionProcesses", () => {
  const row = (pid: number, ppid: number, elapsedSec = 60, args = "x"): ProcRow => ({
    pid,
    ppid,
    uid: 501,
    rssKib: 0,
    cpuPercent: 0,
    elapsedSec,
    args,
  })
  const nowMs = 1_000_000_000

  it("takes a marked stray and its descendants, not the daemon or other sessions", () => {
    const table = [row(10, 1), row(11, 10), row(12, 11), row(20, 1), row(99, 1)]
    const picked = selectSessionProcesses({
      table,
      targets: [{ sessionId: "sess_a", endedAtMs: nowMs }],
      markers: new Map([
        [10, "sess_a"],
        [20, "sess_b"],
        [99, "sess_a"],
      ]),
      daemonPid: 99,
      nowMs,
    })
    expect([...picked.keys()].sort()).toEqual([10, 11, 12])
  })

  it("skips a marked process started after the session ended (a resumed session's own work)", () => {
    const table = [row(10, 1, 2), row(11, 1, 600)]
    const picked = selectSessionProcesses({
      table,
      targets: [{ sessionId: "sess_a", endedAtMs: nowMs - 300_000 }],
      markers: new Map([
        [10, "sess_a"],
        [11, "sess_a"],
      ]),
      daemonPid: 99,
      nowMs,
    })
    expect([...picked.keys()]).toEqual([11])
  })

  it("takes a live root's whole subtree by ancestry, marker or not", () => {
    const table = [row(99, 1), row(30, 99), row(31, 30), row(32, 31)]
    const picked = selectSessionProcesses({
      table,
      targets: [{ sessionId: "sess_a", endedAtMs: nowMs, rootPids: [30, 4242] }],
      markers: new Map(),
      daemonPid: 99,
      nowMs,
    })
    expect([...picked.keys()].sort()).toEqual([30, 31, 32])
  })
})

describe("sweepEnvCandidates", () => {
  const row = (pid: number, ppid: number, uid = 501): ProcRow => ({
    pid,
    ppid,
    uid,
    rssKib: 0,
    cpuPercent: 0,
    elapsedSec: 1,
    args: "x",
  })
  const table = [row(1, 0, 0), row(99, 1), row(30, 99), row(40, 1), row(41, 40), row(50, 1, 0)]

  it("macOS: same-uid processes reparented to launchd, outside the daemon tree", () => {
    expect(sweepEnvCandidates(table, 99, 501, "darwin")).toEqual([40])
  })

  it("Linux: every same-uid process outside the daemon tree (a subreaper may hold them)", () => {
    expect(sweepEnvCandidates(table, 99, 501, "linux")).toEqual([40, 41])
  })
})

describe("hiddenRootDescendants", () => {
  const row = (pid: number, ppid: number, uid = 501): ProcRow => ({
    pid,
    ppid,
    uid,
    rssKib: 0,
    cpuPercent: 0,
    elapsedSec: 1,
    args: "x",
  })

  it("reads below a hidden-env root only, never below a readable one or into the daemon", () => {
    const table = [row(99, 1), row(40, 1), row(41, 40), row(42, 41), row(43, 40, 0), row(50, 1), row(51, 50)]
    expect(hiddenRootDescendants(table, [40, 50], new Set([50]), 99, 501).sort()).toEqual([41, 42])
  })
})

describe("sessionMarkerFrom", () => {
  it("reads the marker from a NUL-separated /proc environ", () => {
    expect(sessionMarkerFrom("PATH=/bin\0AGENTPROTO_SESSION_ID=sess_ab12\0HOME=/h")).toBe("sess_ab12")
  })

  it("prefers the environment over a command line that mentions a marker (ps -E order)", () => {
    expect(
      sessionMarkerFrom("env AGENTPROTO_SESSION_ID=sess_argv sh PATH=/bin AGENTPROTO_SESSION_ID=sess_env"),
    ).toBe("sess_env")
  })

  it("ignores a longer variable that merely ends with the marker name", () => {
    expect(sessionMarkerFrom("X_AGENTPROTO_SESSION_ID=sess_no PATH=/bin")).toBeUndefined()
  })
})
