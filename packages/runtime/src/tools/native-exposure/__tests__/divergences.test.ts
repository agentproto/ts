/**
 * Characterisation of where a native tool's MCP handler and its REST route
 * disagree TODAY. Each test drives the real handler on both sides with fakes
 * behind them, and names the later change that should flip it. They pin
 * current behaviour so that change is visible, they do not endorse it. The
 * one intentional gap (approval urgency "now") must stay.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { registerAgentTools } from "../../../agent-tools.js"
import { registerApprovalTools } from "../../../approvals/tools.js"
import { handleApprovals } from "../../../approvals/http.js"
import type { ApprovalsEngine } from "../../../approvals/engine.js"
import type { CronScheduler } from "../../../automation/cron-scheduler.js"
import { createRuntimeEvents } from "../../../events.js"
import { startHttpServer } from "../../../http/http-server.js"
import { handleCron } from "../../../http/routes/cron.js"
import { handleTasks } from "../../../http/routes/tasks.js"
import { handleTunnels } from "../../../http/routes/tunnels.js"
import { registerCronTools } from "../../../orchestration/cron-tools.js"
import { registerTaskTools } from "../../../orchestration/task-tools.js"
import type { TaskLedger } from "../../../orchestration/task-ledger.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import type { SessionsRegistry } from "../../../sessions/types.js"
import { registerTunnelTools } from "../../../tunnels/tools.js"
import type { TunnelRegistry } from "../../../tunnels/registry.js"

// ── Harness ───────────────────────────────────────────────────────────

type Handler = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

async function mcpClient(register: (server: McpServer) => void): Promise<Client> {
  const server = new McpServer({ name: "divergence-test", version: "0.0.0" })
  register(server)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "divergence-client", version: "0.0.0" })
  await client.connect(clientTransport)
  closers.push(() => client.close())
  return client
}

/** A tool call, with a schema refusal (thrown or isError) normalised to `isError`. */
async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  try {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text?: string }>
      isError?: boolean
    }
    const text = r.content[0]?.text ?? ""
    return { isError: r.isError === true, text, json: safeParse(text) }
  } catch (err) {
    return { isError: true, text: err instanceof Error ? err.message : String(err), json: undefined }
  }
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function routeServer(handler: Handler): Promise<string> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname
    handler(req, res, path).then(handled => {
      if (!handled) {
        res.writeHead(404)
        res.end()
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => new Promise(resolve => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function rest(base: string, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, json: safeParse(text) }
}

// ── Cron ──────────────────────────────────────────────────────────────

const JOB = {
  id: "job_1",
  schedule: "* * * * *",
  recurring: true,
  active: true,
  nextRunAt: "2030-01-01T00:00:00.000Z",
}

function fakeScheduler(over: { delete?: () => void } = {}) {
  const created: Array<Record<string, any>> = []
  const updated: Array<Record<string, any>> = []
  const scheduler = {
    create: async (input: Record<string, any>) => {
      created.push(input)
      return { ...JOB, createdBy: input.createdBy, ownedBy: input.ownedBy }
    },
    update: async (_id: string, patch: Record<string, any>) => {
      updated.push(patch)
      return JOB
    },
    delete: over.delete ?? (() => {}),
  } as unknown as CronScheduler
  return { scheduler, created, updated }
}

async function cronSides(scheduler: CronScheduler, callerSessionId?: string) {
  const registry = { get: () => undefined } as unknown as SessionsRegistry
  const mcp = await mcpClient(server =>
    registerCronTools(server, { cronScheduler: scheduler, registry, ...(callerSessionId ? { callerSessionId } : {}) }),
  )
  const base = await routeServer((req, res, path) => handleCron(req, res, path, scheduler))
  return { mcp, base }
}

const CRON_ACTION = { kind: "command", command: "echo", args: ["hi"] }

describe("cron: create and update options", () => {
  it("cron_create takes expiresAt, runTimeoutMs, maxConsecutiveFailures; POST /cron ignores them; PATCH /cron/:id refuses them", async () => {
    // Flips when the REST create and update routes take the same options as the MCP tools.
    const extras = { expiresAt: "2031-01-01T00:00:00.000Z", runTimeoutMs: 5000, maxConsecutiveFailures: 3 }
    const { scheduler, created, updated } = fakeScheduler()
    const { mcp, base } = await cronSides(scheduler)

    await callTool(mcp, "cron_create", { schedule: "* * * * *", action: CRON_ACTION, ...extras })
    expect(created[0]).toMatchObject(extras)

    const post = await rest(base, "POST", "/cron", { schedule: "* * * * *", action: CRON_ACTION, ...extras })
    expect(post.status).toBe(201)
    expect(created[1]).not.toHaveProperty("expiresAt")
    expect(created[1]).not.toHaveProperty("runTimeoutMs")
    expect(created[1]).not.toHaveProperty("maxConsecutiveFailures")

    const mcpUpdate = await callTool(mcp, "cron_update", { jobId: "job_1", ...extras })
    expect(mcpUpdate.isError).toBe(false)
    expect(updated[0]).toMatchObject(extras)
    const patch = await rest(base, "PATCH", "/cron/job_1", extras)
    expect(patch.status).toBe(400)
    expect(patch.json).toEqual({ error: "invalid_body" })
    expect(updated).toHaveLength(1)
  })
})

describe("cron: delete failure", () => {
  it("DELETE /cron/:id answers 404 for any scheduler error, cron_delete reports the real message", async () => {
    // Flips when the route tells "not found" apart from other failures.
    const { scheduler } = fakeScheduler({
      delete: () => {
        throw new Error("disk full")
      },
    })
    const { mcp, base } = await cronSides(scheduler)

    const viaMcp = await callTool(mcp, "cron_delete", { jobId: "job_1" })
    expect(viaMcp.isError).toBe(true)
    expect(viaMcp.json).toEqual({ error: "disk full" })

    const viaRest = await rest(base, "DELETE", "/cron/job_1")
    expect(viaRest.status).toBe(404)
    expect(viaRest.json).toEqual({ error: "job_not_found", message: "disk full" })
  })
})

describe("cron: creator", () => {
  it("POST /cron records the operator, cron_create records the calling session", async () => {
    // Flips when the REST route can carry a session identity.
    const { scheduler, created } = fakeScheduler()
    const { mcp, base } = await cronSides(scheduler, "sess_caller")

    await callTool(mcp, "cron_create", { schedule: "* * * * *", action: CRON_ACTION })
    expect(created[0]?.createdBy).toEqual({ kind: "session", sessionId: "sess_caller", proof: "claimed" })
    expect(created[0]?.ownedBy).toBe("sess_caller")

    await rest(base, "POST", "/cron", { schedule: "* * * * *", action: CRON_ACTION })
    expect(created[1]?.createdBy).toEqual({ kind: "operator" })
    expect(created[1]).not.toHaveProperty("ownedBy")
  })
})

// ── Sessions: prompt ──────────────────────────────────────────────────

describe("agent_prompt vs POST /sessions/:id/prompt", () => {
  it("queues by default over MCP, not over REST", async () => {
    // Flips when the two surfaces share one default for `queue`.
    const registry = createSessionsRegistry({ persist: false })
    const session = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      adapterSlug: "fake",
      agentSession: {
        sessionId: "fake-session",
        async *send() {
          yield { kind: "turn-end", reason: "completed" }
        },
        async cancel() {},
        async close() {},
      },
    })
    const enqueue = vi.spyOn(registry, "enqueuePrompt")
    const mcp = await mcpClient(server => registerAgentTools(server, { registry }))
    await callTool(mcp, "agent_prompt", { sessionId: session.id, prompt: "hello" })

    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: {
        async open() {},
        async appendTurn() {},
        async read() {
          return { meta: {} as never, turns: [] }
        },
        async list() {
          return []
        },
        pathFor: (id: string) => id,
      },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: registry,
      meta: { workspace: process.cwd(), registered: [] },
    })
    closers.push(() => http.stop())
    const res = await fetch(`http://127.0.0.1:${port}/sessions/${session.id}/prompt?wait=false`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hello" }),
    })
    expect(res.status).toBe(202)

    expect(enqueue).toHaveBeenCalledTimes(2)
    expect(enqueue.mock.calls[0]?.[2]).toMatchObject({ queue: true })
    expect(enqueue.mock.calls[1]?.[2]).toMatchObject({ queue: false })
    registry.shutdown()
  })
})

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

