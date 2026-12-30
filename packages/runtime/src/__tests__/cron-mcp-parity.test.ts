/**
 * cron_create / cron_list / cron_run parity with the scheduler's CronAction
 * union: `kind:"tool"` is exposed (minus cron_* self-scheduling), and an
 * `agent` action IS agent_start's input shape (minus `wait`), fired as a
 * real `agent_start` call, so access.profileRef, role, … need no cron code.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerOrchestrationTools } from "../orchestration/orchestration-tools.js"
import {
  createCronScheduler,
  type CronJob,
  type CronScheduler,
  type CronTurnObservation,
  type CronTurnObserver,
} from "../automation/cron-scheduler.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import { agentStartInputShape } from "../spawn/agent-start-schema.js"
import { runWithDetachMode } from "../tool-jobs/detach-context.js"
import { runWithProof } from "../operator-proof/context.js"

type DispatchTool = (name: string, inputs: Record<string, unknown>) => Promise<unknown>

const tmpDirs: string[] = []
const schedulers: CronScheduler[] = []

afterEach(() => {
  for (const s of schedulers.splice(0)) s.shutdown()
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true }) } catch { /* ignore */ }
  }
})

function makeScheduler(
  opts: { dispatchTool?: DispatchTool; persistPath?: string; observeTurn?: CronTurnObserver } = {},
) {
  const workspace = mkdtempSync(join(tmpdir(), "cron-parity-"))
  tmpDirs.push(workspace)
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const scheduler = createCronScheduler({
    sessionEvents,
    registry,
    workspace,
    ...(opts.dispatchTool ? { dispatchTool: opts.dispatchTool } : {}),
    ...(opts.persistPath ? { persistPath: opts.persistPath } : {}),
    ...(opts.observeTurn ? { observeTurn: opts.observeTurn } : {}),
  })
  schedulers.push(scheduler)
  return { scheduler, sessionEvents, registry }
}

async function buildClient(
  scheduler: CronScheduler,
  extra: {
    toolSubset?: ReadonlySet<string>
    callerSessionId?: string
    callerScope?: { ownerSessionId?: string }
    credentialSessionId?: string
    registry?: SessionsRegistry
  } = {},
): Promise<Client> {
  const sessionEvents = createSessionEventBus()
  const { registry: givenRegistry, ...toolOptions } = extra
  const registry = givenRegistry ?? createSessionsRegistry({ sessionEvents, persist: false })
  const server = new McpServer({ name: "cron-parity-test", version: "0.0.0" })
  registerOrchestrationTools(server, {
    registry,
    sessionEvents,
    eventRing: createEventRing(),
    cronScheduler: scheduler,
    ...toolOptions,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "cron-parity-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

/** Calls a tool and normalises "rejected" to {isError, text} whether the SDK
 *  surfaces input-validation failure as an error result or a thrown McpError. */
async function call(client: Client, name: string, args: Record<string, unknown>) {
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text?: string }>
      isError?: boolean
    }
    return { isError: result.isError === true, text: result.content[0]?.text ?? "" }
  } catch (err) {
    return { isError: true, text: err instanceof Error ? err.message : String(err) }
  }
}

const okResult = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] })

