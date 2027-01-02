/**
 * Unit tests for cron-scheduler.ts.
 *
 * Covers:
 *   - create() validates schedule / rejects bad expression
 *   - run() records lastResult
 *   - one-shot deactivation after run()
 *   - delete() including unknown-id error
 *   - persistence round-trip (load → mutate → save → reload)
 *   - allowlist rejection for command jobs
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { join } from "node:path"
import { chmodSync, statSync, mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  createCronScheduler,
  planMissedFire,
  type CronJob,
  type CronTurnObservation,
  type CronTurnObserver,
} from "../automation/cron-scheduler.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"

// ── helpers ────────────────────────────────────────────────────────

function makeDeps(workspace: string) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persistPath: join(workspace, "sessions.json") })
  return { sessionEvents, registry }
}

function makeTmpWorkspace() {
  return mkdtempSync(join(tmpdir(), "cron-test-"))
}

/** Poll a fire-and-forget read until it resolves non-null, instead of a
 *  fixed sleep-then-read — a single 20ms sleep flakes under CI load
 *  (the write genuinely hasn't landed yet), this doesn't. */
async function pollUntil<T>(read: () => Promise<T | null>, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() >= deadline) throw new Error("pollUntil timed out")
    await new Promise(res => setTimeout(res, 5))
  }
}

// ── tests ──────────────────────────────────────────────────────────

