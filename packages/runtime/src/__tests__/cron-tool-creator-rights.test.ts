/**
 * A cron `kind:"tool"` action runs with its creator's rights, and a workflow `tool` step is held to the tool lists of the session that started it.
 */
import { describe, it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WorkflowHandle } from "@agentproto/workflow"
import { createCronScheduler } from "../automation/cron-scheduler.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createGuardedToolCall } from "../tools/guarded-call/guarded-call.js"
import { listsRefusal } from "../tools/launcher-gate.js"
import { createDaemonToolRegistry } from "../tools/workflow-tool-registry.js"

type Row = { toolRestrictions?: { denyTools?: string[]; allowTools?: string[] }; toolDenyGrants?: never[] }

function setup() {
  const workspace = mkdtempSync(join(tmpdir(), "cron-rights-"))
  const rows = new Map<string, Row>()
  const handler = vi.fn(async (_name: string, _inputs: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify({ id: "s1" }) }] }))
  const tools = { call: handler, hint: async () => undefined }
  const guard = createGuardedToolCall({ tools, sessions: { get: id => rows.get(id) as never } })
  const sessionEvents = createSessionEventBus()
  const real = createSessionsRegistry({ sessionEvents, persistPath: join(workspace, "sessions.json") })
  // The scheduler and the guard see the same sessions, as in the daemon.
  const registry = { ...real, get: (id: string) => (rows.get(id) as never) ?? real.get(id) }
  const scheduler = createCronScheduler({ sessionEvents, registry, dispatchTool: handler, toolGuard: guard, workspace })
  return { workspace, rows, handler, scheduler }
}

const action = { kind: "tool", tool: "agent_start", inputs: { adapter: "mock", prompt: "x" } } as const
const executor = { kind: "session", sessionId: "sess_exec", proof: "proven" } as const

describe("cron tool actions run as their creator", () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  it("refuses at creation a tool its creating session may not call", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", { toolRestrictions: { denyTools: ["agent_start", "agent_prompt"] } })
    await expect(scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: executor })).rejects.toThrow(/tool_refused_for_principal/)
    expect(handler).not.toHaveBeenCalled()
    scheduler.shutdown()
  })

  it("refuses at fire time when the restriction came after creation, as a failed run", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", {})
    const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: executor })
    rows.set("sess_exec", { toolRestrictions: { denyTools: ["agent_start"] } })
    const { result } = (await scheduler.run(job.id)) as { result: { ok: boolean; summary: string } }
    expect(result.ok).toBe(false)
    expect(result.summary).toMatch(/tool_refused_for_principal/)
    expect(handler).not.toHaveBeenCalled()
    scheduler.shutdown()
  })

  it("refuses at fire time when the creating session's record is gone", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", {})
    const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: executor })
    rows.delete("sess_exec")
    const { result } = (await scheduler.run(job.id)) as { result: { ok: boolean; summary: string } }
    expect(result.ok).toBe(false)
    expect(result.summary).toMatch(/no longer exists/)
    expect(handler).not.toHaveBeenCalled()
    scheduler.shutdown()
  })

  it("an operator cron is accepted and fires as before", async () => {
    const { workspace, handler, scheduler } = setup()
    dirs.push(workspace)
    const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: { kind: "operator" } })
    const { result } = (await scheduler.run(job.id)) as { result: { ok: boolean; summary: string } }
    expect(result.ok).toBe(true)
    expect(handler).toHaveBeenCalledWith("agent_start", action.inputs)
    scheduler.shutdown()
  })

  it("a session that may call the tool fires through the guard", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", { toolRestrictions: { denyTools: ["agent_prompt"] } })
    const job = await scheduler.create({ schedule: "0 0 1 1 *", action, createdBy: executor })
    expect((await scheduler.run(job.id)).result?.ok).toBe(true)
    expect(handler).toHaveBeenCalledOnce()
    scheduler.shutdown()
  })
})

describe("a kind:\"agent\" cron action is judged as agent_start", () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const agentAction = { kind: "agent", adapter: "mock", prompt: "x" } as never

  it("is refused at creation for a creator denied agent_start", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", { toolRestrictions: { denyTools: ["agent_start"] } })
    await expect(scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, createdBy: executor })).rejects.toThrow(/tool_refused_for_principal/)
    expect(handler).not.toHaveBeenCalled()
    scheduler.shutdown()
  })

  it("is refused at fire time when the restriction came after creation", async () => {
    const { workspace, rows, handler, scheduler } = setup()
    dirs.push(workspace)
    rows.set("sess_exec", {})
    const job = await scheduler.create({ schedule: "0 0 1 1 *", action: agentAction, createdBy: executor })
    rows.set("sess_exec", { toolRestrictions: { denyTools: ["agent_start"] } })
    await expect(scheduler.run(job.id).then(r => r.result)).resolves.toMatchObject({ ok: false, summary: expect.stringMatching(/tool_refused_for_principal/) })
    expect(handler).not.toHaveBeenCalled()
    scheduler.shutdown()
  })
})

describe("no caller reads the MCP SDK's _registeredTools but the guarded call's lookup", () => {
  it("only in-process-tools.ts (and the build-time tool-surface, and tool-subset's pruning) does", () => {
    const src = join(__dirname, "..")
    const files = (readdirSync(src, { recursive: true }) as string[])
      .filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__") && readFileSync(join(src, f), "utf8").includes("_registeredTools"))
      .sort()
    expect(files).toEqual([
      "tools/guarded-call/in-process-tools.ts",
      "tools/tool-subset.ts", // removes registered tools a session's lists refuse: it calls remove(), never a handler
      "tools/tool-surface.ts",
    ])
  })
})

describe("a workflow started by a session the lists refuse", () => {
  const handle = { id: "wf", steps: [{ id: "s", kind: "tool", tool: "agent_start" }] } as unknown as WorkflowHandle
  const sessions = { get: (id: string) => (id === "sess_exec" ? ({ id, toolRestrictions: { denyTools: ["agent_start"] } } as never) : undefined) }
  const run = (launchers: { sessionId: string; proved: boolean }[] | undefined) => {
    const dispatch = vi.fn(async () => ({ content: [{ type: "text", text: "{}" }] }))
    const refuse = launchers === undefined ? undefined : async (tool: string) => listsRefusal({ tool, launchers, sessions })
    const reg = createDaemonToolRegistry(handle, dispatch, refuse)
    return { dispatch, step: () => reg.candidates[0]!.execute["agent_start"]!({ input: { adapter: "mock" }, signal: new AbortController().signal } as never) }
  }

  it("cannot run an agent_start tool step", async () => {
    const { dispatch, step } = run([{ sessionId: "sess_exec", proved: true }])
    await expect(step()).rejects.toThrow(/tool "agent_start" is refused to the session that started this run \(sess_exec\): "agent_start" is in the deny list/)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("is refused when the starting session is gone", async () => {
    const { dispatch, step } = run([{ sessionId: "sess_gone", proved: true }])
    await expect(step()).rejects.toThrow(/no longer exists/)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("runs as before when no starting session is known", async () => {
    const { dispatch, step } = run(undefined)
    await step()
    expect(dispatch).toHaveBeenCalledOnce()
  })
})