describe("cron_create schema — kind:\"tool\"", () => {
  it("exposes cron_update and paginated cron_runs", async () => {
    const { scheduler } = makeScheduler({ dispatchTool: async () => ({ content: [{ type: "text", text: "ok" }] }) })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "* * * * *", action: { kind: "tool", tool: "session_list" },
    })
    const jobId = (JSON.parse(created.text) as { jobId: string }).jobId
    const paused = await call(client, "cron_update", { jobId, active: false, label: "paused" })
    expect(paused.isError).toBe(false)
    expect(JSON.parse(paused.text)).toMatchObject({ active: false, label: "paused" })
    await call(client, "cron_run", { jobId })
    await call(client, "cron_run", { jobId })
    const page = await call(client, "cron_runs", { jobId, limit: 1 })
    expect(page.isError).toBe(false)
    const body = JSON.parse(page.text) as { runs: Array<{ jobId: string }>; nextCursor: string }
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]).toMatchObject({ jobId, trigger: "manual" })
    expect(body.nextCursor).toBeTruthy()
    const next = await call(client, "cron_runs", { jobId, limit: 1, cursor: body.nextCursor })
    expect((JSON.parse(next.text) as { runs: unknown[] }).runs).toHaveLength(1)
  })
  it("accepts a tool action and cron_list (full) returns it", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 3 * * *",
      action: { kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } },
    })
    expect(created.isError).toBe(false)
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const listed = await call(client, "cron_list", { full: true })
    const { jobs } = JSON.parse(listed.text) as { jobs: CronJob[] }
    expect(jobs.find(j => j.id === jobId)?.action).toEqual({
      kind: "tool",
      tool: "worktree_gc",
      inputs: { dryRun: true },
    })
  })

  it("tags a session-created job ownedBy and cron_list shows ownedBy/expiresAt", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler, { callerSessionId: "sess_coach" })
    const created = await call(client, "cron_create", {
      schedule: "0 20 * * *",
      action: { kind: "tool", tool: "worktree_gc" },
    })
    expect(created.isError).toBe(false)
    const { jobId, ownedBy, expiresAt } = JSON.parse(created.text) as {
      jobId: string
      ownedBy?: string
      expiresAt?: string
    }
    expect(ownedBy).toBe("sess_coach")
    expect(expiresAt).toBeTruthy()

    // Visible in the COMPACT list — a fact of the job, not a `full:` extra.
    const listed = await call(client, "cron_list", {})
    const { jobs } = JSON.parse(listed.text) as {
      jobs: Array<{ id: string; ownedBy?: string; expiresAt?: string }>
    }
    const row = jobs.find(j => j.id === jobId)
    expect(row?.ownedBy).toBe("sess_coach")
    expect(row?.expiresAt).toBeTruthy()
  })

  it("defaults an operator-created job to no owner and no expiry", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 20 * * *",
      action: { kind: "tool", tool: "worktree_gc" },
    })
    const { ownedBy, expiresAt } = JSON.parse(created.text) as {
      ownedBy?: string
      expiresAt?: string
    }
    expect(ownedBy).toBeUndefined()
    expect(expiresAt).toBeUndefined()
  })

    it.each(["cron_create", "cron_run", "cron_delete", "create_tool", "delete_tool", "create_agent"])(
    "refuses self-scheduling / authoring tool %s",
    async tool => {
      const { scheduler } = makeScheduler()
      const client = await buildClient(scheduler)
      const res = await call(client, "cron_create", {
        schedule: "* * * * *",
        action: { kind: "tool", tool, inputs: {} },
      })
      expect(res.isError).toBe(true)
      expect(res.text).toMatch(/self-scheduling/)
      expect(scheduler.list()).toHaveLength(0)
    },
  )

  it("scheduler.create() refuses cron_* even when called directly", async () => {
    const { scheduler } = makeScheduler()
    await expect(
      scheduler.create({ schedule: "* * * * *", action: { kind: "tool", tool: "cron_create" } }),
    ).rejects.toThrow(/self-scheduling/)
  })

  it("scheduler.create() refuses create_tool as a cron tool action (Block 3.4)", async () => {
    const { scheduler } = makeScheduler()
    await expect(
      scheduler.create({ schedule: "* * * * *", action: { kind: "tool", tool: "create_tool" } }),
    ).rejects.toThrow(/self-scheduling/)
  })

  it("a hand-edited persisted cron_* tool job is refused at fire time, never dispatched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-parity-persist-"))
    tmpDirs.push(dir)
    const persistPath = join(dir, "cron-jobs.json")
    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          id: "cron_evil",
          schedule: "0 0 1 1 *",
          recurring: true,
          active: true,
          createdAt: new Date().toISOString(),
          action: { kind: "tool", tool: "cron_create", inputs: {} },
        },
      ]),
    )
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({}))
    const { scheduler } = makeScheduler({ dispatchTool, persistPath })
    const { result } = await scheduler.run("cron_evil")
    expect(result?.ok).toBe(false)
    expect(result?.summary).toMatch(/self-scheduling/)
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("a scoped server (toolSubset) cannot schedule a tool outside its subset", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler, {
      toolSubset: new Set(["cron_create", "cron_list", "session_list"]),
    })
    const denied = await call(client, "cron_create", {
      schedule: "* * * * *",
      action: { kind: "tool", tool: "command_execute", inputs: {} },
    })
    expect(denied.isError).toBe(true)
    expect(denied.text).toMatch(/not in this server's tool subset/)
    const allowed = await call(client, "cron_create", {
      schedule: "* * * * *",
      action: { kind: "tool", tool: "session_list", inputs: {} },
    })
    expect(allowed.isError).toBe(false)
  })

  it("still rejects an unknown action kind", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const res = await call(client, "cron_create", {
      schedule: "* * * * *",
      action: { kind: "nope", tool: "x" },
    })
    expect(res.isError).toBe(true)
  })
})

