/**
 * App events: an imported MCP server that belongs to an installed app may emit
 * the events the app declared (AIP-76 `notifications/events/event` envelope).
 * The router is the trust boundary; the proxy test drives it through a real
 * `McpProxyRegistry` with a fake upstream client.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppEventDecl } from "@agentproto/app"

const openMock = vi.hoisted(() => vi.fn())
vi.mock("../mcp-client-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mcp-client-pool.js")>()
  return { ...actual, openMcpClient: openMock }
})

import { createAppEventRouter } from "../app-events.js"
import type { AppEvent } from "../session-event-bus.js"
import { McpProxyRegistry } from "../mcp-proxy.js"
import { saveImportedMcps, type ImportedMcpEntry } from "../mcp-imports.js"

const DECLARED: AppEventDecl[] = [
  { name: "run-ended", description: "A run finished." },
  { name: "needs-attention", description: "Wants a human." },
]

function setup(extra: Partial<Parameters<typeof createAppEventRouter>[0]> = {}) {
  const published: AppEvent[] = []
  const drops: Array<{ name: string | undefined; reason: string }> = []
  const router = createAppEventRouter({
    declared: id => (id === "@acme/app" ? DECLARED : undefined),
    publish: ev => published.push(ev),
    onDrop: d => drops.push({ name: d.name, reason: d.reason }),
    now: () => 1_000,
    ...extra,
  })
  return { router, published, drops }
}

describe("createAppEventRouter", () => {
  it("routes a declared event as a typed app:event", () => {
    const { router, published } = setup()
    expect(router.accept("@acme/app", { eventId: "e1", name: "run-ended", data: { score: 3 } })).toBe(true)
    expect(published).toEqual([
      { type: "app:event", appId: "@acme/app", name: "run-ended", eventId: "e1", data: { score: 3 }, ts: new Date(1_000).toISOString() },
    ])
  })

  it("drops and logs an undeclared event and one from an unknown app", () => {
    const { router, published, drops } = setup()
    expect(router.accept("@acme/app", { name: "rm-rf", data: {} })).toBe(false)
    expect(router.accept("@other/app", { name: "run-ended", data: {} })).toBe(false)
    expect(router.accept("@acme/app", { data: {} })).toBe(false)
    expect(published).toEqual([])
    expect(drops.map(d => d.reason)).toEqual(["undeclared", "undeclared", "malformed"])
  })

  it("refuses an oversized payload", () => {
    const { router, published, drops } = setup({ maxDataBytes: 64 })
    expect(router.accept("@acme/app", { name: "run-ended", data: { blob: "x".repeat(200) } })).toBe(false)
    expect(router.accept("@acme/app", { name: "run-ended", data: { ok: 1 } })).toBe(true)
    expect(drops).toEqual([{ name: "run-ended", reason: "oversized" }])
    expect(published).toHaveLength(1)
  })

  it("rate limits per app inside the window, then recovers", () => {
    let t = 0
    const { router, published, drops } = setup({ rateLimit: 3, rateWindowMs: 1_000, now: () => t })
    const results = [0, 1, 2, 3, 4].map(() => router.accept("@acme/app", { name: "run-ended", data: {} }))
    expect(results).toEqual([true, true, true, false, false])
    expect(drops.every(d => d.reason === "rate-limited")).toBe(true)
    t = 1_500
    expect(router.accept("@acme/app", { name: "run-ended", data: {} })).toBe(true)
    expect(published).toHaveLength(4)
  })

  it("deduplicates by eventId", () => {
    const { router, published, drops } = setup()
    expect(router.accept("@acme/app", { eventId: "same", name: "run-ended", data: 1 })).toBe(true)
    expect(router.accept("@acme/app", { eventId: "same", name: "run-ended", data: 1 })).toBe(false)
    expect(published).toHaveLength(1)
    expect(drops[0]?.reason).toBe("duplicate")
  })
})

describe("McpProxyRegistry app events", () => {
  beforeEach(() => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "app-events-"))
    openMock.mockReset()
  })

  async function connect(entryExtra: Partial<ImportedMcpEntry>) {
    const handlers = new Map<unknown, (n: { method: string; params?: unknown }) => void>()
    const client = {
      listTools: async () => ({ tools: [] }),
      setNotificationHandler: (schema: unknown, h: (n: { method: string; params?: unknown }) => void) => {
        handlers.set(schema, h)
      },
      close: async () => {},
    }
    openMock.mockResolvedValue(client)
    await saveImportedMcps({
      version: 1,
      imports: [
        {
          id: "manual:acme",
          alias: "acme",
          addedAt: new Date().toISOString(),
          snapshot: { source: "manual", scope: "global", name: "acme", transport: "http", url: "http://127.0.0.1:1/mcp" },
          ...entryExtra,
        } as ImportedMcpEntry,
      ],
    })
    const proxy = new McpProxyRegistry()
    const sink = vi.fn()
    proxy.setAppEventSink(sink)
    await proxy.listTools("acme")
    return { handlers, sink }
  }

  it("delivers a notification from an app-owned import to the sink", async () => {
    const { handlers, sink } = await connect({ appId: "@acme/app" })
    expect(handlers.size).toBe(2) // tools/list_changed + app event
    const [, h] = [...handlers.entries()][1]!
    h({ method: "notifications/events/event", params: { name: "run-ended", data: { a: 1 } } })
    expect(sink).toHaveBeenCalledWith("@acme/app", { name: "run-ended", data: { a: 1 } })
  })

  it("registers no app event handler for an import that belongs to no app", async () => {
    const { handlers } = await connect({})
    expect(handlers.size).toBe(1)
  })
})
