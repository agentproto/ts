/**
 * Unit test of the `prompt-session` cron target module
 * (`cron/prompt-session-target.ts`), over a fake registry: a session-id
 * target, the `agent:<label>` spelling in `sessionId`, the `agent` label
 * field, a dead target revived through the restart path, and an unknown label.
 */

import { describe, it, expect, vi } from "vitest"
import { createPromptSessionTarget, promptSessionLabel, type PromptSessionAction } from "../cron/prompt-session-target.js"
import type { CronJob } from "../automation/cron-scheduler.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/contract.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"

function session(id: string, fields: Partial<SessionDescriptor> = {}): SessionDescriptor {
  return {
    id,
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...fields,
  } as SessionDescriptor
}

function fakeRegistry(sessions: SessionDescriptor[]) {
  const byId = new Map(sessions.map(s => [s.id, s]))
  const sendPrompt = vi.fn(async () => undefined)
  const enqueuePrompt = vi.fn(async () => ({ queued: true }))
  const registry = {
    get: (id: string) => byId.get(id),
    list: () => [...byId.values()],
    sendPrompt,
    enqueuePrompt,
  } as unknown as SessionsRegistry
  return { registry, sendPrompt, enqueuePrompt }
}

function job(action: PromptSessionAction): CronJob {
  return {
    id: "cron_test",
    schedule: "* * * * *",
    recurring: true,
    action,
    createdAt: "2026-01-01T00:00:00.000Z",
    active: true,
  }
}

const resolveAgentAdapter = (() => undefined) as unknown as AgentAdapterResolver

describe("prompt-session target", () => {
  it("prompts a session-id target in place", async () => {
    const { registry, sendPrompt } = fakeRegistry([session("s1")])
    const target = createPromptSessionTarget({ registry })
    const action: PromptSessionAction = { kind: "prompt-session", sessionId: "s1", prompt: "hi" }

    const res = await target.run(job(action), action)

    expect(res).toEqual({ ok: true, summary: "re-prompted session s1" })
    expect(sendPrompt).toHaveBeenCalledWith("s1", "hi", { source: "cron" })
    expect(target.promptTargetSessionId(job(action))).toBe("s1")
  })

  it("reads `agent:<label>` in sessionId as a label target", async () => {
    const { registry, sendPrompt } = fakeRegistry([
      session("old", { label: "coach", startedAt: "2026-01-01T00:00:00.000Z" }),
      session("new", { label: "Coach", startedAt: "2026-01-02T00:00:00.000Z" }),
    ])
    const target = createPromptSessionTarget({ registry })
    const action: PromptSessionAction = { kind: "prompt-session", sessionId: "agent:coach", prompt: "hi" }

    expect(promptSessionLabel(action)).toBe("coach")
    const res = await target.run(job(action), action)

    expect(res).toMatchObject({ ok: true, sessionId: "new", observe: false })
    expect(res.summary).toBe("agent label 'coach' → re-prompted session new")
    expect(sendPrompt).toHaveBeenCalledWith("new", "hi", { source: "cron" })
    expect(target.promptTargetSessionId(job(action))).toBe("new")
  })

  it("resolves the `agent` label field, operatorLabel included", async () => {
    const { registry, sendPrompt } = fakeRegistry([session("r1", { operatorLabel: "researcher" })])
    const target = createPromptSessionTarget({ registry })
    const action: PromptSessionAction = { kind: "prompt-session", agent: "researcher", prompt: "go" }

    expect(target.resolveLabelTarget("researcher", "cron_test")).toMatchObject({ kind: "live" })
    const res = await target.run(job(action), action)

    expect(res).toMatchObject({ ok: true, sessionId: "r1", observe: false })
    expect(sendPrompt).toHaveBeenCalledWith("r1", "go", { source: "cron" })
  })

  it("revives a dead label target through the restart path", async () => {
    const dead = session("d1", { label: "coach", status: "exited", processAlive: false } as Partial<SessionDescriptor>)
    const { registry, sendPrompt } = fakeRegistry([dead])
    const restartSession = vi.fn(async () => ({ desc: session("d2"), resumeVia: "agent-resume" }))
    const target = createPromptSessionTarget({
      registry,
      resolveAgentAdapter,
      daemonMcpUrl: "http://127.0.0.1:1/mcp",
      restartSession: restartSession as never,
    })
    const action: PromptSessionAction = { kind: "prompt-session", agent: "coach", prompt: "wake" }

    expect(target.promptTargetSessionId(job(action))).toBeUndefined()
    const res = await target.run(job(action), action)

    expect(restartSession).toHaveBeenCalledWith(registry, resolveAgentAdapter, dead, {
      forceAgentResume: true, automated: true,
      daemonMcpUrl: "http://127.0.0.1:1/mcp",
    })
    expect(sendPrompt).toHaveBeenCalledWith("d2", "wake", { source: "cron" })
    expect(res).toMatchObject({ ok: true, sessionId: "d2", observe: false })
    expect(res.summary).toBe(
      "agent label 'coach' → session 'd1' was gone — resumed as 'd2' (agent-resume) and re-prompted",
    )
  })

  it("revives a dead session-id target and re-points the action", async () => {
    const dead = session("d1", { status: "exited", processAlive: false } as Partial<SessionDescriptor>)
    const { registry } = fakeRegistry([dead])
    const restartSession = vi.fn(async () => ({ desc: session("d2"), resumeVia: "" }))
    const target = createPromptSessionTarget({ registry, resolveAgentAdapter, restartSession: restartSession as never })
    const action: PromptSessionAction = { kind: "prompt-session", sessionId: "d1", prompt: "wake" }

    const res = await target.run(job(action), action)

    expect(action.sessionId).toBe("d2")
    expect(res.summary).toBe("session 'd1' was gone — resumed as 'd2' (fresh spawn, no continuity) and re-prompted")
  })

  it("fails an unknown label with the same error as before", async () => {
    const { registry } = fakeRegistry([session("s1", { label: "coach" })])
    const target = createPromptSessionTarget({ registry })
    const action: PromptSessionAction = { kind: "prompt-session", agent: "nobody", prompt: "hi" }

    await expect(target.run(job(action), action)).rejects.toThrow(
      "cron job 'cron_test': no session matches agent label 'nobody' (no session carries that label)",
    )
    expect(target.promptTargetSessionId(job(action))).toBeUndefined()
  })
})