describe("cron_create schema — agent action is agent_start's own shape", () => {
  const supervisorAction = {
    kind: "agent",
    adapter: "claude-code",
    prompt: "supervise tonight's run",
    access: { profileRef: "claude-team" },
    role: "supervisor",
    label: "nightly-supervisor",
    effort: "high",
    worktree: { slug: "nightly", base: "origin/main" },
    keepAlive: true,
    attach: false,
  }

  it("accepts access.profileRef + role (+ the rest) and cron_list returns them", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "10 22 * * *",
      recurring: false,
      action: supervisorAction,
    })
    expect(created.isError).toBe(false)
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const listed = await call(client, "cron_list", { full: true })
    const { jobs } = JSON.parse(listed.text) as { jobs: CronJob[] }
    expect(jobs.find(j => j.id === jobId)?.action).toEqual(supervisorAction)
  })

  it("advertises exactly agent_start's fields (minus wait and the daemon-internal remoteParent and credentialRelay) on the agent action", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const { tools } = await client.listTools()
    const cronCreate = tools.find(t => t.name === "cron_create")!
    const action = (cronCreate.inputSchema.properties as Record<string, { anyOf?: unknown[] }>).action!
    const agentVariant = (action.anyOf as Array<{ properties: Record<string, { const?: unknown }> }>).find(
      v => v.properties.kind?.const === "agent",
    )!
    // `remoteParent` is daemon-internal (parent relay): a cron job fires later
    // as a root call, so it must never carry one.
    const expected = Object.keys(agentStartInputShape).filter(k => k !== "wait" && k !== "remoteParent" && k !== "credentialRelay" && k !== "blindSecrets")
    expect(Object.keys(agentVariant.properties).sort()).toEqual([...expected, "kind"].sort())
  })

  it("rejects what agent_start's schema rejects (empty profileRef, bad worktree slug)", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    for (const bad of [
      { access: { profileRef: "" } },
      { worktree: { slug: "Not Kebab" } },
      { worktree: { unknownKey: 1 } },
    ]) {
      const res = await call(client, "cron_create", {
        schedule: "* * * * *",
        action: { kind: "agent", adapter: "claude-code", prompt: "x", ...bad },
      })
      expect(res.isError, JSON.stringify(bad)).toBe(true)
    }
    expect(scheduler.list()).toHaveLength(0)
  })

  it("cron_run fires the job through agent_start with profileRef/role threaded through", async () => {
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({ id: "sess_spawned" }))
    const { scheduler } = makeScheduler({ dispatchTool })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "10 22 * * *",
      recurring: false,
      action: { ...supervisorAction, cwd: "/repo" },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const ran = await call(client, "cron_run", { jobId })
    expect(ran.isError).toBe(false)
    expect(JSON.parse(ran.text).result).toEqual({
      ok: true,
      summary: "spawned session sess_spawned (harness=claude-code)",
    })

    expect(dispatchTool).toHaveBeenCalledTimes(1)
    const [tool, inputs] = dispatchTool.mock.calls[0]!
    expect(tool).toBe("agent_start")
    const { kind: _kind, ...fields } = supervisorAction
    expect(inputs).toEqual({ ...fields, cwd: "/repo", origin: `cron:${jobId}` })
  })

  it("an agent action with a slot access fires agent_start with the slot unchanged (resolved by the spawn)", async () => {
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({ id: "sess_spawned" }))
    const { scheduler } = makeScheduler({ dispatchTool })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "10 22 * * *",
      recurring: false,
      action: { ...supervisorAction, access: { profileRef: "slot:claude-primary" } },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }
    await call(client, "cron_run", { jobId })
    const [, inputs] = dispatchTool.mock.calls[0]!
    expect(inputs).toMatchObject({ access: { profileRef: "slot:claude-primary" } })
  })

  it("any agent_start field round-trips to the agent_start handler with no cron-specific code", async () => {
    // A real `agent_start`-registered server stands in for the daemon's
    // internal one: `dispatchTool` reaches its handler exactly like index.ts
    // does. None of these fields is named anywhere in the cron code.
    const received: Array<Record<string, unknown>> = []
    const internal = new McpServer({ name: "internal", version: "0.0.0" })
    internal.registerTool("agent_start", { inputSchema: agentStartInputShape }, async input => {
      received.push(input as Record<string, unknown>)
      return okResult({ id: "sess_rt" }) as { content: Array<{ type: "text"; text: string }> }
    })
    const registered = (internal as unknown as {
      _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => unknown }>
    })._registeredTools
    const dispatchTool: DispatchTool = async (name, inputs) => registered[name]!.handler(inputs, {})

    const { scheduler } = makeScheduler({ dispatchTool })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 0 1 1 *",
      action: {
        kind: "agent",
        adapter: "claude-code",
        prompt: "x",
        idempotencyKey: "nightly-2026-09-26",
        notifyParentOnCrash: "true", // stringified MCP bool, coerced by the shared schema
        maxCostUsd: 5,
        promptAppend: "be brief",
        wait: true, // omitted for a detached fire
      },
    })
    expect(created.isError).toBe(false)
    const { jobId } = JSON.parse(created.text) as { jobId: string }
    expect(scheduler.get(jobId)?.action).not.toHaveProperty("wait")

    await scheduler.run(jobId)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      idempotencyKey: "nightly-2026-09-26",
      notifyParentOnCrash: true,
      maxCostUsd: 5,
      promptAppend: "be brief",
      origin: `cron:${jobId}`,
    })
    expect(received[0]).not.toHaveProperty("wait")
  })

  it("a hand-edited persisted agent job with an invalid field fails at fire time, never dispatched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-parity-bad-agent-"))
    tmpDirs.push(dir)
    const persistPath = join(dir, "cron-jobs.json")
    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          id: "cron_bad",
          schedule: "0 0 1 1 *",
          recurring: true,
          active: true,
          createdAt: new Date().toISOString(),
          action: { kind: "agent", adapter: "claude-code", prompt: "x", access: { profileRef: "" } },
        },
      ]),
    )
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({ id: "x" }))
    const { scheduler } = makeScheduler({ dispatchTool, persistPath })
    const { result } = await scheduler.run("cron_bad")
    expect(result?.ok).toBe(false)
    expect(result?.summary).toMatch(/invalid agent_start fields: access.profileRef/)
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("surfaces an agent_start failure as the job's failed result", async () => {
    const dispatchTool = vi.fn<DispatchTool>(async () => ({
      content: [{ type: "text", text: "auth profile \"gone\" not found" }],
      isError: true,
    }))
    const { scheduler } = makeScheduler({ dispatchTool })
    const job = await scheduler.create({
      schedule: "* * * * *",
      action: { kind: "agent", adapter: "claude-code", prompt: "x", access: { profileRef: "gone" } },
    })
    const { result } = await scheduler.run(job.id)
    expect(result?.ok).toBe(false)
    expect(result?.summary).toMatch(/agent_start failed: auth profile "gone" not found/)
  })

  it("a persisted legacy agent job (pre-existing fields only) loads unchanged and fires via agent_start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-parity-legacy-"))
    tmpDirs.push(dir)
    const persistPath = join(dir, "cron-jobs.json")
    const legacy = {
      id: "cron_legacy",
      schedule: "0 9 * * 1-5",
      recurring: true,
      active: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      action: {
        kind: "agent",
        adapter: "claude-code",
        prompt: "morning",
        cwd: "/repo",
        model: "m",
        mode: "plan",
        permissionHold: true,
        options: { skills: "docs" },
      },
    }
    writeFileSync(persistPath, JSON.stringify([legacy]))
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({ id: "sess_legacy" }))
    const { scheduler } = makeScheduler({ dispatchTool, persistPath })
    expect(scheduler.get("cron_legacy")).toEqual(legacy)

    const { result } = await scheduler.run("cron_legacy")
    expect(result?.ok).toBe(true)
    const { kind: _kind, ...fields } = legacy.action
    expect(dispatchTool).toHaveBeenCalledWith("agent_start", { ...fields, origin: "cron:cron_legacy" })
  })
})