describe("CronScheduler", () => {
  let tmpDirs: string[] = []

  afterEach(() => {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true }) } catch { /* ignore */ }
    }
    tmpDirs = []
  })

  it("updates and pauses a job without changing it after invalid input", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const scheduler = createCronScheduler({ ...makeDeps(workspace), workspace })
    try {
      const job = await scheduler.create({ schedule: "* * * * *", action: { kind: "command", command: "echo" } })
      const paused = await scheduler.update(job.id, { active: false, label: "paused", schedule: "0 9 * * *" })
      expect(paused).toMatchObject({ active: false, finished: false, label: "paused", schedule: "0 9 * * *" })
      expect(paused.nextRunAt).toBeUndefined()
      await expect(scheduler.update(job.id, { schedule: "invalid schedule" })).rejects.toThrow()
      expect(scheduler.get(job.id)?.schedule).toBe("0 9 * * *")
      const resumed = await scheduler.update(job.id, { active: true, action: { kind: "command", command: "pwd" } })
      expect(resumed.active).toBe(true)
      expect(resumed.nextRunAt).toBeTruthy()
      expect(resumed.action).toEqual({ kind: "command", command: "pwd" })
    } finally {
      scheduler.shutdown()
    }
  })

  it.each(["../", tmpdir()])("rejects a command cwd outside the workspace: %s", async cwd => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const scheduler = createCronScheduler({ ...makeDeps(workspace), workspace })
    const action = { kind: "command" as const, command: "echo" }
    try {
      await expect(scheduler.create({ schedule: "* * * * *", action: { ...action, cwd } })).rejects.toThrow(/cwd escapes/)
      const job = await scheduler.create({ schedule: "* * * * *", action })
      await expect(scheduler.update(job.id, { action: { ...action, cwd } })).rejects.toThrow(/cwd escapes/)
      expect(scheduler.get(job.id)?.action).toEqual(action)
      await expect(scheduler.update(job.id, { action: { ...action, cwd: "missing" } })).rejects.toThrow(/cwd/)
    } finally {
      scheduler.shutdown()
    }
  })

  function allow(workspace: string, commands: string[]) {
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands }))
  }

  it("keeps running a stored command job whose cwd is outside the workspace, and says so", async () => {
    const workspace = makeTmpWorkspace()
    const outside = mkdtempSync(join(tmpdir(), "cron-outside-"))
    tmpDirs.push(workspace, outside)
    allow(workspace, ["echo"])
    const persistPath = join(workspace, "cron-jobs.json")
    const deps = makeDeps(workspace)
    const first = createCronScheduler({ ...deps, workspace, persistPath })
    const job = await first.create({ schedule: "0 0 1 1 *", action: { kind: "command", command: "echo", args: ["hi"] } })
    first.shutdown()
    // A job saved before the workspace check existed.
    const stored = JSON.parse(readFileSync(persistPath, "utf8")) as { id: string; action: { cwd?: string } }[]
    for (const entry of stored) entry.action.cwd = outside
    writeFileSync(persistPath, JSON.stringify(stored))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const scheduler = createCronScheduler({ ...deps, workspace, persistPath })
    try {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(job.id))
      const { result } = await scheduler.run(job.id)
      expect(result).toMatchObject({ ok: true })
      // Pausing or renaming still works; a new outside cwd is still refused.
      await expect(scheduler.update(job.id, { label: "renamed" })).resolves.toMatchObject({ label: "renamed" })
      await expect(
        scheduler.update(job.id, { action: { kind: "command", args: ["again"] } }),
      ).resolves.toMatchObject({ action: { args: ["again"], cwd: outside } })
      await expect(
        scheduler.update(job.id, { action: { kind: "command", command: "echo", cwd: tmpdir() } }),
      ).rejects.toThrow(/cwd escapes/)
    } finally {
      warn.mockRestore()
      scheduler.shutdown()
    }
  })

  it("boots with a persisted job that has no action, and refuses a link that leads out of the workspace", async () => {
    const workspace = makeTmpWorkspace()
    const outside = mkdtempSync(join(tmpdir(), "cron-outside-"))
    tmpDirs.push(workspace, outside)
    allow(workspace, ["echo"])
    symlinkSync(outside, join(workspace, "link"))
    const persistPath = join(workspace, "cron-jobs.json")
    const deps = makeDeps(workspace)
    const first = createCronScheduler({ ...deps, workspace, persistPath })
    const job = await first.create({ schedule: "0 0 1 1 *", action: { kind: "command", command: "echo" } })
    first.shutdown()
    const stored = JSON.parse(readFileSync(persistPath, "utf8")) as { action?: unknown }[]
    stored[0]!.action = { kind: "command", command: "echo", cwd: "link" }
    stored.push({ id: "cron_broken", schedule: "0 0 1 1 *", active: true, recurring: true, createdAt: "2026-01-01T00:00:00.000Z" } as never)
    writeFileSync(persistPath, JSON.stringify(stored))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const scheduler = createCronScheduler({ ...deps, workspace, persistPath })
    try {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("through a link"))
      const { result } = await scheduler.run(job.id)
      expect(result?.ok).toBe(false)
      expect(result?.summary).toMatch(/cwd escapes/)
    } finally {
      warn.mockRestore()
      scheduler.shutdown()
    }
  })

  it("marks the cron:failed event unaddressed when an onFailure command job has nobody to tell", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    allow(workspace, ["ls"])
    const deps = makeDeps(workspace)
    const events: Array<Record<string, unknown>> = []
    deps.sessionEvents.on("cron:failed", ev => events.push(ev as unknown as Record<string, unknown>))
    const scheduler = createCronScheduler({ ...deps, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        notify: "onFailure",
        action: { kind: "command", command: "ls", args: ["/nonexistent-path-for-test"] },
      })
      await scheduler.run(job.id)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ jobId: job.id, unaddressed: true })
      const told = await scheduler.create({
        schedule: "0 0 1 1 *",
        notify: "onFailure",
        notifyTo: "sess_someone",
        action: { kind: "command", command: "ls", args: ["/nonexistent-path-for-test"] },
      })
      await scheduler.run(told.id)
      // A session that does not exist is nobody either.
      expect(events[1]).toMatchObject({ jobId: told.id, unaddressed: true })
    } finally {
      scheduler.shutdown()
    }
  })

  it("persists a bounded run ledger with cursor pagination and a structured spawn id", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const persistPath = join(workspace, "cron-jobs.json")
    const deps = makeDeps(workspace)
    const dispatchTool = vi.fn(async () => ({ content: [{ type: "text", text: JSON.stringify({ id: "spawned-123" }) }] }))
    const scheduler = createCronScheduler({ ...deps, workspace, persistPath, dispatchTool })
    let jobId: string
    try {
      const job = await scheduler.create({ schedule: "* * * * *", action: { kind: "agent", prompt: "hello" } })
      jobId = job.id
      for (let i = 0; i < 52; i++) await scheduler.run(job.id)
      const first = scheduler.runs({ jobId, limit: 20 })
      expect(first.runs).toHaveLength(20)
      expect(first.runs[0]).toMatchObject({ jobId, ok: true, sessionId: "spawned-123", trigger: "manual" })
      expect(first.runs[0]?.runId).toMatch(/^run_/)
      expect(first.runs[0]?.startedAt).toBeTruthy()
      expect(first.runs[0]?.endedAt).toBeTruthy()
      const second = scheduler.runs({ jobId, limit: 20, cursor: first.nextCursor })
      const third = scheduler.runs({ jobId, limit: 20, cursor: second.nextCursor })
      expect([...first.runs, ...second.runs, ...third.runs]).toHaveLength(50)
      expect(third.nextCursor).toBeUndefined()
      expect(() => scheduler.runs({ jobId, cursor: "missing" })).toThrow(/cursor/)
    } finally {
      scheduler.shutdown()
    }
    const reloaded = createCronScheduler({ ...deps, workspace, persistPath, dispatchTool })
    try {
      expect(reloaded.runs({ jobId: jobId!, limit: 100 }).runs).toHaveLength(50)
      expect(reloaded.runs({ jobId: jobId! }).runs[0]?.trigger).toBe("manual")
    } finally {
      reloaded.shutdown()
    }
  })

  it("create() — valid schedule returns a job with nextRunAt", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "* * * * *",
        recurring: true,
        action: { kind: "command", command: "echo", args: ["hi"] },
      })
      expect(job.id).toMatch(/^cron_/)
      expect(job.active).toBe(true)
      expect(job.recurring).toBe(true)
      expect(job.nextRunAt).toBeTruthy()
      // nextRunAt should be in the future
      expect(new Date(job.nextRunAt!).getTime()).toBeGreaterThan(Date.now() - 1000)
    } finally {
      scheduler.shutdown()
    }
  })

  it("create() — ownedBy sets the owner and defaults expiresAt; explicit expiresAt wins", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const owned = await scheduler.create({
        schedule: "* * * * *",
        action: { kind: "command", command: "echo" },
        ownedBy: "sess_coach",
      })
      expect(owned.ownedBy).toBe("sess_coach")
      expect(owned.expiresAt).toBeTruthy()
      expect(Date.parse(owned.expiresAt!)).toBeGreaterThan(Date.now())

      const explicit = new Date(Date.now() + 60_000).toISOString()
      const pinned = await scheduler.create({
        schedule: "* * * * *",
        action: { kind: "command", command: "echo" },
        ownedBy: "sess_coach",
        expiresAt: explicit,
      })
      expect(pinned.expiresAt).toBe(explicit)

      // An operator job (no owner) never expires unless pinned.
      const unowned = await scheduler.create({
        schedule: "* * * * *",
        action: { kind: "command", command: "echo" },
      })
      expect(unowned.ownedBy).toBeUndefined()
      expect(unowned.expiresAt).toBeUndefined()
    } finally {
      scheduler.shutdown()
    }
  })

  it("tick() retires an owned job whose owner session is gone", async () => {
    vi.useFakeTimers()
    try {
      const workspace = makeTmpWorkspace()
      tmpDirs.push(workspace)
      const { sessionEvents, registry } = makeDeps(workspace)
      const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
      try {
        const job = await scheduler.create({
          schedule: "0 20 * * *",
          action: { kind: "command", command: "echo" },
          ownedBy: "sess_gone",
        })
        expect(scheduler.get(job.id)?.active).toBe(true)
        vi.advanceTimersByTime(20_000)
        const after = scheduler.get(job.id)
        expect(after?.active).toBe(false)
        expect(after?.pausedReason).toMatch(/gone/)
      } finally {
        scheduler.shutdown()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("tick() retires a job whose expiresAt has passed", async () => {
    vi.useFakeTimers()
    try {
      const workspace = makeTmpWorkspace()
      tmpDirs.push(workspace)
      const { sessionEvents, registry } = makeDeps(workspace)
      const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
      try {
        const job = await scheduler.create({
          schedule: "0 20 * * *",
          action: { kind: "command", command: "echo" },
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
        })
        vi.advanceTimersByTime(20_000)
        const after = scheduler.get(job.id)
        expect(after?.active).toBe(false)
        expect(after?.pausedReason).toMatch(/expired/)
      } finally {
        scheduler.shutdown()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("create() — invalid schedule throws SyntaxError", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      await expect(
        scheduler.create({
          schedule: "not a valid cron expression at all !!!",
          recurring: true,
          action: { kind: "command", command: "echo" },
        }),
      ).rejects.toThrow()
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — allowlisted command records ok:true lastResult", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    // Write allowlist
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: ["echo"] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *", // far future — won't auto-fire
        recurring: true,
        action: { kind: "command", command: "echo", args: ["hello"] },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toContain("hello")
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — allowlisted command mints a kind:\"command\" session with the full result", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    mkdirSync(join(workspace, "work"))
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: ["echo"] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "command", command: "echo", args: ["from-cron"], cwd: "work" },
      })
      await scheduler.run(job.id)

      const commandSessions = registry.list().filter(d => d.kind === "command")
      expect(commandSessions).toHaveLength(1)
      const desc = commandSessions[0]!
      expect(desc.status).toBe("exited")
      expect(desc.label).toBe(`cron:${job.id}`)
      expect(desc.origin).toBe("cron")
      expect(desc.cwd).toBe(join(workspace, "work"))

      const entry = await pollUntil(() => registry.readCommandLog(desc.id))
      expect(entry).toMatchObject({ command: "echo", args: ["from-cron"], exitCode: 0 })
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — one-shot job deactivates after firing", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: ["echo"] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: false, // one-shot
        action: { kind: "command", command: "echo", args: ["ping"] },
      })
      expect(job.active).toBe(true)
      await scheduler.run(job.id)
      const after = scheduler.get(job.id)!
      expect(after.active).toBe(false)
      expect(after.finished).toBe(true)
      expect(after.nextRunAt).toBeUndefined()
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — non-allowlisted command records ok:false lastResult", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    // Empty allowlist (deny all)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: [] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "command", command: "uname", args: ["-a"] },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(false)
      expect(result!.summary).toMatch(/not in the allowlist/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("delete() — removes job; delete unknown id throws", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "* * * * *",
        recurring: true,
        action: { kind: "command", command: "echo" },
      })
      expect(scheduler.get(job.id)).toBeDefined()
      scheduler.delete(job.id)
      expect(scheduler.get(job.id)).toBeUndefined()
      expect(scheduler.list()).toHaveLength(0)
      expect(() => scheduler.delete(job.id)).toThrow(/not found/)
    } finally {
      scheduler.shutdown()
    }
  })

  it.each(["fresh", "existing"])("persistence round-trip — jobs survive save→reload (%s)", async (fileState) => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: ["echo"] }),
    )
    const persistPath = join(workspace, "cron-jobs.json")
    if (fileState === "existing") {
      writeFileSync(persistPath, "[]")
      chmodSync(persistPath, 0o644)
    }
    const { sessionEvents: ev1, registry: r1 } = makeDeps(workspace)
    const s1 = createCronScheduler({
      sessionEvents: ev1, registry: r1, workspace, persistPath, persist: true,
    })

    const job = await s1.create({
      schedule: "0 0 1 1 *",
      label: "persisted-job",
      recurring: true,
      action: { kind: "command", command: "echo", args: ["persist"] },
    })
    await s1.run(job.id) // populate lastResult
    s1.shutdown()
    if (process.platform !== "win32") expect((statSync(persistPath)).mode & 0o777).toBe(0o600)

    // Confirm file was written
    const raw = JSON.parse(readFileSync(persistPath, "utf8")) as unknown[]
    expect(raw).toHaveLength(1)

    // Reload in a fresh instance
    const { sessionEvents: ev2, registry: r2 } = makeDeps(workspace)
    const s2 = createCronScheduler({
      sessionEvents: ev2, registry: r2, workspace, persistPath, persist: true,
    })
    try {
      const reloaded = s2.get(job.id)
      expect(reloaded).toBeDefined()
      expect(reloaded!.label).toBe("persisted-job")
      expect(reloaded!.lastResult?.ok).toBe(true)
      expect(reloaded!.active).toBe(true) // recurring stays active
    } finally {
      s2.shutdown()
    }
  })

  it("persists catchUp — created with it, then flipped by update, and it survives a reload", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const persistPath = join(workspace, "cron-jobs.json")
    const { sessionEvents: ev1, registry: r1 } = makeDeps(workspace)
    const s1 = createCronScheduler({
      sessionEvents: ev1, registry: r1, workspace, persistPath, persist: true,
    })

    const job = await s1.create({
      schedule: "0 4 * * *",
      label: "catch-up-job",
      recurring: true,
      action: { kind: "prompt-session", sessionId: "sess_x", prompt: "hi" },
      catchUp: true,
    })
    expect(job.catchUp).toBe(true)
    expect(s1.get(job.id)?.catchUp).toBe(true)

    const off = await s1.update(job.id, { catchUp: false })
    expect(off.catchUp).toBe(false)
    // Updating another field must not clear an unrelated one.
    const renamed = await s1.update(job.id, { label: "renamed" })
    expect(renamed.catchUp).toBe(false)
    await s1.update(job.id, { catchUp: true })
    s1.shutdown()

    const stored = JSON.parse(readFileSync(persistPath, "utf8")) as CronJob[]
    expect(stored.find(j => j.id === job.id)?.catchUp).toBe(true)

    const { sessionEvents: ev2, registry: r2 } = makeDeps(workspace)
    const s2 = createCronScheduler({
      sessionEvents: ev2, registry: r2, workspace, persistPath, persist: true,
    })
    try {
      const reloaded = s2.get(job.id)
      expect(reloaded?.catchUp).toBe(true)
      expect(reloaded?.label).toBe("renamed")
    } finally {
      s2.shutdown()
    }
  })

  it("cron:fired / cron:succeeded events are emitted on run()", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: ["echo"] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const fired = vi.fn()
    const succeeded = vi.fn()
    sessionEvents.on("cron:fired", fired)
    sessionEvents.on("cron:succeeded", succeeded)

    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "command", command: "echo", args: ["events"] },
      })
      await scheduler.run(job.id)
      expect(fired).toHaveBeenCalledWith(expect.objectContaining({ jobId: job.id, trigger: "manual" }))
      expect(succeeded).toHaveBeenCalledWith(expect.objectContaining({ jobId: job.id, trigger: "manual" }))
    } finally {
      scheduler.shutdown()
    }
  })

  // ── prompt-session action ──────────────────────────────────────────

  function makeMockRegistry(desc: { processAlive?: boolean; busy?: boolean } | undefined): {
    registry: SessionsRegistry
    sendPrompt: ReturnType<typeof vi.fn>
    spawnAgent: ReturnType<typeof vi.fn>
    enqueuePrompt: ReturnType<typeof vi.fn>
  } {
    const enqueuePrompt = vi.fn().mockResolvedValue({ queued: true, delivery: "queued-mid-turn", pending: true })
    const sendPrompt = vi.fn().mockResolvedValue(undefined)
    const spawnAgent = vi.fn().mockImplementation((input: { mode?: string }) => ({
      id: input.mode ? `sess_${input.mode}` : "sess_cron_agent",
      processAlive: true,
    }))
    const registry = {
      get: vi.fn().mockReturnValue(desc),
      sendPrompt,
      enqueuePrompt,
      spawnAgent,
      inheritDisplayName: vi.fn(),
    } as unknown as SessionsRegistry
    return { registry, sendPrompt, spawnAgent, enqueuePrompt }
  }

  it("run() — agent action lowers to an agent_start call carrying mode, permissionHold, and options", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry } = makeMockRegistry({ processAlive: true })
    const sessionEvents = createSessionEventBus()
    const dispatchTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ id: "sess_bypass" }) }],
    })
    const scheduler = createCronScheduler({ sessionEvents, registry, dispatchTool, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: {
          kind: "agent",
          adapter: "mock",
          prompt: "wake up",
          mode: "bypass-permissions",
          permissionHold: true,
          options: { skills: "fast", verbose: true },
        },
      })

      const { result } = await scheduler.run(job.id)

      expect(result).toEqual({ ok: true, summary: "spawned session sess_bypass (harness=mock)" })
      expect(dispatchTool).toHaveBeenCalledOnce()
      expect(dispatchTool).toHaveBeenCalledWith("agent_start", {
        adapter: "mock",
        prompt: "wake up",
        mode: "bypass-permissions",
        permissionHold: true,
        options: { skills: "fast", verbose: true },
        cwd: workspace,
        origin: `cron:${job.id}`,
      })
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — agent action adds no optional agent_start fields that weren't set", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry } = makeMockRegistry({ processAlive: true })
    const sessionEvents = createSessionEventBus()
    const dispatchTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ id: "sess_plain" }) }],
    })
    const scheduler = createCronScheduler({ sessionEvents, registry, dispatchTool, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "wake up", cwd: "/elsewhere", origin: "nightly" },
      })

      await scheduler.run(job.id)

      // Explicit cwd/origin win over the cron defaults; nothing else is added.
      expect(dispatchTool.mock.calls[0]).toEqual([
        "agent_start",
        { adapter: "mock", prompt: "wake up", cwd: "/elsewhere", origin: "nightly" },
      ])
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — agent action fails clearly when dispatchTool is not wired", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry } = makeMockRegistry({ processAlive: true })
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "agent", adapter: "mock", prompt: "x" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result?.ok).toBe(false)
      expect(result?.summary).toMatch(/agent action requires dispatchTool/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("tick() — does not overlap a slow agent action while its scheduled slot is elapsed", async () => {
    vi.useFakeTimers()
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry } = makeMockRegistry({ processAlive: true })
    const sessionEvents = createSessionEventBus()
    let finishStart: (() => void) | undefined
    const dispatchTool = vi.fn(
      () => new Promise<unknown>(resolve => { finishStart = () => resolve({ content: [] }) }),
    )
    const scheduler = createCronScheduler({ sessionEvents, registry, dispatchTool, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "slow maintenance" },
      })
      // Make the job due now. The first tick starts it; the second tick lands
      // before agent_start resolves and must observe the in-flight lease.
      job.nextRunAt = new Date(Date.now() - 1).toISOString()

      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.resolve()
      expect(dispatchTool).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.resolve()
      expect(dispatchTool).toHaveBeenCalledOnce()

      finishStart?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(scheduler.runs({ jobId: job.id }).runs).toEqual([
        expect.objectContaining({ trigger: "schedule" }),
      ])
    } finally {
      scheduler.shutdown()
      vi.useRealTimers()
    }
  })

  it("create() — accepts a prompt-session action shape", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry } = makeMockRegistry({ processAlive: true })
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "* * * * *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_abc", prompt: "status?" },
      })
      expect(job.action).toEqual({
        kind: "prompt-session",
        sessionId: "sess_abc",
        prompt: "status?",
      })
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session action re-prompts a live session via registry.sendPrompt", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt } = makeMockRegistry({ processAlive: true })
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_abc", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toContain("sess_abc")
      expect(sendPrompt).toHaveBeenCalledWith("sess_abc", "status?", { source: "cron" })
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session action fails cleanly when the session is missing", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt } = makeMockRegistry(undefined)
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_missing", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(false)
      expect(result!.summary).toMatch(/not found/)
      expect(sendPrompt).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session action fails cleanly when the session is dead and no resolveAgentAdapter", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt } = makeMockRegistry({ processAlive: false })
    const sessionEvents = createSessionEventBus()
    // No resolveAgentAdapter wired — degraded fallback path.
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_dead", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(false)
      // The message is "not alive and agent restart is not enabled (no resolveAgentAdapter)"
      expect(result!.summary).toMatch(/not enabled/)
      expect(sendPrompt).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session action queues the tick behind a mid-turn session", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt, enqueuePrompt } = makeMockRegistry({ processAlive: true, busy: true })
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_busy", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toMatch(/busy.*tick queued/)
      // Must NOT interrupt the running turn: the prompt is parked instead.
      expect(sendPrompt).not.toHaveBeenCalled()
      expect(enqueuePrompt).toHaveBeenCalledWith(
        "sess_busy",
        "status?",
        expect.objectContaining({
          queue: true,
          source: "cron",
          coalesceKey: `cron:${job.id}`,
        }),
      )
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session queues the tick when sendPrompt reports mid-turn despite a stale idle flag", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt, enqueuePrompt } = makeMockRegistry({ processAlive: true, busy: false })
    sendPrompt.mockRejectedValue(new Error('sendPrompt: session "sess_race" is mid-turn'))
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_race", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toMatch(/busy.*tick queued/)
      expect(enqueuePrompt).toHaveBeenCalledWith(
        "sess_race",
        "status?",
        expect.objectContaining({ queue: true, source: "cron" }),
      )
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session still fails on a sendPrompt error that is not mid-turn", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { registry, sendPrompt, enqueuePrompt } = makeMockRegistry({ processAlive: true, busy: false })
    sendPrompt.mockRejectedValue(new Error("boom"))
    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_err", prompt: "status?" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result!.ok).toBe(false)
      expect(enqueuePrompt).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session auto-resumes a dead session and self-heals action.sessionId", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const persistPath = join(workspace, "cron-jobs.json")

    // Descriptor for the dead session returned by registry.get().
    const deadDesc = {
      id: "sess_dead",
      processAlive: false,
      adapterSlug: "mock-adapter",
      cwd: workspace,
      workspaceSlug: "default",
    }
    const resumedDesc = {
      id: "sess_resumed",
      processAlive: true,
    }

    const sendPrompt = vi.fn().mockResolvedValue(undefined)
    const spawnAgent = vi.fn().mockReturnValue(resumedDesc)
    const pulseActivity = vi.fn()
    const mockRegistry = {
      get: vi.fn().mockReturnValue(deadDesc),
      sendPrompt,
      spawnAgent,
      inheritDisplayName: vi.fn(),
      pulseActivity,
      // `restartAgentSession` closes a still-alive prior row after a
      // successful restart (session-restart-core.ts) — a no-op here since
      // `deadDesc.processAlive` is already false, but the call itself still
      // needs a stub on this minimal mock.
      kill: vi.fn(),
    } as unknown as SessionsRegistry

    // resolveAgentAdapter returns a minimal adapter that can start a session.
    const mockAgentSession = { id: "adapter_sess_1" }
    const startSession = vi.fn().mockResolvedValue(mockAgentSession)
    const resolveAgentAdapter = vi.fn().mockResolvedValue({ startSession })

    const sessionEvents = createSessionEventBus()
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: [] }),
    )
    const scheduler = createCronScheduler({
      sessionEvents,
      registry: mockRegistry,
      resolveAgentAdapter,
      workspace,
      persistPath,
      persist: true,
    })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_dead", prompt: "wake up!" },
      })

      const { result } = await scheduler.run(job.id)

      // Auto-resume succeeded.
      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toMatch(/resumed/)

      // The adapter was asked to start a session.
      expect(startSession).toHaveBeenCalledOnce()

      // sendPrompt was called on the NEW session id, not the dead one.
      expect(sendPrompt).toHaveBeenCalledWith("sess_resumed", "wake up!", { source: "cron" })

      // action.sessionId was self-healed in-place on the job object.
      const updated = scheduler.get(job.id)!
      expect((updated.action as { sessionId: string }).sessionId).toBe("sess_resumed")

      // The mutation must be persisted to disk.
      await new Promise(res => setTimeout(res, 20))
      const { readFileSync } = await import("node:fs")
      const persisted = JSON.parse(readFileSync(persistPath, "utf8")) as Array<{
        action: { sessionId: string }
      }>
      expect(persisted[0]!.action.sessionId).toBe("sess_resumed")
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — prompt-session auto-resume passes resolveSandboxProvider into restartAgentSession", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)

    const deadDesc = {
      id: "sess_dead",
      processAlive: false,
      status: "exited",
      adapterSlug: "fake-cli",
      cwd: workspace,
      workspaceSlug: "default",
      command: "sandbox:fake → fake-cli",
      remote: true,
      sandboxId: "sbx_cron",
    }
    const mockRegistry = {
      get: vi.fn().mockReturnValue(deadDesc),
      sendPrompt: vi.fn().mockResolvedValue(undefined),
      spawnAgent: vi.fn(),
      inheritDisplayName: vi.fn(),
      pulseActivity: vi.fn(),
      kill: vi.fn(),
    } as unknown as SessionsRegistry
    const resolveAgentAdapter = vi.fn().mockResolvedValue({ startSession: vi.fn() })
    const resolveSandboxProvider = vi.fn().mockResolvedValue(null)
    const scheduler = createCronScheduler({
      sessionEvents: createSessionEventBus(),
      registry: mockRegistry,
      resolveAgentAdapter,
      resolveSandboxProvider,
      workspace,
    })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: "sess_dead", prompt: "wake up!" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result?.ok).toBe(false)
      expect(result?.summary).toMatch(/sandbox provider "fake" not found/)
      expect(result?.summary).not.toMatch(/no sandbox provider resolver/)
      expect(resolveSandboxProvider).toHaveBeenCalledWith("fake")
    } finally {
      scheduler.shutdown()
    }
  })

  it("run() — auto-resume reports no continuity when the dead session never captured an adapterSessionId", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)

    // No `adapterSessionId` — simulates a session that died before its
    // first turn, so there was never anything to resume from. The fix
    // in fb652fa is what makes this honestly report "no continuity"
    // instead of falsely claiming a resume happened.
    const deadDesc = {
      id: "sess_dead",
      processAlive: false,
      adapterSlug: "mock-adapter",
      cwd: workspace,
      workspaceSlug: "default",
    }
    const resumedDesc = { id: "sess_resumed", processAlive: true }

    const sendPrompt = vi.fn().mockResolvedValue(undefined)
    const spawnAgent = vi.fn().mockReturnValue(resumedDesc)
    const pulseActivity = vi.fn()
    const mockRegistry = {
      get: vi.fn().mockReturnValue(deadDesc),
      sendPrompt,
      spawnAgent,
      inheritDisplayName: vi.fn(),
      pulseActivity,
      kill: vi.fn(),
    } as unknown as SessionsRegistry

    const mockAgentSession = { id: "adapter_sess_1" }
    const startSession = vi.fn().mockResolvedValue(mockAgentSession)
    const resolveAgentAdapter = vi.fn().mockResolvedValue({ startSession })

    const sessionEvents = createSessionEventBus()
    const scheduler = createCronScheduler({
      sessionEvents,
      registry: mockRegistry,
      resolveAgentAdapter,
      workspace,
    })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_dead", prompt: "wake up!" },
      })
      const { result } = await scheduler.run(job.id)

      expect(result).toBeDefined()
      expect(result!.ok).toBe(true)
      expect(result!.summary).toMatch(/fresh spawn, no continuity/)

      // Called with no resumeSessionId — there was never one to attempt.
      expect(startSession).toHaveBeenCalledOnce()
      expect(startSession.mock.calls[0]![0]).not.toHaveProperty("resumeSessionId")

      expect(sendPrompt).toHaveBeenCalledWith("sess_resumed", "wake up!", { source: "cron" })
    } finally {
      scheduler.shutdown()
    }
  })
})

