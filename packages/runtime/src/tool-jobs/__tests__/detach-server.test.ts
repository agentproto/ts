/**
 * `detachServer` as the daemon builds it (install.ts): who may detach (callers the daemon can wake,
 * mounts that expose tool_job_get, imported tools without a UI), and what a delivered report is.
 */

import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"

import { withToolSubset } from "../../tools/tool-subset.js"
import { detachServer, importedTargetOf, isWakeableCaller, registerJobTools, startToolJobs } from "../install.js"
import { createToolJobRegistry, toolJobRegistry } from "../registry.js"
import { handlerStopped } from "../with-tool-detach.js"
import { registerToolJobTools } from "../tools.js"

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

type Kind = "agent-cli" | "external" | "terminal" | "command"

/** A sessions registry whose enqueuePrompt validates like the real one (agent-cli rows only). */
function fakeSessions(rows: Record<string, { kind: Kind; parentSessionId?: string }>, failDelivery = false) {
  const delivered: Array<{ id: string; text: string; opts: unknown }> = []
  return {
    delivered,
    get: (id: string) => rows[id],
    async enqueuePrompt(id: string, message: unknown, opts?: unknown) {
      const row = rows[id]
      if (!row) throw new Error(`enqueuePrompt: no session "${id}"`)
      if (row.kind !== "agent-cli") throw new Error(`enqueuePrompt: session "${id}" is not an agent session (kind=${row.kind})`)
      if (failDelivery) throw new Error("delivery refused")
      delivered.push({ id, text: String(message), opts })
      return { queued: false }
    },
  }
}

const fakeEvents = () => ({ onAny: () => () => {}, on: () => () => {} })

interface Mount {
  client: Client
  release: () => void
  sync: () => Promise<unknown>
}

async function mount(opts: {
  caller: string | undefined
  withJobTools?: boolean
  subset?: ReadonlySet<string>
  imports?: Parameters<typeof detachServer>[2] extends infer O ? (O extends { imports?: infer I } ? I : never) : never
  grants?: Parameters<typeof detachServer>[2] extends infer O ? (O extends { grants?: infer G } ? G : never) : never
  rows?: Record<string, { kind: Kind }>
}): Promise<Mount> {
  const raw = new McpServer({ name: "t", version: "0" })
  let server: McpServer = detachServer(raw, opts.caller, { ...(opts.imports ? { imports: opts.imports } : {}), ...(opts.grants ? { grants: opts.grants } : {}) })
  if (opts.subset) server = withToolSubset(server, opts.subset)
  let release: () => void = () => {}
  const gate = new Promise<void>(r => (release = r))
  server.tool("command_execute", "x", { command: z.string().optional() }, async () => {
    await gate
    return { content: [{ type: "text" as const, text: "ran" }] }
  })
  server.tool("mcp_imported_call", "x", { alias: z.string(), toolName: z.string() }, async (input, extra) => {
    if (input.alias === "obey") await new Promise<void>(r => extra.signal.addEventListener("abort", () => r(), { once: true }))
    else await gate
    return { content: [{ type: "text" as const, text: "ran" }] }
  })
  server.tool("app_tool_call", "x", { appId: z.string(), tool: z.string() }, async () => {
    await gate
    return { content: [{ type: "text" as const, text: "ran" }] }
  })
  if (opts.withJobTools !== false) registerJobTools(server, opts.caller, { get: () => undefined })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return { client, release: () => release(), sync: async () => undefined }
}

const call = async (m: Mount, name = "command_execute", args: Record<string, unknown> = {}) => {
  const p = m.client.callTool({ name, arguments: { detach: "always", ...args } })
  const r = (await Promise.race([p, sleep(300).then(() => "pending" as const)])) as unknown
  return { r, p }
}