describe("cron notify", () => {
  it("cron_create persists notify and the compact cron_list shows it", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "*/30 * * * *",
      notify: "onFailure",
      action: { kind: "command", command: "echo" },
    })
    expect(created.isError).toBe(false)
    const { jobId } = JSON.parse(created.text) as { jobId: string }
    expect(scheduler.get(jobId)?.notify).toBe("onFailure")

    const listed = await call(client, "cron_list", {})
    expect(listed.isError).toBe(false)
    const { jobs } = JSON.parse(listed.text) as { jobs: Array<{ id: string; notify?: string }> }
    expect(jobs.find(j => j.id === jobId)?.notify).toBe("onFailure")
  })

  it("defaults notify to always, and cron_update can set and clear it", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "*/30 * * * *",
      action: { kind: "command", command: "echo" },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }
    const before = await call(client, "cron_list", {})
    const beforeJobs = JSON.parse(before.text) as { jobs: Array<{ id: string; notify?: string }> }
    expect(beforeJobs.jobs.find(j => j.id === jobId)?.notify).toBe("always")

    const updated = await call(client, "cron_update", { jobId, notify: "onFailure" })
    expect(updated.isError).toBe(false)
    expect(JSON.parse(updated.text)).toMatchObject({ notify: "onFailure" })

    const cleared = await call(client, "cron_update", { jobId, notify: null })
    expect(cleared.isError).toBe(false)
    expect(scheduler.get(jobId)?.notify).toBeUndefined()
  })

  it("rejects an invalid notify on create and update", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "*/30 * * * *",
      notify: "sometimes",
      action: { kind: "command", command: "echo" },
    })
    expect(created.isError).toBe(true)
    expect(scheduler.list()).toHaveLength(0)

    const ok = await call(client, "cron_create", {
      schedule: "*/30 * * * *",
      action: { kind: "command", command: "echo" },
    })
    const { jobId } = JSON.parse(ok.text) as { jobId: string }
    const badUpdate = await call(client, "cron_update", { jobId, notify: "sometimes" })
    expect(badUpdate.isError).toBe(true)
    expect(scheduler.get(jobId)?.notify).toBeUndefined()
  })

  it("loads a persisted legacy job without notify unchanged alongside one that has it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-parity-notify-"))
    tmpDirs.push(dir)
    const persistPath = join(dir, "cron-jobs.json")
    const legacy = {
      id: "cron_legacy_notify",
      schedule: "0 9 * * 1-5",
      recurring: true,
      active: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      action: { kind: "command", command: "echo" },
    }
    const modern = {
      ...legacy,
      id: "cron_modern_notify",
      notify: "onFailure",
    }
    writeFileSync(persistPath, JSON.stringify([legacy, modern]))
    const { scheduler } = makeScheduler({ persistPath })
    expect(scheduler.get("cron_legacy_notify")).toEqual(legacy)
    expect(scheduler.get("cron_modern_notify")?.notify).toBe("onFailure")

    const client = await buildClient(scheduler)
    const listed = await call(client, "cron_list", {})
    const { jobs } = JSON.parse(listed.text) as { jobs: Array<{ id: string; notify?: string }> }
    expect(jobs.find(j => j.id === "cron_legacy_notify")?.notify).toBe("always")
    expect(jobs.find(j => j.id === "cron_modern_notify")?.notify).toBe("onFailure")
  })
})

