/**
 * The daemon tools of AIP-53 module slots, over a real MCP client: `app_modules` (read, both sides) and `app_module_call`
 * (a host agent calls a role of a module bound to its own app). Made-up apps, a fake imported tool, a fake runner.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { registerAppTools } from "../tools.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"

const HOST = "@acme/studio"
const MODULE = "@acme/promo-videos"
const STRANGER = "@acme/stranger"

describe("app_modules and app_module_call", () => {
  let dir: string
  let appRegistry: AppRegistry
  let client: Client
  const imported = vi.fn(async (_alias: string, tool: string) => ({ content: [{ type: "text", text: JSON.stringify({ tool }) }] }))
  const runner = { startFromFile: vi.fn(async () => ({ runId: "run_3" })), status: vi.fn(() => ({ status: "running" })) }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mod-tools-"))
    vi.stubEnv("HOME", dir)
    vi.stubEnv("AGENTPROTO_HOME", join(dir, ".agentproto"))
    vi.spyOn(console, "error").mockImplementation(() => {})
    imported.mockClear()
    runner.startFromFile.mockClear()
    await mkdir(join(dir, ".agentproto", "slots"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "slots", "t.schema.json"), JSON.stringify({ type: "object" }))
    await writeFile(join(dir, ".agentproto", "t.yaml"), "a: 1\n")
    appRegistry = createAppRegistry({ persist: false })
    const base = { dir, agents: [], unvalidatedAgentTools: [] }
    appRegistry.upsertApp({
      ...base, appId: HOST, workflows: [],
      moduleSlots: [{ id: "video-type", version: "1.0.0", schema: ".agentproto/slots/t.schema.json", roles: { projects: { kind: "tool", required: true }, revise: { kind: "tool", access: "write" }, produce: { kind: "workflow" } } }],
    })
    appRegistry.upsertApp({
      ...base, appId: MODULE, requires: [HOST], workflows: [{ id: "make", path: join(dir, "make.md") }],
      exposes: {
        prefix: "promo", agents: [], workflows: ["make"],
        tools: [
          { id: "imported:fake/list", mcpName: "list", access: "read", description: "List." },
          { id: "imported:fake/revise", mcpName: "revise", access: "write", description: "Revise." },
        ],
      },
      moduleOf: [{ app: HOST, slot: "video-type", descriptor: ".agentproto/t.yaml", roles: { projects: "imported:fake/list", revise: "imported:fake/revise", produce: "make" } }],
    })
    appRegistry.upsertApp({ ...base, appId: STRANGER, workflows: [], moduleSlots: [{ id: "video-type", version: "1.0.0", schema: ".agentproto/slots/t.schema.json", roles: { projects: { kind: "tool" } } }] })
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
    const server = new McpServer({ name: "main", version: "0" })
    registerAppTools(server, {
      registry, appRegistry, listRegisteredToolIds: async () => [], dispatchTool: async () => ({}), callImportedTool: imported as never, workflowRunner: runner as never,
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    })
    const [c, s] = InMemoryTransport.createLinkedPair()
    await server.connect(s)
    client = new Client({ name: "c", version: "0" })
    await client.connect(c)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
    const text = res.content[0]!.text
    let body: unknown
    try { body = JSON.parse(text) } catch { body = text }
    return { isError: res.isError === true, text, body }
  }

  it("app_modules reads the host, then the module", async () => {
    const host = await call("app_modules", { appId: HOST })
    expect(host.body).toEqual({ appId: HOST, slots: [{ id: "video-type", version: "1.0.0", modules: [{ appId: MODULE, bound: true, descriptor: expect.any(Object) }] }] })
    const mod = await call("app_modules", { appId: MODULE })
    expect(mod.body).toMatchObject({ slots: [{ id: "video-type", version: "1.0.0", modules: [{ appId: MODULE, bound: true, descriptor: expect.any(Object) }] }] })
    expect((await call("app_modules", { appId: "@acme/none" })).isError).toBe(true)
  })

  it("app_module_call runs a tool role as the caller's app, and only the entry the module named", async () => {
    const ok = await call("app_module_call", { callerAppId: HOST, appId: MODULE, slot: "video-type", role: "projects" })
    expect(ok.isError).toBe(false)
    expect(imported).toHaveBeenCalledTimes(1)
    expect(imported.mock.calls[0]![1]).toBe("list")
  })

  it("app_module_call starts a workflow role without waiting, and returns the run reference", async () => {
    const out = await call("app_module_call", { callerAppId: HOST, appId: MODULE, slot: "video-type", role: "produce", input: { a: 1 }, wait: false })
    expect(out.body).toMatchObject({ ok: true, status: "running", runId: "run_3" })
    expect(runner.startFromFile).toHaveBeenCalledWith(expect.objectContaining({ appId: MODULE, input: { a: 1 }, callerApp: { appId: HOST, proved: false } }))
  })

  it("a write role keeps the checks a write entry always gets: no caller session, no opt-in, refused", async () => {
    const out = await call("app_module_call", { callerAppId: HOST, appId: MODULE, slot: "video-type", role: "revise" })
    expect(out.isError).toBe(true)
    expect(out.text).toContain("access: write")
    expect(imported).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>, string]>([
    ["a module bound to another app than the caller's", { callerAppId: STRANGER, role: "projects" }, "not-bound"],
    ["a role the slot does not declare", { callerAppId: HOST, role: "ghost" }, "role-undeclared"],
    ["a tool id in place of a role", { callerAppId: HOST, role: "imported:fake/list" }, "role-undeclared"],
    ["a caller that is not installed", { callerAppId: "@acme/ghost", role: "projects" }, "caller-not-installed"],
  ])("refuses %s", async (_n, args, code) => {
    const out = await call("app_module_call", { appId: MODULE, slot: "video-type", ...args })
    expect(out.isError).toBe(true)
    expect(out.text).toBeDefined()
    expect(imported).not.toHaveBeenCalled()
    expect(JSON.stringify(out)).toContain(code)
  })
})
