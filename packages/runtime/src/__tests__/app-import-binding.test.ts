/**
 * Binding an installed app to the imported MCP servers it names (`imported:<alias>/<tool>` in
 * `exposes.tools[]` / `ui.tools`), so their events are attributed to it. Only an install binds;
 * a caller of `mcp_import` or `POST /mcps/imports` never sets `appId`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { appImportAliases, bindAppImports, releaseAppImports, type ImportStore } from "../app-import-binding.js"
import { registerAppTools } from "../app-tools.js"
import { createAppRegistry } from "../app-registry.js"
import { createSessionsRegistry } from "../sessions.js"
import { createSessionEventBus } from "../session-event-bus.js"
import type { ImportedMcpEntry, ImportedMcpsConfig } from "../mcp-imports.js"

const entry = (alias: string, appId?: string): ImportedMcpEntry =>
  ({
    id: `manual:${alias}`,
    alias,
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id: `manual:${alias}`, source: "manual", scope: "global", name: alias, type: "http", url: "http://127.0.0.1:1/mcp" },
    ...(appId ? { appId } : {}),
  }) as unknown as ImportedMcpEntry

const cfg = (...imports: ImportedMcpEntry[]): ImportedMcpsConfig => ({ version: 1, imports })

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

describe("a caller can never set appId", () => {
  it("neither mcp_import nor POST /mcps/imports reads an appId from its input", async () => {
    const root = join(__dirname, "..")
    for (const file of ["session-tools.ts", "http-server.ts"]) {
      const src = await readFile(join(root, file), "utf8")
      // The only import writers: they must hand addImportWithSecrets explicit fields, never an appId.
      const call = /addImportWithSecrets\(\s*[A-Za-z]+,\s*\{([\s\S]*?)\},\s*getMcpCredentialDeps/.exec(src)
      expect(call, `${file} calls addImportWithSecrets`).not.toBeNull()
      expect(call![1]).not.toMatch(/appId/)
    }
  })
})
