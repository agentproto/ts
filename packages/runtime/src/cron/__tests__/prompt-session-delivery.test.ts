/**
 * What a `prompt-session` cron fire does to its target, over the REAL sessions
 * registry and prompt queue: a target that is mid-turn, one that has ended,
 * one that was stopped on purpose, and the notice sent on an auto-pause.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cronJobHealth, createCronScheduler, type CronScheduler } from "../../automation/cron-scheduler.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { promptText } from "../../sessions/prompt-queue.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type SessionDescriptor,
  type SessionsRegistry,
} from "../../sessions/sessions.js"

type Row = Partial<SessionDescriptor> & { id: string }

/** An agent whose turns last until `release()`; records every message it got. */
function gatedAgent(sessionId: string) {
  const received: string[] = []
  const waiting: Array<() => void> = []
  let open = false
  const session: AgentSessionLike = {
    sessionId,
    async *send(message) {
      received.push(promptText(message))
      if (!open) await new Promise<void>(resolve => waiting.push(resolve))
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
  return {
    session,
    received,
    release: () => {
      open = true
      for (const resolve of waiting.splice(0)) resolve()
    },
    hold: () => {
      open = false
    },
  }
}

describe("prompt-session cron delivery (real registry)", () => {
  let dir: string
  let registry: SessionsRegistry
  let scheduler: CronScheduler
  const resumed = gatedAgent("acp_resumed")
  const resumeAgent = vi.fn(async () => resumed.session)

  function setup(rows: Row[] = []): void {
    const persistPath = join(dir, "sessions.json")
    writeFileSync(
      persistPath,
      JSON.stringify({
        savedAt: "2026-01-01T00:00:00Z",
        sessions: rows.map(r => ({
          kind: "agent-cli",
          workspaceSlug: "default",
          command: "mock (agent)",
          pid: null,
          status: "exited",
          startedAt: "2026-01-01T00:00:00Z",
          busy: false,
          adapterSlug: "mock",
          adapterSessionId: `acp-${r.id}`,
          cwd: dir,
          ...r,
        })),
      }),
    )
    const sessionEvents = createSessionEventBus()
    registry = createSessionsRegistry({ persistPath, sessionEvents, resumeAgent })
    scheduler = createCronScheduler({ sessionEvents, registry, workspace: dir })
  }

  const spawn = (agent: { session: AgentSessionLike }, label?: string): SessionDescriptor =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: dir,
      adapterSlug: "mock",
      agentSession: agent.session,
      ...(label ? { label } : {}),
    })

  const everyMinute = (action: { sessionId?: string; agent?: string }, extra: object = {}) =>
    scheduler.create({
      schedule: "* * * * *",
      action: { kind: "prompt-session", prompt: "status?", ...action },
      ...extra,
    })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cron-delivery-"))
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-05T10:00:30Z") })
    resumeAgent.mockClear()
    resumed.received.length = 0
    resumed.release()
  })

  afterEach(() => {
    scheduler.shutdown()
    registry.shutdown()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  describe("target is mid-turn", () => {
    it.each(["session id", "agent label"])("keeps ONE waiting prompt over several slots (%s)", async by => {
      setup()
      const agent = gatedAgent("acp_busy")
      const target = spawn(agent, "coach")
      const turn = registry.sendPrompt(target.id, "long work")
      await vi.waitFor(() => expect(agent.received).toEqual(["long work"]))
      const job = await everyMinute(by === "session id" ? { sessionId: target.id } : { agent: "coach" })

      const summaries: string[] = []
      for (let slot = 0; slot < 3; slot++) {
        vi.setSystemTime(Date.now() + 60_000)
        const { result } = await scheduler.run(job.id)
        expect(result?.ok).toBe(true)
        summaries.push(result!.summary)
      }

      expect(registry.get(target.id)?.promptQueue).toHaveLength(1)
      expect(summaries[0]).toMatch(/tick queued/)
      expect(summaries[2]).toMatch(/tick already queued/)

      agent.release()
      await turn
      await vi.waitFor(() => expect(agent.received).toHaveLength(2))
      expect(agent.received[1]).toBe("status?")
    })

    it("does not drop a scheduled fire because a manual run of the same slot was already delivered", async () => {
      setup()
      const agent = gatedAgent("acp_busy")
      const target = spawn(agent)
      const job = await everyMinute({ sessionId: target.id })

      const first = registry.sendPrompt(target.id, "work 1")
      await scheduler.run(job.id)
      agent.release()
      await first
      await vi.waitFor(() => expect(agent.received).toEqual(["work 1", "status?"]))
      await vi.waitFor(() => expect(registry.get(target.id)?.busy).toBe(false))

      // The slot itself comes round while the target is busy again.
      agent.hold()
      const second = registry.sendPrompt(target.id, "work 2")
      await scheduler.run(job.id)
      expect(registry.get(target.id)?.promptQueue).toHaveLength(1)
      agent.release()
      await second
      await vi.waitFor(() => expect(agent.received).toEqual(["work 1", "status?", "work 2", "status?"]))
    })

    it("queues behind the busy successor of a retired session id", async () => {
      setup([{ id: "sess_old" }])
      const agent = gatedAgent("acp_next")
      const successor = spawn(agent)
      registry.markRetired("sess_old", { continuedTo: successor.id, cause: "continued" })
      const turn = registry.sendPrompt(successor.id, "long work")
      const job = await everyMinute({ sessionId: "sess_old" })

      const { result } = await scheduler.run(job.id)

      expect(result?.summary).toMatch(/tick queued/)
      expect(result?.ok).toBe(true)
      expect(registry.get(successor.id)?.promptQueue).toHaveLength(1)
      agent.release()
      await turn
    })
  })

  describe("target has ended", () => {
    it.each(["session id", "agent label"])("resumes a session that ended on its own (%s)", async by => {
      setup([{ id: "sess_cold", label: "coach", endedReason: "idle-reaped" }])
      const job = await everyMinute(by === "session id" ? { sessionId: "sess_cold" } : { agent: "coach" })

      const { result } = await scheduler.run(job.id)

      expect(result).toMatchObject({ ok: true })
      expect(resumeAgent).toHaveBeenCalledTimes(1)
      expect(resumed.received).toEqual(["status?"])
    })

    it.each(["session id", "agent label"])("never wakes a session stopped on purpose, and says so (%s)", async by => {
      setup([{ id: "sess_stopped", label: "coach", status: "killed", endedReason: "operator-stopped" }])
      const job = await everyMinute(by === "session id" ? { sessionId: "sess_stopped" } : { agent: "coach" })

      const { result } = await scheduler.run(job.id)

      expect(result?.ok).toBe(false)
      expect(resumeAgent).not.toHaveBeenCalled()
      expect(registry.get("sess_stopped")?.status).toBe("killed")
      expect(result?.summary).toContain("sess_stopped")
      expect(result?.summary).toContain("operator-stopped")
      expect(result?.summary).toContain("session_restart")
    })
  })

  it("never revives an older session because the newest one with the label was stopped on purpose", async () => {
    setup([
      { id: "sess_older", label: "coach", endedReason: "idle-reaped", startedAt: "2026-01-01T00:00:00Z" },
      { id: "sess_newest", label: "coach", endedReason: "operator-stopped", startedAt: "2026-01-02T00:00:00Z" },
    ])
    const job = await everyMinute({ agent: "coach" })

    const { result } = await scheduler.run(job.id)

    expect(result?.ok).toBe(false)
    expect(result?.summary).toContain("sess_newest")
    expect(resumeAgent).not.toHaveBeenCalled()
  })

  it.each(["ownedBy", "createdBy"])("an auto-pause is readable on the job and reaches its creator's inbox (%s)", async via => {
    setup([{ id: "sess_stopped", status: "killed", endedReason: "operator-stopped" }])
    const creator = spawn(gatedAgent("acp_creator"))
    const job = await everyMinute(
      { sessionId: "sess_stopped" },
      via === "ownedBy"
        ? { ownedBy: creator.id }
        : { createdBy: { kind: "session", sessionId: creator.id, proof: "proven" } },
    )

    await scheduler.run(job.id)
    await scheduler.run(job.id)

    const paused = scheduler.get(job.id)!
    expect(paused.active).toBe(false)
    expect(cronJobHealth(paused).pausedReason).toMatch(/auto-paused after 2 consecutive/)
    await vi.waitFor(() =>
      expect(registry.get(creator.id)?.inbox).toMatchObject([
        // Each undelivered reminder is told, then the pause.
        { kind: "notice", data: { jobId: job.id, error: expect.stringContaining("sess_stopped") } },
        { kind: "notice", data: { jobId: job.id, error: expect.stringContaining("sess_stopped") } },
        { kind: "notice", data: { jobId: job.id, pausedReason: paused.pausedReason } },
      ]),
    )
  })
})