beforeAll(() => {
  toolJobRegistry.setDir(mkdtempSync(join(tmpdir(), "tj-server-")))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("isWakeableCaller", () => {
  it("accepts only an agent-cli row", () => {
    const s = fakeSessions({ a: { kind: "agent-cli" }, e: { kind: "external" }, t: { kind: "terminal" }, c: { kind: "command" } })
    expect(isWakeableCaller(s, "a")).toBe(true)
    for (const id of ["e", "t", "c", "nope"]) expect(isWakeableCaller(s, id)).toBe(false)
    expect(isWakeableCaller(undefined, "a")).toBe(false)
  })
})

describe("detachServer", () => {
  it("returns the server unchanged for a request with no caller session", () => {
    const raw = new McpServer({ name: "t", version: "0" })
    expect(detachServer(raw, undefined)).toBe(raw)
  })

  it("keeps every caller kind the daemon cannot wake synchronous, even with detach: always", async () => {
    const sessions = fakeSessions({ ext: { kind: "external" }, term: { kind: "terminal" }, cmd: { kind: "command" } })
    startToolJobs(sessions, fakeEvents())
    for (const caller of ["ext", "term", "cmd", "unknown-id"]) {
      const m = await mount({ caller })
      const { r, p } = await call(m)
      expect(r, caller).toBe("pending")
      m.release()
      expect((await p).content).toEqual([{ type: "text", text: "ran" }])
    }
  })

  it("detaches a wakeable caller and delivers exactly one prompt through the real port", async () => {
    const sessions = fakeSessions({ me: { kind: "agent-cli" } })
    startToolJobs(sessions, fakeEvents())
    const m = await mount({ caller: "me" })
    const { r } = await call(m)
    const res = parse(r)
    expect(res).toMatchObject({ detached: true, tool: "command_execute" })
    m.release()
    await sleep(2_600)
    expect(sessions.delivered).toHaveLength(1)
    expect(sessions.delivered[0]!.id).toBe("me")
    expect(sessions.delivered[0]!.text).toContain(res.jobId)
    expect((sessions.delivered[0]!.opts as { source: string }).source).toBe(`tool-job:${res.jobId}`)
  }, 15_000)

  it("logs a failed delivery with the job and session ids, and the job stays readable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const sessions = fakeSessions({ me: { kind: "agent-cli" } }, true)
    startToolJobs(sessions, fakeEvents(), { windowMs: 20, retryMs: 50 })
    const m = await mount({ caller: "me" })
    const res = parse((await call(m)).r)
    m.release()
    await sleep(400)
    const text = warn.mock.calls.map(c => String(c[0])).join("\n")
    expect(text).toContain(res.jobId)
    expect(text).toContain("me")
    const got = parse(await m.client.callTool({ name: "tool_job_get", arguments: { jobId: res.jobId } }))
    expect(got).toMatchObject({ id: res.jobId, status: "done" })
  }, 15_000)

  it("never detaches on a mount that does not expose tool_job_get", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const without = await mount({ caller: "me", subset: new Set(["command_execute"]) })
    const a = await call(without)
    expect(a.r).toBe("pending")
    without.release()
    await a.p
    const withGet = await mount({ caller: "me", subset: new Set(["command_execute", "tool_job_get"]) })
    expect(parse((await call(withGet)).r).detached).toBe(true)
    withGet.release()
    const noRegistration = await mount({ caller: "me", withJobTools: false })
    const b = await call(noRegistration)
    expect(b.r).toBe("pending")
    noRegistration.release()
  })

  it("never detaches when the caller's deny grants refuse tool_job_get", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const grants = [{ id: "g", effect: "deny", actions: ["tool.invoke"], resources: [{ kind: "tool", name: "tool_job_get" }] }] as never
    const m = await mount({ caller: "me", grants })
    const { r } = await call(m)
    expect(r).toBe("pending")
    m.release()
  })

  it("keeps an imported tool that lists a UI resource synchronous, detaches one that does not", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const imports = {
      listTools: async () => ({ ok: true as const, tools: [{ name: "panel", _meta: { ui: { resourceUri: "ui://x" } } }, { name: "plain" }] }),
    }
    const m = await mount({ caller: "me", imports })
    const ui = await call(m, "mcp_imported_call", { alias: "crm", toolName: "panel" })
    expect(ui.r).toBe("pending")
    const plain = await call(m, "mcp_imported_call", { alias: "crm", toolName: "plain" })
    expect(parse(plain.r).detached).toBe(true)
    m.release()
  })

  it("keeps an app_tool_call on an imported tool with a UI synchronous too", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const imports = {
      listTools: async () => ({ ok: true as const, tools: [{ name: "panel", _meta: { ui: { resourceUri: "ui://x" } } }, { name: "plain" }] }),
    }
    const m = await mount({ caller: "me", imports })
    const ui = await call(m, "app_tool_call", { appId: "books", tool: "imported:crm/panel" })
    expect(ui.r).toBe("pending")
    const plain = await call(m, "app_tool_call", { appId: "books", tool: "imported:crm/plain" })
    expect(parse(plain.r).detached).toBe(true)
    m.release()
  })

  it("importedTargetOf reads both call shapes", () => {
    expect(importedTargetOf("mcp_imported_call", { alias: "a", toolName: "b" })).toEqual({ alias: "a", toolName: "b" })
    expect(importedTargetOf("app_tool_call", { appId: "x", tool: "imported:a/b/c" })).toEqual({ alias: "a", toolName: "b/c" })
    expect(importedTargetOf("app_tool_call", { appId: "x", tool: "plain" })).toBeUndefined()
    expect(importedTargetOf("command_execute", { alias: "a", toolName: "b" })).toBeUndefined()
  })

  it("stays synchronous when the tool lookup hangs (an unknown tool is never detached blind)", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const { importedToolHasUi } = await import("../install.js")
    const hasUi = importedToolHasUi({ listTools: () => new Promise(() => {}) }, 20)
    expect(await hasUi("mcp_imported_call", { alias: "a", toolName: "b" })).toBe(true)
  })
})

describe("tool job records", () => {
  it("every job of these tests carries the owning pid", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const m = await mount({ caller: "me" })
    const res = parse((await call(m)).r)
    expect(toolJobRegistry.get(res.jobId)?.ownerPid).toBe(process.pid)
    m.release()
  })
})