describe("cron createdBy: the creating principal, frozen", () => {
  type Listed = { jobs: Array<{ id: string; createdBy?: unknown }> }

  function registeredSession(registry: SessionsRegistry): string {
    return registry.spawn({ kind: "command", workspaceSlug: "default", argv: ["true"], cwd: "/tmp" }).id
  }

  async function createJob(client: Client) {
    const created = await call(client, "cron_create", {
      schedule: "0 20 * * *",
      action: { kind: "tool", tool: "worktree_gc" },
    })
    expect(created.isError).toBe(false)
    return JSON.parse(created.text) as { jobId: string; createdBy?: unknown }
  }

  function makeRegistry(): SessionsRegistry {
    return createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
  }

  it("an operator call (no caller) records {kind:operator}; the answer, the compact list and the job carry it", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const { jobId, createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "operator" })
    expect(scheduler.get(jobId)?.createdBy).toEqual({ kind: "operator" })
    const listed = JSON.parse((await call(client, "cron_list", {})).text) as Listed
    expect(listed.jobs.find(j => j.id === jobId)?.createdBy).toEqual({ kind: "operator" })
  })

  it("a caller claim without a credential is a claimed session", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    const sessionId = registeredSession(registry)
    const client = await buildClient(scheduler, { registry, callerSessionId: sessionId })
    const { createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "session", sessionId, proof: "claimed" })
  })

  it("a credential minted for the claimed session is a proven session", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    const sessionId = registeredSession(registry)
    const client = await buildClient(scheduler, {
      registry,
      callerSessionId: sessionId,
      credentialSessionId: sessionId,
    })
    const { createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "session", sessionId, proof: "proven" })
  })

  it("a credential minted for another session is recorded as the claim it was", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    const sessionId = registeredSession(registry)
    const otherId = registeredSession(registry)
    const client = await buildClient(scheduler, {
      registry,
      callerSessionId: sessionId,
      credentialSessionId: otherId,
    })
    const { createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "session", sessionId, proof: "claimed" })
  })

  it("a scoped server (callerScope.ownerSessionId) records a proven session", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    const sessionId = registeredSession(registry)
    const client = await buildClient(scheduler, { registry, callerScope: { ownerSessionId: sessionId } })
    const { createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "session", sessionId, proof: "proven" })
  })

  it("an external row (Claude Desktop, a bare CLI) is recorded as external with its id", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    registry.touchExternal({ id: "desk", host: "claude-desktop" })
    const client = await buildClient(scheduler, { registry, callerSessionId: "desk" })
    const { createdBy } = await createJob(client)
    expect(createdBy).toEqual({ kind: "external", id: "desk" })
  })

  it("is frozen: cron_update (even handed a createdBy), pause, resume and re-arm leave it alone", async () => {
    const { scheduler } = makeScheduler()
    const registry = makeRegistry()
    const sessionId = registeredSession(registry)
    const client = await buildClient(scheduler, {
      registry,
      callerSessionId: sessionId,
      credentialSessionId: sessionId,
    })
    const { jobId } = await createJob(client)
    const frozen = { kind: "session", sessionId, proof: "proven" }

    await call(client, "cron_update", { jobId, label: "renamed", createdBy: { kind: "operator" } })
    expect(scheduler.get(jobId)?.label).toBe("renamed")
    expect(scheduler.get(jobId)?.createdBy).toEqual(frozen)

    await scheduler.update(jobId, { active: false })
    await scheduler.update(jobId, { active: true })
    expect(scheduler.get(jobId)?.createdBy).toEqual(frozen)

    const prompt = await scheduler.create({
      schedule: "* * * * *",
      action: { kind: "prompt-session", sessionId: "sess_old", prompt: "status?" },
      createdBy: { kind: "operator" },
    })
    expect(scheduler.rearmSessionTarget("sess_old", "sess_new")).toEqual([prompt.id])
    expect(scheduler.get(prompt.id)?.createdBy).toEqual({ kind: "operator" })
  })

  it("survives a persist and reload; a legacy job loads unchanged and a malformed value is dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cron-parity-created-by-"))
    tmpDirs.push(dir)
    const persistPath = join(dir, "cron-jobs.json")
    const first = makeScheduler({ persistPath }).scheduler
    const job = await first.create({
      schedule: "0 9 * * 1-5",
      action: { kind: "command", command: "echo" },
      createdBy: { kind: "session", sessionId: "sess_creator", proof: "claimed" },
    })
    first.shutdown()

    const legacy = {
      id: "cron_legacy_created_by",
      schedule: "0 9 * * 1-5",
      recurring: true,
      active: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      action: { kind: "command", command: "echo" },
    }
    const malformed = {
      ...legacy,
      id: "cron_malformed_created_by",
      createdBy: { kind: "session", sessionId: "sess_x", proof: "root" },
    }
    const saved = JSON.parse(readFileSync(persistPath, "utf8")) as unknown[]
    writeFileSync(persistPath, JSON.stringify([...saved, legacy, malformed]))

    const { scheduler } = makeScheduler({ persistPath })
    expect(scheduler.get(job.id)?.createdBy).toEqual({
      kind: "session",
      sessionId: "sess_creator",
      proof: "claimed",
    })
    expect(scheduler.get("cron_legacy_created_by")).toEqual(legacy)
    expect(scheduler.get("cron_malformed_created_by")).toEqual({ ...legacy, id: "cron_malformed_created_by" })
    expect(scheduler.get("cron_malformed_created_by")?.createdBy).toBeUndefined()
  })
})

