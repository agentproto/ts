/**
 * `capabilities_catalog` builder + `GET /capabilities/catalog` parity:
 * read-only catalogue with workflow items, MCP items/bundles/daemon status,
 * skills; per-block error isolation; redaction; MCP/HTTP JSON parity.
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { buildCapabilitiesCatalog, buildCatalogSnapshot, REDACTED_SKILL_PATH } from "../catalog/builder.js"
import { createMcpObservationStore, type McpObservationStore } from "../mcp/session-observer.js"
import type { RemoteController } from "../remote-controller.js"
import type { McpProxyRegistry, ProxyAliasSummary } from "../mcp/proxy.js"
import type { ImportedMcpsConfig } from "../mcp/imports.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { WorkflowSourcesDeps } from "../workflows/sources.js"
import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { registerSessionTools } from "../session-tools.js"

const doc = (id: string, extra = "") =>
  [
    "---",
    `name: ${id} name`,
    `id: ${id}`,
    `description: ${id} description.`,
    "version: 0.1.0",
    "inputs: {}",
    "outputs: {}",
    "steps:",
    "  - id: first",
    "    kind: tool",
    "    tool: noop",
    extra,
    "---",
    "",
    "## Overview",
    "",
    "Body.",
  ].join("\n")

const IMPORTED_SNAPSHOT: DiscoveredMcp = {
  id: "claude-code:global:chrome-devtools",
  source: "claude-code",
  scope: "global",
  name: "chrome-devtools",
  type: "stdio",
  command: "npx",
  args: ["-y", "chrome-devtools-mcp"],
  env: { SECRET_TOKEN: "shh" },
}

const IMPORTED_CONFIG: ImportedMcpsConfig = {
  version: 1,
  imports: [
    {
      id: IMPORTED_SNAPSHOT.id,
      alias: "chrome-devtools",
      addedAt: "2026-01-01T00:00:00.000Z",
      snapshot: IMPORTED_SNAPSHOT,
    },
  ],
}

const DISCOVERED_ONLY: DiscoveredMcp = {
  id: "cursor:global:goose-bridge",
  source: "cursor",
  scope: "global",
  name: "goose-bridge",
  type: "http",
  url: "https://example.internal/mcp",
  headers: { Authorization: "Bearer shh" },
}

const alias = (over: Partial<ProxyAliasSummary> & Pick<ProxyAliasSummary, "alias" | "importId">): ProxyAliasSummary =>
  ({ source: "claude-code", type: "stdio", status: "connected", toolCount: 7, ...over }) as ProxyAliasSummary

function fakeProxy(aliases: ProxyAliasSummary[]): McpProxyRegistry {
  return { listAliases: async () => aliases } as unknown as McpProxyRegistry
}

function fakeRegistry(sessions: Array<Record<string, unknown>>): SessionsRegistry {
  return { list: () => sessions as never } as unknown as SessionsRegistry
}

function fakeRemote(status: Record<string, unknown>): Pick<RemoteController, "status"> {
  return { status: () => status as never }
}

let tmp: string
let sources: WorkflowSourcesDeps

const mount = (sessionId: string) => ({
  name: "agentproto",
  transport: "http",
  ref: `http://127.0.0.1:1/mcp?callerSessionId=${sessionId}`,
})

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cap-catalog-"))
  const write = (rel: string, content: string) => {
    const file = join(tmp, rel)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const appFile = write("appdir/review/WORKFLOW.md", doc("review"))
  write("ws/.workflows/review/WORKFLOW.md", doc("review"))
  write("ws/.workflows/broken/WORKFLOW.md", "not a manifest")
  write("home/mine/WORKFLOW.md", doc("mine"))
  sources = {
    apps: () => [{ appId: "my-app", workflows: [{ id: "review", path: appFile }] }],
    workspaces: () => [{ slug: "main", path: join(tmp, "ws") }],
    homeDir: () => join(tmp, "home"),
  }
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function fakeObservations(): { store: McpObservationStore } {
  const store = createMcpObservationStore()
  store.recordResult("s-connected", "initialize", { result: { protocolVersion: "2025-11-25" } })
  store.recordResult("s-listed", "tools/list", { result: { tools: [{ name: "a" }] } })
  store.recordResult("s-zero", "tools/list", { result: { tools: [] } })
  store.recordResult("s-error", "tools/list", { error: { code: -32000, message: "boom" } })
  return { store }
}

describe("buildCapabilitiesCatalog", () => {
  it("lists workflow definitions and MCP imports/discovered as items, with bundles and daemon status", async () => {
    const { store } = fakeObservations()
    const proxy = fakeProxy([
      alias({ alias: "chrome-devtools", importId: IMPORTED_SNAPSHOT.id }),
    ])
    const registry = fakeRegistry([
      { id: "s-connected", status: "running", mcpServers: [mount("s-connected")] },
      { id: "s-declared", status: "running", mcpServers: [mount("s-declared")], turnsCompleted: 0 },
      { id: "s-listed", status: "running", mcpServers: [mount("s-listed")] },
      { id: "s-zero", status: "running", mcpServers: [mount("s-zero")] },
      { id: "s-error", status: "running", mcpServers: [mount("s-error")] },
      { id: "s-never", status: "running", mcpServers: [mount("s-never")], turnsCompleted: 2 },
      { id: "s-nomount", status: "running", mcpServers: [{ name: "other", transport: "stdio" }] },
    ])
    const catalog = await buildCapabilitiesCatalog({
      registry,
      mcpProxy: proxy,
      mcpObservations: store,
      listRegisteredToolIds: async () => ["a", "b", "c"],
      listAgentAdapters: async () => [{ slug: "claude-code", protocol: "acp", packageName: "@agentproto/nope" }] as never,
      remote: fakeRemote({ enabled: true, provider: "quick", publicUrl: "https://tunnel.example", exposesGateway: true, bearerToken: "tok-secret", lastError: "old" }),
      loadImportedMcps: async () => IMPORTED_CONFIG,
      discoverMcps: async () => [IMPORTED_SNAPSHOT, DISCOVERED_ONLY],
      loadConfig: async () =>
        ({ mcp: { modernEra: false }, defaults: { skills: ["s1"], mcp: { deferredTools: true } } }) as never,
      loadBundles: async () => ({
        version: 1,
        bundles: [{ id: "b1", label: "Bundle one", description: "d", mcpImports: ["missing-import"], skills: ["s1"] }],
      }),
      workflowDefinitionSources: sources,
      workspace: tmp,
      version: "9.9.9",
      now: () => new Date("2026-12-28T12:00:00.000Z"),
    })

    expect(catalog.version).toBe(1)
    expect(catalog.generatedAt).toBe("2026-12-28T12:00:00.000Z")
    expect(catalog.counts.workflow).toBe(4)
    expect(catalog.counts.mcp).toBe(3)
    expect(catalog.counts.routine).toBe(0)

    const workflows = catalog.items.filter(i => i.kind === "workflow")
    expect(workflows.map(i => i.key).sort()).toEqual([
      "workflow:ws%3Amain%2Fbroken",
      "workflow:ws%3Amain%2Freview",
      "workflow:created%3Amine",
      "workflow:app%3Amy-app%2Freview",
    ].sort())
    expect(workflows.find(i => i.key === "workflow:ws%3Amain%2Fbroken")).toMatchObject({
      status: { state: "invalid" },
      details: { runtimeChecked: false },
    })
    expect(JSON.stringify(catalog)).not.toContain(tmp)
    expect(JSON.stringify(catalog)).not.toMatch(/"(command|args|env|url|headers)"/)
    expect(JSON.stringify(catalog)).not.toContain("shh")
    expect(JSON.stringify(catalog)).not.toContain("tok-secret")

    const mcpItems = catalog.items.filter(i => i.kind === "mcp")
    const imported = mcpItems.find(i => i.key === "mcp:imported:claude-code%3Aglobal%3Achrome-devtools")
    expect(imported).toMatchObject({
      ref: { kind: "mcp", source: "imported", id: IMPORTED_SNAPSHOT.id },
      status: { state: "connected" },
      details: { toolCount: 7 },
    })
    const discovered = mcpItems.find(i => i.key === "mcp:discovered:cursor%3Aglobal%3Agoose-bridge")
    expect(discovered).toMatchObject({ status: { state: "available" }, details: { imported: false } })

    expect(catalog.blocks.workflows).toEqual({})
    expect(catalog.blocks.mcp.bundles).toEqual([
      { id: "b1", label: "Bundle one", description: "d", mcpImports: ["missing-import"], skills: ["s1"], dangling: ["missing-import"] },
    ])
    expect(catalog.blocks.mcp.daemonMountByHarness).toEqual({ "claude-code": "default" })

    const daemon = catalog.blocks.mcp.daemon
    expect(daemon).toMatchObject({
      name: "agentproto",
      version: "9.9.9",
      status: "serving",
      endpoints: { local: "/mcp", orchestrator: "/mcp/orchestrator", importedTemplate: "/mcp/imported/<id>" },
      tools: { count: 3 },
      config: { modernEra: false, deferredTools: true },
      remote: { enabled: true, provider: "quick", publicUrl: "https://tunnel.example", exposesGateway: true, lastError: "old" },
      observation: "in-memory-since-daemon-boot",
    })
    expect(daemon.sessions.mounted).toBe(6)
    expect(daemon.sessions.byStatus).toEqual({
      declared: 1,
      connected: 1,
      listed: 2,
      error: 1,
      "never-contacted": 1,
    })
    expect(daemon.sessions.degraded.map(d => [d.sessionId, d.status, d.reason])).toEqual([
      ["s-zero", "listed", "zero-tools"],
      ["s-error", "error", "error"],
      ["s-never", "never-contacted", "never-listed"],
    ])
    expect(catalog.blocks.skills.defaults).toEqual({ global: ["s1"], byAdapter: {} })
  })

  it("keeps a failing block isolated from the others, and never throws", async () => {
    const catalog = await buildCapabilitiesCatalog({
      listRegisteredToolIds: async () => [],
      loadConfig: async () => ({ defaults: { skills: ["a", "b"] } }) as never,
      loadImportedMcps: async () => {
        throw new Error("imported-mcps.json is corrupt")
      },
      discoverMcps: async () => [],
      workflowDefinitionSources: sources,
      now: () => new Date("2026-12-28T12:00:00.000Z"),
    })
    expect(catalog.blocks.mcp.error).toContain("imported-mcps.json is corrupt")
    expect(catalog.blocks.mcp.daemon).toMatchObject({ status: "serving", tools: { count: 0 } })
    expect(catalog.blocks.workflows.error).toBeUndefined()
    expect(catalog.counts.workflow).toBe(4)
    expect(catalog.items.filter(i => i.kind === "mcp")).toEqual([])
    expect(catalog.blocks.skills.error).toBeUndefined()
    expect(catalog.blocks.skills.defaults.global).toEqual(["a", "b"])

    const noWorkflows = await buildCapabilitiesCatalog({
      listRegisteredToolIds: async () => [],
      loadImportedMcps: async () => IMPORTED_CONFIG,
      discoverMcps: async () => [],
      loadConfig: async () => ({}) as never,
      workflowDefinitionSources: {
        apps: () => [],
        workspaces: () => {
          throw new Error("workspaces file unreadable")
        },
        homeDir: () => join(tmp, "home"),
      },
      now: () => new Date("2026-12-28T12:00:00.000Z"),
    })
    expect(noWorkflows.blocks.workflows.error).toContain("workspaces file unreadable")
    expect(noWorkflows.counts.workflow).toBe(0)
    expect(noWorkflows.items.some(i => i.kind === "mcp")).toBe(true)
  })

  it("reports an unknown import with no proxy and never counts a pending one", async () => {
    const unknown = await buildCapabilitiesCatalog({
      listRegisteredToolIds: async () => [],
      loadImportedMcps: async () => IMPORTED_CONFIG,
      discoverMcps: async () => [],
      loadConfig: async () => ({}) as never,
      workflowDefinitionSources: sources,
    })
    expect(unknown.items.find(i => i.kind === "mcp")).toMatchObject({ status: { state: "unknown" } })

    const pending = await buildCapabilitiesCatalog({
      listRegisteredToolIds: async () => [],
      mcpProxy: fakeProxy([alias({ alias: "chrome-devtools", importId: IMPORTED_SNAPSHOT.id, status: "pending", toolCount: 0 })]),
      loadImportedMcps: async () => IMPORTED_CONFIG,
      discoverMcps: async () => [],
      loadConfig: async () => ({}) as never,
      workflowDefinitionSources: sources,
    })
    const item = pending.items.find(i => i.kind === "mcp")
    expect(item?.status.state).toBe("idle")
    expect((item?.details as { toolCount?: number }).toolCount).toBeUndefined()

    const full = await buildCapabilitiesCatalog({
      listRegisteredToolIds: async () => [],
      loadImportedMcps: async () => IMPORTED_CONFIG,
      discoverMcps: async () => [],
      loadConfig: async () => ({}) as never,
      workflowDefinitionSources: sources,
      full: true,
    })
    expect(full.items.find(i => i.kind === "workflow" && i.name === "review name")?.source.path).toContain("WORKFLOW.md")
  })

  it("hides skills pack and harness target paths unless full, while the inventory keeps them", async () => {
    const homeEnv = join(tmp, "env-home")
    mkdirSync(join(homeEnv, "packs", "my-pack@1.0.0", "skills", "skill-a"), { recursive: true })
    const targetDir = join(tmp, "skill-target")
    const adapterFile = join(tmp, "fake-adapter.mjs")
    writeFileSync(
      adapterFile,
      `export default ${JSON.stringify({ metadata: { skills: { format: "flat-dir", dir: targetDir } }, options: [{ id: "skills" }] })}`,
    )
    vi.stubEnv("AGENTPROTO_HOME", homeEnv)
    try {
      const deps = {
        listRegisteredToolIds: async () => [],
        listAgentAdapters: async () =>
          [{ slug: "fake-harness", protocol: "acp", packageName: pathToFileURL(adapterFile).href }] as never,
        loadImportedMcps: async () => ({ version: 1 as const, imports: [] }),
        discoverMcps: async () => [],
        loadConfig: async () => ({ defaults: { skills: [] } }) as never,
        loadBundles: async () => ({ version: 1 as const, bundles: [] }),
        workflowDefinitionSources: sources,
      }
      const snapshot = await buildCatalogSnapshot(deps)
      const rawPack = snapshot.inventory.skills.packs.find(p => p.name === "my-pack")
      expect(rawPack?.path).toBe(join(homeEnv, "packs", "my-pack@1.0.0"))
      expect(snapshot.inventory.skills.byHarness[0]?.target?.dir).toBe(targetDir)

      const hidden = snapshot.catalog
      expect(JSON.stringify(hidden)).not.toContain(homeEnv)
      expect(JSON.stringify(hidden)).not.toContain(targetDir)
      expect(hidden.blocks.skills.packs.find(p => p.name === "my-pack")?.path).toBe(REDACTED_SKILL_PATH)
      expect(hidden.blocks.skills.byHarness[0]?.target?.dir).toBe(REDACTED_SKILL_PATH)

      const shown = await buildCapabilitiesCatalog({ ...deps, full: true })
      expect(shown.blocks.skills.packs.find(p => p.name === "my-pack")?.path).toBe(join(homeEnv, "packs", "my-pack@1.0.0"))
      expect(shown.blocks.skills.byHarness[0]?.target?.dir).toBe(targetDir)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("capabilities_catalog over MCP and HTTP — parity", () => {
  const workspace = process.cwd()

  beforeEach(() => {
    vi.stubEnv("HOME", tmp)
    vi.stubEnv("AGENTPROTO_HOME", join(tmp, ".agentproto"))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function mcpCatalog(args: Record<string, unknown> = {}) {
    const { store } = fakeObservations()
    const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
    registerSessionTools(server, {
      registry: fakeRegistry([
        { id: "s-listed", status: "running", mcpServers: [mount("s-listed")] },
        { id: "s-never", status: "running", mcpServers: [mount("s-never")], turnsCompleted: 1 },
      ]),
      workspace,
      mcpProxy: fakeProxy([]),
      mcpObservations: store,
      remote: fakeRemote({ enabled: false }) as RemoteController,
      listRegisteredToolIds: async () => ["x", "y"],
      listAgentAdapters: async () => [],
      workflowDefinitionSources: sources,
      daemonVersion: "1.2.3",
    })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "test", version: "0.0.1" })
    await client.connect(ct)
    const r = (await client.callTool({ name: "capabilities_catalog", arguments: args })) as {
      isError?: boolean
      content: Array<{ text: string }>
    }
    expect(r.isError).toBeFalsy()
    return JSON.parse(r.content[0]!.text) as Record<string, unknown>
  }

  async function httpCatalog(query: string) {
    const port = await freePort()
    const { store } = fakeObservations()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace, registered: [], version: "1.2.3" },
      workflowDefinitionSources: sources,
      sessions: fakeRegistry([
        { id: "s-listed", status: "running", mcpServers: [mount("s-listed")] },
        { id: "s-never", status: "running", mcpServers: [mount("s-never")], turnsCompleted: 1 },
      ]),
      mcpProxy: fakeProxy([]),
      mcpObservations: store,
      remote: fakeRemote({ enabled: false }) as RemoteController,
      listRegisteredToolIds: async () => ["x", "y"],
      listAgentAdapters: async () => [],
    })
    try {
      const res = await fetch(`http://127.0.0.1:${port}/capabilities/catalog${query}`)
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    } finally {
      await http.stop()
    }
  }

  it("returns the same JSON from the MCP tool and GET /capabilities/catalog", async () => {
    const viaMcp = await mcpCatalog()
    const viaHttp = await httpCatalog("")
    expect(viaHttp.status).toBe(200)
    const normalize = (body: Record<string, unknown>) => ({ ...body, generatedAt: "<ts>" })
    expect(normalize(viaHttp.body)).toEqual(normalize(viaMcp))

    const fullMcp = await mcpCatalog({ full: true })
    const fullHttp = await httpCatalog("?full=true")
    expect(normalize(fullHttp.body)).toEqual(normalize(fullMcp))
    expect(JSON.stringify(fullHttp.body)).toContain("WORKFLOW.md")

    const bad = await httpCatalog("?full=maybe")
    expect(bad.status).toBe(400)
    expect(bad.body).toMatchObject({ error: "invalid_query" })
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv: Server = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}
