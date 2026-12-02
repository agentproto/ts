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
vi.mock("../mcp-client-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mcp-client-pool.js")>()
  return { ...actual, openMcpClient: openMock }
})

import { McpProxyRegistry } from "../mcp-proxy.js"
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
} from "../mcp-imports.js"

const snapshot = { id: "manual:slow", source: "manual", scope: "global", name: "slow", type: "http", url: "http://127.0.0.1:1/mcp" } as never

describe("call timeout on an import", () => {
  beforeEach(() => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "call-timeout-"))
    openMock.mockReset()
  })

  async function callWith(entryExtra: Partial<ImportedMcpEntry>) {
    const callTool = vi.fn(async (..._a: unknown[]) => ({ content: [{ type: "text", text: "ok" }] }))
    openMock.mockResolvedValue({
      listTools: async () => ({ tools: [{ name: "long_job", inputSchema: { type: "object" } }] }),
      setNotificationHandler: () => {},
      callTool,
      close: async () => {},
    })
    await saveImportedMcps({
      version: 1,
      imports: [{ id: "manual:slow", alias: "slow", addedAt: new Date().toISOString(), snapshot, ...entryExtra }],
    })
    const out = await new McpProxyRegistry().callTool("slow", "long_job", {})
    expect(out.ok).toBe(true)
    return callTool
  }

  it("passes the import's timeout to tools/call", async () => {
    const callTool = await callWith({ callTimeoutMs: 600_000 })
    expect(callTool.mock.calls[0]?.[2]).toEqual({ timeout: 600_000 })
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