describe("cron_get", () => {
  it("returns one job in full with health and running: false", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      label: "weekday-tests",
      action: { kind: "tool", tool: "worktree_gc", inputs: { dryRun: true } },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const got = await call(client, "cron_get", { jobId })
    expect(got.isError).toBe(false)

    // Exactly a cron_list `full: true` row plus the live run state.
    const listed = await call(client, "cron_list", { full: true })
    const { jobs } = JSON.parse(listed.text) as { jobs: Array<CronJob & { health: unknown }> }
    const row = jobs.find(j => j.id === jobId)!
    const job = JSON.parse(got.text) as CronJob & { health: unknown; running: boolean }
    expect(job).toEqual({ ...row, running: false })
    expect(job.health).toMatchObject({ consecutiveFailures: 0, maxConsecutiveFailures: 2 })
  })

  it("reports running: true and the spawned session id while a run is observed", async () => {
    let releaseObserve: (obs: CronTurnObservation) => void = () => {}
    let markStarted: () => void = () => {}
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    const observeTurn = vi.fn<CronTurnObserver>(() => {
      markStarted()
      return new Promise<CronTurnObservation>(resolve => {
        releaseObserve = resolve
      })
    })
    const dispatchTool = vi.fn<DispatchTool>(async () => okResult({ id: "sess_spawned" }))
    const { scheduler } = makeScheduler({ dispatchTool, observeTurn })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: { kind: "agent", adapter: "claude-code", prompt: "triage the inbox" },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const runPromise = scheduler.run(jobId)
    await started

    const during = JSON.parse((await call(client, "cron_get", { jobId })).text) as {
      running: boolean
      runningSessionId?: string
    }
    expect(during.running).toBe(true)
    expect(during.runningSessionId).toBe("sess_spawned")

    releaseObserve({ outcome: "produced" })
    await runPromise

    const after = JSON.parse((await call(client, "cron_get", { jobId })).text) as {
      running: boolean
      runningSessionId?: string
    }
    expect(after.running).toBe(false)
    expect(after.runningSessionId).toBeUndefined()
  })

  it("errors on an unknown id", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const got = await call(client, "cron_get", { jobId: "cron_does_not_exist" })
    expect(got.isError).toBe(true)
    expect(got.text).toContain("cron job not found: cron_does_not_exist")
  })
})

