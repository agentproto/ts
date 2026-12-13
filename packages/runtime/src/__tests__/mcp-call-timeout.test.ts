/**
 * Per-import call timeout: an import may carry `callTimeoutMs`, which the
 * proxy passes to the MCP client as the request timeout of that import's
 * `tools/call`. Without it the SDK default (60 s) applies, as before.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const openMock = vi.hoisted(() => vi.fn())
vi.mock("../mcp/client-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mcp/client-pool.js")>()
  return { ...actual, openMcpClient: openMock }
})

import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { mkdtemp, rm } from "node:fs/promises"
import { createAppRegistry } from "../apps/registry.js"
import { performInstall } from "../apps/tools.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { appToolTimeoutResolver } from "../apps/tool-timeout.js"
import { callTimeoutMsSchema } from "../session-tools.js"
import {
  MAX_CALL_TIMEOUT_MS,
  MIN_CALL_TIMEOUT_MS,
  addImport,
  clampCallTimeoutMs,
  loadImportedMcps,
  parseCallTimeoutInput,
  saveImportedMcps,
  type ImportedMcpEntry,
} from "../mcp/imports.js"

const snapshot = { id: "manual:slow", source: "manual", scope: "global", name: "slow", type: "http", url: "http://127.0.0.1:1/mcp" } as never

/** What the proxy passes to `callTool` once a timeout applies: the timeout restarts on progress. */
const withProgress = (timeout: number) =>
  ({ timeout, resetTimeoutOnProgress: true, onprogress: expect.any(Function) })

describe("call timeout on an import", () => {
  beforeEach(() => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "call-timeout-"))
    openMock.mockReset()
  })

  async function callWith(
    entryExtra: Partial<ImportedMcpEntry>,
    resolver?: (alias: string, tool: string) => number | undefined,
    tool = "long_job",
  ) {
    const callTool = vi.fn(async (..._a: unknown[]) => ({ content: [{ type: "text", text: "ok" }] }))
    openMock.mockResolvedValue({
      listTools: async () => ({ tools: [{ name: "long_job", inputSchema: { type: "object" } }, { name: "quick", inputSchema: { type: "object" } }] }),
      setNotificationHandler: () => {},
      callTool,
      close: async () => {},
    })
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "manual:slow", alias: "slow", addedAt: new Date().toISOString(), snapshot, ...entryExtra }],
    })
    const proxy = new McpProxyRegistry()
    if (resolver) proxy.setToolTimeoutResolver(resolver)
    const out = await proxy.callTool("slow", tool, {})
    expect(out.ok).toBe(true)
    return callTool
  }

  it("passes the import's timeout to tools/call", async () => {
    const callTool = await callWith({ callTimeoutMs: 600_000 })
    expect(callTool.mock.calls[0]?.[2]).toEqual(withProgress(600_000))
  })

  it("a tool's own timeout wins over the import's; another tool of the import keeps the import's", async () => {
    const resolver = (alias: string, tool: string) => (alias === "slow" && tool === "long_job" ? 1_200_000 : undefined)
    const long = await callWith({ callTimeoutMs: 600_000 }, resolver)
    expect(long.mock.calls[0]?.[2]).toEqual(withProgress(1_200_000))
    const quick = await callWith({ callTimeoutMs: 600_000 }, resolver, "quick")
    expect(quick.mock.calls[0]?.[2]).toEqual(withProgress(600_000))
  })

  it("a tool timeout applies even when the import sets none", async () => {
    const callTool = await callWith({}, () => 90_000)
    expect(callTool.mock.calls[0]?.[2]).toEqual(withProgress(90_000))
  })

  it("leaves the SDK default untouched when the import sets none", async () => {
    const callTool = await callWith({})
    expect(callTool.mock.calls[0]?.[2]).toBeUndefined()
    // the exact one-argument call: a return to `callTool(params, undefined, undefined)` is caught
    expect(callTool.mock.calls[0]).toHaveLength(1)
  })
})

describe("callTimeoutMs on the import record", () => {
  it("clamps to the bounds and drops non-numbers", () => {
    expect(clampCallTimeoutMs(5)).toBe(MIN_CALL_TIMEOUT_MS)
    expect(clampCallTimeoutMs(10 * MAX_CALL_TIMEOUT_MS)).toBe(MAX_CALL_TIMEOUT_MS)
    expect(clampCallTimeoutMs(120_000.4)).toBe(120_000)
    expect(clampCallTimeoutMs("120000")).toBeUndefined()
    expect(clampCallTimeoutMs(Number.NaN)).toBeUndefined()
  })

  it("is stored clamped, and a re-import without it keeps the existing value", () => {
    const first = addImport({ version: 1, imports: [] }, { snapshot, callTimeoutMs: 2 })
    expect(first.imports[0]?.callTimeoutMs).toBe(MIN_CALL_TIMEOUT_MS)
    const again = addImport(first, { snapshot })
    expect(again.imports[0]?.callTimeoutMs).toBe(MIN_CALL_TIMEOUT_MS)
    const changed = addImport(again, { snapshot, callTimeoutMs: 300_000 })
    expect(changed.imports[0]?.callTimeoutMs).toBe(300_000)
  })

  it("null clears the timeout on a re-import", () => {
    const first = addImport({ version: 1, imports: [] }, { snapshot, callTimeoutMs: 300_000 })
    const cleared = addImport(first, { snapshot, callTimeoutMs: null })
    expect(cleared.imports[0]?.callTimeoutMs).toBeUndefined()
  })

  it("parseCallTimeoutInput accepts absent, null and an in-range integer only", () => {
    expect(parseCallTimeoutInput(undefined)).toEqual({ ok: true, value: undefined })
    expect(parseCallTimeoutInput(null)).toEqual({ ok: true, value: null })
    expect(parseCallTimeoutInput(60_000)).toEqual({ ok: true, value: 60_000 })
    for (const bad of [999, 3_600_001, 1500.5, "60000", Number.NaN]) {
      expect(parseCallTimeoutInput(bad)).toEqual({ ok: false })
    }
  })

  it("survives a save and load, and a hand-edited huge value is clamped on read", async () => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "call-timeout-"))
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "manual:slow", alias: "slow", addedAt: "2026-01-01T00:00:00.000Z", snapshot, callTimeoutMs: 9e12 }],
    })
    expect((await loadImportedMcps()).imports[0]?.callTimeoutMs).toBe(MAX_CALL_TIMEOUT_MS)
  })
})

