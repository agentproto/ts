import { afterEach, describe, expect, it, vi } from "vitest"
import {
  chooseStopVictim,
  rankStopVictims,
  createCriticalWatch,
  createMemoryGuard,
  getMemoryGuard,
  isCritical,
  MEMORY_GUARD_DEFAULTS,
  parseMeminfo,
  resolveMemoryGuardConfig,
  type MemoryGuardConfig,
  type MeminfoReading,
} from "../memory-guard.js"
import { startMemoryGuard } from "../memory-guard-wiring.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { spawnFailureHeaders } from "../../http/http-spawn-args.js"
import { evaluateSpawnAdmission } from "../../action-hooks/spawn-admission.js"

const cfg = (over: Partial<MemoryGuardConfig> = {}): MemoryGuardConfig => ({
  ...MEMORY_GUARD_DEFAULTS,
  admission: true,
  criticalStop: true,
  ...over,
})
const reading = (availableMb: number, totalMb = 8000): MeminfoReading => ({ totalMb, availableMb, swapTotalMb: 0, swapFreeMb: 0 })

const MEMINFO = `MemTotal:        8147580 kB
MemFree:          212344 kB
MemAvailable:    6291456 kB
SwapTotal:             0 kB
SwapFree:              0 kB
`

describe("parseMeminfo", () => {
  it("reads MemTotal / MemAvailable and a swapless host", () => {
    const r = parseMeminfo(MEMINFO)!
    expect(Math.round(r.totalMb)).toBe(7957)
    expect(r.availableMb).toBe(6144)
    expect(r.swapTotalMb).toBe(0)
  })
  it("returns undefined without MemAvailable", () => {
    expect(parseMeminfo("MemTotal: 1 kB\n")).toBeUndefined()
  })
})

describe("resolveMemoryGuardConfig", () => {
  it("is fully off by default", () => {
    const c = resolveMemoryGuardConfig({})
    expect(c.admission).toBe(false)
    expect(c.criticalStop).toBe(false)
  })
  it("turns each part on separately and reads numbers", () => {
    const c = resolveMemoryGuardConfig({
      AGENTPROTO_MEMORY_GUARD_CRITICAL_STOP: "1",
      AGENTPROTO_MEMORY_GUARD_CRITICAL_MB: "900",
      AGENTPROTO_MEMORY_GUARD_MAX_LIVE: "5",
      AGENTPROTO_MEMORY_GUARD_FLOOR_MB: "nope",
    })
    expect(c).toMatchObject({ admission: false, criticalStop: true, criticalMb: 900, maxLiveSessions: 5, floorMb: MEMORY_GUARD_DEFAULTS.floorMb })
  })
})

describe("spawn admission with reservations", () => {
  it("12 spawns requested in the same instant on an 8 GB host: only what fits is accepted, the rest is deferred", () => {
    // 6144 MB available, floor 1536, 600 MB reserved per accepted spawn: 8 fit (6144 - 7*600 = 1944 >= 1536; 9th: 1344 < 1536)
    const guard = createMemoryGuard({ config: cfg(), read: () => reading(6144) })
    const verdicts = Array.from({ length: 12 }, () => guard.admit(0))
    expect(verdicts.filter(v => v.ok)).toHaveLength(8)
    const refused = verdicts.filter(v => !v.ok)
    expect(refused).toHaveLength(4)
    expect(refused[0]).toMatchObject({ code: "capacity_low_memory", retryAfterMs: 15_000, availableMb: 6144, reservedMb: 4800, floorMb: 1536 })
    expect(refused[0]!.ok === false && refused[0]!.message).toMatch(/4800 MB already reserved/)
  })

  it("without reservations all 12 would have passed on the same reading (what the bug looked like)", () => {
    const guard = createMemoryGuard({ config: cfg({ reservePerSpawnMb: 0 }), read: () => reading(6144) })
    expect(Array.from({ length: 12 }, () => guard.admit(0)).every(v => v.ok)).toBe(true)
  })

  it("release gives the share back; the TTL expires an unsettled one", () => {
    let t = 0
    const guard = createMemoryGuard({ config: cfg({ reserveTtlMs: 1000 }), read: () => reading(2400), now: () => t })
    const first = guard.admit(0)
    const second = guard.admit(0)
    expect([first.ok, second.ok]).toEqual([true, true]) // 2400 then 1800 are both >= 1536
    expect(guard.admit(0).ok).toBe(false) // 1200 < 1536
    if (first.ok) first.release()
    expect(guard.reservedMb()).toBe(600)
    expect(guard.admit(0).ok).toBe(true) // the released share is usable again
    t = 1001
    expect(guard.reservedMb()).toBe(0) // the unsettled ones expired
  })

  it("defers on the live-session cap", () => {
    const guard = createMemoryGuard({ config: cfg({ maxLiveSessions: 2 }), read: () => reading(7000) })
    const v = guard.admit(2)
    expect(v).toMatchObject({ ok: false, code: "capacity_live_sessions", liveSessions: 2, maxLiveSessions: 2 })
    expect(guard.admit(1).ok).toBe(true)
  })

  it("fails open when memory cannot be read (not Linux)", () => {
    const guard = createMemoryGuard({ config: cfg(), read: () => undefined })
    expect(guard.admit(0).ok).toBe(true)
  })

  it("the capacity stage of spawn admission yields a `defer` decision", () => {
    const a = evaluateSpawnAdmission({
      stage: "capacity",
      deferred: { code: "capacity_low_memory", message: "m", retryAfterMs: 5, details: {} },
    })
    expect(a.decision).toMatchObject({ outcome: "defer", code: "capacity_low_memory", retryAfterMs: 5 })
    expect(evaluateSpawnAdmission({ stage: "capacity" }).decision).toEqual({ outcome: "allow" })
  })
})