// ── Tasks ─────────────────────────────────────────────────────────────

function fakeLedger() {
  const creates: Array<Record<string, any>> = []
  const ledger = {
    create: (input: Record<string, any>) => {
      creates.push(input)
      return { ok: true, task: { taskId: "task_1", title: input.title, status: "pending", rev: 0 } }
    },
    resolveBoardId: () => "ws:test",
  } as unknown as TaskLedger
  return { ledger, creates }
}

async function taskSides(ledger: TaskLedger) {
  const mcp = await mcpClient(server => registerTaskTools(server, { ledger }))
  const base = await routeServer((req, res, path) => handleTasks(req, res, path, ledger))
  return { mcp, base }
}

describe("tasks: create input", () => {
  it("task_create forwards a blank title to the ledger, POST /tasks refuses it first", async () => {
    // Flips when the MCP schema checks the title like the route does. The real
    // ledger still refuses a blank title, so the gap is where and with what error.
    const { ledger, creates } = fakeLedger()
    const { mcp, base } = await taskSides(ledger)

    const viaMcp = await callTool(mcp, "task_create", { title: "   " })
    expect(viaMcp.isError).toBe(false)
    expect(creates).toHaveLength(1)

    const viaRest = await rest(base, "POST", "/tasks", { title: "   " })
    expect(viaRest.status).toBe(400)
    expect(viaRest.json?.error).toBe("missing_title")
    expect(creates).toHaveLength(1)
  })

  it("a badly typed blockedBy entry is refused by task_create and dropped by POST /tasks", async () => {
    // Flips when the route validates blockedBy instead of filtering it.
    const { ledger, creates } = fakeLedger()
    const { mcp, base } = await taskSides(ledger)

    const viaMcp = await callTool(mcp, "task_create", { title: "t", blockedBy: ["task_0", 7] })
    expect(viaMcp.isError).toBe(true)
    expect(creates).toHaveLength(0)

    const viaRest = await rest(base, "POST", "/tasks", { title: "t", blockedBy: ["task_0", 7] })
    expect(viaRest.status).toBe(201)
    expect(creates[0]?.blockedBy).toEqual(["task_0"])
  })
})

