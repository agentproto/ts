/**
 * App events: an imported MCP server that belongs to an installed app may emit
 * the events the app declared (AIP-76 `notifications/events/event` envelope).
 * The router is the trust boundary; the proxy test drives it through a real
 * `McpProxyRegistry` with a fake upstream client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppEventDecl } from "@agentproto/app"

const openMock = vi.hoisted(() => vi.fn())
vi.mock("../mcp/client-pool.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../mcp/client-pool.js")>()
  return { ...actual, openMcpClient: openMock }
})

import { createAppEventRouter, APP_EVENT_MAX_ID_BYTES } from "../apps/events.js"
import { createAppRegistry } from "../apps/registry.js"
import { performInstall } from "../apps/tools.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { mkdtemp, rm } from "node:fs/promises"
import type { AppEvent } from "../sessions/event-bus.js"
import { McpProxyRegistry } from "../mcp/proxy.js"
import { addImportWithSecrets, saveImportedMcps, type ImportedMcpEntry } from "../mcp/imports.js"

const DECLARED: AppEventDecl[] = [
  { name: "run-ended", description: "A run finished." },
  { name: "needs-attention", description: "Wants a human.", urgency: "interrupt" },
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
      { type: "app:event", appId: "@acme/app", name: "run-ended", eventId: "e1", urgency: "next-turn", data: { score: 3 }, ts: new Date(1_000).toISOString() },
    ])
  })

  it("carries the declared urgency on the bus event, defaulting to next-turn", () => {
    const { router, published } = setup()
    router.accept("@acme/app", { eventId: "a", name: "needs-attention", data: {} })
    router.accept("@acme/app", { eventId: "b", name: "run-ended", data: {} })
    expect(published.map(e => e.urgency)).toEqual(["interrupt", "next-turn"])
  })

  it("drops and logs an undeclared event and one from an unknown app", () => {
    const { router, published, drops } = setup()
    expect(router.accept("@acme/app", { eventId: "c", name: "rm-rf", data: {} })).toBe(false)
    expect(router.accept("@other/app", { eventId: "d", name: "run-ended", data: {} })).toBe(false)
    expect(router.accept("@acme/app", { data: {} })).toBe(false)
    expect(published).toEqual([])
    expect(drops.map(d => d.reason)).toEqual(["undeclared", "undeclared", "malformed"])
  })

  it("refuses an oversized payload", () => {
    const { router, published, drops } = setup({ maxDataBytes: 64 })
    expect(router.accept("@acme/app", { eventId: "e", name: "run-ended", data: { blob: "x".repeat(200) } })).toBe(false)
    expect(router.accept("@acme/app", { eventId: "f", name: "run-ended", data: { ok: 1 } })).toBe(true)
    expect(drops).toEqual([{ name: "run-ended", reason: "oversized" }])
    expect(published).toHaveLength(1)
  })

  it("rate limits per app inside the window, then recovers", () => {
    let t = 0
    const { router, published, drops } = setup({ rateLimit: 3, rateWindowMs: 1_000, now: () => t })
    const results = [0, 1, 2, 3, 4].map(i => router.accept("@acme/app", { eventId: `r${i}`, name: "run-ended", data: {} }))
    expect(results).toEqual([true, true, true, false, false])
    expect(drops.every(d => d.reason === "rate-limited")).toBe(true)
    t = 1_500
    expect(router.accept("@acme/app", { eventId: "r9", name: "run-ended", data: {} })).toBe(true)
    expect(published).toHaveLength(4)
  })

  it("refuses an event with a missing or empty eventId as malformed", () => {
    const { router, published, drops } = setup()
    expect(router.accept("@acme/app", { name: "run-ended", data: {} })).toBe(false)
    expect(router.accept("@acme/app", { eventId: "", name: "run-ended", data: {} })).toBe(false)
    expect(router.accept("@acme/app", { eventId: 7, name: "run-ended", data: {} })).toBe(false)
    expect(published).toEqual([])
    expect(drops).toEqual([
      { name: "run-ended", reason: "malformed" },
      { name: "run-ended", reason: "malformed" },
      { name: "run-ended", reason: "malformed" },
    ])
  })

  it("drops an event whose eventId is over the byte cap", () => {
    const { router, published, drops } = setup()
    expect(router.accept("@acme/app", { eventId: "x".repeat(APP_EVENT_MAX_ID_BYTES + 1), name: "run-ended", data: 1 })).toBe(false)
    expect(router.accept("@acme/app", { eventId: "x".repeat(APP_EVENT_MAX_ID_BYTES), name: "run-ended", data: 1 })).toBe(true)
    expect(drops).toEqual([{ name: "run-ended", reason: "malformed" }])
    expect(published).toHaveLength(1)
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
  let prevHome: string | undefined
  let home: string
  beforeEach(() => {
    prevHome = process.env.AGENTPROTO_HOME
    home = mkdtempSync(join(tmpdir(), "app-events-"))
    process.env.AGENTPROTO_HOME = home
    openMock.mockReset()
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  })

  async function connect(
    entryExtra: Partial<ImportedMcpEntry>,
    duringList?: (fire: (params: unknown) => void) => void,
  ) {
    const handlers = new Map<unknown, (n: { method: string; params?: unknown }) => void>()
    const client = {
      listTools: async () => {
        // A server may emit while the connection is still being set up.
        duringList?.(params => {
          for (const [, h] of handlers) h({ method: "notifications/events/event", params })
        })
        return { tools: [] }
      },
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
    for (const [, h] of handlers) h({ method: "notifications/events/event", params: { name: "run-ended", data: { a: 1 } } })
    expect(sink).toHaveBeenCalledWith("@acme/app", { name: "run-ended", data: { a: 1 } })
  })

  it("does not lose an event sent while the first tools/list is in flight", async () => {
    const { sink } = await connect({ appId: "@acme/app" }, fire => fire({ name: "run-ended", data: { early: true } }))
    expect(sink).toHaveBeenCalledWith("@acme/app", { name: "run-ended", data: { early: true } })
  })

  it("registers no app event handler for an import that belongs to no app", async () => {
    const { handlers } = await connect({})
    expect(handlers.size).toBe(1)
  })
})

describe("app events, wired end to end", () => {
  it("APP.md events reach the installed record, and a server notification reaches the bus through the same wiring the gateway uses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "app-events-int-"))
    const prevHome = process.env.AGENTPROTO_HOME
    const home = mkdtempSync(join(tmpdir(), "app-events-home-"))
    process.env.AGENTPROTO_HOME = home
    openMock.mockReset()
    try {
      await defineApp({
        id: "@acme/app",
        agents: [
          { agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." },
        ],
        events: [{ name: "run-ended", description: "A run finished." }],
      }).emit(dir)
      const registry = createAppRegistry()
      const installed = await performInstall(dir, registry, async () => [], async () => ({
        startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
        commandPreview: "mock",
      }))
      expect(installed.ok).toBe(true)
      expect(registry.getApp("@acme/app")?.events).toEqual([{ name: "run-ended", description: "A run finished." }])

      // The wiring `createGateway` does: router over the registry, sink on the proxy, bus out.
      const bus = createSessionEventBus()
      const seen: AppEvent[] = []
      bus.on("app:event", ev => seen.push(ev))
      const router = createAppEventRouter({ declared: id => registry.getApp(id)?.events, publish: ev => bus.emit(ev) })

      const handlers: Array<(n: { method: string; params?: unknown }) => void> = []
      openMock.mockResolvedValue({
        listTools: async () => ({ tools: [] }),
        setNotificationHandler: (_s: unknown, h: (n: { method: string; params?: unknown }) => void) => handlers.push(h),
        close: async () => {},
      })
      await saveImportedMcps({
        version: 1,
        imports: [
          {
            id: "manual:acme",
            alias: "acme",
            addedAt: new Date().toISOString(),
            snapshot: { source: "manual", scope: "global", name: "acme", transport: "http", url: "http://127.0.0.1:1/mcp" },
            appId: "@acme/app",
          } as unknown as ImportedMcpEntry,
        ],
      })
      const proxy = new McpProxyRegistry()
      proxy.setAppEventSink((appId, params) => void router.accept(appId, params))
      await proxy.connectAppImports()
      expect(openMock).toHaveBeenCalledTimes(1)

      const fire = (name: string): void => handlers.forEach(h => h({ method: "notifications/events/event", params: { eventId: `ev-${name}`, name, data: { n: 1 } } }))
      fire("run-ended")
      fire("not-declared")
      expect(seen.map(e => `${e.appId}/${e.name}`)).toEqual(["@acme/app/run-ended"])
    } finally {
      if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prevHome
      await rm(home, { recursive: true, force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("appId on an import", () => {
  it("is carried by addImportWithSecrets for the daemon's own install path", async () => {
    const snapshot = { id: "manual:acme", source: "manual", scope: "global", name: "acme", type: "http", url: "http://127.0.0.1:1/mcp" } as never
    const out = await addImportWithSecrets({ version: 1, imports: [] }, { snapshot, appId: "@acme/app" }, {})
    expect(out.entry.appId).toBe("@acme/app")
  })
})