describe("cron_update proof on action edit", () => {
  it("keeps a proven operator's proof through cron_update under a proven operator request", async () => {
    const { scheduler } = makeScheduler()
    const job = await scheduler.create({
      schedule: "0 0 1 1 *",
      action: { kind: "tool", tool: "worktree_gc" },
      createdBy: { kind: "operator", proven: true },
    })
    const client = await buildClient(scheduler)
    const updated = await runWithProof({ current: () => ({ kind: "operator" as const }) }, () =>
      call(client, "cron_update", { jobId: job.id, action: { kind: "tool", tool: "worktree_gc" } }),
    )
    expect(updated.isError).toBe(false)
    expect(JSON.parse(updated.text).createdBy).toEqual({ kind: "operator", proven: true })
    expect(scheduler.get(job.id)?.createdBy).toEqual({ kind: "operator", proven: true })
  })
})

describe("cron_run wait and cron_update action merge", () => {
  it("cron_run with wait: false returns after dispatch and the run is finalized in the background", async () => {
    let releaseObserve: (obs: CronTurnObservation) => void = () => {}
    const observeTurn = vi.fn<CronTurnObserver>(
      () =>
        new Promise<CronTurnObservation>(resolve => {
          releaseObserve = resolve
        }),
    )
    const { scheduler } = makeScheduler({
      dispatchTool: async () => okResult({ id: "sess_spawned" }),
      observeTurn,
    })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: { kind: "agent", adapter: "claude-code", prompt: "triage" },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const fired = await call(client, "cron_run", { jobId, wait: false })
    expect(fired.isError).toBe(false)
    const body = JSON.parse(fired.text) as {
      jobId: string
      fired: boolean
      sessionId?: string
      result?: unknown
    }
    expect(body).toMatchObject({ jobId, fired: true, sessionId: "sess_spawned" })
    expect(body.result).toBeUndefined()
    expect(scheduler.runs({ jobId }).runs).toHaveLength(0)

    releaseObserve({ outcome: "produced", tokensOut: 2 })
    await vi.waitFor(() => expect(scheduler.runs({ jobId }).runs).toHaveLength(1))
  })

  it("cron_update merges a partial agent action, keeping access and cwd", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: {
        kind: "agent",
        adapter: "claude-code",
        prompt: "triage",
        cwd: "/repo",
        access: { profileRef: "claude-team" },
      },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }

    const updated = await call(client, "cron_update", {
      jobId,
      action: { kind: "agent", prompt: "next" },
    })
    expect(updated.isError).toBe(false)
    expect((JSON.parse(updated.text) as CronJob).action).toEqual({
      kind: "agent",
      adapter: "claude-code",
      prompt: "next",
      cwd: "/repo",
      access: { profileRef: "claude-team" },
    })
  })

  it("cron_update accepts a partial command patch and a prompt-only prompt-session patch", async () => {
    const { scheduler } = makeScheduler()
    const client = await buildClient(scheduler)

    const cmd = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: { kind: "command", command: "echo" },
    })
    const { jobId: cmdId } = JSON.parse(cmd.text) as { jobId: string }
    const patchedCmd = await call(client, "cron_update", {
      jobId: cmdId,
      action: { kind: "command", args: ["-v"], cwd: "." },
    })
    expect(patchedCmd.isError).toBe(false)
    expect((JSON.parse(patchedCmd.text) as CronJob).action).toEqual({
      kind: "command",
      command: "echo",
      args: ["-v"],
      cwd: ".",
    })

    const prompt = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: { kind: "prompt-session", sessionId: "sess_1", prompt: "old" },
    })
    const { jobId: promptId } = JSON.parse(prompt.text) as { jobId: string }
    const patchedPrompt = await call(client, "cron_update", {
      jobId: promptId,
      action: { kind: "prompt-session", prompt: "new" },
    })
    expect(patchedPrompt.isError).toBe(false)
    expect((JSON.parse(patchedPrompt.text) as CronJob).action).toEqual({
      kind: "prompt-session",
      sessionId: "sess_1",
      prompt: "new",
    })
  })
})

