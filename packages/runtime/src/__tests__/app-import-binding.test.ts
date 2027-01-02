/**
 * Binding an installed app to the imported MCP servers it names (`imported:<alias>/<tool>` in
 * `exposes.tools[]` / `ui.tools`), so their events are attributed to it. Only an install binds;
 * a caller of `mcp_import` or `POST /mcps/imports` never sets `appId`.
 */

import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { mkdtempSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { applyAppImportBinding, appImportAliases, bindAppImports, releaseAppImports, type ImportStore } from "../apps/import-binding.js"
import { registerAppTools } from "../apps/tools.js"
import { createAppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { loadImportedMcps, saveImportedMcps, withImportsLock, type ImportedMcpEntry, type ImportedMcpsConfig } from "../mcp/imports.js"

const discovered = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock("../mcp/discovery.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../mcp/discovery.js")>()),
  discoverMcps: async () => discovered.list,
}))

const entry = (alias: string, appId?: string): ImportedMcpEntry =>
  ({
    id: `manual:${alias}`,
    alias,
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id: `manual:${alias}`, source: "manual", scope: "global", name: alias, type: "http", url: "http://127.0.0.1:1/mcp" },
    ...(appId ? { appId } : {}),
  }) as unknown as ImportedMcpEntry

const cfg = (...imports: ImportedMcpEntry[]): ImportedMcpsConfig => ({ version: 1, imports })

// Load the module graph once, under its own limit: on a busy runner it takes
// seconds, which must not count against one test's timeout.
beforeAll(async () => {
  await import("../http/http-server.js")
}, 60_000)

describe("bindAppImports", () => {
  it("binds an unowned import and keeps the rest untouched", () => {
    const r = bindAppImports(cfg(entry("render"), entry("other")), "@acme/a", ["render"])
    expect(r.changed).toBe(true)
    expect(r.config.imports.map(e => [e.alias, e.appId])).toEqual([["render", "@acme/a"], ["other", undefined]])
    expect(r.warnings).toEqual([])
  })

  it("never rebinds an import another app owns, and warns", () => {
    const r = bindAppImports(cfg(entry("render", "@acme/first")), "@acme/second", ["render"])
    expect(r.changed).toBe(false)
    expect(r.config.imports[0]?.appId).toBe("@acme/first")
    expect(r.warnings[0]).toMatch(/already belongs to app "@acme\/first"/)
  })

  it("warns on an alias that is not imported", () => {
    expect(bindAppImports(cfg(), "@acme/a", ["ghost"]).warnings[0]).toMatch(/not imported/)
  })

  it("clears an import the app no longer names, but only while it is still this app's", () => {
    const r = bindAppImports(cfg(entry("render", "@acme/a"), entry("old", "@acme/a"), entry("theirs", "@acme/b")), "@acme/a", ["render"])
    expect(r.config.imports.map(e => [e.alias, e.appId])).toEqual([["render", "@acme/a"], ["old", undefined], ["theirs", "@acme/b"]])
  })

  it("releaseAppImports clears this app's bindings only", () => {
    const r = releaseAppImports(cfg(entry("a", "@acme/a"), entry("b", "@acme/b")), "@acme/a")
    expect(r.config.imports.map(e => e.appId)).toEqual([undefined, "@acme/b"])
  })

  it("reads aliases from exposes.tools and ui.tools", () => {
    expect(
      appImportAliases({
        exposes: { agents: [], workflows: [], prefix: "x", tools: [{ id: "imported:render/go", access: "read", description: "d" }, { id: "bundled", access: "read", description: "d" }] },
        ui: { path: "p", tools: ["imported:viewer/open", "imported:render/other", "daemon_tool"] },
      }),
    ).toEqual(["render", "viewer"])
  })
})

