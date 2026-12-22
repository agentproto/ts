import { describe, expect, it } from "vitest"

import type { SessionDescriptor } from "../sessions/sessions.js"
import { runIdleReapPass, type IdleReaperRegistry } from "../automation/idle-reaper.js"
import { buildWaitingOnIndex } from "../sessions/waiting-on.js"
import { isChildPromptSource } from "../sessions/prompt-queue.js"
import { isAutomatedPromptSource } from "../automation/session-retirement.js"
import { cancelJobsOnSessionKill, holdsOpenToolJob, toolJobWaitingSource } from "./session-state.js"
import type { ToolJob } from "./types.js"

function job(id: string, caller: string, over: Partial<ToolJob> = {}): ToolJob {
  return {
    id,
    status: "running",
    callerSessionId: caller,
    tool: "mcp_imported_call",
    targetId: "agentproto/mcp_imported_call",
    startedAt: "2026-12-22T00:00:00.000Z",
    detachedAt: "2026-12-22T00:00:15.000Z",
    ...over,
  }
}

/** Fake registry: only what the adapters read. */
function fakeRegistry(jobs: ToolJob[]) {
  const open = (c: string): ToolJob[] => jobs.filter(j => j.callerSessionId === c && j.status === "running")
  return {
    jobs,
    openJobs: open,
    openCount: (c: string) => open(c).length,
    cancelAllForCaller: (c: string) => {
      const mine = open(c)
      for (const j of mine) j.status = "cancelled"
      return mine.length
    },
  }
}

const NOW = Date.parse("2026-12-22T01:00:00Z")
const row = (id: string): SessionDescriptor =>
  ({
    id,
    kind: "agent-cli",
    workspaceSlug: "default",
    command: "claude (agent)",
    pid: null,
    status: "running",
    startedAt: "2026-12-22T00:00:00Z",
    lastActivityAt: "2026-12-22T00:00:00Z",
    adapterSlug: "claude-code",
    adapterSessionId: `acp-${id}`,
    cwd: "/tmp",
  }) as SessionDescriptor

describe("idle reaper and open tool jobs", () => {
  it("spares a session with an open job, reaps it once the job settled", () => {
    const reg = fakeRegistry([job("tj_00000001", "s1")])
    const reaped: string[] = []
    const registry: IdleReaperRegistry = {
      list: () => [row("s1")],
      reapIdle: id => (reaped.push(id), true),
    }
    const run = (): void => {
      runIdleReapPass({ registry, idleReapAfterMs: 30 * 60_000, now: () => NOW, holdsToolJob: holdsOpenToolJob(reg) })
    }
    run()
    expect(reaped).toEqual([])
    reg.jobs[0]!.status = "done"
    run()
    expect(reaped).toEqual(["s1"])
  })
})

describe("waitingOn tool-job entries", () => {
  it("lists one entry per open job, stable across reads", () => {
    const reg = fakeRegistry([
      job("tj_00000002", "s1", { label: "crm/export" }),
      job("tj_00000001", "s1"),
      job("tj_00000003", "s1", { status: "done" }),
      job("tj_00000004", "s2"),
    ])
    const sessions = [{ id: "s1" }, { id: "s2" }, { id: "s3" }]
    const build = () => buildWaitingOnIndex({ listToolJobs: toolJobWaitingSource(reg) }, { sessions })
    const a = build()
    expect(a.get("s1")).toEqual([
      { kind: "tool-job", target: { type: "job", id: "tj_00000002" }, label: "crm/export", since: "2026-12-22T00:00:15.000Z" },
      { kind: "tool-job", target: { type: "job", id: "tj_00000001" }, label: "mcp_imported_call", since: "2026-12-22T00:00:15.000Z" },
    ])
    expect(a.get("s2")).toHaveLength(1)
    expect(a.has("s3")).toBe(false)
    expect(JSON.stringify([...build()])).toBe(JSON.stringify([...a]))
  })
})

describe("tool-job prompt source", () => {
  it("is never matched as a structured answer and is automated", () => {
    expect(isChildPromptSource("tool-job:tj_12345678")).toBe(true)
    expect(isChildPromptSource("user")).toBe(false)
    expect(isAutomatedPromptSource("tool-job:tj_12345678")).toBe(true)
  })
})

describe("cancelJobsOnSessionKill", () => {
  it("cancels on kill only", () => {
    const reg = fakeRegistry([job("tj_00000001", "s1")])
    let handler!: (ev: { sessionId: string; status: "exited" | "killed" | "error"; reason?: string }) => void
    const off = cancelJobsOnSessionKill(reg, { on: (_t, h) => ((handler = h), () => {}) })
    handler({ sessionId: "s1", status: "exited" })
    handler({ sessionId: "s1", status: "killed", reason: "idle-reaped" })
    handler({ sessionId: "s1", status: "killed", reason: "guard-reaped" })
    expect(reg.openCount("s1")).toBe(1)
    handler({ sessionId: "s1", status: "killed", reason: "operator-stopped" })
    expect(reg.openCount("s1")).toBe(0)
    expect(typeof off).toBe("function")
  })
})
