import { describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"

import { withToolDenyGate } from "../../tools/tool-deny-gate.js"
import { registerToolJobTools } from "../tools.js"
import { withToolDetach, type ToolDetachSettings } from "../with-tool-detach.js"
import type { DetachSetting, ToolJobRegistry } from "../types.js"
import { mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { currentDetachContext } from "../detach-context.js"
import { rememberExposedTarget } from "../exposed-targets.js"
import { configTargetOf } from "../install.js"
import { resolveDetach } from "../detach-config.js"
import { createToolJobRegistry } from "../registry.js"
import type { ToolJob } from "../types.js"
import { until, waitIo } from "./wait-until.js"

// Above the 10 s budget of `until` / `waitIo`, so a slow machine fails on the check, not on the test timeout.
vi.setConfig({ testTimeout: 30_000 })

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

interface Setup {
  client: Client
  registry: ReturnType<typeof createToolJobRegistry>
  reports: ToolJob[]
  dir: string
  seen: { args?: unknown; signal?: AbortSignal; extra?: unknown }
  release: () => void
}

async function setup(opts: {
  caller?: string | null
  config?: Record<string, DetachSetting>
  wrap?: boolean
  deny?: boolean
  injects?: (t: string) => boolean
  extraTools?: (s: McpServer) => void
}): Promise<Setup> {
  const raw = new McpServer({ name: "t", version: "0" })
  const dir = mkdtempSync(join(tmpdir(), "tj-"))
  const registry = createToolJobRegistry({ dir })
  const reports: ToolJob[] = []
  registry.onSettle(j => reports.push(j))
  const seen: Setup["seen"] = {}
  let releaseFn: () => void = () => {}
  const gate = new Promise<void>(r => (releaseFn = r))
  const caller = opts.caller === null ? undefined : (opts.caller ?? "sess_a")
  let server: McpServer = opts.deny
    ? withToolDenyGate(raw, [{ id: "g", effect: "deny", actions: ["tool.invoke"], resources: [{ kind: "tool", name: "slow_tool" }] } as never], caller)
    : raw
  const settings: ToolDetachSettings = { config: opts.config }
  if (opts.wrap !== false && caller) {
    server = withToolDetach(server, {
      callerSessionId: caller,
      registry,
      resolve: resolveDetach,
      injectsArgument: opts.injects ?? (t => t === "slow_tool" || t === "noschema_tool"),
      settings: () => settings,
    })
  }
  server.tool("slow_tool", "slow", { delay: z.number().optional() }, async (args, extra) => {
    seen.args = args
    seen.signal = extra.signal
    seen.extra = extra
    if ((args as { delay?: number }).delay === 0) return { content: [{ type: "text" as const, text: "quick" }] }
    await gate
    return { content: [{ type: "text" as const, text: "slow-result" }] }
  })
  server.tool("ctx_tool", "ctx", { y: z.string().optional() }, async () => ({
    content: [{ type: "text" as const, text: JSON.stringify({ mode: currentDetachContext()?.mode ?? null }) }],
  }))
  server.tool("noschema_tool", "no input schema", async extra => {
    seen.extra = extra
    await gate
    return { content: [{ type: "text" as const, text: "ns" }] }
  })
  server.tool("other_tool", "other", { x: z.string().optional() }, async args => {
    seen.args = args
    return { content: [{ type: "text" as const, text: "other" }] }
  })
  server.tool("approval_consume", "floor", {}, async () => ({ content: [{ type: "text" as const, text: "ok" }] }))
  server.registerTool(
    "schema_tool",
    { description: "has output schema", inputSchema: { a: z.string().optional() }, outputSchema: { ok: z.boolean() } },
    async () => ({ content: [{ type: "text" as const, text: "{}" }], structuredContent: { ok: true } }),
  )
  registerToolJobTools(server, { registry, ...(caller ? { callerSessionId: caller } : {}) })
  opts.extraTools?.(server)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(a)
  return { client, registry, reports, dir, seen, release: releaseFn }
}

const cfg = (mode: DetachSetting["mode"], afterMs = 1000): Record<string, DetachSetting> => ({
  "agentproto/slow_tool": { mode, afterMs },
  "agentproto/approval_consume": { mode: "always" },
  "agentproto/schema_tool": { mode: "always" },
  "agentproto/tool_job_get": { mode: "always" },
})

describe("withToolDetach", () => {
  it("returns the identical result before afterMs, wrapper on and off, and leaves no job", async () => {
    const on = await setup({ config: cfg("auto", 5000) })
    const off = await setup({ wrap: false })
    const a = await on.client.callTool({ name: "slow_tool", arguments: { delay: 0 } })
    const b = await off.client.callTool({ name: "slow_tool", arguments: { delay: 0 } })
    expect(a).toEqual(b)
    expect(on.registry.listByCaller("sess_a")).toEqual([])
    expect(readdirSync(on.dir)).toEqual([])
  })

  it("detaches a slow handler without aborting it, and reports exactly once", async () => {
    const s = await setup({ config: cfg("auto") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    expect(res).toMatchObject({ detached: true, tool: "slow_tool" })
    expect(res.jobId).toMatch(/^tj_[0-9a-f]{8}$/)
    await sleep(100)
    expect(s.seen.signal?.aborted).toBe(false)
    expect(s.reports).toHaveLength(0)
    s.release()
    await waitIo(() => expect(s.reports).toHaveLength(1))
    await sleep(150) // a second report would come right after the first
    expect(s.reports).toHaveLength(1)
    expect(s.reports[0]).toMatchObject({ status: "done", id: res.jobId })
    const got = parse(await s.client.callTool({ name: "tool_job_get", arguments: { jobId: res.jobId } }))
    expect(got.status).toBe("done")
    expect(got.result.content[0].text).toBe("slow-result")
  })

  it("always detaches at once", async () => {
    const s = await setup({ config: cfg("always") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    expect(res.detached).toBe(true)
    s.release()
  })

  it("never creates a job for a refused call", async () => {
    const s = await setup({ config: cfg("always"), deny: true })
    const r = (await s.client.callTool({ name: "slow_tool", arguments: {} })) as { isError?: boolean }
    expect(r.isError).toBe(true)
    expect(parse(r).error).toBe("tool_denied")
    expect(s.registry.listByCaller("sess_a")).toEqual([])
    expect(readdirSync(s.dir)).toEqual([])
  })

  it("stays synchronous with no caller session", async () => {
    const s = await setup({ caller: null, config: cfg("always") })
    s.release()
    const r = await s.client.callTool({ name: "slow_tool", arguments: {} })
    expect(r.content).toEqual([{ type: "text", text: "slow-result" }])
    const list = await s.client.listTools()
    expect(JSON.stringify(list.tools.find(t => t.name === "slow_tool")!.inputSchema)).not.toContain("detach")
  })

  it("a config entry cannot detach floor tools", async () => {
    const s = await setup({ config: cfg("always") })
    for (const name of ["approval_consume", "schema_tool"]) {
      const r = await s.client.callTool({ name, arguments: {} })
      expect(JSON.stringify(r)).not.toContain("detached")
    }
    s.release()
    const created = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    const get = (await s.client.callTool({ name: "tool_job_get", arguments: { jobId: created.jobId } })) as { content: unknown[] }
    expect(JSON.stringify(get)).not.toContain('"detached":true')
  })

  it("injects `detach` only on defaults-table tools and the handler never receives it", async () => {
    const s = await setup({ config: cfg("never") })
    const { tools } = await s.client.listTools()
    const props = (n: string) => Object.keys((tools.find(t => t.name === n)!.inputSchema as { properties: object }).properties ?? {})
    expect(props("slow_tool")).toContain("detach")
    expect(props("other_tool")).not.toContain("detach")
    expect(props("schema_tool")).not.toContain("detach")
    s.release()
    await s.client.callTool({ name: "slow_tool", arguments: { detach: "never", delay: 1 } })
    expect(s.seen.args).toEqual({ delay: 1 })
  })

  it("the call argument overrides the config", async () => {
    const s = await setup({ config: cfg("never") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: { detach: "always" } }))
    expect(res.detached).toBe(true)
    s.release()
  })

  it("tool_job_cancel aborts the job signal and the job settles cancelled", async () => {
    const s = await setup({ config: cfg("always") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    await sleep(10)
    const c = parse(await s.client.callTool({ name: "tool_job_cancel", arguments: { jobId: res.jobId } }))
    expect(c).toMatchObject({ cancelled: true, status: "cancelled" })
    expect(s.seen.signal?.aborted).toBe(true)
    s.release()
  })

  it("tool_job_get refuses another caller's job", async () => {
    const s = await setup({ config: cfg("always") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    const other = new McpServer({ name: "o", version: "0" })
    registerToolJobTools(other, { registry: s.registry, callerSessionId: "sess_b" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await other.connect(b)
    const c2 = new Client({ name: "c2", version: "0" })
    await c2.connect(a)
    const r = (await c2.callTool({ name: "tool_job_get", arguments: { jobId: res.jobId } })) as { isError?: boolean }
    expect(r.isError).toBe(true)
    expect(parse(r).error).toBe("not_found")
    // a descendant's owner may read it
    const parent = new McpServer({ name: "p", version: "0" })
    registerToolJobTools(parent, { registry: s.registry, callerSessionId: "sess_p", isDescendant: (x, anc) => x === "sess_a" && anc === "sess_p" })
    const [pa, pb] = InMemoryTransport.createLinkedPair()
    await parent.connect(pb)
    const c3 = new Client({ name: "c3", version: "0" })
    await c3.connect(pa)
    expect(parse(await c3.callTool({ name: "tool_job_get", arguments: { jobId: res.jobId } })).id).toBe(res.jobId)
    s.release()
  })

  it("exposes the detach context to the handler only when the call may detach", async () => {
    const mode = async (config: Record<string, DetachSetting>, caller?: null) => {
      const s = await setup({ config, ...(caller === null ? { caller: null } : {}) })
      return parse(await s.client.callTool({ name: "ctx_tool", arguments: {} })).mode
    }
    expect(await mode({ "agentproto/ctx_tool": { mode: "auto", afterMs: 5000 } })).toBe("auto")
    expect(await mode({ "agentproto/ctx_tool": { mode: "never" } })).toBeNull()
    expect(await mode({ "agentproto/ctx_tool": { mode: "auto" } }, null)).toBeNull()
  })

  it("aborts the handler when the request is aborted before the call detaches", async () => {
    const s = await setup({ config: cfg("auto", 5000) })
    const ctl = new AbortController()
    const p = s.client.callTool({ name: "slow_tool", arguments: {} }, undefined, { signal: ctl.signal }).catch(() => "aborted")
    await waitIo(() => expect(s.seen.signal).toBeDefined())
    ctl.abort()
    expect(await p).toBe("aborted")
    await waitIo(() => expect(s.seen.signal?.aborted).toBe(true))
    expect(readdirSync(s.dir)).toEqual([])
    s.release()
  })

  it("a defaults-table tool registered without an input schema still gets (extra) as its first argument", async () => {
    const s = await setup({ config: { "agentproto/noschema_tool": { mode: "always" } } })
    const { tools } = await s.client.listTools()
    const props = Object.keys((tools.find(t => t.name === "noschema_tool")!.inputSchema as { properties?: object }).properties ?? {})
    expect(props).toContain("detach")
    const res = parse(await s.client.callTool({ name: "noschema_tool", arguments: { detach: "always" } }))
    expect(res.detached).toBe(true)
    await sleep(20)
    const extra = s.seen.extra as { signal?: AbortSignal; requestId?: unknown }
    expect(extra.signal).toBeInstanceOf(AbortSignal)
    expect(extra.requestId).toBeDefined()
    s.release()
  })

  it("a tools.detach entry leaves tool_job_get synchronous", async () => {
    const s = await setup({ config: { "agentproto/tool_job_get": { mode: "always" } } })
    const r = (await s.client.callTool({ name: "tool_job_get", arguments: { jobId: "tj_00000000" } })) as { isError?: boolean }
    expect(parse(r).error).toBe("not_found")
    expect(parse(r).detached).toBeUndefined()
  })

  it("matches a config key on the imported target of mcp_imported_call", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_a",
      registry,
      resolve: resolveDetach,
      injectsArgument: t => t === "mcp_imported_call",
      settings: () => ({ config: { "crm/*": { mode: "always" } } }),
      configTargetOf,
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_a" })
    server.tool("mcp_imported_call", "x", { alias: z.string(), toolName: z.string() }, async () => ({ content: [{ type: "text" as const, text: "r" }] }))
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    expect(parse(await c.callTool({ name: "mcp_imported_call", arguments: { alias: "crm", toolName: "export" } })).detached).toBe(true)
    const other = (await c.callTool({ name: "mcp_imported_call", arguments: { alias: "other", toolName: "export" } })) as { content: Array<{ text: string }> }
    expect(other.content[0]!.text).toBe("r")
  })

  it("an exposed app tool detaches under the built-in default; one with _meta.ui does not", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_a",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      // No tools.detach entry: the `app:*` built-in decides; the host default only supplies afterMs.
      settings: () => ({ hostDefault: { mode: "never", afterMs: 1000 } }),
      configTargetOf,
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_a" })
    rememberExposedTarget("books_post", "app:books/post")
    rememberExposedTarget("books_panel", "app:books/panel")
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    const handler = async () => {
      await gate
      return { content: [{ type: "text" as const, text: "done" }] }
    }
    server.registerTool("books_post", { description: "x", inputSchema: { a: z.string().optional() } }, handler)
    server.registerTool("books_panel", { description: "x", inputSchema: { a: z.string().optional() }, _meta: { ui: { resourceUri: "ui://books" } } }, handler)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    const detached = parse(await c.callTool({ name: "books_post", arguments: {} }))
    expect(detached.detached).toBe(true)
    const pending = c.callTool({ name: "books_panel", arguments: {} })
    await sleep(1300)
    release()
    const sync = (await pending) as { content: Array<{ text: string }> }
    expect(sync.content[0]!.text).toBe("done")
  })

  it("tool_job_* give a request with no caller session no access at all", async () => {
    const s = await setup({ config: cfg("always") })
    const res = parse(await s.client.callTool({ name: "slow_tool", arguments: {} }))
    const anon = new McpServer({ name: "anon", version: "0" })
    registerToolJobTools(anon, { registry: s.registry })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await anon.connect(b)
    const c = new Client({ name: "anon", version: "0" })
    await c.connect(a)
    for (const [name, args] of [
      ["tool_job_get", { jobId: res.jobId }],
      ["tool_job_cancel", { jobId: res.jobId }],
      ["tool_job_list", {}],
    ] as const) {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean }
      expect(r.isError, name).toBe(true)
      expect(parse(r).error, name).toBe("caller_required")
    }
    expect(s.registry.get(res.jobId)?.status).toBe("running")
    s.release()
  })

  it("tool_job_cancel says whether the work really stopped", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_a",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      settings: () => ({ config: { "agentproto/obeys": { mode: "always" }, "agentproto/ignores": { mode: "always" } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_a", stopWaitMs: 150 })
    server.tool("obeys", "x", {}, async (_a, extra) => {
      await new Promise<void>(r => extra.signal.addEventListener("abort", () => r(), { once: true }))
      return { content: [{ type: "text" as const, text: "stopped" }] }
    })
    // Held until the test releases it, so the job is still running whenever the cancel arrives.
    let releaseIgnores: () => void = () => {}
    const ignoresGate = new Promise<void>(r => (releaseIgnores = r))
    server.tool("ignores", "x", {}, async () => {
      await ignoresGate
      return { content: [{ type: "text" as const, text: "late" }] }
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    const o = parse(await c.callTool({ name: "obeys", arguments: {} }))
    const i = parse(await c.callTool({ name: "ignores", arguments: {} }))
    const co = parse(await c.callTool({ name: "tool_job_cancel", arguments: { jobId: o.jobId } }))
    expect(co).toMatchObject({ cancelled: true, status: "cancelled", stopped: true })
    expect(co.note).toBeUndefined()
    const ci = parse(await c.callTool({ name: "tool_job_cancel", arguments: { jobId: i.jobId } }))
    expect(ci).toMatchObject({ cancelled: true, status: "cancelled", stopped: false })
    expect(ci.note).toMatch(/could not be stopped/)
    expect(registry.get(i.jobId)?.stopped).toBe(false)
    releaseIgnores()
    await sleep(50)
  })

  it("parallel calls cannot all pass the job cap before any of them detaches", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_race",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      settings: () => ({ config: { "agentproto/slow": { mode: "auto", afterMs: 1000 } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_race" })
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    server.tool("slow", "x", {}, async () => {
      await gate
      return { content: [{ type: "text" as const, text: "finished" }] }
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    const calls = Array.from({ length: 30 }, () => c.callTool({ name: "slow", arguments: {} }))
    await sleep(1500)
    await waitIo(() => expect(registry.openCount("sess_race")).toBe(16))
    release()
    const results = (await Promise.all(calls)) as Array<{ content: Array<{ text: string }>; _meta?: Record<string, any> }>
    const detached = results.filter(r => r.content[0]!.text.includes('"detached":true'))
    const sync = results.filter(r => r.content[0]!.text === "finished")
    expect(detached).toHaveLength(16)
    expect(sync).toHaveLength(14)
    for (const r of sync) expect(r._meta?.["io.agentproto/detach"]).toMatchObject({ detached: false, reason: "job-cap" })
  })

  it("quick parallel calls never take a slot: the 17th is not told the session holds 16 jobs", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_quick",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      settings: () => ({ config: { "agentproto/quick": { mode: "auto", afterMs: 1000 } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_quick" })
    server.tool("quick", "x", {}, async () => {
      await sleep(200)
      return { content: [{ type: "text" as const, text: "finished" }] }
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    const results = (await Promise.all(Array.from({ length: 20 }, () => c.callTool({ name: "quick", arguments: {} })))) as Array<{
      content: Array<{ text: string }>
      _meta?: Record<string, unknown>
    }>
    for (const r of results) {
      expect(r.content[0]!.text).toBe("finished")
      expect(r._meta?.["io.agentproto/detach"]).toBeUndefined()
    }
    expect(registry.openCount("sess_quick")).toBe(0)
  })

  it("a call kept synchronous by the job cap is not killed by a request abort", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_f4",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      settings: () => ({ config: { "agentproto/slow": { mode: "auto", afterMs: 1000 } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_f4" })
    let releaseAll: () => void = () => {}
    const gateAll = new Promise<void>(r => (releaseAll = r))
    const observed: boolean[] = []
    let releaseLast: () => void = () => {}
    const gateLast = new Promise<void>(r => (releaseLast = r))
    server.tool("slow", "x", { n: z.number() }, async ({ n }) => {
      if (n < 16) {
        await gateAll
        return { content: [{ type: "text" as const, text: "bg" }] }
      }
      await gateLast
      observed.push(currentDetachContext()?.signal.aborted === true)
      return { content: [{ type: "text" as const, text: "last" }] }
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    // 15 jobs open; then two calls start together while the cap still has one slot: the first to reach
    // its threshold takes it, the other is kept synchronous by the cap at detach time.
    const first = Array.from({ length: 15 }, (_, n) => c.callTool({ name: "slow", arguments: { n } }))
    await sleep(1500)
    await waitIo(() => expect(registry.openCount("sess_f4")).toBe(15))
    const ctl = new AbortController()
    const takesTheSlot = c.callTool({ name: "slow", arguments: { n: 15 } })
    const last = c.callTool({ name: "slow", arguments: { n: 16 } }, undefined, { signal: ctl.signal })
    last.catch(() => undefined)
    await sleep(1500)
    await waitIo(() => expect(registry.openCount("sess_f4")).toBe(16))
    ctl.abort()
    await sleep(100)
    releaseLast()
    await sleep(100)
    releaseAll()
    await Promise.all([...first, takesTheSlot])
    await sleep(50)
    // The handler of the capped call kept running and never saw an abort.
    expect(observed).toEqual([false])
  })

  it("at the job cap, only a call that would have detached gets the cap note", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_cap",
      registry,
      resolve: resolveDetach,
      injectsArgument: t => t === "listed",
      settings: () => ({ config: { "agentproto/listed": { mode: "always" } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_cap" })
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    server.tool("listed", "x", { n: z.number().optional() }, async () => {
      await gate
      return { content: [{ type: "text" as const, text: "listed-done" }] }
    })
    server.tool("unlisted", "x", {}, async () => ({ content: [{ type: "text" as const, text: "unlisted-done" }] }))
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    for (let i = 0; i < 16; i++) expect(parse(await c.callTool({ name: "listed", arguments: {} })).detached).toBe(true)
    expect(registry.openCount("sess_cap")).toBe(16)
    const note = (r: unknown) => (r as { _meta?: Record<string, unknown> })._meta?.["io.agentproto/detach"]
    // An unlisted tool and an explicit `never` are untouched.
    expect(note(await c.callTool({ name: "unlisted", arguments: {} }))).toBeUndefined()
    release()
    const never = (await c.callTool({ name: "listed", arguments: { detach: "never" } })) as { content: Array<{ text: string }> }
    expect(never.content[0]!.text).toBe("listed-done")
    expect(note(never)).toBeUndefined()
  })

  it("a handler that throws synchronously settles the job instead of leaving it running", async () => {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_a",
      registry,
      resolve: resolveDetach,
      injectsArgument: () => false,
      settings: () => ({ config: { "agentproto/boom": { mode: "always" } } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_a" })
    server.tool("boom", "x", {}, (() => {
      throw new Error("sync boom")
    }) as never)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    const res = parse(await c.callTool({ name: "boom", arguments: {} }))
    await waitIo(() => expect(registry.get(res.jobId)).toMatchObject({ status: "failed" }))
    expect(registry.openCount("sess_a")).toBe(0)
    // And the registry itself turns a synchronous throw into a rejection.
    const { job, promise } = registry.start({
      callerSessionId: "sess_a",
      tool: "t",
      targetId: "agentproto/t",
      run: (() => {
        throw new Error("sync")
      }) as never,
    })
    await expect(promise).rejects.toThrow("sync")
    expect(job.id).toMatch(/^tj_/)
  })
})

describe("run table tools with a UI or an output schema", () => {
  const runTools = { ui_run: { setting: { mode: "auto" as const, afterMs: 1000 }, waits: () => true }, schema_run: { setting: { mode: "auto" as const }, waits: () => true }, ui_nowait: { setting: { mode: "auto" as const, afterMs: 1000 }, waits: (a: Record<string, unknown>) => a.wait === true } }
  async function mount() {
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_a",
      registry,
      resolve: i => resolveDetach(i, runTools),
      injectsArgument: t => t in runTools,
      wrapsUiTool: t => t in runTools,
      settings: () => ({ hostDefault: { mode: "auto", afterMs: 1000 } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_a" })
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    const ok = { content: [{ type: "text" as const, text: "done" }], _meta: { ui: { resourceUri: "ui://x" }, k: 1 } }
    const shape = { a: z.string().optional(), slow: z.boolean().optional(), wait: z.boolean().optional() }
    const ui = { description: "x", inputSchema: shape, _meta: { ui: { resourceUri: "ui://x" } } }
    const handler = async (args: unknown) => {
      if ((args as { slow?: boolean }).slow) await gate
      return ok
    }
    server.registerTool("ui_run", ui, handler as never)
    server.registerTool("ui_plain", ui, handler as never)
    server.registerTool("ui_nowait", ui, handler as never)
    server.registerTool("schema_run", { description: "x", inputSchema: shape, outputSchema: { ok: z.boolean() } }, (async (args: unknown) => {
      if ((args as { slow?: boolean }).slow) await gate
      return { content: [{ type: "text" as const, text: "{}" }], structuredContent: { ok: true } }
    }) as never)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    return { c, release, registry, ok }
  }

  it("a UI tool of the table is wrapped: quick result identical, detached past the threshold", async () => {
    const { c, release, registry, ok } = await mount()
    const quick = await c.callTool({ name: "ui_run", arguments: {} })
    expect(quick).toEqual(await c.callTool({ name: "ui_plain", arguments: {} }))
    expect(quick).toEqual(ok)
    expect(registry.listByCaller("sess_a")).toEqual([])

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const pending = c.callTool({ name: "ui_run", arguments: { slow: true } })
      // Once the threshold fires, the job file is written (real I/O) before the call answers, and the
      // client's own 60 s request timeout sits on the same fake clock. A loop that keeps advancing it
      // while the disk is slow times the request out (MCP -32001). So: wait until both timers (request
      // timeout and threshold) exist, cross the threshold exactly once, then only wait for real I/O.
      await until(() => expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2))
      await vi.advanceTimersByTimeAsync(1000)
      expect(parse(await pending)).toMatchObject({ detached: true, tool: "ui_run" })
    } finally {
      vi.useRealTimers()
    }
    release()
    await waitIo(() => expect(registry.listByCaller("sess_a").some(j => j.status === "running")).toBe(false))
    const [job] = registry.listByCaller("sess_a")
    expect(job).toMatchObject({ status: "done", tool: "ui_run" })
    expect(job!.result).toEqual(ok)
  })

  it("a non-waiting call of a UI run tool stays synchronous under a host default auto and returns the real result", async () => {
    const { c, release, registry, ok } = await mount()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const call = c.callTool({ name: "ui_nowait", arguments: { slow: true, wait: false } })
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(1000)
        await new Promise<void>(r => setImmediate(r))
      }
      expect(registry.listByCaller("sess_a")).toEqual([])
      release()
      expect(await call).toEqual(ok)
    } finally {
      vi.useRealTimers()
    }
    expect(registry.listByCaller("sess_a")).toEqual([])
  })

  it("a UI tool outside the table and an outputSchema tool are bypassed: no detach argument, no job past the threshold", async () => {
    const { c, release, registry, ok } = await mount()
    const tools = (await c.listTools()).tools
    const hasDetach = (n: string) => Object.hasOwn((tools.find(t => t.name === n)!.inputSchema.properties ?? {}) as object, "detach")
    expect(hasDetach("ui_run")).toBe(true)
    expect(hasDetach("ui_plain")).toBe(false)
    expect(hasDetach("schema_run")).toBe(false)

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const calls = [
        c.callTool({ name: "ui_plain", arguments: { slow: true } }),
        c.callTool({ name: "schema_run", arguments: { slow: true } }),
      ]
      // Past the 1000 ms threshold, well under the client's own 60 s request timeout.
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(1000)
        await new Promise<void>(r => setImmediate(r))
      }
      expect(registry.listByCaller("sess_a")).toEqual([])
      release()
      const [plain, schema] = await Promise.all(calls)
      expect(plain).toEqual(ok)
      expect(schema).toMatchObject({ structuredContent: { ok: true } })
    } finally {
      vi.useRealTimers()
    }
    expect(registry.listByCaller("sess_a")).toEqual([])
  })
})

describe("run table tool at the job cap", () => {
  it("a call that does not wait returns its plain result; a waiting call carries the cap note", async () => {
    const runTools = { cap_run: { setting: { mode: "always" as const }, waits: (a: Record<string, unknown>) => a.wait === true } }
    const raw = new McpServer({ name: "t", version: "0" })
    const registry = createToolJobRegistry({ dir: mkdtempSync(join(tmpdir(), "tj-")) })
    const server = withToolDetach(raw, {
      callerSessionId: "sess_cap",
      registry,
      resolve: i => resolveDetach(i, runTools),
      injectsArgument: t => t in runTools,
      settings: () => ({ hostDefault: { mode: "never", afterMs: 1000 } }),
    })
    registerToolJobTools(server, { registry, callerSessionId: "sess_cap" })
    let release: () => void = () => {}
    const gate = new Promise<void>(r => (release = r))
    server.tool("cap_run", "x", { wait: z.boolean().optional(), hold: z.boolean().optional() }, async args => {
      if ((args as { hold?: boolean }).hold) await gate
      return { content: [{ type: "text" as const, text: "cap-done" }] }
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await raw.connect(b)
    const c = new Client({ name: "c", version: "0" })
    await c.connect(a)
    for (let i = 0; i < 16; i++) expect(parse(await c.callTool({ name: "cap_run", arguments: { wait: true, hold: true } })).detached).toBe(true)
    expect(registry.openCount("sess_cap")).toBe(16)
    const note = (r: unknown) => (r as { _meta?: Record<string, unknown> })._meta?.["io.agentproto/detach"]

    const noWait = await c.callTool({ name: "cap_run", arguments: { wait: false } })
    expect(noWait).toEqual({ content: [{ type: "text", text: "cap-done" }] })
    expect(note(noWait)).toBeUndefined()

    const waiting = await c.callTool({ name: "cap_run", arguments: { wait: true } })
    expect(note(waiting)).toMatchObject({ detached: false, reason: "job-cap" })
    release()
    await waitIo(() => expect(registry.openCount("sess_cap")).toBe(0))
  })
})