// ── Tunnels ───────────────────────────────────────────────────────────

describe("tunnels: port range", () => {
  it("tunnel_create refuses port 70000, POST /tunnels passes it on", async () => {
    // Flips when the route enforces the 1-65535 range.
    const creates: Array<Record<string, any>> = []
    const registry = {
      create: async (input: Record<string, any>) => {
        creates.push(input)
        return { id: "t-1", targetPort: input.targetPort, status: "active" }
      },
    } as unknown as TunnelRegistry
    const mcp = await mcpClient(server => registerTunnelTools(server, { registry }))
    const base = await routeServer((req, res, path) => handleTunnels(req, res, path, registry))

    const viaMcp = await callTool(mcp, "tunnel_create", { targetPort: 70000 })
    expect(viaMcp.isError).toBe(true)
    expect(creates).toHaveLength(0)

    const viaRest = await rest(base, "POST", "/tunnels", { targetPort: 70000 })
    expect(viaRest.status).toBe(201)
    expect(creates[0]?.targetPort).toBe(70000)
  })
})

// ── Approvals ─────────────────────────────────────────────────────────

describe("approvals: reach urgency", () => {
  // INTENTIONAL, it must stay: "now" is for producer code (REST, an app or a
  // service). An agent asking through MCP may not make its own request urgent.
  it('approval_request refuses reach.urgency "now", POST /approvals accepts it', async () => {
    const requests: Array<Record<string, any>> = []
    const record = { id: "appr_1", status: "pending", kind: "send", title: "t" }
    const engine = {
      onFinishError() {},
      request: (input: Record<string, any>) => {
        requests.push(input)
        return record
      },
      openRequest: (input: Record<string, any>) => {
        requests.push(input)
        return { record, reused: false }
      },
    } as unknown as ApprovalsEngine
    const mcp = await mcpClient(server => registerApprovalTools(server, { engine }))
    const base = await routeServer((req, res, path) =>
      handleApprovals(req, res, path, engine, { webOrigins: [] }),
    )
    const body = { kind: "send", title: "t", preview: "p", payload: { a: 1 }, reach: { urgency: "now" } }

    // Control: the same call with an urgency the tool allows reaches the engine.
    const allowed = await callTool(mcp, "approval_request", { ...body, reach: { urgency: "digest" } })
    expect(allowed.json?.id).toBe("appr_1")
    requests.length = 0

    const viaMcp = await callTool(mcp, "approval_request", body)
    expect(viaMcp.isError).toBe(true)
    expect(requests).toHaveLength(0)

    const viaRest = await rest(base, "POST", "/approvals", body)
    expect(viaRest.status).toBe(201)
    expect(requests[0]?.reach).toEqual({ urgency: "now" })
  })
})