describe("critical stage", () => {
  it("is critical at the level, and when the drain rate reaches it within the projection window", () => {
    const c = { criticalMb: 768, projectSec: 10 }
    expect(isCritical(c, { availableMb: 700, at: 1000 })).toBe(true)
    expect(isCritical(c, { availableMb: 3000, at: 1000 })).toBe(false)
    // 1300 MB lost in 30 s = 43 MB/s: 1700 MB left is 1700 - 433 = 1267 > 768, not yet; 1100 left: 1100 - 433 = 667 <= 768
    expect(isCritical(c, { availableMb: 1700, at: 30_000 }, { availableMb: 3000, at: 0 })).toBe(false)
    expect(isCritical(c, { availableMb: 1100, at: 30_000 }, { availableMb: 2400, at: 0 })).toBe(true)
    // memory coming back is never critical on projection
    expect(isCritical(c, { availableMb: 1100, at: 30_000 }, { availableMb: 900, at: 0 })).toBe(false)
  })

  it("picks a leaf child, biggest tree first, never a root or a supervisor or a keep-alive session", () => {
    const live = [
      { id: "brain", pid: 1 },
      { id: "mid", parentSessionId: "brain", pid: 2 },
      { id: "leaf-a", parentSessionId: "mid", pid: 3, startedAt: "2026-12-29T00:00:00Z" },
      { id: "leaf-b", parentSessionId: "mid", pid: 4, startedAt: "2026-12-29T00:01:00Z" },
      { id: "pinned", parentSessionId: "brain", pid: 5, keepAlive: true },
    ]
    expect(chooseStopVictim(live, new Map([[3, 900], [4, 100]]))!.id).toBe("leaf-a")
    expect(chooseStopVictim(live)!.id).toBe("leaf-b") // sizes unknown: newest first
    expect(chooseStopVictim([{ id: "brain" }, { id: "x", parentSessionId: "gone" }])).toBeUndefined()
  })

  it("a missing or unparsable startedAt sorts last, ties break on id (no NaN ordering)", () => {
    const live = [
      { id: "root" },
      { id: "b", parentSessionId: "root" },
      { id: "a", parentSessionId: "root", startedAt: "not a date" },
      { id: "c", parentSessionId: "root", startedAt: "2026-12-29T00:00:00Z" },
      { id: "d", parentSessionId: "root", startedAt: "2026-12-29T00:05:00Z" },
    ]
    expect(rankStopVictims(live).map(s => s.id)).toEqual(["d", "c", "a", "b"])
  })

  it("walks the ranking: a refused row does not block the next one", async () => {
    const tried: string[] = []
    const watch = createCriticalWatch({
      config: cfg(),
      read: () => reading(300),
      listLive: () => [
        { id: "root" },
        { id: "gone", parentSessionId: "root", startedAt: "2026-12-29T00:05:00Z" },
        { id: "ok", parentSessionId: "root", startedAt: "2026-12-29T00:01:00Z" },
      ],
      stop: id => (tried.push(id), id === "ok"),
      notifySupervisor: () => {},
    })
    expect(await watch.tick()).toEqual({ critical: true, stopped: "ok" })
    expect(tried).toEqual(["gone", "ok"])
  })

  it("only running rows are offered to the critical stop (a starting row is not stoppable)", async () => {
    vi.useFakeTimers()
    const reg = createSessionsRegistry({ persist: false })
    const parent = reg.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: { sessionId: "p", async *send() {}, async cancel() {}, async close() {} }, adapterSlug: "fake" })
    const child = reg.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: { sessionId: "c", async *send() {}, async cancel() {}, async close() {} }, adapterSlug: "fake", parentSessionId: parent.id })
    reg.get(child.id)!.status = "starting"
    const stopGuard = startMemoryGuard({ registry: reg, config: cfg({ admission: false, intervalMs: 1000 }), read: () => reading(200), log: () => {} })
    await vi.advanceTimersByTimeAsync(3000)
    stopGuard()
    expect(reg.get(child.id)!.status).toBe("starting")
    vi.useRealTimers()
    reg.shutdown()
  })

  it("one stop per tick, supervisor told with the reason, cool-down respected", async () => {
    let t = 0
    let avail = 4000
    const stopped: string[] = []
    const told: Array<[string, string]> = []
    const watch = createCriticalWatch({
      config: cfg({ cooldownMs: 20_000 }),
      read: () => reading(avail),
      now: () => t,
      listLive: () => [
        { id: "brain" },
        { id: "c1", label: "audit-1", parentSessionId: "brain", pid: 11 },
        { id: "c2", label: "audit-2", parentSessionId: "brain", pid: 12 },
      ],
      rssByPid: async () => new Map([[11, 100], [12, 2000]]),
      stop: id => (stopped.push(id), true),
      notifySupervisor: (p, text) => told.push([p, text]),
    })
    expect(await watch.tick()).toEqual({ critical: false })
    avail = 500
    t = 3000
    expect(await watch.tick()).toEqual({ critical: true, stopped: "c2" })
    expect(told).toHaveLength(1)
    expect(told[0]![0]).toBe("brain")
    expect(told[0]![1]).toMatch(/audit-2 \(session c2\).*500 MB available.*Re-prompt it to resume/)
    t = 6000
    expect(await watch.tick()).toEqual({ critical: true }) // still critical, inside the cool-down
    expect(stopped).toEqual(["c2"])
    t = 24_000
    expect((await watch.tick()).stopped).toBe("c2") // after the cool-down (same fake list)
  })

  it("reads nothing but the injected meminfo reader (no process spawn before critical)", async () => {
    const rss = vi.fn(async () => new Map<number, number>())
    const watch = createCriticalWatch({
      config: cfg(),
      read: () => reading(6000),
      listLive: () => [],
      rssByPid: rss,
      stop: () => true,
      notifySupervisor: () => {},
    })
    await watch.tick()
    expect(rss).not.toHaveBeenCalled()
  })
})