describe("mcp_import callTimeoutMs schema", () => {
  it("rejects out-of-range and non-integer values like the REST route, accepts in-range, null and absent", () => {
    for (const bad of [999, 0, -5, 3_600_001, 1500.5, "60000"]) {
      expect(callTimeoutMsSchema.safeParse(bad).success).toBe(false)
    }
    for (const good of [1000, 60_000, 3_600_000, null, undefined]) {
      expect(callTimeoutMsSchema.safeParse(good).success).toBe(true)
    }
  })
})

describe("appToolTimeoutResolver", () => {
  const registry = (...tools: Array<{ id: string; timeoutMs?: number }>) => ({
    listApps: () =>
      [{ appId: "@acme/a", exposes: { agents: [], workflows: [], prefix: "acme", tools } }] as never,
  })

  it("answers the declared timeout for the imported tool id, the longest across apps, else undefined", () => {
    const one = appToolTimeoutResolver(registry({ id: "imported:slow/long_job", timeoutMs: 600_000 }, { id: "imported:slow/quick" }))
    expect(one("slow", "long_job")).toBe(600_000)
    expect(one("slow", "quick")).toBeUndefined()
    expect(one("other", "long_job")).toBeUndefined()
    const two = appToolTimeoutResolver({
      listApps: () =>
        [
          { appId: "@acme/a", exposes: { agents: [], workflows: [], tools: [{ id: "imported:slow/long_job", timeoutMs: 120_000 }] } },
          { appId: "@acme/b", exposes: { agents: [], workflows: [], tools: [{ id: "imported:slow/long_job", timeoutMs: 900_000 }] } },
          { appId: "@acme/c" },
        ] as never,
    })
    expect(two("slow", "long_job")).toBe(900_000)
  })
})

describe("APP.md exposes.tools[].timeoutMs end to end", () => {
  it("is kept on the installed record and answered by the resolver", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-tool-timeout-"))
    try {
      await defineApp({
        id: "@acme/renderer",
        agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." }],
        exposes: {
          agents: [],
          workflows: [],
          prefix: "render",
          tools: [{ id: "imported:slow/long_job", access: "read", description: "A long job.", mcpName: "long_job", timeoutMs: 900_000 }],
        },
      }).emit(dir)
      const registry = createAppRegistry()
      const out = await performInstall(dir, registry, async () => [], async () => ({
        startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
        commandPreview: "mock",
      }))
      expect(out.ok).toBe(true)
      expect(appToolTimeoutResolver(registry)("slow", "long_job")).toBe(900_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("the call timeout counts time without progress (real client and server)", () => {
  beforeEach(() => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "call-timeout-progress-"))
    openMock.mockReset()
  })

  async function proxyWithRealServer() {
    const server = new McpServer({ name: "progress-fixture", version: "1.0.0" })
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
    // Reports progress every 100 ms for 700 ms, then answers.
    server.registerTool("chatty", { description: "chatty" }, async extra => {
      for (let i = 1; i <= 7; i++) {
        await sleep(100)
        const progressToken = extra._meta?.progressToken
        if (progressToken !== undefined) {
          await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: i, total: 7 } })
        }
      }
      return { content: [{ type: "text", text: "done" }] }
    })
    // Says nothing for 700 ms, then answers.
    server.registerTool("silent", { description: "silent" }, async () => {
      await sleep(700)
      return { content: [{ type: "text", text: "done" }] }
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: "proxy", version: "1.0.0" })
    await client.connect(clientSide)
    openMock.mockResolvedValue(client)
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "manual:slow", alias: "slow", addedAt: new Date().toISOString(), snapshot }],
    })
    const proxy = new McpProxyRegistry()
    proxy.setToolTimeoutResolver(() => 300) // shorter than either call lasts
    return { proxy, close: async () => { await client.close(); await server.close() } }
  }

  it("progress notifications keep a long call alive past the timeout; a silent call still times out", async () => {
    const { proxy, close } = await proxyWithRealServer()
    try {
      const chatty = await proxy.callTool("slow", "chatty", {})
      expect(chatty.ok).toBe(true)
      expect(JSON.stringify((chatty as { result: unknown }).result)).toContain("done")
      const silent = await proxy.callTool("slow", "silent", {})
      expect(silent.ok).toBe(false)
      expect((silent as { error: string }).error).toMatch(/timed out/i)
    } finally {
      await close()
    }
  })
})