describe("cancel honesty", () => {
  it("reports an upstream (imported) call as stopped: unknown, never true", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const m = await mount({ caller: "me" })
    const res = parse((await call(m, "mcp_imported_call", { alias: "obey", toolName: "t" })).r)
    expect(res.detached).toBe(true)
    const cancel = parse(await m.client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } }))
    expect(cancel).toMatchObject({ cancelled: true, stopped: "unknown" })
    expect(cancel.note).toMatch(/advisory cancel/)
    expect(toolJobRegistry.get(res.jobId)?.stopped).toBe("unknown")
    const onDisk = JSON.parse(readFileSync(join(toolJobRegistry.dir(), `${res.jobId}.json`), "utf8"))
    expect(onDisk.stopped).toBe("unknown")
  }, 15_000)

  it("an upstream call that does not end within the wait is still stopped: unknown, never false", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const m = await mount({ caller: "me" })
    const res = parse((await call(m, "mcp_imported_call", { alias: "ignores-abort", toolName: "t" })).r)
    expect(res.detached).toBe(true)
    const cancel = parse(await m.client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } }))
    expect(cancel).toMatchObject({ cancelled: true, stopped: "unknown" })
    m.release()
  }, 15_000)

  it("forgets the handler entry of a cancelled job whose handler ignores its signal", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const m = await mount({ caller: "me" })
    const res = parse((await call(m, "mcp_imported_call", { alias: "ignores-abort", toolName: "t" })).r)
    expect(res.detached).toBe(true)
    expect(await handlerStopped(res.jobId, 0)).toBeDefined()
    await m.client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } })
    await vi.waitFor(async () => expect(await handlerStopped(res.jobId, 0)).toBeUndefined(), { timeout: 15_000, interval: 200 })
    m.release()
  }, 15_000)

  it("a session kill records whether the work stopped, and persists it", async () => {
    startToolJobs(fakeSessions({ me: { kind: "agent-cli" } }), fakeEvents())
    const m = await mount({ caller: "me" })
    const res = parse((await call(m, "mcp_imported_call", { alias: "obey", toolName: "t" })).r)
    expect(res.detached).toBe(true)
    expect(toolJobRegistry.cancelAllForCaller("me")).toBe(1)
    await sleep(400)
    expect(toolJobRegistry.get(res.jobId)).toMatchObject({ status: "cancelled", failureReason: "session-killed", stopped: "unknown" })
    const onDisk = JSON.parse(readFileSync(join(toolJobRegistry.dir(), `${res.jobId}.json`), "utf8"))
    expect(onDisk.stopped).toBe("unknown")
  }, 15_000)
})

describe("kill drops pending reports", () => {
  it("a killed session is not woken by a report still waiting in the batch", async () => {
    const handlers: Array<(ev: any) => void> = []
    const events = { onAny: () => () => {}, on: (_n: string, h: (ev: any) => void) => (handlers.push(h), () => {}) }
    const sessions = fakeSessions({ me: { kind: "agent-cli" } })
    startToolJobs(sessions, events as never)
    const m = await mount({ caller: "me" })
    const res = parse((await call(m)).r)
    expect(res.detached).toBe(true)
    m.release()
    await sleep(100)
    for (const h of handlers) h({ sessionId: "me", status: "killed", reason: "operator" })
    await sleep(2_600)
    expect(sessions.delivered).toEqual([])
  }, 15_000)

  it.each(["daemon-restart", "idle-reaped", "guard-reaped"])("a %s end keeps the pending report", async reason => {
    const handlers: Array<(ev: any) => void> = []
    const events = { onAny: () => () => {}, on: (_n: string, h: (ev: any) => void) => (handlers.push(h), () => {}) }
    const sessions = fakeSessions({ me: { kind: "agent-cli" } })
    startToolJobs(sessions, events as never)
    const m = await mount({ caller: "me" })
    const res = parse((await call(m)).r)
    expect(res.detached).toBe(true)
    m.release()
    await sleep(100)
    for (const h of handlers) h({ sessionId: "me", status: "killed", reason })
    await sleep(2_600)
    expect(sessions.delivered).toHaveLength(1)
  }, 15_000)
})

describe("tool_job_list reads the disk", () => {
  it("lists a settled job after a restart, from its record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tj-list-"))
    const before = createToolJobRegistry({ dir })
    const { job, promise } = before.start({
      tool: "command_execute", targetId: "agentproto/command_execute", callerSessionId: "me", args: {},
      run: async () => "done-text",
    } as never)
    await before.markDetached(job.id)
    await promise
    await sleep(100)
    const restarted = createToolJobRegistry({ dir })
    const server = new McpServer({ name: "t", version: "0" })
    registerToolJobTools(server, { registry: restarted, callerSessionId: "me" } as never)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(b)
    const list = parse(await client.callTool({ name: "tool_job_list", arguments: {} }))
    expect(list.jobs.map((j: { id: string }) => j.id)).toContain(job.id)
    const open = parse(await client.callTool({ name: "tool_job_list", arguments: { openOnly: true } }))
    expect(open.jobs).toEqual([])
    await client.close()
  })
})
