import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { wireSupervisorNotify } from "../orchestration/supervisor-notify.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

/**
 * Supervisor crash-notification (crash-detect PR-4).
 *
 * Driven against a REAL registry (not a stub) — `markCrashed` needs the
 * genuine descriptor/runtime shape, and the busy/idle distinction this
 * module hinges on is a live `SessionRuntime.busy` flag, not something a
 * stub can fake convincingly. `markCrashed` itself doesn't gate on
 * `processAlive` (that's the crash-reaper sweep's own policy layer — see
 * crash-reaper.test.ts), so these tests call it directly without faking a
 * dead pid.
 */

function liveAgentSession(sessionId: string): AgentSessionLike {
  return {
    sessionId,
    pid: 4242,
    async *send() {
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

/** An agent session whose `send()` blocks until `finishTurn()` is called —
 *  lets a test hold a parent `busy` across the crash event, then release it
 *  to observe the next-turn flush. Records every message it was asked to
 *  send, post-flush, for assertion. */
function controllableAgentSession(sessionId: string): {
  session: AgentSessionLike
  messages: unknown[]
  finishTurn: () => void
  cancel: ReturnType<typeof vi.fn>
} {
  const messages: unknown[] = []
  let resolveTurn: (() => void) | null = null
  const cancel = vi.fn(async () => {})
  const session: AgentSessionLike = {
    sessionId,
    pid: 1234,
    async *send(message) {
      messages.push(message)
      await new Promise<void>(resolve => {
        resolveTurn = resolve
      })
      yield { kind: "turn-end", reason: "completed" }
    },
    cancel,
    async close() {},
  }
  return {
    session,
    messages,
    finishTurn: () => {
      const resolve = resolveTurn
      resolveTurn = null
      resolve?.()
    },
    cancel,
  }
}

describe("wireSupervisorNotify", () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "supervisor-notify-"))
  })
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it("enqueues a [child-crashed] prompt into a live, IDLE parent — no interrupt", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      label: "child-1",
      parentSessionId: parent.id,
      notifyParentOnCrash: true,
    })

    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    expect(reg.markCrashed(child.id)).toBe(true)

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const [calledId, calledMessage, calledOpts] = enqueueSpy.mock.calls[0]!
    expect(calledId).toBe(parent.id)
    expect(calledMessage).toContain("[child-crashed]")
    expect(calledMessage).toContain("child-1")
    expect(calledMessage).toContain("crashed")
    expect(calledMessage).toContain("adapter process gone")
    // NEVER interrupt; a daemon-attested system/blocker message.
    expect(calledOpts).toEqual({
      queue: true,
      source: `child:${child.id}`,
      origin: `child:${child.id}`,
      envelope: expect.objectContaining({
        to: parent.id,
        from: { relation: "system" },
        kind: "blocker",
        urgency: "next-turn",
        text: calledMessage,
      }),
    })

    reg.shutdown()
  })

  it("the notice says which session died and its last status in plain words", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      label: "child-1",
      parentSessionId: parent.id,
      notifyParentOnCrash: true,
    })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })
    expect(reg.markCrashed(child.id)).toBe(true)
    const notice = enqueueSpy.mock.calls[0]![1] as string
    expect(notice).toContain(`child-1 (session ${child.id}) died unexpectedly`)
    expect(notice).toMatch(/it had not finished a turn yet|it was idle after finishing|it was in the middle of a turn/)
    expect(notice).toContain("can no longer be messaged")
    reg.shutdown()
  })

  it("turn-end notice quotes lastMessage and qualifies error/empty/silent turns", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const parent = reg.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: liveAgentSession("acp-parent"), adapterSlug: "claude-code" })
    const child = reg.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: liveAgentSession("acp-child"), adapterSlug: "claude-code", label: "child-1", parentSessionId: parent.id, notifyParent: ["turn-end", "exited"] })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    bus.emit({ type: "session:turn-end", sessionId: child.id, awaitingInput: false, label: "child-1", ts: new Date().toISOString(), reason: "completed", lastMessage: "done, fixed it" })
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(enqueueSpy.mock.calls[0]![1]).toContain("[child-done] child-1: completed — done, fixed it")

    bus.emit({ type: "session:turn-end", sessionId: child.id, awaitingInput: false, label: "child-1", ts: new Date().toISOString(), reason: "error", error: "boom", empty: true, silent: true })
    const msg = enqueueSpy.mock.calls[1]![1] as string
    expect(msg).toContain("[child-done] child-1: error (error, empty turn, silent no-op)")
    reg.shutdown()
  })

  it("busy parent: NOT interrupted; the notice is queued and drains as its OWN turn at turn-end", async () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })

    const parentSession = controllableAgentSession("acp-parent")
    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: parentSession.session,
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      label: "child-1",
      parentSessionId: parent.id,
      notifyParentOnCrash: true,
    })

    // Admit the parent's first turn — it blocks inside `send()`, so `busy`
    // stays true past this await (admission resolves before the turn
    // itself settles; see enqueuePrompt's own doc).
    await reg.enqueuePrompt(parent.id, "start", {})
    expect(reg.get(parent.id)?.busy).toBe(true)

    expect(reg.markCrashed(child.id)).toBe(true)

    // Never interrupted: the in-flight turn's cancel() is never called, and
    // the session is still busy on the SAME first turn.
    expect(parentSession.cancel).not.toHaveBeenCalled()
    expect(reg.get(parent.id)?.busy).toBe(true)
    expect(reg.get(parent.id)?.promptQueue).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("[child-crashed]"),
        source: `child:${child.id}`,
      }),
    ])

    // A duplicate exit event for the same crash never double-queues.
    bus.emit({
      type: "session:exited",
      sessionId: child.id,
      exitCode: undefined,
      status: "error",
      reason: "crashed",
      ts: new Date().toISOString(),
    })
    expect(reg.get(parent.id)?.promptQueue).toHaveLength(1)

    // Let the first turn settle — the queued notice dispatches BY ITSELF as
    // the next turn (no other prompt needed to carry it).
    const turnEnded = () =>
      new Promise<void>(resolve => {
        const off = bus.on("session:turn-end", () => {
          off()
          resolve()
        })
      })
    const firstTurnEnd = turnEnded()
    parentSession.finishTurn()
    await firstTurnEnd
    expect(reg.get(parent.id)?.busy).toBe(false)

    const deadline = Date.now() + 2000
    while (parentSession.messages.length < 2 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    // The turn dispatches as an ACP content block ({type:"text", text}) —
    // runAgentTurn wraps a plain string message before calling send().
    const secondTurnText = (parentSession.messages[1] as { text: string }).text
    // A daemon-attested system/blocker envelope — no human text in it.
    expect(secondTurnText).toContain('<agentproto-message id="msg_')
    expect(secondTurnText).toContain('from="system" kind="blocker">')
    expect(secondTurnText).toMatch(/<body>\n\[child-crashed\] child-1: crashed/)
    expect(reg.get(parent.id)?.promptQueue).toEqual([])

    const secondTurnEnd = turnEnded()
    parentSession.finishTurn()
    await secondTurnEnd

    expect(parentSession.cancel).not.toHaveBeenCalled()
    reg.shutdown()
  })

  it("does NOT enqueue when the crashed child has no notifyParentOnCrash", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      parentSessionId: parent.id,
      // notifyParentOnCrash omitted — default off.
    })

    expect(reg.markCrashed(child.id)).toBe(true)
    expect(enqueueSpy).not.toHaveBeenCalled()
    reg.shutdown()
  })

  it("does NOT enqueue when the crashed child has notifyParentOnCrash but no parent", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      notifyParentOnCrash: true,
      // no parentSessionId — a depth-0 root.
    })

    expect(reg.markCrashed(child.id)).toBe(true)
    expect(enqueueSpy).not.toHaveBeenCalled()
    reg.shutdown()
  })

  it("does NOT enqueue for a non-crash exit (operator kill)", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      parentSessionId: parent.id,
      notifyParentOnCrash: true,
    })

    expect(reg.kill(child.id)).toBe(true)
    expect(enqueueSpy).not.toHaveBeenCalled()
    reg.shutdown()
  })
  it("delivers a [child-done] notice on turn-end when notifyParent opts in", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      label: "worker",
      parentSessionId: parent.id,
      notifyParent: ["turn-end"],
    })

    bus.emit({
      type: "session:turn-end",
      sessionId: child.id,
      awaitingInput: false,
      ts: new Date().toISOString(),
    })

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const [calledId, calledMessage, calledOpts] = enqueueSpy.mock.calls[0]!
    expect(calledId).toBe(parent.id)
    expect(calledMessage).toBe("[child-done] worker: turn-end")
    expect(calledOpts).toEqual(
      expect.objectContaining({
        queue: true,
        envelope: expect.objectContaining({ kind: "report", urgency: "next-turn" }),
      }),
    )
    reg.shutdown()
  })

  it("delivers a [child-blocked] notice carrying the question on awaiting-input", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      label: "worker",
      parentSessionId: parent.id,
      notifyParent: ["awaiting-input"],
    })

    bus.emit({
      type: "session:awaiting-input",
      sessionId: child.id,
      ts: new Date().toISOString(),
      question: { text: "Which branch?", source: "heuristic" },
    })

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    const [, calledMessage, calledOpts] = enqueueSpy.mock.calls[0]!
    expect(calledMessage).toBe('[child-blocked] worker: awaiting-input — "Which branch?"')
    expect(calledOpts).toEqual(
      expect.objectContaining({ envelope: expect.objectContaining({ kind: "blocker" }) }),
    )
    reg.shutdown()
  })

  it("does not send a turn-end notice when the turn ended awaiting input", () => {
    const bus = createSessionEventBus()
    const reg = createSessionsRegistry({ persist: false, transcriptDir: tmp, sessionEvents: bus })
    wireSupervisorNotify({ registry: reg, sessionEvents: bus })
    const enqueueSpy = vi.spyOn(reg, "enqueuePrompt").mockResolvedValue({ queued: false })

    const parent = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-parent"),
      adapterSlug: "claude-code",
    })
    const child = reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: liveAgentSession("acp-child"),
      adapterSlug: "claude-code",
      parentSessionId: parent.id,
      notifyParent: ["turn-end"],
    })

    bus.emit({
      type: "session:turn-end",
      sessionId: child.id,
      awaitingInput: true,
      ts: new Date().toISOString(),
    })

    expect(enqueueSpy).not.toHaveBeenCalled()
    reg.shutdown()
  })

})