// ── create-time adapter check ──────────────────────────────────────

describe("CronScheduler — create-time adapter check", () => {
  let tmpDirs: string[] = []

  afterEach(() => {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true }) } catch { /* ignore */ }
    }
    tmpDirs = []
  })

  /** Only `claude-code` resolves; `claude-team` is an auth profile id. */
  function makeScheduler(extra: Partial<Parameters<typeof createCronScheduler>[0]> = {}) {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { sessionEvents, registry } = makeDeps(workspace)
    const resolveAgentAdapter = vi.fn(async (slug: string) =>
      slug === "claude-code" ? ({ startSession: vi.fn() } as never) : null,
    )
    const scheduler = createCronScheduler({
      sessionEvents,
      registry,
      workspace,
      resolveAgentAdapter,
      getAuthProfile: async id => (id === "claude-team" ? { endpoint: "anthropic" } : undefined),
      listAgentAdapters: async () => [{ slug: "codex" }, { slug: "claude-code" }] as never,
      ...extra,
    })
    return { scheduler, resolveAgentAdapter, workspace }
  }

  it("refuses an agent action whose adapter does not resolve, listing installed adapters", async () => {
    const { scheduler } = makeScheduler()
    try {
      await expect(
        scheduler.create({
          schedule: "0 9 * * *",
          action: { kind: "agent", adapter: "no-such-adapter", prompt: "x" },
        }),
      ).rejects.toThrow(
        "cron action harness 'no-such-adapter' could not be resolved — refusing to create a job " +
          "that would fail at fire time. Installed harnesses: claude-code, codex.",
      )
      expect(scheduler.list()).toEqual([])
    } finally {
      scheduler.shutdown()
    }
  })

  it("refuses an unresolvable `harness` alias the same way", async () => {
    const { scheduler } = makeScheduler()
    try {
      await expect(
        scheduler.create({ schedule: "0 9 * * *", action: { kind: "agent", harness: "nope", prompt: "x" } }),
      ).rejects.toThrow(/harness 'nope' could not be resolved/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("hints when the slug is an auth profile id, not a harness", async () => {
    const { scheduler } = makeScheduler()
    try {
      await expect(
        scheduler.create({
          schedule: "50 20 * * *",
          action: { kind: "agent", adapter: "claude-team", prompt: "x" },
        }),
      ).rejects.toThrow(
        "'claude-team' is an auth profile (endpoint 'anthropic'), not a harness; " +
          "use harness: 'claude-code' (or the harness that bills that endpoint) with " +
          "access.profileRef: 'claude-team' (or presetId).",
      )
      expect(scheduler.list()).toEqual([])
    } finally {
      scheduler.shutdown()
    }
  })

  it("also checks a kind:\"tool\" → agent_start action (what routine target.agent lowers to)", async () => {
    const { scheduler } = makeScheduler()
    try {
      await expect(
        scheduler.create({
          schedule: "0 9 * * *",
          action: { kind: "tool", tool: "agent_start", inputs: { adapter: "claude-team", prompt: "x" } },
        }),
      ).rejects.toThrow(/is an auth profile/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("accepts a resolvable adapter", async () => {
    const { scheduler, resolveAgentAdapter } = makeScheduler()
    try {
      const job = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "agent", adapter: "claude-code", access: { profileRef: "claude-team" }, prompt: "x" },
      })
      expect(job.id).toMatch(/^cron_/)
      expect(resolveAgentAdapter).toHaveBeenCalledWith("claude-code")
    } finally {
      scheduler.shutdown()
    }
  })

  it("skips the check for a sandboxed spawn (the box resolves its own adapter)", async () => {
    const { scheduler, resolveAgentAdapter } = makeScheduler()
    try {
      const job = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "agent", adapter: "box-only-adapter", sandbox: { provider: "local", config: {} } as never, prompt: "x" },
      })
      expect(job.id).toMatch(/^cron_/)
      expect(resolveAgentAdapter).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("accepts a preset-only agent action (no explicit adapter to check)", async () => {
    const { scheduler, resolveAgentAdapter } = makeScheduler()
    try {
      const job = await scheduler.create({
        schedule: "0 9 * * *",
        action: { kind: "agent", presetId: "claude-team", prompt: "x" },
      })
      expect(job.id).toMatch(/^cron_/)
      expect(resolveAgentAdapter).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("boot rehydration keeps loading a persisted job with an unresolvable adapter", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const persistPath = join(workspace, "cron-jobs.json")
    const { writeFileSync } = await import("node:fs")
    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          id: "cron_legacy",
          schedule: "50 20 * * *",
          recurring: true,
          active: true,
          createdAt: new Date().toISOString(),
          action: { kind: "agent", adapter: "claude-team", prompt: "x" },
        },
      ]),
    )
    const { scheduler, resolveAgentAdapter } = makeScheduler({ persistPath, persist: true })
    try {
      const job = scheduler.get("cron_legacy")
      expect(job?.active).toBe(true)
      expect(job?.nextRunAt).toBeTruthy()
      expect(resolveAgentAdapter).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })
})

// ── run health: real outcome + auto-pause ───────────────────────────

describe("CronScheduler — run health", () => {
  let tmpDirs: string[] = []

  afterEach(() => {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true }) } catch { /* ignore */ }
    }
    tmpDirs = []
  })

  /** Scheduler with an injected turn observer + an agent_start stub that
   *  returns a session id, so the observed path is exercised. */
  function makeAgentScheduler(
    observeTurn: CronTurnObserver,
    extra: Partial<Parameters<typeof createCronScheduler>[0]> = {},
  ) {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const sessionEvents = createSessionEventBus()
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn() } as unknown as SessionsRegistry
    const dispatchTool = vi.fn(async () => ({
      content: [{ type: "text", text: JSON.stringify({ id: "sess_obs" }) }],
    }))
    const scheduler = createCronScheduler({
      sessionEvents,
      registry,
      dispatchTool,
      workspace,
      observeTurn,
      ...extra,
    })
    return { scheduler, sessionEvents, dispatchTool, workspace }
  }

  const staticObserver = (obs: CronTurnObservation): CronTurnObserver => vi.fn(async () => obs)

  it("records the real outcome, output tokens, and duration of an observed agent run", async () => {
    const { scheduler, dispatchTool } = makeAgentScheduler(
      staticObserver({ outcome: "produced", tokensOut: 120, durationMs: 4210 }),
    )
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      const { result } = await scheduler.run(job.id)
      expect(result?.ok).toBe(true)
      expect(dispatchTool).toHaveBeenCalledOnce()

      const runs = scheduler.runs({ jobId: job.id }).runs
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        outcome: "produced",
        ok: true,
        sessionId: "sess_obs",
        tokensOut: 120,
        durationMs: 4210,
      })
      expect(scheduler.get(job.id)?.lastOutcome).toBe("produced")
    } finally {
      scheduler.shutdown()
    }
  })

  it.each([
    ["empty", { outcome: "empty", tokensOut: 0, durationMs: 12 }],
    ["errored", { outcome: "errored", error: "boom" }],
    ["timeout", { outcome: "timeout", durationMs: 30_000 }],
  ] as Array<[string, CronTurnObservation]>)(
    "classifies a %s run as non-productive",
    async (expected, obs) => {
      const { scheduler } = makeAgentScheduler(staticObserver(obs))
      try {
        const job = await scheduler.create({
          schedule: "0 0 1 1 *",
          recurring: true,
          action: { kind: "agent", adapter: "mock", prompt: "work" },
        })
        await scheduler.run(job.id)
        const run = scheduler.runs({ jobId: job.id }).runs[0]!
        expect(run.outcome).toBe(expected)
        expect(run.ok).toBe(false)
        expect(scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      } finally {
        scheduler.shutdown()
      }
    },
  )

  it("counts a failed command as non-productive (no observer involved)", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { mkdirSync, writeFileSync } = await import("node:fs")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(
      join(workspace, ".agentproto", "allowed-commands.json"),
      JSON.stringify({ version: 1, commands: [] }),
    )
    const { sessionEvents, registry } = makeDeps(workspace)
    const scheduler = createCronScheduler({ sessionEvents, registry, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "command", command: "uname" },
      })
      await scheduler.run(job.id)
      const run = scheduler.runs({ jobId: job.id }).runs[0]!
      expect(run.outcome).toBe("errored")
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(1)
    } finally {
      scheduler.shutdown()
    }
  })

  it("pauses the job after N consecutive non-productive runs and emits cron:unhealthy", async () => {
    const { scheduler, sessionEvents } = makeAgentScheduler(staticObserver({ outcome: "errored", error: "boom" }))
    const unhealthy: Array<{ jobId: string; consecutiveFailures: number; lastOutcome: string }> = []
    sessionEvents.on("cron:unhealthy", ev =>
      unhealthy.push({ jobId: ev.jobId, consecutiveFailures: ev.consecutiveFailures, lastOutcome: ev.lastOutcome }),
    )
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(true)
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      expect(unhealthy).toHaveLength(0)

      await scheduler.run(job.id)
      const after = scheduler.get(job.id)!
      expect(after.active).toBe(false)
      expect(after.consecutiveFailures).toBe(2)
      expect(after.pausedReason).toMatch(/auto-paused after 2 consecutive non-productive runs/)
      expect(unhealthy).toEqual([{ jobId: job.id, consecutiveFailures: 2, lastOutcome: "errored" }])
    } finally {
      scheduler.shutdown()
    }
  })

  it("delivers exactly one notice to the owner session when a job auto-pauses", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "errored", error: "boom" }), { registry })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        label: "wake-test",
        ownedBy: "sess_owner",
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id)
      expect(sendMessage).not.toHaveBeenCalled()
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(false)
      await scheduler.run(job.id) // a manual run of the already-paused job must not re-notify
      expect(sendMessage).toHaveBeenCalledTimes(1)
      const [msg] = sendMessage.mock.calls[0] as unknown as [{ to: string; kind: string; urgency: string; text: string; data: Record<string, unknown> }]
      expect(msg).toMatchObject({ to: "sess_owner", kind: "notice", urgency: "fyi" })
      expect(msg.text).toContain("wake-test")
      expect(msg.text).toContain("auto-paused after 2 consecutive non-productive runs")
      expect(msg.data).toMatchObject({ jobId: job.id, pausedReason: scheduler.get(job.id)?.pausedReason })
    } finally {
      scheduler.shutdown()
    }
  })

  it("tells the session a prompt job targets when it auto-pauses without an owner", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = {
      get: vi.fn().mockReturnValue(undefined),
      sendPrompt: vi.fn(),
      spawnAgent: vi.fn(),
      sendMessage,
    } as unknown as SessionsRegistry
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "errored", error: "boom" }), { registry })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "prompt-session", sessionId: "sess_target", prompt: "ping" },
      })
      await scheduler.run(job.id)
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(false)
      expect(sendMessage).toHaveBeenCalledTimes(1)
      const [msg] = sendMessage.mock.calls[0] as unknown as [{ to: string }]
      expect(msg.to).toBe("sess_target")
    } finally {
      scheduler.shutdown()
    }
  })

  it("sends no session notice for an unowned job (still emits cron:unhealthy)", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler, sessionEvents } = makeAgentScheduler(staticObserver({ outcome: "errored", error: "boom" }), { registry })
    const unhealthy: string[] = []
    sessionEvents.on("cron:unhealthy", ev => unhealthy.push(ev.jobId))
    try {
      const job = await scheduler.create({ schedule: "0 0 1 1 *", recurring: true, action: { kind: "agent", adapter: "mock", prompt: "work" } })
      await scheduler.run(job.id)
      await scheduler.run(job.id)
      expect(unhealthy).toEqual([job.id])
      expect(sendMessage).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("honours a per-job maxConsecutiveFailures", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "empty", tokensOut: 0 }))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
        maxConsecutiveFailures: 3,
      })
      await scheduler.run(job.id)
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(true)
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(false)
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(3)
    } finally {
      scheduler.shutdown()
    }
  })

  it("retries a failing tool action inside one run (retry)", async () => {
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      dispatchTool
        .mockRejectedValueOnce(new Error("Request timed out"))
        .mockResolvedValueOnce({ content: [{ type: "text", text: "done" }] })
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        retry: { attempts: 1, delayMs: 1 },
      })
      await scheduler.run(job.id)
      expect(dispatchTool).toHaveBeenCalledTimes(2)
      expect(scheduler.get(job.id)?.lastResult?.ok).toBe(true)
      expect(scheduler.get(job.id)?.consecutiveFailures ?? 0).toBe(0)
    } finally {
      scheduler.shutdown()
    }
  })

  it("records one failure when every retry fails, and never retries without a retry", async () => {
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      dispatchTool.mockRejectedValue(new Error("Request timed out"))
      const withRetry = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        retry: { attempts: 2, delayMs: 1 },
      })
      await scheduler.run(withRetry.id)
      expect(dispatchTool).toHaveBeenCalledTimes(3)
      expect(scheduler.get(withRetry.id)?.consecutiveFailures).toBe(1)
      dispatchTool.mockClear()
      const plain = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "tool", tool: "some_tool", inputs: {} },
      })
      await scheduler.run(plain.id)
      expect(dispatchTool).toHaveBeenCalledTimes(1)
      await expect(
        scheduler.create({
          schedule: "0 0 1 1 *",
          action: { kind: "tool", tool: "some_tool", inputs: {} },
          retry: { attempts: 0, delayMs: 1 },
        }),
      ).rejects.toThrow(/retry/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("notify onFailure tells the owner once, after the last retry, for a tool job", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }), { registry })
    try {
      dispatchTool.mockRejectedValue(new Error("Request timed out"))
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        label: "wake-test",
        ownedBy: "sess_owner",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
        retry: { attempts: 1, delayMs: 1 },
      })
      await scheduler.run(job.id)
      expect(dispatchTool).toHaveBeenCalledTimes(2)
      expect(scheduler.runs({ jobId: job.id }).runs).toEqual([expect.objectContaining({ trigger: "retry" })])
      expect(sendMessage).toHaveBeenCalledTimes(1)
      const [msg] = sendMessage.mock.calls[0] as unknown as [{ to: string; text: string; urgency: string }]
      expect(msg.to).toBe("sess_owner")
      expect(msg.text).toContain("Request timed out")
      // A retry that clears the failure stays silent.
      sendMessage.mockClear()
      dispatchTool.mockReset()
      dispatchTool
        .mockRejectedValueOnce(new Error("Request timed out"))
        .mockResolvedValueOnce({ content: [{ type: "text", text: "done" }] })
      await scheduler.run(job.id)
      expect(sendMessage).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("a failing tool job says nothing without notify onFailure, and an unowned one has nobody to tell", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }), { registry })
    try {
      dispatchTool.mockRejectedValue(new Error("boom"))
      const quiet = await scheduler.create({
        schedule: "0 0 1 1 *",
        ownedBy: "sess_owner",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
      })
      await scheduler.run(quiet.id)
      const unowned = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
      })
      await scheduler.run(unowned.id)
      expect(sendMessage).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("notifyTo label:<l> reaches the live session carrying that label, and an id is used as is", async () => {
    const sendMessage = vi.fn(async (_msg: { to: string }) => ({}))
    const sessions = [
      { id: "sess_old", label: "brain", status: "exited", startedAt: "2026-01-01T00:00:00Z" },
      { id: "sess_live", label: "brain", status: "running", startedAt: "2026-02-01T00:00:00Z" },
    ]
    const registry = {
      get: vi.fn((id: string) => sessions.find(s => s.id === id)),
      list: vi.fn(() => sessions),
      sendPrompt: vi.fn(),
      spawnAgent: vi.fn(),
      sendMessage,
    } as unknown as SessionsRegistry
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }), { registry })
    try {
      dispatchTool.mockRejectedValue(new Error("boom"))
      const byLabel = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
        notifyTo: "label:brain",
      })
      await scheduler.run(byLabel.id)
      const byId = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
        notifyTo: "sess_explicit",
      })
      await scheduler.run(byId.id)
      const gone = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
        notifyTo: "label:nobody",
      })
      await scheduler.run(gone.id)
      const to = sendMessage.mock.calls.map(c => c[0].to)
      expect(to).toEqual(["sess_live", "sess_explicit"])
      await expect(
        scheduler.create({ schedule: "0 0 1 1 *", action: { kind: "tool", tool: "x", inputs: {} }, notifyTo: "label:" }),
      ).rejects.toThrow(/notifyTo/)
    } finally {
      scheduler.shutdown()
    }
  })

  it("a notifyTo label with no live session sends nothing, even to an owner", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), list: vi.fn(() => []), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }), { registry })
    try {
      dispatchTool.mockRejectedValue(new Error("boom"))
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        ownedBy: "sess_owner",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
        notifyTo: "label:nobody",
      })
      await scheduler.run(job.id)
      expect(sendMessage).not.toHaveBeenCalled()
    } finally {
      scheduler.shutdown()
    }
  })

  it("the failure notice of an isolated app's job leaves out the error text", async () => {
    const sendMessage = vi.fn(async () => ({}))
    const registry = { get: vi.fn(), sendPrompt: vi.fn(), spawnAgent: vi.fn(), sendMessage } as unknown as SessionsRegistry
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }), {
      registry,
      keepOutput: () => true,
    })
    try {
      dispatchTool.mockRejectedValue(new Error("secret app output"))
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        ownedBy: "sess_owner",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
        notify: "onFailure",
      })
      await scheduler.run(job.id)
      expect(sendMessage).toHaveBeenCalledTimes(1)
      const msg = (sendMessage.mock.calls[0] as unknown[])[0] as { text: string; data?: Record<string, unknown> }
      expect(msg.text).toContain("failed")
      expect(msg.text).not.toContain("secret app output")
      expect(JSON.stringify(msg.data)).not.toContain("secret app output")
    } finally {
      scheduler.shutdown()
    }
  })

  it("update refuses a bad notifyTo or retry before changing anything", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "some_tool", inputs: {} },
      })
      await expect(scheduler.update(job.id, { schedule: "0 5 1 1 *", notifyTo: "label:" })).rejects.toThrow(/notifyTo/)
      await expect(scheduler.update(job.id, { schedule: "0 5 1 1 *", retry: { attempts: 9, delayMs: 1 } })).rejects.toThrow(/retry/)
      expect(scheduler.get(job.id)?.schedule).toBe("0 0 1 1 *")
      const set = await scheduler.update(job.id, { retry: { attempts: 2, delayMs: 5 }, notifyTo: "label:brain" })
      expect(set.retry).toEqual({ attempts: 2, delayMs: 5 })
      expect(set.notifyTo).toBe("label:brain")
      const cleared = await scheduler.update(job.id, { retry: null, notifyTo: null })
      expect(cleared.retry).toBeUndefined()
      expect(cleared.notifyTo).toBeUndefined()
    } finally {
      scheduler.shutdown()
    }
  })

  it("shutdown ends a pending retry wait without running the action again", async () => {
    const { scheduler, dispatchTool } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    dispatchTool.mockRejectedValue(new Error("Request timed out"))
    const job = await scheduler.create({
      schedule: "0 0 1 1 *",
      action: { kind: "tool", tool: "some_tool", inputs: {} },
      retry: { attempts: 3, delayMs: 3_600_000 },
    })
    const running = scheduler.run(job.id)
    await vi.waitFor(() => expect(dispatchTool).toHaveBeenCalledTimes(1))
    scheduler.shutdown()
    await running
    expect(dispatchTool).toHaveBeenCalledTimes(1)
  })

  it("resets the failure counter on a produced run", async () => {
    let call = 0
    const observeTurn = vi.fn(async () =>
      call++ === 0
        ? ({ outcome: "errored", error: "boom" } as CronTurnObservation)
        : ({ outcome: "produced", tokensOut: 5 } as CronTurnObservation),
    )
    const { scheduler } = makeAgentScheduler(observeTurn)
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(0)
      expect(scheduler.get(job.id)?.lastOutcome).toBe("produced")
      expect(scheduler.get(job.id)?.active).toBe(true)
    } finally {
      scheduler.shutdown()
    }
  })

  it("clears the pause reason and counter on an explicit resume", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "timeout" }))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id)
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.active).toBe(false)
      const resumed = await scheduler.update(job.id, { active: true })
      expect(resumed.active).toBe(true)
      expect(resumed.pausedReason).toBeUndefined()
      expect(resumed.consecutiveFailures).toBe(0)
    } finally {
      scheduler.shutdown()
    }
  })

  it("does not re-fire a job while its previous run is still being observed", async () => {
    let resolveObs: ((obs: CronTurnObservation) => void) | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const observeTurn: CronTurnObserver = vi.fn(
      () =>
        new Promise<CronTurnObservation>(resolve => {
          resolveObs = resolve
          markStarted?.()
        }),
    )
    const { scheduler, dispatchTool } = makeAgentScheduler(observeTurn)
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      const first = scheduler.run(job.id)
      await started
      // A second fire while the first is still observed must be a no-op.
      await scheduler.run(job.id)
      expect(dispatchTool).toHaveBeenCalledOnce()

      resolveObs!({ outcome: "produced", tokensOut: 1, durationMs: 1 })
      await first
      expect(scheduler.runs({ jobId: job.id }).runs).toHaveLength(1)
    } finally {
      scheduler.shutdown()
    }
  })

  it("ledger stays backward-compatible: a pre-outcome entry still parses", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const persistPath = join(workspace, "cron-jobs.json")
    const { sessionEvents, registry } = makeDeps(workspace)
    const first = createCronScheduler({ sessionEvents, registry, workspace, persistPath, persist: true })
    const job = await first.create({
      schedule: "0 0 1 1 *",
      recurring: true,
      action: { kind: "command", command: "echo" },
    })
    first.shutdown()

    const { writeFileSync } = await import("node:fs")
    writeFileSync(
      `${persistPath}.runs.json`,
      JSON.stringify({
        [job.id]: [
          {
            runId: "run_legacy",
            jobId: job.id,
            startedAt: "2026-01-01T00:00:00.000Z",
            endedAt: "2026-01-01T00:00:01.000Z",
            ok: true,
            result: "legacy entry without an outcome",
          },
        ],
      }),
    )

    const second = createCronScheduler({ sessionEvents, registry, workspace, persistPath, persist: true })
    try {
      const runs = second.runs({ jobId: job.id }).runs
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ runId: "run_legacy", ok: true, result: "legacy entry without an outcome" })
      expect(runs[0]?.outcome).toBeUndefined()
      // A job persisted before health fields existed still reads as healthy.
      expect(second.get(job.id)?.consecutiveFailures).toBeUndefined()
    } finally {
      second.shutdown()
    }
  })

  it("catch-up — a recurring command job that missed its slot while down is kept due; an agent job is not", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { writeFileSync } = await import("node:fs")
    const persistPath = join(workspace, "cron-jobs.json")
    const old = new Date(Date.now() - 280 * 3600 * 1000).toISOString()
    const base = { schedule: "0 4 * * *", recurring: true, active: true, createdAt: old, nextRunAt: old }
    writeFileSync(persistPath, JSON.stringify([
      { ...base, id: "cron_cmd", label: "cmd", action: { kind: "command", command: "echo", args: [] } },
      { ...base, id: "cron_tool", label: "tool", action: { kind: "tool", tool: "x", inputs: {} } },
      { ...base, id: "cron_opt_out", label: "opt-out", catchUp: false, action: { kind: "command", command: "echo", args: [] } },
      { ...base, id: "cron_agent", label: "agent", action: { kind: "prompt-session", sessionId: "sess_x", prompt: "hi" } },
      { ...base, id: "cron_agent_in", label: "agent-in", catchUp: true, action: { kind: "prompt-session", sessionId: "sess_x", prompt: "hi" } },
      { ...base, id: "cron_too_old", label: "too-old", catchUpWindowMs: 3600_000, action: { kind: "command", command: "echo", args: [] } },
    ]))
    const deps = makeDeps(workspace)
    const s = createCronScheduler({ ...deps, workspace, persistPath, persist: true })
    const byId = new Map((await s.list()).map(j => [j.id, j]))
    const due = (id: string) => new Date(byId.get(id)!.nextRunAt!).getTime() <= Date.now()
    expect(due("cron_cmd")).toBe(true)
    expect(due("cron_tool")).toBe(true)
    expect(due("cron_agent_in")).toBe(true)
    expect(due("cron_opt_out")).toBe(false)
    expect(due("cron_agent")).toBe(false)
    expect(due("cron_too_old")).toBe(false)
    s.shutdown()
  })

  it("catch-up after a restart fires once, records the missed slot, and does not fire again after a second restart", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2027-06-15T12:00:00.000Z"))
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { writeFileSync } = await import("node:fs")
    const persistPath = join(workspace, "cron-jobs.json")
    const missedSlot = new Date(Date.now() - 3600 * 1000).toISOString()
    const deps = makeDeps(workspace)
    const dispatchTool = vi.fn(async () => ({ content: [] }))
    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          id: "cron_tool_late",
          label: "late-tool",
          schedule: "*/5 * * * *",
          recurring: true,
          active: true,
          createdAt: new Date(Date.now() - 7200 * 1000).toISOString(),
          nextRunAt: missedSlot,
          action: { kind: "tool", tool: "worktree_gc", inputs: {} },
        },
      ]),
    )

    const first = createCronScheduler({ ...deps, workspace, persistPath, persist: true, dispatchTool })
    try {
      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.resolve()
      await Promise.resolve()
      expect(dispatchTool).toHaveBeenCalledTimes(1)
      const job = first.get("cron_tool_late")!
      expect(job.lastScheduledAt).toBe(missedSlot)
      expect(job.lastTrigger).toBe("schedule")
      expect(job.lastRunAt).toBeTruthy()
      expect(Math.abs(Date.parse(job.lastRunAt!) - Date.now())).toBeLessThan(60_000)
      const run = first.runs({ jobId: "cron_tool_late" }).runs[0]
      expect(run).toMatchObject({ trigger: "schedule", scheduledAt: missedSlot, ok: true })
    } finally {
      first.shutdown()
    }

    const second = createCronScheduler({ ...deps, workspace, persistPath, persist: true, dispatchTool })
    try {
      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.resolve()
      await Promise.resolve()
      expect(dispatchTool).toHaveBeenCalledTimes(1)
      expect(second.get("cron_tool_late")?.lastScheduledAt).toBe(missedSlot)
      expect(second.runs({ jobId: "cron_tool_late" }).runs).toHaveLength(1)
    } finally {
      second.shutdown()
      vi.useRealTimers()
    }
  })

  it("an on-time scheduled fire records lastScheduledAt within 20 seconds of lastRunAt", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2027-06-15T12:00:00.000Z"))
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const deps = makeDeps(workspace)
    const dispatchTool = vi.fn(async () => ({ content: [] }))
    const scheduler = createCronScheduler({ ...deps, workspace, dispatchTool })
    try {
      const job = await scheduler.create({
        schedule: "* * * * *",
        recurring: false,
        action: { kind: "tool", tool: "worktree_gc", inputs: {} },
      })
      // Due just before the next tick: an on-time fire (not a long catch-up).
      const due = new Date(Date.now() + 19_000).toISOString()
      job.nextRunAt = due

      await vi.advanceTimersByTimeAsync(20_000)
      await Promise.resolve()
      await Promise.resolve()

      const updated = scheduler.get(job.id)!
      expect(updated.lastScheduledAt).toBe(due)
      expect(updated.lastTrigger).toBe("schedule")
      expect(updated.lastRunAt).toBeTruthy()
      const gap = Math.abs(Date.parse(updated.lastRunAt!) - Date.parse(updated.lastScheduledAt!))
      expect(gap).toBeLessThan(20_000)
      const run = scheduler.runs({ jobId: job.id }).runs[0]
      expect(run?.scheduledAt).toBe(due)
      expect(run?.trigger).toBe("schedule")
    } finally {
      scheduler.shutdown()
      vi.useRealTimers()
    }
  })

  it("a manual run records lastTrigger manual and leaves lastScheduledAt unchanged", async () => {
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["echo"] }))
    const deps = makeDeps(workspace)
    const scheduler = createCronScheduler({ ...deps, workspace })
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "command", command: "echo", args: ["hi"] },
      })
      expect(scheduler.get(job.id)?.lastScheduledAt).toBeUndefined()

      const result = await scheduler.run(job.id)
      expect(result.fired).toBe(true)

      const updated = scheduler.get(job.id)!
      expect(updated.lastTrigger).toBe("manual")
      expect(updated.lastScheduledAt).toBeUndefined()
      const run = scheduler.runs({ jobId: job.id }).runs[0]
      expect(run?.trigger).toBe("manual")
      expect(run?.scheduledAt).toBeUndefined()
    } finally {
      scheduler.shutdown()
    }
  })

  it("planMissedFire — a one-shot whose date passed is never re-armed to next year", () => {
    const now = new Date("2026-12-03T00:00:00.000Z")
    const base = {
      id: "cron_once",
      schedule: "0 10 24 12 *",
      action: { kind: "command" as const, command: "echo", args: [] },
      createdAt: "2026-12-02T00:00:00.000Z",
      active: true,
    }
    // Missed yesterday (daemon down at the instant): keep it due, fire once.
    expect(planMissedFire({ ...base, recurring: false }, new Date("2026-12-02T09:00:00.000Z"), now)).toEqual({
      action: "fire",
    })
    // Missed by more than the 14-day window: retire it as missed, never a year out.
    expect(
      planMissedFire({ ...base, recurring: false }, new Date("2026-10-01T09:00:00.000Z"), now),
    ).toEqual({ action: "missed", reason: "missed one-shot scheduled for 2026-10-01T09:00:00.000Z" })
    // An explicit opt-out is honoured.
    expect(
      planMissedFire({ ...base, recurring: false, catchUp: false }, new Date("2026-12-02T09:00:00.000Z"), now).action,
    ).toBe("missed")
    // A recurring job keeps the existing catch-up semantics.
    expect(
      planMissedFire({ ...base, recurring: true }, new Date("2026-12-02T09:00:00.000Z"), now).action,
    ).toBe("fire")
    expect(
      planMissedFire({ ...base, recurring: true }, new Date("2026-10-01T09:00:00.000Z"), now).action,
    ).toBe("advance")
  })

  it("load — a persisted one-shot with a past nextRunAt stays due, not a year later", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2027-06-15T12:00:00.000Z"))
    const workspace = makeTmpWorkspace()
    tmpDirs.push(workspace)
    const { writeFileSync } = await import("node:fs")
    const persistPath = join(workspace, "cron-jobs.json")
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const longAgo = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString()
    const job = (id: string, nextRunAt: string): CronJob => ({
      id,
      label: id,
      // A yearly date: recomputing "next occurrence" would jump a full year.
      schedule: "0 10 24 12 *",
      recurring: false,
      active: true,
      createdAt: longAgo,
      nextRunAt,
      action: { kind: "command", command: "echo", args: [] },
    })
    writeFileSync(persistPath, JSON.stringify([job("cron_recent", yesterday), job("cron_stale", longAgo)]))
    const deps = makeDeps(workspace)
    const s = createCronScheduler({ ...deps, workspace, persistPath, persist: true })
    try {
      const recent = s.get("cron_recent")!
      expect(recent.active).toBe(true)
      expect(recent.nextRunAt).toBe(yesterday)
      expect(new Date(recent.nextRunAt!).getTime()).toBeLessThan(Date.now())

      const stale = s.get("cron_stale")!
      expect(stale.active).toBe(false)
      expect(stale.finished).toBe(true)
      expect(stale.nextRunAt).toBeUndefined()
      expect(stale.pausedReason).toContain("missed one-shot")
    } finally {
      s.shutdown()
      vi.useRealTimers()
    }
  })

  it("wait: false returns after dispatch, and the ledger row lands when the observation ends", async () => {
    let resolveObs: (obs: CronTurnObservation) => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    const observeTurn = vi.fn<CronTurnObserver>(() => {
      markStarted()
      return new Promise<CronTurnObservation>(resolve => {
        resolveObs = resolve
      })
    })
    const { scheduler, dispatchTool } = makeAgentScheduler(observeTurn)
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      const fired = await scheduler.run(job.id, { wait: false })
      expect(fired).toEqual({ fired: true, sessionId: "sess_obs" })
      await started
      // The observation is still in flight: no ledger row yet.
      expect(scheduler.runs({ jobId: job.id }).runs).toHaveLength(0)

      resolveObs({ outcome: "produced", tokensOut: 3, durationMs: 1 })
      const run = await pollUntil(async () => scheduler.runs({ jobId: job.id }).runs[0] ?? null)
      expect(run).toMatchObject({ outcome: "produced", ok: true, tokensOut: 3 })
      expect(dispatchTool).toHaveBeenCalledOnce()
    } finally {
      scheduler.shutdown()
    }
  })

  it("reports fired: false while an observation is in progress, with no second spawn", async () => {
    let resolveObs: (obs: CronTurnObservation) => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    const observeTurn = vi.fn<CronTurnObserver>(() => {
      markStarted()
      return new Promise<CronTurnObservation>(resolve => {
        resolveObs = resolve
      })
    })
    const { scheduler, dispatchTool } = makeAgentScheduler(observeTurn)
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id, { wait: false })
      await started
      // The refused fire names the session already in flight.
      expect(await scheduler.run(job.id, { wait: false })).toEqual({ fired: false, sessionId: "sess_obs" })
      expect(await scheduler.run(job.id)).toEqual({ fired: false, sessionId: "sess_obs" })
      expect(dispatchTool).toHaveBeenCalledOnce()

      resolveObs({ outcome: "produced" })
      await pollUntil(async () => scheduler.runs({ jobId: job.id }).runs[0] ?? null)
    } finally {
      scheduler.shutdown()
    }
  })

  it("replays a scheduled slot that lands during a manual run's observation, once it ends", async () => {
    vi.useFakeTimers()
    let resolveObs: (obs: CronTurnObservation) => void = () => {}
    const observeTurn = vi.fn<CronTurnObserver>(
      () =>
        new Promise<CronTurnObservation>(resolve => {
          resolveObs = resolve
        }),
    )
    const { scheduler, dispatchTool } = makeAgentScheduler(observeTurn)
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id, { wait: false })
      expect(dispatchTool).toHaveBeenCalledTimes(1)

      // The scheduled slot comes due while the manual run is still observed:
      // no second spawn, and the slot stays due (it is not consumed).
      const slot = new Date(Date.now() - 1).toISOString()
      job.nextRunAt = slot
      await vi.advanceTimersByTimeAsync(20_000)
      expect(dispatchTool).toHaveBeenCalledTimes(1)
      expect(scheduler.get(job.id)?.nextRunAt).toBe(slot)

      // The manual run ends: the next tick fires the pending slot once.
      resolveObs({ outcome: "produced" })
      await vi.advanceTimersByTimeAsync(20_000)
      expect(dispatchTool).toHaveBeenCalledTimes(2)
      expect(new Date(scheduler.get(job.id)!.nextRunAt!).getTime()).toBeGreaterThan(Date.now())
    } finally {
      scheduler.shutdown()
      vi.useRealTimers()
    }
  })

  it("merges a partial action patch when the kind is unchanged, and replaces the action on a kind change", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: {
          kind: "agent",
          adapter: "mock",
          prompt: "work",
          cwd: "/repo",
          access: { profileRef: "p1" },
        },
      })
      // Same kind: a key absent from the patch is kept, a present one replaced.
      const merged = await scheduler.update(job.id, { action: { kind: "agent", prompt: "next" } })
      expect(merged.action).toEqual({
        kind: "agent",
        adapter: "mock",
        prompt: "next",
        cwd: "/repo",
        access: { profileRef: "p1" },
      })
      // A nested object present in the patch is replaced whole, not merged.
      const nested = await scheduler.update(job.id, {
        action: { kind: "agent", access: { profileRef: "p2" }, effort: "high" },
      })
      expect(nested.action).toMatchObject({
        prompt: "next",
        cwd: "/repo",
        access: { profileRef: "p2" },
        effort: "high",
      })
      // A different kind replaces the whole action.
      const replaced = await scheduler.update(job.id, {
        action: { kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } },
      })
      expect(replaced.action).toEqual({ kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } })
    } finally {
      scheduler.shutdown()
    }
  })

  it("patches every action kind partially and switches a prompt-session target in place", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      // command: only args/cwd in the patch, the command itself is kept.
      const cmd = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "command", command: "echo", timeoutMs: 1000 },
      })
      const patchedCmd = await scheduler.update(cmd.id, {
        action: { kind: "command", args: ["-v"], cwd: "." },
      })
      expect(patchedCmd.action).toEqual({
        kind: "command",
        command: "echo",
        timeoutMs: 1000,
        args: ["-v"],
        cwd: ".",
      })

      // tool: only inputs in the patch, the tool name is kept.
      const tool = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "worktree_gc" },
      })
      const patchedTool = await scheduler.update(tool.id, {
        action: { kind: "tool", inputs: { dryRun: true } },
      })
      expect(patchedTool.action).toEqual({ kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } })

      // prompt-session: a prompt-only patch keeps the target.
      const prompt = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "prompt-session", sessionId: "sess_1", prompt: "old" },
      })
      const patchedPrompt = await scheduler.update(prompt.id, {
        action: { kind: "prompt-session", prompt: "new" },
      })
      expect(patchedPrompt.action).toEqual({ kind: "prompt-session", sessionId: "sess_1", prompt: "new" })

      // Naming the other target replaces the flavour: the counterpart clears.
      const toAgent = await scheduler.update(prompt.id, {
        action: { kind: "prompt-session", agent: "ops" },
      })
      expect(toAgent.action).toEqual({ kind: "prompt-session", agent: "ops", prompt: "new" })
      const toSession = await scheduler.update(prompt.id, {
        action: { kind: "prompt-session", sessionId: "sess_2" },
      })
      expect(toSession.action).toEqual({ kind: "prompt-session", sessionId: "sess_2", prompt: "new" })
    } finally {
      scheduler.shutdown()
    }
  })

  it("rejects an incomplete kind-changing action patch instead of persisting it", async () => {
    const { scheduler } = makeAgentScheduler(staticObserver({ outcome: "produced" }))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "command", command: "echo" },
      })
      await expect(scheduler.update(job.id, { action: { kind: "tool" } })).rejects.toThrow(
        /invalid cron action: tool:/,
      )
      await expect(
        scheduler.update(job.id, { action: { kind: "prompt-session", sessionId: "sess_1" } }),
      ).rejects.toThrow(/invalid cron action: prompt:/)
      // Nothing was persisted: the job keeps its previous action.
      expect(scheduler.get(job.id)?.action).toEqual({ kind: "command", command: "echo" })

      const tool = await scheduler.create({
        schedule: "0 0 1 1 *",
        action: { kind: "tool", tool: "worktree_gc" },
      })
      await expect(scheduler.update(tool.id, { action: { kind: "command" } })).rejects.toThrow(
        /invalid cron action: command:/,
      )
      expect(scheduler.get(tool.id)?.action).toEqual({ kind: "tool", tool: "worktree_gc" })

      // A COMPLETE kind switch still succeeds.
      const switched = await scheduler.update(job.id, {
        action: { kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } },
      })
      expect(switched.action).toEqual({ kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } })
    } finally {
      scheduler.shutdown()
    }
  })

  it("does not count an operator stop as a failure and never auto-pauses on it", async () => {
    let obs: CronTurnObservation = { outcome: "errored", error: "boom" }
    const observeTurn = vi.fn<CronTurnObserver>(async () => obs)
    const { scheduler, sessionEvents } = makeAgentScheduler(observeTurn)
    const failed: string[] = []
    sessionEvents.on("cron:failed", ev => failed.push(ev.jobId))
    try {
      const job = await scheduler.create({
        schedule: "0 0 1 1 *",
        recurring: true,
        action: { kind: "agent", adapter: "mock", prompt: "work" },
      })
      await scheduler.run(job.id)
      expect(scheduler.get(job.id)?.consecutiveFailures).toBe(1)
      expect(failed).toHaveLength(1)

      obs = {
        outcome: "errored",
        reason: "stopped",
        error: "stopped by the operator before completing a turn",
      }
      await scheduler.run(job.id)
      await scheduler.run(job.id)
      const after = scheduler.get(job.id)!
      // Unchanged by the two stops: one real failure, and the job stays active.
      expect(after.consecutiveFailures).toBe(1)
      expect(after.active).toBe(true)
      expect(after.pausedReason).toBeUndefined()
      // A stop is not reported as a failure: only the real failure emitted.
      expect(failed).toHaveLength(1)
      // Each stop is still recorded, with its reason.
      const runs = scheduler.runs({ jobId: job.id }).runs
      expect(runs).toHaveLength(3)
      const stoppedRuns = runs.filter(r => r.reason === "stopped")
      expect(stoppedRuns).toHaveLength(2)
      expect(stoppedRuns.every(r => r.outcome === "errored" && r.ok === false)).toBe(true)
      expect(after.lastOutcome).toBe("errored")
      expect(after.lastResult?.ok).toBe(false)
    } finally {
      scheduler.shutdown()
    }
  })
})