describe("app_install and app_uninstall bind and release", () => {
  let dir: string
  let store: ImportStore & { current: ImportedMcpsConfig }
  let client: Client

  const install = async (appId: string, imports: string[]) => {
    await defineApp({
      id: appId,
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." }],
      ...(imports.length > 0
        ? {
            exposes: {
              agents: [],
              workflows: [],
              prefix: "acme",
              tools: imports.map(a => ({ id: `imported:${a}/go`, access: "read" as const, description: "Go.", mcpName: `${a}_go` })),
            },
          }
        : {}),
    }).emit(dir)
    const out = await client.callTool({ name: "app_install", arguments: { dir } })
    return JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as { importBinding?: { bound: string[]; warnings: string[] } }
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-import-binding-"))
    store = {
      current: cfg(entry("render"), entry("viewer", "@acme/theirs")),
      load: async () => store.current,
      save: async c => {
        store.current = c
      },
    }
    const server = new McpServer({ name: "t", version: "0" })
    registerAppTools(server, {
      registry: createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false }),
      listRegisteredToolIds: async () => [],
      appRegistry: createAppRegistry(),
      resolveAgentAdapter: async () => ({
        startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
        commandPreview: "mock",
      }),
      importStore: store,
    })
    const [c, s] = InMemoryTransport.createLinkedPair()
    await server.connect(s)
    client = new Client({ name: "c", version: "0" })
    await client.connect(c)
  })
  afterEach(async () => {
    await client.close()
    await rm(dir, { recursive: true, force: true })
  })

  it("install binds the unowned import, reports it, and warns about one another app owns", async () => {
    const out = await install("@acme/renderer", ["render", "viewer"])
    expect(store.current.imports.find(e => e.alias === "render")?.appId).toBe("@acme/renderer")
    expect(store.current.imports.find(e => e.alias === "viewer")?.appId).toBe("@acme/theirs")
    expect(out.importBinding?.bound).toEqual(["render"])
    expect(out.importBinding?.warnings.join(" ")).toMatch(/viewer.*already belongs to app "@acme\/theirs"/)
  })

  it("app_apply {dir} installs and binds too", async () => {
    await defineApp({
      id: "@acme/applied",
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "solo", description: "Solo.", model: "claude-sonnet-5" }), body: "Solo." }],
      exposes: {
        agents: [],
        workflows: [],
        prefix: "acme",
        tools: [{ id: "imported:render/go", access: "read", description: "Go.", mcpName: "render_go" }],
      },
    }).emit(dir)
    await client.callTool({ name: "app_apply", arguments: { appId: "@acme/applied", dir } })
    expect(store.current.imports.find(e => e.alias === "render")?.appId).toBe("@acme/applied")
  })

  it("a reinstall that no longer names the import clears it; uninstall clears what is still the app's", async () => {
    await install("@acme/renderer", ["render"])
    expect(store.current.imports.find(e => e.alias === "render")?.appId).toBe("@acme/renderer")
    await install("@acme/renderer", [])
    expect(store.current.imports.find(e => e.alias === "render")?.appId).toBeUndefined()
    await install("@acme/renderer", ["render"])
    await client.callTool({ name: "app_uninstall", arguments: { appId: "@acme/renderer" } })
    expect(store.current.imports.find(e => e.alias === "render")?.appId).toBeUndefined()
    expect(store.current.imports.find(e => e.alias === "viewer")?.appId).toBe("@acme/theirs")
  })
})


describe("writers of the imports file are serialised", () => {
  it("an install's binding and a concurrent add do not overwrite each other", async () => {
    let doc = cfg(entry("render"))
    const slow = <T,>(v: T) => new Promise<T>(r => setTimeout(() => r(v), 15))
    const store: ImportStore = {
      load: async () => slow(structuredClone(doc)),
      save: async c => {
        await slow(null)
        doc = structuredClone(c)
      },
      lock: withImportsLock,
    }
    const app = { appId: "@acme/a", exposes: { agents: [], workflows: [], tools: [{ id: "imported:render/go", access: "read" as const, description: "d" }] } }
    await Promise.all([
      applyAppImportBinding(store, app),
      withImportsLock(async () => {
        const c = await store.load()
        await store.save({ ...c, imports: [...c.imports, entry("added")] })
      }),
    ])
    expect(doc.imports.map(e => [e.alias, e.appId])).toEqual([["render", "@acme/a"], ["added", undefined]])
  })
})

describe("a caller can never set appId", () => {
  let home: string
  let prevHome: string | undefined
  beforeEach(() => {
    prevHome = process.env.AGENTPROTO_HOME
    home = mkdtempSync(join(tmpdir(), "app-import-binding-home-"))
    process.env.AGENTPROTO_HOME = home
  })
  afterEach(async () => {
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
    await rm(home, { recursive: true, force: true })
  })

  it("POST /mcps/imports ignores an appId in the body", async () => {
    const { startHttpServer } = await import("../http/http-server.js")
    const { createRuntimeEvents } = await import("../events.js")
    const { createMcpServer } = await import("@agentproto/mcp-server")
    discovered.list = [{ id: "manual:docs", source: "workspace", scope: "global", name: "docs", type: "http", url: "http://127.0.0.1:1/mcp" }]
    const port: number = await new Promise(resolve => {
      const srv = createServer()
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    const http = await startHttpServer({
      port,
      token: "t",
      auth: { mode: "bearer" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      sessions: createSessionsRegistry({ persist: false }),
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcps/imports`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer t" },
        body: JSON.stringify({ sourceMcpId: "manual:docs", appId: "@acme/hijack" }),
      })
      expect(res.status).toBe(201)
      expect(((await res.json()) as { appId?: string }).appId).toBeUndefined()
      expect((await loadImportedMcps()).imports.find(e => e.id === "manual:docs")?.appId).toBeUndefined()
    } finally {
      await http.stop()
    }
  })

  it("keeps the daemon-set owner when the same import is re-imported with an appId", async () => {
    await saveImportedMcps(cfg(entry("docs", "@acme/owner")))
    const { addImportWithSecrets } = await import("../mcp/imports.js")
    const out = await addImportWithSecrets(await loadImportedMcps(), { snapshot: entry("docs").snapshot }, {})
    expect(out.entry.appId).toBe("@acme/owner")
  })
})