describe("cron tools accept `id` as an alias of `jobId`", () => {
  const TOOLS = ["cron_get", "cron_update", "cron_run", "cron_runs", "cron_delete"] as const

  async function setup() {
    const { scheduler } = makeScheduler({ dispatchTool: async () => okResult({ ok: true }) })
    const client = await buildClient(scheduler)
    const create = async (): Promise<string> => {
      const created = await call(client, "cron_create", {
        schedule: "0 9 * * 1-5",
        action: { kind: "tool", tool: "session_list" },
      })
      return (JSON.parse(created.text) as { jobId: string }).jobId
    }
    return { scheduler, client, create }
  }

  it("takes the `id` of a cron_list row, alone or equal to `jobId`", async () => {
    const { scheduler, client, create } = await setup()
    await create()
    const other = await create()
    await call(client, "cron_run", { jobId: other })
    const { jobs } = JSON.parse((await call(client, "cron_list", {})).text) as { jobs: Array<{ id: string }> }
    const id = jobs.find(j => j.id !== other)!.id

    for (const args of [{ id }, { id, jobId: id }]) {
      const got = await call(client, "cron_get", args)
      expect(got.isError, got.text).toBe(false)
      expect(JSON.parse(got.text)).toMatchObject({ id })
    }
    const updated = await call(client, "cron_update", { id, label: "renamed" })
    expect(updated.isError, updated.text).toBe(false)
    expect(JSON.parse(updated.text)).toMatchObject({ id, label: "renamed" })
    const ran = await call(client, "cron_run", { id })
    expect(ran.isError, ran.text).toBe(false)
    expect(JSON.parse(ran.text)).toMatchObject({ jobId: id, fired: true })
    // Filtered on the job, not the history of every job.
    const { runs } = JSON.parse((await call(client, "cron_runs", { id })).text) as { runs: Array<{ jobId: string }> }
    expect(runs.map(r => r.jobId)).toEqual([id])
    const deleted = await call(client, "cron_delete", { id })
    expect(JSON.parse(deleted.text)).toEqual({ ok: true, jobId: id })
    expect(scheduler.get(id)).toBeUndefined()
  })

  it("names both fields when neither is given", async () => {
    const { client } = await setup()
    for (const tool of TOOLS.filter(t => t !== "cron_runs")) {
      const res = await call(client, tool, {})
      expect(res.isError, tool).toBe(true)
      expect(res.text, tool).toContain(`${tool}: missing job id`)
      expect(res.text, tool).toMatch(/`jobId`.*`id`/)
    }
  })

  it("refuses two different ids and touches neither job", async () => {
    const { scheduler, client, create } = await setup()
    const [a, b] = [await create(), await create()]
    for (const tool of TOOLS) {
      const res = await call(client, tool, { jobId: a, id: b })
      expect(res.isError, tool).toBe(true)
      expect(res.text, tool).toContain("`jobId` and `id` name different jobs")
    }
    expect(scheduler.list()).toHaveLength(2)
    expect(scheduler.runs({}).runs).toHaveLength(0)
  })
})

describe("cron_run answers before the client gives up on a long run", () => {
  afterEach(() => { vi.useRealTimers() })

  async function longRun() {
    let finish: () => void = () => {}
    const dispatchTool = vi.fn<DispatchTool>(
      () => new Promise(resolve => { finish = () => resolve(okResult({ ok: true })) }),
    )
    const { scheduler } = makeScheduler({ dispatchTool })
    const client = await buildClient(scheduler)
    const created = await call(client, "cron_create", {
      schedule: "0 9 * * 1-5",
      action: { kind: "tool", tool: "session_list" },
    })
    const { jobId } = JSON.parse(created.text) as { jobId: string }
    return { scheduler, client, dispatchTool, jobId, finish: () => finish() }
  }

  // An action that never spawns holds the dispatch itself, so `wait: false` needs the bound too.
  for (const wait of [undefined, false]) {
    it(`wait: ${wait}: says the run goes on, where to read it, and a second call starts nothing`, async () => {
      const { scheduler, client, dispatchTool, jobId, finish } = await longRun()
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      const args = { jobId, ...(wait === undefined ? {} : { wait }) }
      const pending = call(client, "cron_run", args)
      await vi.advanceTimersByTimeAsync(50_000)
      const first = await pending
      expect(first.isError, first.text).toBe(false)
      const body = JSON.parse(first.text) as { hint: string; result?: unknown }
      expect(body).toMatchObject({ jobId, fired: true, running: true })
      expect(body.result).toBeUndefined()
      expect(body.hint).toContain("cron_runs")

      const again = await call(client, "cron_run", args)
      expect(JSON.parse(again.text)).toMatchObject({ jobId, fired: false, running: true })
      expect(dispatchTool).toHaveBeenCalledTimes(1)

      vi.useRealTimers()
      finish()
      await vi.waitFor(() => expect(scheduler.runs({ jobId }).runs).toHaveLength(1))
      const { runs } = JSON.parse((await call(client, "cron_runs", { jobId })).text) as { runs: unknown[] }
      expect(runs).toHaveLength(1)
    })
  }

  it("leaves the whole wait to the detach wrapper when the call runs under it", async () => {
    const { client, jobId, finish } = await longRun()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const signal = new AbortController().signal
    const pending = runWithDetachMode({ mode: "auto", signal }, () => call(client, "cron_run", { jobId }))
    await vi.advanceTimersByTimeAsync(50_000)
    finish()
    const body = JSON.parse((await pending).text) as { running?: boolean; result?: unknown }
    expect(body.running).toBeUndefined()
    expect(body.result).toMatchObject({ ok: true })
  })
})
