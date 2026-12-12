import { describe, it, expect } from "vitest"
import {
  planOrphanReap,
  reapOrphans,
  type OrphanReapDeps,
} from "../host/reap-orphans.js"
import type { OrphanGroup, ProcessDetail } from "../host/process-stats.js"

function group(rootPid: number, pids: number[], over: Partial<OrphanGroup> = {}): OrphanGroup {
  return {
    pid: rootPid,
    command: "camofox-ondemand",
    elapsedSec: 7200,
    cpuPercent: 75,
    rssBytes: 1024 * 1024,
    procCount: pids.length,
    topCommands: [],
    reason: "adapter-config marker in command line",
    ...over,
    processes: pids.map((pid): ProcessDetail => ({
      pid,
      ppid: pid === rootPid ? 1 : rootPid,
      command: "camofox-ondemand",
      args: `node /Users/x/.agentproto/bureau-chrome-attach/camofox-ondemand/ondemand.js #${pid}`,
      rssBytes: 1024,
      cpuPercent: 10,
      elapsedSec: 7200,
    })),
  }
}

function makeDeps(plan: OrphanGroup[]): {
  deps: OrphanReapDeps
  alive: Set<number>
  signals: Array<{ pid: number; signal: string }>
  logs: Array<Record<string, unknown>>
  refresh: (groups: OrphanGroup[]) => void
} {
  let current = plan
  const alive = new Set(plan.flatMap(g => (g.processes ?? []).map(p => p.pid)))
  const signals: Array<{ pid: number; signal: string }> = []
  const logs: Array<Record<string, unknown>> = []
  const deps: OrphanReapDeps = {
    orphans: async () => current,
    kill: (pid, signal) => {
      signals.push({ pid, signal })
      // TERM is ignored by pid 2, to exercise the SIGKILL escalation.
      if (signal === "SIGTERM" && pid === 11) return
      alive.delete(pid)
    },
    alive: pid => alive.has(pid),
    sleep: async () => {},
    log: async record => {
      logs.push(record)
    },
  }
  return { deps, alive, signals, logs, refresh: groups => (current = groups) }
}

describe("planOrphanReap", () => {
  it("flattens each orphan group to its root and every pid, largest first", () => {
    const plan = planOrphanReap([
      group(10, [10, 11], { rssBytes: 10 }),
      group(20, [20], { rssBytes: 99 }),
    ])
    expect(plan.map(p => p.rootPid)).toEqual([20, 10])
    expect(plan.find(p => p.rootPid === 10)!.pids).toEqual([10, 11])
  })
})

describe("reapOrphans", () => {
  it("a dry run returns the plan and signals nothing", async () => {
    const { deps, signals } = makeDeps([group(10, [10, 11])])
    const result = await reapOrphans({ apply: false, reason: "", by: "operator" }, deps)
    expect(result.applied).toBe(false)
    expect(result.candidates.map(c => c.rootPid)).toEqual([10])
    expect(signals).toEqual([])
  })

  it("apply without a whitelist refuses and signals nothing", async () => {
    const { deps, signals, logs } = makeDeps([group(10, [10])])
    const result = await reapOrphans({ apply: true, reason: "host saturated", by: "operator" }, deps)
    expect(result.ok).toBe(false)
    expect(result.outcomes).toBeUndefined()
    expect(result.message).toContain("whitelist")
    expect(signals).toEqual([])
    expect(logs).toHaveLength(1)
  })

  it("apply requires a reason", async () => {
    const { deps, signals } = makeDeps([group(10, [10])])
    const result = await reapOrphans({ apply: true, roots: [10], reason: "  ", by: "operator" }, deps)
    expect(result.ok).toBe(false)
    expect(result.message).toContain("reason")
    expect(signals).toEqual([])
  })

  it("kills exactly the whitelisted group, SIGTERM then SIGKILL for a survivor", async () => {
    const { deps, signals, logs } = makeDeps([group(10, [10, 11])])
    const result = await reapOrphans(
      { apply: true, roots: [10], reason: "host saturated", by: "sess_x", graceMs: 500 },
      deps,
    )
    expect(result.ok).toBe(true)
    expect(result.applied).toBe(true)
    expect(result.outcomes).toEqual([{ rootPid: 10, pids: [10, 11], signal: "SIGKILL", exited: true }])
    expect(signals).toContainEqual({ pid: 10, signal: "SIGTERM" })
    expect(signals).toContainEqual({ pid: 11, signal: "SIGTERM" })
    expect(signals).toContainEqual({ pid: 11, signal: "SIGKILL" })
    expect(logs[0]).toMatchObject({ by: "sess_x", ok: true, applied: true })
  })

  it("refuses a pid that is no longer an orphan on the fresh re-check", async () => {
    const { deps, signals, refresh } = makeDeps([group(10, [10])])
    // Between the dry run and apply, the process got claimed by a live session.
    refresh([])
    const result = await reapOrphans({ apply: true, roots: [10], reason: "cleanup", by: "operator" }, deps)
    expect(result.ok).toBe(false)
    expect(result.refusals?.[0]).toMatchObject({ rootPid: 10, code: "not-found" })
    expect(signals).toEqual([])
  })

  it("refuses a pid that is not in the orphan plan at all", async () => {
    const { deps, signals } = makeDeps([group(10, [10])])
    const result = await reapOrphans({ apply: true, roots: [999], reason: "cleanup", by: "operator" }, deps)
    expect(result.refusals?.[0]).toMatchObject({ rootPid: 999, code: "not-found" })
    expect(signals).toEqual([])
  })
})