describe("daemon wiring + registry", () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const fake = (): AgentSessionLike => ({
    sessionId: "x",
    async *send() {},
    async cancel() {},
    async close() {},
  })

  it("does nothing at all when both options are off", () => {
    const reg = createSessionsRegistry({ persist: false })
    const stop = startMemoryGuard({ registry: reg, config: cfg({ admission: false, criticalStop: false }), log: () => {} })
    expect(getMemoryGuard()).toBeUndefined()
    stop()
    reg.shutdown()
  })

  it("stops a WORKING child (history kept, resumable), tells the supervisor, leaves the supervisor alone", async () => {
    vi.useFakeTimers()
    const reg = createSessionsRegistry({ persist: false })
    const parent = reg.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fake(), adapterSlug: "fake" })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fake(),
      adapterSlug: "fake",
      parentSessionId: parent.id,
    })
    reg.get(child.id)!.busy = true // mid-turn: the idle reaper would refuse this
    expect(reg.reapIdle(child.id, 0, "guard-reaped")).toBe(false)

    const send = vi.spyOn(reg, "sendMessage")
    let avail = 5000
    const stopGuard = startMemoryGuard({
      registry: reg,
      config: cfg({ admission: false, intervalMs: 1000 }),
      read: () => reading(avail),
      log: () => {},
    })
    await vi.advanceTimersByTimeAsync(2000)
    expect(reg.get(child.id)!.status).toBe("running") // memory fine: nothing happens
    avail = 300
    await vi.advanceTimersByTimeAsync(2000)
    stopGuard()

    const after = reg.get(child.id)!
    expect(after.status).toBe("killed")
    expect(after.endedReason).toBe("memory-guard-stopped")
    expect(reg.get(parent.id)!.status).toBe("running")
    expect(send).toHaveBeenCalledTimes(1)
    const msg = send.mock.calls[0]![0]
    expect(msg.to).toBe(parent.id)
    expect(msg.text).toMatch(/stopped because free memory was critical.*300 MB available/)
    reg.shutdown()
  })
})

describe("Retry-After on a capacity deferral", () => {
  it("is whole seconds on a 503 capacity_deferred and absent otherwise", () => {
    expect(spawnFailureHeaders(503, { error: "capacity_deferred", retryAfterMs: 15_000 })).toEqual({ "retry-after": "15" })
    expect(spawnFailureHeaders(503, { error: "capacity_deferred", retryAfterMs: 400 })).toEqual({ "retry-after": "1" })
    expect(spawnFailureHeaders(503, { error: "sandbox_egress_all_cooling" })).toEqual({})
    expect(spawnFailureHeaders(409, { error: "capacity_deferred", retryAfterMs: 1000 })).toEqual({})
  })
})
