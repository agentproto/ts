/**
 * Unit + MCP-transport coverage for the `app_*` verbs (app-tools.ts).
 * Mirrors workflow-mcp-e2e.test.ts's real-McpServer + InMemoryTransport
 * setup and agent-start-mode.test.ts's session-spawn seam (a fake
 * `AgentAdapterResolver` over a real `createSessionsRegistry`) — no heavy
 * mocking of providers-store/workspaces-config/auth needed, same as those.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { cp, mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import matter from "gray-matter"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { compileWorkflow, runWorkflow, type AgentStep } from "@agentproto/workflow-runtime"
import {
  performAppToolCall,
  performExposedToolCall,
  registerAppTools,
  type RegisterAppToolsOptions,
  resolveAgentRefsForWorkflow,
  resolveAppToolsForWorkflow,
  sanitizeOutputBlocks,
  loadAgentPromptDefaults,
  resolveAgentModelRef,
} from "../apps/tools.js"
import { createDaemonToolRegistry, mergeAppAndDaemonToolRegistry } from "../tools/workflow-tool-registry.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { authorizeAppTool, defaultToolApprovalPolicy, type AppToolApprovals } from "../apps/tool-approval.js"
import { DEFAULT_EXPOSED_TOOLS_MODE, exposedToolVisible } from "../tools/exposed-tools-policy.js"
import type { ToolHandle } from "@agentproto/tool"
import type { ToolRef } from "@agentproto/agent"
import { setAppDataPlan } from "../apps/data-plan.js"
import { initDataRoot } from "../apps/data-markers.js"
import { boundaryFromMeta } from "../apps/boundary.js"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { appDataDir } from "../apps/data.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { registerMcpApps } from "../mcp/apps-adapter.js"
import { makeInstalledAppUiApps, createUiHtmlCache } from "../apps/ui-apps.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string; isError?: boolean }> })
    .content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}
function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true
}

async function buildFixtureApp(dir: string, opts: { toolId: string }) {
  const app = defineApp({
    id: "@test/fixture-app",
    name: "Fixture App",
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "A worker agent.",
          model: "claude-sonnet-5",
          workflows: [{ ref: "do-thing" }],
        }),
        body: "You do the thing.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "do-thing",
        name: "Do thing",
        description: "Does a thing.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "step1", kind: "tool", tool: opts.toolId }],
      }),
    ],
  })
  await app.emit(dir)
}

function fakeStartSession() {
  return vi.fn(async (_opts: Record<string, unknown>) => ({
    sessionId: "adapter_app_run_test",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  }))
}

async function setup(opts: {
  listRegisteredToolIds?: () => Promise<string[]>
  resolveAgentAdapter?: AgentAdapterResolver | null
  startSession?: ReturnType<typeof fakeStartSession>
  appRegistry?: AppRegistry
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
  callImportedTool?: (alias: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
  callerSessionId?: string
  catalogPath?: string
  loadCatalogConfig?: () => Promise<{ catalog?: { sources?: { url: string }[]; defaultSource?: string | false } }>
  remoteCatalog?: RegisterAppToolsOptions["remoteCatalog"]
  catalogCacheDir?: string
  fallbackCatalogEntries?: RegisterAppToolsOptions["fallbackCatalogEntries"]
  waitForSessionTerminal?: (sessionId: string) => Promise<void>
  daemonMcpUrl?: string
} = {}) {
  // AIP-53 markers: the apps these tests install resolve their data dir on
  // the data plan's default root (~/.agentproto/app-data under the fake
  // $HOME), so initialize it exactly as an operator does once per host
  // with `agentproto app data init-root` - the availability guard refuses
  // any app whose data root carries no marker. Idempotent, so a test that
  // points the plan at its own root via setAppDataPlan is unaffected.
  initDataRoot(join(homedir(), ".agentproto", "app-data"))
  const sessionEvents = createSessionEventBus()
  const events: SessionEvent[] = []
  sessionEvents.onAny(ev => events.push(ev))
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const startSession = opts.startSession ?? fakeStartSession()
  const resolveAgentAdapter: AgentAdapterResolver | undefined =
    opts.resolveAgentAdapter === null
      ? undefined
      : opts.resolveAgentAdapter ??
        // The fixture agents declare a `claude-*` model, so `app_run`'s
        // per-agent F26 resolution picks claude-code for them — resolve that
        // slug too, both stubbed as taking the AGENT.md path
        // (`agentManifestOption`), so a run that names no adapter still
        // spawns like before. Projection onto a plain harness has its own
        // tests below.
        (async (slug: string) =>
          slug === "mastra-agent" || slug === "claude-code"
            ? { startSession, commandPreview: "mock-adapter", agentManifestOption: "agent" }
            : null)
  const listRegisteredToolIds = opts.listRegisteredToolIds ?? (async () => ["known_tool"])
  const appRegistry = opts.appRegistry ?? createAppRegistry()
  // Default sequential waiter: immediately flip the spawned session to a
  // terminal state so the one-at-a-time poll resolves deterministically in
  // tests without real sleeps. Only the `sequence` path consults this.
  const waitForSessionTerminal =
    opts.waitForSessionTerminal ??
    (async (sessionId: string) => {
      const desc = registry.get(sessionId)
      if (desc) (desc as { status: string }).status = "exited"
    })

  const server = new McpServer({ name: "app-tools-test-server", version: "0.0.0" })
  registerAppTools(server, {
    registry,
    listRegisteredToolIds,
    appRegistry,
    waitForSessionTerminal,
    ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
    ...(resolveAgentAdapter ? { resolveAgentAdapter } : {}),
    ...(opts.dispatchTool ? { dispatchTool: opts.dispatchTool } : {}),
    ...(opts.callImportedTool ? { callImportedTool: opts.callImportedTool } : {}),
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    ...(opts.catalogPath ? { catalogPath: opts.catalogPath } : {}),
    // Never read the developer's real ~/.agentproto/config.json, and never
    // hit the real default catalog over the network unless a test opts in
    // with its own `defaultSource`.
    loadCatalogConfig: async () => {
      const c = opts.loadCatalogConfig ? await opts.loadCatalogConfig() : {}
      return { ...c, catalog: { defaultSource: false as const, ...c.catalog } }
    },
    ...(opts.remoteCatalog ? { remoteCatalog: opts.remoteCatalog } : {}),
    ...(opts.catalogCacheDir ? { catalogCacheDir: opts.catalogCacheDir } : {}),
    ...(opts.fallbackCatalogEntries ? { fallbackCatalogEntries: opts.fallbackCatalogEntries } : {}),
  })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, registry, startSession, appRegistry, events }
}

describe("app_* verbs", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("app_install: happy path persists an installed-app record", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)
    expect(record.appId).toBe("@test/fixture-app")
    expect(record.agents).toEqual([{ id: "worker", path: expect.stringContaining("AGENT.md") }])
    expect(record.workflows).toEqual([{ id: "do-thing", path: expect.stringContaining("WORKFLOW.md") }])
    expect(record.unvalidatedAgentTools).toEqual([])
  })

  it("app_install validates storage bindings before persisting and refuses an implicit replacement", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const manifest = join(dir, ".agentproto", "APP.md")
    // gray-matter caches parsed results by content: never mutate its objects.
    const parsed = matter(await readFile(manifest, "utf8"))
    parsed.data = structuredClone(parsed.data)
    parsed.data.data = { binds: [{ name: "files", kind: "files" }] }
    await writeFile(manifest, matter.stringify(parsed.content, parsed.data))
    await writeFile(join(dir, ".agentproto", "DATA.md"), "---\nentries: []\n---\n", "utf8")
    const { client, appRegistry } = await setup()
    const appId = "@test/fixture-app"
    const callInstall = () => client.callTool({ name: "app_install", arguments: { dir } })
    const dataDir = join(homedir(), ".agentproto", "app-data", encodeURIComponent(appId))
    const configure = (path: string) => setAppDataPlan({
      dataBinds: { [appId]: { bindings: { files: { kind: "files", path } } } },
    })
    try {
      expect(JSON.stringify(await callInstall())).toContain("BIND_MISSING")
      expect(appRegistry.getApp(appId)).toBeUndefined()
      await mkdir(join(dataDir, "existing"), { recursive: true })
      await mkdir(join(dataDir, "alternate"))
      configure("existing")
      expect(isError(await callInstall())).toBe(false)
      const installed = appRegistry.getApp(appId)
      expect(installed?.dataBinds).toEqual(parsed.data.data.binds)
      configure("alternate")
      expect(JSON.stringify(await callInstall())).toContain("BIND_INCOMPATIBLE")
      expect(appRegistry.getApp(appId)).toEqual(installed)
    } finally {
      setAppDataPlan(undefined)
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it("app_install: builds a missing ui bundle on demand when ui.build is declared", async () => {
    const uiPath = join(dir, ".agentproto", "ui", "index.html")
    const app = defineApp({
      id: "@test/ui-build-app",
      name: "UI Build App",
      ui: {
        html: "<html>placeholder — never served, emit's file is deleted below</html>",
        build: {
          command: `mkdir -p "${join(dir, ".agentproto", "ui")}" && printf '<html>rebuilt</html>' > "${uiPath}"`,
        },
      },
    })
    await app.emit(dir)
    // Simulate a repo that declares ui.build and never commits the bundle.
    await rm(uiPath)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)
    expect(record.ui.build.command).toContain("printf")
    expect(await readFile(uiPath, "utf8")).toBe("<html>rebuilt</html>")
  })

  it("app_install: a missing ui bundle with no ui.build fails with a clear error naming the path", async () => {
    const uiPath = join(dir, ".agentproto", "ui", "index.html")
    const app = defineApp({
      id: "@test/ui-no-build-app",
      name: "UI No Build App",
      ui: { html: "<html>placeholder</html>" },
    })
    await app.emit(dir)
    await rm(uiPath)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain(uiPath)
    expect(body.error).toContain("ui.build")
  })

  it("app_install: a fresh committed ui bundle installs without running ui.build", async () => {
    const uiPath = join(dir, ".agentproto", "ui", "index.html")
    const app = defineApp({
      id: "@test/ui-fresh-app",
      name: "UI Fresh App",
      ui: {
        html: "<html>committed</html>",
        // If this ran, install would fail loudly instead of just installing.
        build: { command: `exit 1` },
      },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    expect(await readFile(uiPath, "utf8")).toBe("<html>committed</html>")
  })

  it("app_install: a bogus workflow tool id lists ALL missing ids in one error, not one at a time", async () => {
    await buildFixtureApp(dir, { toolId: "totally_bogus_tool_xyz" })
    const { client } = await setup({ listRegisteredToolIds: async () => ["known_tool"] })

    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("totally_bogus_tool_xyz")
  })

  it("app_install: succeeds for an app with an agent when mastra-agent is not resolvable", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const { client } = await setup({
      resolveAgentAdapter: async slug =>
        slug === "claude-code"
          ? { startSession, commandPreview: "mock-claude-code", declaredOptions: [] }
          : null,
    })

    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)
    expect(record.appId).toBe("@test/fixture-app")
    expect(record.agents).toHaveLength(1)
  })

  it("app_install normalizes a `~`-relative externalReadRoots entry and validates it exists", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "app-tools-fakehome-"))
    const grantedDir = join(fakeHome, "Downloads", "applications")
    await mkdir(grantedDir, { recursive: true })
    const originalHome = process.env.HOME
    process.env.HOME = fakeHome
    try {
      const app = defineApp({
        id: "@test/external-app",
        name: "External App",
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "worker",
              description: "A worker agent.",
              model: "claude-sonnet-5",
            }),
            body: "You do the thing.",
          },
        ],
        externalReadRoots: ["~/Downloads/applications"],
      })
      await app.emit(dir)

      const { client } = await setup()
      const res = await client.callTool({ name: "app_install", arguments: { dir } })
      expect(isError(res)).toBe(false)
      const record = parseToolJson(res)
      expect(record.externalReadRoots).toEqual([grantedDir])
    } finally {
      process.env.HOME = originalHome
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it("app_install resolves dataDir by the data plan: explicit > apps.dataDirs.<id> > previous > <data root>/<encoded id>", async () => {
    const soloApp = (id: string, data?: { dir: string }) =>
      defineApp({
        id,
        name: "Data App",
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "worker",
              description: "A worker agent.",
              model: "claude-sonnet-5",
            }),
            body: "You do the thing.",
          },
        ],
        ...(data ? { data } : {}),
      })
    const { client } = await setup()
    // With no config and no env var, the data root is `<daemon dir>/app-data`
    // — the temp $HOME the vitest setup points at, so the default plan dir is
    // hermetic and outside every fixture's code dir.
    const planDir = (appId: string) =>
      join(homedir(), ".agentproto", "app-data", encodeURIComponent(appId))

    // Default: the data plan's `<data root>/<encoded id>`, never <dir>/data,
    // and not created at install time.
    await soloApp("@test/data-default").emit(dir)
    let record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    expect(record.dataDir).toBe(planDir("@test/data-default"))
    expect(record.dataDir.startsWith(dir)).toBe(false)

    // The APP.md `data.dir` hint no longer places data.
    const hintedDir = await mkdtemp(join(tmpdir(), "app-tools-hinted-"))
    const configStore = await mkdtemp(join(tmpdir(), "app-tools-config-store-"))
    const explicitStore = await mkdtemp(join(tmpdir(), "app-tools-store-"))
    try {
      await soloApp("@test/data-hinted", { dir: "store" }).emit(hintedDir)
      // A `data` block needs a readable dictionary for a NEW install (AIP-53).
      await mkdir(join(hintedDir, ".agentproto"), { recursive: true })
      await writeFile(join(hintedDir, ".agentproto", "DATA.md"), "---\nentries: []\n---\n", "utf8")
      record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: hintedDir } }))
      expect(record.dataDir).toBe(planDir("@test/data-hinted"))
      expect(record.dataDir).not.toBe(join(hintedDir, "store"))

      // apps.dataDirs.<appId> (level 2) beats the recorded path (level 3)…
      setAppDataPlan({ dataDirs: { "@test/data-hinted": configStore } })
      try {
        record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: hintedDir } }))
        expect(record.dataDir).toBe(configStore)
      } finally {
        setAppDataPlan(undefined)
      }

      // …and once it is unset, a bare re-install keeps the recorded path.
      record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: hintedDir } }))
      expect(record.dataDir).toBe(configStore)

      // Explicit wins over every other source…
      record = parseToolJson(
        await client.callTool({ name: "app_install", arguments: { dir: hintedDir, dataDir: explicitStore } }),
      )
      expect(record.dataDir).toBe(explicitStore)
      // …and a bare re-install keeps it.
      record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: hintedDir } }))
      expect(record.dataDir).toBe(explicitStore)

      // app_list surfaces it.
      const listed = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
      expect(listed.find((a: { appId: string }) => a.appId === "@test/data-hinted").dataDir).toBe(explicitStore)

      // A dataDir that exists as a FILE is rejected.
      const filePath = join(hintedDir, "not-a-dir")
      await writeFile(filePath, "x", "utf8")
      const bad = await client.callTool({ name: "app_install", arguments: { dir: hintedDir, dataDir: filePath } })
      expect(isError(bad)).toBe(true)
      expect(parseToolJson(bad).error).toContain("not a directory")
    } finally {
      await rm(hintedDir, { recursive: true, force: true })
      await rm(configStore, { recursive: true, force: true })
      await rm(explicitStore, { recursive: true, force: true })
    }
  })

  it("app_install places fresh installs under the configured apps.dataRoot, then the env var, then <daemon>/app-data", async () => {
    const soloApp = (id: string) =>
      defineApp({
        id,
        name: id,
        version: "1.0.0",
        agents: [
          { agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker agent.", model: "claude-sonnet-5" }), body: "You do the thing." },
        ],
        workflows: [],
      })
    const { client } = await setup()
    const prevEnv = process.env.AGENTPROTO_APP_DATA_ROOT
    const configRoot = await mkdtemp(join(tmpdir(), "app-tools-plan-config-"))
    const envRoot = await mkdtemp(join(tmpdir(), "app-tools-plan-env-"))
    try {
      // Config root (level 4, config source) beats the env var.
      process.env.AGENTPROTO_APP_DATA_ROOT = envRoot
      setAppDataPlan({ dataRoot: configRoot })
      await soloApp("@test/plan-config").emit(join(dir, "plan-config"))
      let record = parseToolJson(
        await client.callTool({ name: "app_install", arguments: { dir: join(dir, "plan-config") } }),
      )
      expect(record.dataDir).toBe(join(configRoot, encodeURIComponent("@test/plan-config")))

      // Without the config key, the env var places the install.
      setAppDataPlan(undefined)
      await soloApp("@test/plan-env").emit(join(dir, "plan-env"))
      record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: join(dir, "plan-env") } }))
      expect(record.dataDir).toBe(join(envRoot, encodeURIComponent("@test/plan-env")))

      // With neither, <daemon dir>/app-data (the temp $HOME).
      delete process.env.AGENTPROTO_APP_DATA_ROOT
      await soloApp("@test/plan-default").emit(join(dir, "plan-default"))
      record = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir: join(dir, "plan-default") } }))
      expect(record.dataDir).toBe(join(homedir(), ".agentproto", "app-data", encodeURIComponent("@test/plan-default")))
    } finally {
      setAppDataPlan(undefined)
      if (prevEnv === undefined) delete process.env.AGENTPROTO_APP_DATA_ROOT
      else process.env.AGENTPROTO_APP_DATA_ROOT = prevEnv
      await rm(configRoot, { recursive: true, force: true })
      await rm(envRoot, { recursive: true, force: true })
    }
  })

  it("app_install fails fast when an externalReadRoots entry doesn't exist", async () => {
    const app = defineApp({
      id: "@test/external-app-missing",
      name: "External App Missing",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      externalReadRoots: [join(dir, "does-not-exist")],
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    expect(parseToolJson(res).error).toContain("does not exist")
  })

  it("app_install fails fast when an externalReadRoots entry is a file, not a directory", async () => {
    const filePath = join(dir, "not-a-dir.txt")
    await writeFile(filePath, "x", "utf8")
    const app = defineApp({
      id: "@test/external-app-file",
      name: "External App File",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      externalReadRoots: [filePath],
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    expect(parseToolJson(res).error).toContain("not a directory")
  })

  it("app_list reflects the install; re-install upserts instead of duplicating", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const apps = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(apps).toHaveLength(1)
    expect(apps[0].appId).toBe("@test/fixture-app")
    expect(apps[0].runs).toEqual([])
  })

  it("app_list still lists an app whose ui is hidden, carrying ui.hidden", async () => {
    const appRegistry = createAppRegistry()
    await writeFile(join(dir, "ui.html"), "<html></html>")
    appRegistry.upsertApp({
      appId: "@test/quiet-desk",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: ["known_tool"], hidden: true },
    })
    const { client } = await setup({ appRegistry })
    // The compact entries leave `ui` out; `full: true` carries the whole record.
    const apps = parseToolJson(await client.callTool({ name: "app_list", arguments: { full: true } }))
    expect(apps.map((a: { appId: string }) => a.appId)).toEqual(["@test/quiet-desk"])
    expect(apps[0].ui.hidden).toBe(true)
  })

  it("app_list carries ui.crossApp on full records", async () => {
    const appRegistry = createAppRegistry()
    await writeFile(join(dir, "ui.html"), "<html></html>")
    const crossApp = [{ app: "@test/back-ledger", tools: ["ledger_read"] }]
    appRegistry.upsertApp({
      appId: "@test/front-desk",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: ["known_tool"], crossApp },
    })
    const { client } = await setup({ appRegistry })
    const apps = parseToolJson(await client.callTool({ name: "app_list", arguments: { full: true } }))
    expect(apps[0].ui.crossApp).toEqual(crossApp)
  })

  it("app_list flags dirMissing:true once the install's dir is gone, and omits it while present", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const before = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(before[0].dirMissing).toBeUndefined()

    await rm(dir, { recursive: true, force: true })

    const after = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(after).toHaveLength(1)
    expect(after[0].dirMissing).toBe(true)
  })

  it("app_run spawns a session per agent (stubbed spawn), app_status reports it, app_stop kills it", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client, registry, startSession } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } }),
    )
    expect(ran.appRunId).toMatch(/^apprun_/)
    expect(ran.sessions).toEqual([{ agentId: "worker", sessionId: expect.stringMatching(/^sess_/) }])
    expect(startSession).toHaveBeenCalledTimes(1)
    const spawnOpts = startSession.mock.calls[0]![0]
    expect(spawnOpts.options).toEqual({ agent: expect.stringContaining("AGENT.md") })

    const sessionId = ran.sessions[0].sessionId
    expect(registry.get(sessionId)?.status).toBe("running")

    const status = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId } }),
    )
    expect(status.status).toBe("running")
    expect(status.sessions).toEqual([{ agentId: "worker", sessionId, status: "running", activity: expect.any(Object) }])

    const fullStatus = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId, full: true } }),
    )
    expect(fullStatus.sessions).toEqual([
      { agentId: "worker", sessionId, descriptor: expect.objectContaining({ id: sessionId }), activity: expect.any(Object) },
    ])

    const stopped = parseToolJson(
      await client.callTool({ name: "app_stop", arguments: { appRunId: ran.appRunId } }),
    )
    expect(stopped.killed).toEqual([sessionId])
    expect(stopped.status).toBe("cancelled")
    expect(registry.get(sessionId)?.status).toBe("killed")
  })

  it("app_run: the spawned session carries the app boundary (app dir read-only, data dir writable) and the harness gets fs zones", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const { client, registry, appRegistry } = await setup({
      startSession,
      resolveAgentAdapter: async (slug: string) =>
        slug === "mastra-agent" || slug === "claude-code"
          ? { startSession, commandPreview: "mock-adapter", supportsFsZones: true, supportsHostContextIsolation: true }
          : null,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } }),
    )
    const installed = appRegistry.getApp("@test/fixture-app")!
    const meta = registry.get(ran.sessions[0].sessionId)?.meta
    const boundary = boundaryFromMeta(meta)
    expect(boundary?.root).toBe(installed.dir)
    expect(boundary?.readOnly).toEqual([installed.dir])
    expect(boundary?.writable).toEqual([installed.dataDir])
    const spawnOpts = startSession.mock.calls[0]![0] as { isolateHostContext?: boolean; fsZones?: { readOnly: string[] } }
    expect(spawnOpts.isolateHostContext).toBe(true)
    if (resolveCommandSandbox() !== null) expect(spawnOpts.fsZones?.readOnly).toEqual([installed.dir])
  })

  it("app_run: the session runs with the app's resolved data dir as AGENTPROTO_APP_DATA_DIR (env + meta, AIP-53 data plan)", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const { client, registry, appRegistry } = await setup({ startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const installed = appRegistry.getApp("@test/fixture-app")!
    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } }),
    )
    // The same absolute path the app_data_* plane resolves against - the
    // install's recorded dataDir on the initialized data plan root.
    const expected = appDataDir(installed)
    const spawnOpts = startSession.mock.calls[0]![0] as { env?: Record<string, string> }
    expect(spawnOpts.env?.AGENTPROTO_APP_DATA_DIR).toBe(expected)
    expect(spawnOpts.env?.AGENTPROTO_SESSION_ID).toBe(ran.sessions[0].sessionId)
    const meta = registry.get(ran.sessions[0].sessionId)?.meta
    expect(meta?.appDataDir).toBe(expected)
  })

  it('app_run: a manifest with boundaries.enforce "required" refuses a harness that cannot confine native tools', async () => {
    const app = defineApp({
      id: "@test/strict-app",
      name: "Strict",
      boundaries: { enforce: "required" },
      agents: [
        {
          agent: defineAgent({ schema: "agent/v1", id: "worker", description: "w", model: "claude-sonnet-5" }),
          body: "do it",
        },
      ],
    })
    await app.emit(dir)
    const { client, startSession, appRegistry } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    expect(appRegistry.getApp("@test/strict-app")?.boundaries).toEqual({ enforce: "required" })
    const res = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/strict-app" } }),
    )
    expect(JSON.stringify(res)).toMatch(/app_boundary_unenforceable|cannot be enforced/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("app_status flags dirMissing:true once the run's app dir is gone", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } }),
    )

    const before = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId } }),
    )
    expect(before.dirMissing).toBeUndefined()

    await rm(dir, { recursive: true, force: true })

    const after = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId } }),
    )
    expect(after.dirMissing).toBe(true)
  })

  it("app_install persists ui with an absolute path, plus description/artifacts/dev", async () => {
    const app = defineApp({
      id: "@test/ui-app",
      name: "UI App",
      description: "An app with a ui.",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      ui: {
        html: "<html><body>Panel</body></html>",
        title: "Panel",
        tools: ["read_file"],
        csp: { connectDomains: ["api.example.com"] },
      },
      artifacts: [{ type: "report", description: "A generated report." }],
      dev: { launch: [{ name: "dev", runtimeExecutable: "node", port: 3000 }] },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)

    expect(record.description).toBe("An app with a ui.")
    expect(record.ui.path).toBe(join(dir, ".agentproto", "ui", "index.html"))
    expect(isAbsolute(record.ui.path)).toBe(true)
    expect(record.ui.title).toBe("Panel")
    expect(record.ui.tools).toEqual(["read_file"])
    expect(record.ui.csp).toEqual({ connectDomains: ["api.example.com"] })
    expect(record.artifacts).toEqual([{ type: "report", description: "A generated report." }])
    expect(record.dev).toEqual({ launch: [{ name: "dev", runtimeExecutable: "node", port: 3000 }] })
  })

  it("app_install persists artifact with an absolute path", async () => {
    const artifactHtml = "<html><body><h1>Dashboard</h1></body></html>"
    const artifactSrc = join(dir, "source-artifact.html")
    await writeFile(artifactSrc, artifactHtml, "utf8")

    const app = defineApp({
      id: "@test/artifact-app",
      name: "Artifact App",
      description: "An app with an artifact.",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      artifact: { path: artifactSrc, title: "Dashboard", description: "A dashboard." },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)

    expect(record.artifact.path).toBe(join(dir, ".agentproto", "artifact", "index.html"))
    expect(isAbsolute(record.artifact.path)).toBe(true)
    expect(record.artifact.title).toBe("Dashboard")
    expect(record.artifact.description).toBe("A dashboard.")
  })

  it("app_install persists skill with an absolute path", async () => {
    const skillDir = join(dir, "my-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: my-skill\ndescription: A test skill.\n---\n\nBody.", "utf8")
    await writeFile(join(skillDir, "helper.js"), "console.log('hello')", "utf8")

    const app = defineApp({
      id: "@test/skill-app",
      name: "Skill App",
      description: "An app with a skill.",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir, title: "My Skill", description: "A test skill." },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)

    expect(record.skill.path).toBe(join(dir, ".agentproto", "skill"))
    expect(isAbsolute(record.skill.path)).toBe(true)
    expect(record.skill.title).toBe("My Skill")
    expect(record.skill.description).toBe("A test skill.")
  })

  it("app_install rejects skill with missing SKILL.md", async () => {
    const skillDir = join(dir, "empty-skill")
    await mkdir(skillDir, { recursive: true })

    const app = defineApp({
      id: "@test/bad-skill-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("missing SKILL.md")
  })

  it("app_install rejects skill with invalid SKILL.md frontmatter (no name)", async () => {
    const skillDir = join(dir, "bad-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\ndescription: No name.\n---\n\nBody.", "utf8")

    const app = defineApp({
      id: "@test/bad-skill-app-2",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("name")
  })

  it("app_install rejects skill with invalid SKILL.md frontmatter (no description)", async () => {
    const skillDir = join(dir, "bad-skill-2")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: no-desc\n---\n\nBody.", "utf8")

    const app = defineApp({
      id: "@test/bad-skill-app-3",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir },
    })
    await app.emit(dir)

    const { client } = await setup()
    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("description")
  })

  it("app_skill_get returns the skill files for an installed app", async () => {
    const skillDir = join(dir, "get-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: test-skill\ndescription: A test.\n---\n\nBody.", "utf8")
    await writeFile(join(skillDir, "helper.js"), "console.log('hello')", "utf8")

    const app = defineApp({
      id: "@test/skill-get-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir, title: "Test Skill", description: "A test." },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({ name: "app_skill_get", arguments: { appId: "@test/skill-get-app" } })
    expect(isError(res)).toBe(false)
    const body = parseToolJson(res)
    expect(body.appId).toBe("@test/skill-get-app")
    expect(body.name).toBe("test-skill")
    expect(body.description).toBe("A test.")
    expect(body.files).toEqual(
      expect.arrayContaining([
        { path: "SKILL.md", content: expect.stringContaining("name: test-skill") },
        { path: "helper.js", content: "console.log('hello')" },
      ]),
    )
  })

  it("app_skill_get reads files at call time, not from cache", async () => {
    const skillDir = join(dir, "live-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: live-skill\ndescription: V1.\n---\n\nBody.", "utf8")
    await writeFile(join(skillDir, "data.txt"), "v1", "utf8")

    const app = defineApp({
      id: "@test/skill-live-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const first = parseToolJson(
      await client.callTool({ name: "app_skill_get", arguments: { appId: "@test/skill-live-app" } }),
    )
    expect(first.files.find((f: any) => f.path === "data.txt").content).toBe("v1")

    await writeFile(join(dir, ".agentproto", "skill", "data.txt"), "v2", "utf8")

    const second = parseToolJson(
      await client.callTool({ name: "app_skill_get", arguments: { appId: "@test/skill-live-app" } }),
    )
    expect(second.files.find((f: any) => f.path === "data.txt").content).toBe("v2")
  })

  it("app_skill_get errors for an app with no skill", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({ name: "app_skill_get", arguments: { appId: "@test/fixture-app" } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("has no skill")
  })

  it("app_skill_get errors for an unknown appId", async () => {
    const { client } = await setup()
    const res = await client.callTool({ name: "app_skill_get", arguments: { appId: "@test/does-not-exist" } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
  })

  it("app_run rejects an unknown agent id", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({
      name: "app_run",
      arguments: { appId: "@test/fixture-app", agents: ["nope"] },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("nope")
  })

  it("app_artifact_get returns the artifact html for an installed app", async () => {
    const artifactHtml = "<html><body><h1>Dashboard</h1></body></html>"
    const artifactSrc = join(dir, "source-artifact.html")
    await writeFile(artifactSrc, artifactHtml, "utf8")

    const app = defineApp({
      id: "@test/artifact-get-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      artifact: { path: artifactSrc, title: "Dashboard", description: "A dashboard." },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({ name: "app_artifact_get", arguments: { appId: "@test/artifact-get-app" } })
    expect(isError(res)).toBe(false)
    const body = parseToolJson(res)
    expect(body.appId).toBe("@test/artifact-get-app")
    expect(body.title).toBe("Dashboard")
    expect(body.description).toBe("A dashboard.")
    expect(body.html).toBe(artifactHtml)
  })

  it("app_artifact_get reads the file at call time, not from cache", async () => {
    const artifactSrc = join(dir, "source-artifact.html")
    await writeFile(artifactSrc, "<html>v1</html>", "utf8")

    const app = defineApp({
      id: "@test/artifact-live-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      artifact: { path: artifactSrc },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const first = parseToolJson(
      await client.callTool({ name: "app_artifact_get", arguments: { appId: "@test/artifact-live-app" } }),
    )
    expect(first.html).toBe("<html>v1</html>")

    await writeFile(join(dir, ".agentproto", "artifact", "index.html"), "<html>v2</html>", "utf8")

    const second = parseToolJson(
      await client.callTool({ name: "app_artifact_get", arguments: { appId: "@test/artifact-live-app" } }),
    )
    expect(second.html).toBe("<html>v2</html>")
  })

  it("app_artifact_get errors for an app with no artifact", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({ name: "app_artifact_get", arguments: { appId: "@test/fixture-app" } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("has no artifact")
  })

  it("app_artifact_get errors for an unknown appId", async () => {
    const { client } = await setup()
    const res = await client.callTool({ name: "app_artifact_get", arguments: { appId: "@test/does-not-exist" } })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("no installed app")
  })
})

describe("app_run runner pass-through + truthful terminal state (agentproto/ts A–E)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-runner-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** A fixture app bundling two agents so the sequential scout→tailor path
   *  has two distinct targets to order. */
  async function buildTwoAgentApp(dir: string) {
    const app = defineApp({
      id: "@test/seq-app",
      name: "Seq App",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "job-scout",
            description: "Scout agent.",
            model: "claude-sonnet-5",
          }),
          body: "You scout.",
        },
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "job-tailor",
            description: "Tailor agent.",
            model: "claude-sonnet-5",
          }),
          body: "You tailor.",
        },
      ],
    })
    await app.emit(dir)
  }

  it("app_run accepts harness/model and they flow to the recorded run + spawn", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    // Resolve the canonical harness as an adapter too, so a harness-only call
    // still spawns successfully (the adapter slot defaults to the harness).
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent" || slug === "harness-x" ? { startSession, commandPreview: "mock-adapter" } : null
    const { client, appRegistry, registry } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/fixture-app", harness: "harness-x", model: "claude-sonnet-5" },
      }),
    )
    expect(ran.adapter).toBe("harness-x") // harness absent adapter → adapter=harness
    expect(ran.harness).toBe("harness-x")
    expect(ran.model).toBe("claude-sonnet-5")

    const run = appRegistry.getRun(ran.appRunId)!
    expect(run.adapter).toBe("harness-x")
    expect(run.harness).toBe("harness-x")
    expect(run.model).toBe("claude-sonnet-5")

    // The args reached the actual spawn — the session descriptor carries the
    // adapter/ harness the runner resolved and the model it was told to use.
    expect(startSession).toHaveBeenCalledTimes(1)
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("harness-x")
    expect(desc.harness).toBe("harness-x")
    expect(desc.model).toBe("claude-sonnet-5")
  })

  it("app_run surfaces a bare adapter as both adapter and harness", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    // Resolve the default adapter (required by app_install's validate step)
    // AND the custom slug under test.
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent" || slug === "adapter-y"
        ? { startSession, commandPreview: "mock-adapter" }
        : null
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/fixture-app", adapter: "adapter-y" },
      }),
    )
    expect(ran.adapter).toBe("adapter-y")
    expect(ran.harness).toBe("adapter-y")
  })

  it("app_status reconciles a concurrent run whose sessions are all terminal into succeeded + endedAt", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client, registry } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } }),
    )

    let status = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId } }),
    )
    expect(status.status).toBe("running")
    expect(status.endedAt).toBeUndefined()

    // Flip the underlying session descriptor to a terminal status — the stored
    // run status stays "running" (a concurrent run is only ever flipped by
    // app_stop), but app_status must now reconcile it to a truthful `ended`.
    const desc = registry.get(ran.sessions[0].sessionId)!
    ;(desc as { status: string }).status = "exited"

    status = parseToolJson(
      await client.callTool({ name: "app_status", arguments: { appRunId: ran.appRunId } }),
    )
    expect(status.status).toBe("succeeded")
    expect(status.endedAt).toBeTruthy()
  })

  it("app_run with sequence spawns agents in order and reports succeeded once both are terminal", async () => {
    await buildTwoAgentApp(dir)
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent" || slug === "harness-h"
        ? { startSession, commandPreview: "mock-adapter" }
        : null
    const { client, appRegistry, registry } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: {
          appId: "@test/seq-app",
          sequence: ["job-scout", "job-tailor"],
          harness: "harness-h",
          model: "claude-sonnet-5",
        },
      }),
    )
    expect(ran.status).toBe("succeeded")
    expect(ran.endedAt).toBeTruthy()
    expect(ran.sessions.map((s: any) => s.agentId)).toEqual(["job-scout", "job-tailor"])
    // One spawn per agent, in sequence order (run.sessions is built strictly
    // inside the sequence loop), each behind harness-h + the model.
    expect(startSession).toHaveBeenCalledTimes(2)
    for (const s of ran.sessions) {
      const desc = registry.get(s.sessionId)!
      expect(desc.adapterSlug).toBe("harness-h")
      expect(desc.harness).toBe("harness-h")
      expect(desc.model).toBe("claude-sonnet-5")
    }

    const run = appRegistry.getRun(ran.appRunId)!
    expect(run.status).toBe("succeeded")
    expect(run.adapter).toBe("harness-h")
    expect(run.harness).toBe("harness-h")
    expect(run.model).toBe("claude-sonnet-5")
  })

  it("app_run with sequence and wait:false returns after the first spawn, then continues in the background", async () => {
    await buildTwoAgentApp(dir)
    const startSession = fakeStartSession()
    const releases: Array<() => void> = []
    const waitForSessionTerminal = vi.fn(
      () => new Promise<void>(resolve => releases.push(resolve)),
    )
    const { client, appRegistry } = await setup({ startSession, waitForSessionTerminal })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const result = await Promise.race([
      client.callTool({
        name: "app_run",
        arguments: {
          appId: "@test/seq-app",
          sequence: ["job-scout", "job-tailor"],
          wait: false,
        },
      }),
      new Promise<"timed-out">(resolve => setTimeout(() => resolve("timed-out"), 1_000)),
    ])

    expect(result).not.toBe("timed-out")
    const ran = parseToolJson(result)
    expect(ran.status).toBe("running")
    expect(ran.sessions.map((s: any) => s.agentId)).toEqual(["job-scout"])
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(appRegistry.getRun(ran.appRunId)?.status).toBe("running")

    releases.shift()?.()
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(2))
    expect(appRegistry.getRun(ran.appRunId)?.sessions.map(s => s.agentId)).toEqual([
      "job-scout",
      "job-tailor",
    ])

    releases.shift()?.()
    await vi.waitFor(() => expect(appRegistry.getRun(ran.appRunId)?.status).toBe("succeeded"))
  })

  it("empty text blocks don't break sequential completion (sanitized, not an error)", async () => {
    await buildTwoAgentApp(dir)
    const { client, appRegistry } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/seq-app", sequence: ["job-scout", "job-tailor"] },
      }),
    )
    // A session whose terminal output is blank still completes; the run lands
    // on a truthful terminal `succeeded` rather than surfacing a blank block.
    expect(ran.status).toBe("succeeded")
    expect(appRegistry.getRun(ran.appRunId)!.status).toBe("succeeded")

    // Unit-level guard: blank/whitespace text blocks are dropped; real text
    // and non-text blocks survive.
    expect(
      sanitizeOutputBlocks([
        { type: "text", text: "" },
        { type: "text", text: "   " },
        { type: "text", text: "real output" },
        { type: "image", text: "not text" },
      ]),
    ).toEqual([
      { type: "text", text: "real output" },
      { type: "image", text: "not text" },
    ])
  })
})

describe("app_run: multi-adapter support (P7 deliverable 2)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-multi-adapter-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("builds the spawn from the AGENT.md (model + body-as-prompt) for an adapter that declares no `agent` option", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    // claude-code-shaped resolver: reports declaredOptions WITHOUT "agent" —
    // the positive signal that this adapter can't be pointed at a path.
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent"
        ? { startSession, commandPreview: "mock-adapter" }
        : slug === "claude-code"
          ? {
              startSession,
              commandPreview: "mock-claude-code",
              declaredOptions: [{ id: "model", type: "string" }],
            }
          : null
    const { client, registry } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/fixture-app", adapter: "claude-code" },
      }),
    )
    expect(ran.errors).toBeUndefined()
    expect(startSession).toHaveBeenCalledTimes(1)
    const spawnArgs = startSession.mock.calls[0]![0] as Record<string, unknown>
    // No `agent` option — claude-code's manifest doesn't declare one.
    expect(spawnArgs.options).toBeUndefined()
    // The fixture agent's own frontmatter model (`claude-sonnet-5`, see
    // buildFixtureApp) became the spawn's default model...
    expect(spawnArgs.model).toBe("claude-sonnet-5")
    // ...and its body ("You do the thing.") became the prompt.
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.model).toBe("claude-sonnet-5")
  })

  it("an explicit `model` arg still wins over the AGENT.md frontmatter model on the fallback path", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent"
        ? { startSession, commandPreview: "mock-adapter" }
        : slug === "claude-code"
          ? { startSession, commandPreview: "mock-claude-code", declaredOptions: [] }
          : null
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    await client.callTool({
      name: "app_run",
      arguments: { appId: "@test/fixture-app", adapter: "claude-code", model: "gpt-5" },
    })
    const spawnArgs = startSession.mock.calls[0]![0] as Record<string, unknown>
    expect(spawnArgs.model).toBe("gpt-5")
  })

  it("uses the AGENT.md frontmatter model while retaining an adapter's `agent` option", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent"
        ? { startSession, commandPreview: "mock-adapter", declaredOptions: [{ id: "agent", type: "string" }], agentManifestOption: "agent" }
        : null
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    // Pinned so the fixture's `claude-*` model (which now resolves claude-code
    // per agent) can't win: this is the mastra-agent `agent`-option path.
    await client.callTool({
      name: "app_run",
      arguments: { appId: "@test/fixture-app", adapter: "mastra-agent" },
    })

    const spawnArgs = startSession.mock.calls[0]![0] as Record<string, unknown>
    expect(spawnArgs.model).toBe("claude-sonnet-5")
    expect(spawnArgs.options).toEqual({ agent: expect.stringContaining("AGENT.md") })
  })

  it("keeps pointing mastra-agent at the AGENT.md path via the `agent` option", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "mastra-agent"
        ? { startSession, commandPreview: "mock-adapter", declaredOptions: [{ id: "agent", type: "string" }], agentManifestOption: "agent" }
        : null
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })

    await client.callTool({
      name: "app_run",
      arguments: { appId: "@test/fixture-app", adapter: "mastra-agent" },
    })
    const spawnArgs = startSession.mock.calls[0]![0] as Record<string, unknown>
    expect(spawnArgs.options).toEqual({ agent: expect.stringContaining("AGENT.md") })
  })

  it("threads `access.profileRef` through to the underlying spawn", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    // No such profile exists in this test environment — the point is only to
    // prove `access` reached spawnAgentSession's own resolution chain
    // (its error is prefixed `agent_start: `, same as a direct agent_start
    // call), not to exercise real credential resolution end-to-end.
    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/fixture-app", access: { profileRef: "no-such-profile" } },
      }),
    )
    expect(ran.errors).toHaveLength(1)
    expect(ran.errors[0].error).toMatch(/agent_start: no auth profile "no-such-profile" found/)
  })

  it("app_run accepts a slot `access.profileRef`: the spawn resolves it (an unknown slot is refused by name)", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    // Isolated HOME so the slot map read is an empty test config, never the machine's.
    const prevHome = process.env.HOME
    process.env.HOME = dir
    try {
      const ran = parseToolJson(
        await client.callTool({
          name: "app_run",
          arguments: { appId: "@test/fixture-app", access: { profileRef: "slot:claude-primary" } },
        }),
      )
      expect(ran.errors).toHaveLength(1)
      expect(ran.errors[0].error).toMatch(/agent_start: account slot "claude-primary" is not defined/)
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    }
  })

  it("app_run threads `bundles` to every spawn: the bundle's skills reach the session", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = async slug =>
      slug === "claude-code"
        ? { startSession, commandPreview: "mock-claude-code", declaredOptions: [{ id: "skills", type: "string" }] }
        : null
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })
    // A private daemon home, so the bundle file is read from a test directory, never the machine's.
    const prevHome = process.env.AGENTPROTO_HOME
    const home = await mkdtemp(join(tmpdir(), "app-run-bundles-home-"))
    process.env.AGENTPROTO_HOME = home
    try {
      await writeFile(
        join(home, "bundles.json"),
        JSON.stringify({
          version: 1,
          bundles: [{ id: "extra-skill", label: "Extra skill", mcpImports: [], skills: ["dataviz"] }],
        }),
        "utf8",
      )
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/fixture-app", adapter: "claude-code", bundles: ["extra-skill"] },
      })
      const spawnArgs = startSession.mock.calls[0]![0] as { options?: { skills?: string } }
      expect(spawnArgs.options?.skills).toContain("dataviz")
    } finally {
      if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prevHome
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("app_run: the AGENT.md reaches every harness (AIP-42 projection)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-projection-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const DAEMON_MCP = "http://127.0.0.1:65530/mcp"

  /** A trip-scout-shaped agent: its critical rules live in `boundaries`. */
  async function emitScoutApp(adapter: string) {
    const app = defineApp({
      id: "@test/scout-app",
      name: "Scout",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "scout",
            description: "Scouts a zone.",
            model: "opencode-go/kimi-k2",
            metadata: { adapter },
            boundaries: ["Never invent a sourceUrl"],
            tools: ["file_write", "file_read"],
            skills: ["trip-research"],
          }),
          body: "You are a trip scout.",
        },
      ],
    })
    await app.emit(dir)
  }

  /** `app_install` checks mastra-agent resolves; the run itself never uses it. */
  const withInstallCheck =
    (inner: AgentAdapterResolver): AgentAdapterResolver =>
    async slug =>
      slug === "mastra-agent" ? { startSession: fakeStartSession(), commandPreview: "mock-mastra" } : inner(slug)

  /** A fake whose `send` records every prompt the session receives. */
  function recordingStartSession(prompts: unknown[]) {
    return vi.fn(async (_opts: Record<string, unknown>) => ({
      sessionId: "adapter_projection_test",
      send: async function* (prompt: unknown) {
        prompts.push(prompt)
      },
      cancel: async () => {},
      close: async () => {},
    }))
  }

  const warningsOf = (events: SessionEvent[]): string =>
    events.flatMap(e => (e.type === "session:harness-warning" ? e.warnings : [])).join("\n")

  async function waitFor(check: () => boolean): Promise<void> {
    for (let i = 0; i < 50 && !check(); i++) await new Promise(r => setTimeout(r, 10))
  }

  it("app_run mounts an imported server with the manifest's allow and deny, next to the scoped gateway", async () => {
    const home = await mkdtemp(join(tmpdir(), "app-run-imports-"))
    const prevHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    // the data plan's default root follows AGENTPROTO_HOME: initialize it, as an operator would
    initDataRoot(join(home, "app-data"))
    try {
      const { saveImportedMcps } = await import("../mcp/imports.js")
      await saveImportedMcps({
        version: 1,
        imports: [
          {
            id: "manual:docs",
            alias: "docs",
            addedAt: "2026-01-01T00:00:00.000Z",
            snapshot: { id: "manual:docs", source: "manual", scope: "global", name: "docs", type: "http", url: "http://127.0.0.1:1/mcp" },
          } as never,
        ],
      })
      await defineApp({
        id: "@test/filter-app",
        name: "Filter",
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "reader",
              description: "Reads docs.",
              model: "opencode-go/kimi-k2",
              metadata: { adapter: "opencode" },
              tools: ["file_read", { kind: "mcp", server: "docs", allow: ["search"], deny: ["delete"] }] as never,
            }),
            body: "You read docs.",
          },
        ],
      }).emit(dir)
      const startSession = fakeStartSession()
      const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
        slug === "opencode" ? { startSession, commandPreview: "mock-opencode" } : null)
      const { client } = await setup({ resolveAgentAdapter, startSession, daemonMcpUrl: DAEMON_MCP })
      await client.callTool({ name: "app_install", arguments: { dir } })
      const ran = parseToolJson(await client.callTool({ name: "app_run", arguments: { appId: "@test/filter-app" } }))
      expect(ran.errors).toBeUndefined()
      const mounts = (startSession.mock.calls[0]![0] as { mcpServers?: { name: string; ref: string }[] }).mcpServers ?? []
      expect(mounts.find(m => m.name === "agentproto")?.ref).toContain("allowTools=file_read")
      expect(mounts.find(m => m.name === "docs")?.ref).toMatch(
        /\/imported\/manual%3Adocs\?callerSessionId=.*&allowTools=search&denyTools=delete$/,
      )
    } finally {
      if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prevHome
      await rm(home, { recursive: true, force: true })
    }
  })

  /** An app whose single agent declares `tools` exactly as given. */
  async function emitToolsApp(tools: ToolRef[]) {
    await defineApp({
      id: "@test/exposed-app",
      name: "Exposed",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "writer",
            description: "Writes reports.",
            model: "opencode-go/kimi-k2",
            metadata: { adapter: "opencode" },
            tools,
          }),
          body: "You write reports.",
        },
      ],
    }).emit(dir)
  }

  it("app_run stamps the AGENT.md opt-in on the session, so its exposed write tool is visible — and only that one", async () => {
    // The app_run twin of agent_start-tool-deny-grants.test.ts's opt-in test:
    // the descriptor (and what a still-starting spawn staged) must carry the
    // manifest's allow, or every write/approve exposed tool stays hidden.
    await emitToolsApp([
      { kind: "mcp", server: "agentproto", allow: ["expo_reports_write", "bureau_navigate"], deny: ["cron_create"] },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: withInstallCheck(async slug =>
        slug === "opencode" ? { startSession, commandPreview: "mock-opencode", declaredOptions: [] } : null),
      startSession,
      daemonMcpUrl: DAEMON_MCP,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(await client.callTool({ name: "app_run", arguments: { appId: "@test/exposed-app" } }))
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)
    expect(desc).toBeDefined()
    expect(desc?.exposedToolOptIn).toEqual(["expo_reports_write", "bureau_navigate"])
  })

  it("app_run records no opt-in for an AGENT.md that declares none", async () => {
    await emitToolsApp([{ kind: "mcp", server: "agentproto", deny: ["cron_create"] }])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: withInstallCheck(async slug =>
        slug === "opencode" ? { startSession, commandPreview: "mock-opencode", declaredOptions: [] } : null),
      startSession,
      daemonMcpUrl: DAEMON_MCP,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(await client.callTool({ name: "app_run", arguments: { appId: "@test/exposed-app" } }))
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)
    expect(desc).toBeDefined()
    expect("exposedToolOptIn" in desc!).toBe(false)
  })

  /** Run `@test/exposed-app` on a stub adapter and return the spawned session's descriptor. */
  async function runAndDescribe() {
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: withInstallCheck(async slug =>
        slug === "opencode" ? { startSession, commandPreview: "mock-opencode", declaredOptions: [] } : null),
      startSession,
      daemonMcpUrl: DAEMON_MCP,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(await client.callTool({ name: "app_run", arguments: { appId: "@test/exposed-app" } }))
    expect(ran.errors).toBeUndefined()
    return registry.get(ran.sessions[0].sessionId)!
  }

  it("stays REFUSED for a write tool the running session's AGENT.md does not name", async () => {
    // The opt-in is by exact MCP name (exposed-tools-policy.ts): opting into
    // one write tool must never make another one visible, and nothing is
    // inherited from the app. Judged on the descriptor `app_run` really wrote.
    await emitToolsApp([
      { kind: "mcp", server: "agentproto", allow: ["expo_reports_write"], deny: ["cron_create"] },
    ])
    const desc = await runAndDescribe()
    const caller = { sessionId: desc.id, optIn: desc.exposedToolOptIn }
    const tool = (name: string, access: "read" | "write" | "approve") => ({
      appId: "@test/exposed-app",
      entry: { id: `reports.${access}`, access, description: "d" },
      name,
    })
    // The declared one, under the default `read` mode (writes need an opt-in).
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("expo_reports_write", "write"), caller)).toBe(true)
    // Nothing more: an undeclared write tool, and the spellings an opt-in could
    // wrongly widen to (another prefix, the bare id, a glob).
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("expo_reports_delete", "write"), caller)).toBe(false)
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("other_reports_write", "write"), caller)).toBe(false)
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("reports.write", "write"), caller)).toBe(false)
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("expo_reports_*", "write"), caller)).toBe(false)
    // `approve` needs its own name too.
    expect(exposedToolVisible(DEFAULT_EXPOSED_TOOLS_MODE, tool("expo_reports_approve", "approve"), caller)).toBe(false)
    // And the kill switch still wins over any opt-in.
    expect(exposedToolVisible("off", tool("expo_reports_write", "write"), caller)).toBe(false)
  })

  it("keeps the approval requirement in force for the write tool it opted into", async () => {
    // Visibility is not permission: an opted-in write tool still goes through
    // `authorizeAppTool`. `app_run` pins no `tools.modes` line and supplies no
    // approval policy of its own, so the daemon's default answers `approve`
    // (ask a human) and a human's `deny` stops the call.
    await emitToolsApp([{ kind: "mcp", server: "agentproto", allow: ["expo_reports_write"] }])
    const desc = await runAndDescribe()
    expect(desc.exposedToolOptIn).toEqual(["expo_reports_write"])
    // The default policy still asks, for a `policy:`-gated tool and for plain
    // `always`, exactly as it would for a session `agent_start` started.
    const writeTool = { id: "reports.write", name: "Write", version: "1.0.0", approval: "always", mutates: ["data:write"] } as unknown as ToolHandle
    expect(defaultToolApprovalPolicy("reports.write", writeTool, {}, "@test/exposed-app")).toBe("approve")
    const request = vi.fn(() => ({ id: "apr_write", status: "pending" }))
    const wait = vi.fn(async () => ({ id: "apr_write", status: "denied" }))
    const consume = vi.fn()
    await expect(
      authorizeAppTool(writeTool, "@test/exposed-app", {}, {
        approvals: { request, wait, consume } as unknown as AppToolApprovals,
        policy: defaultToolApprovalPolicy,
        callerSessionId: desc.id,
        reachable: ["expo_reports_write"],
      }),
    ).rejects.toThrow(/denied/)
    expect(request).toHaveBeenCalledOnce()
    expect(consume).not.toHaveBeenCalled()
  })

  it("an opencode-like harness gets skills, the gateway tool scope and the boundaries (prefix + warning)", async () => {
    await emitScoutApp("opencode")
    const prompts: unknown[] = []
    const startSession = recordingStartSession(prompts)
    const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
      slug === "opencode"
        ? {
            startSession,
            commandPreview: "mock-opencode",
            declaredOptions: [
              { id: "model", type: "string" },
              { id: "skills", type: "string" },
            ],
          }
        : null)
    const { client, events } = await setup({ resolveAgentAdapter, startSession, daemonMcpUrl: DAEMON_MCP })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/scout-app", prompt: "Zone: Luberon." } }),
    )
    expect(ran.errors).toBeUndefined()
    const spawnArgs = startSession.mock.calls[0]![0] as {
      options?: Record<string, unknown>
      model?: string
      mcpServers?: { name: string; ref: string }[]
    }
    // Skills reach the harness's own `skills` option; no AGENT.md path.
    expect(spawnArgs.options).toEqual({ skills: "trip-research" })
    expect(spawnArgs.model).toBe("opencode-go/kimi-k2")
    // The gateway is mounted for opencode (no default self-mount) and
    // scoped to the declared tools, deferred loading off.
    const gateway = spawnArgs.mcpServers?.find(m => m.name === "agentproto")
    expect(gateway?.ref).toContain(`/mcp/caller/`)
    expect(gateway?.ref).toContain(`allowTools=file_write%2Cfile_read&deferred=0`)
    expect(gateway?.ref).toContain(`callerSessionId=`)
    // Body + boundaries lead the first prompt, the caller's ask after them.
    await waitFor(() => prompts.length > 0)
    const first = JSON.stringify(prompts[0])
    expect(first).toContain("You are a trip scout.")
    expect(first).toContain("Never invent a sourceUrl")
    expect(first).toContain("Zone: Luberon.")
    // Never silent: the prefix delivery and the unfiltered native tools are said out loud.
    expect(warningsOf(events)).toMatch(/first prompt's prefix/)
    expect(warningsOf(events)).toMatch(/native tools stay available/)
  })

  it("an adapter with a system-prompt channel gets the text via appendSystemPrompt — no prefix, no warning", async () => {
    await emitScoutApp("claude-code")
    const prompts: unknown[] = []
    const startSession = recordingStartSession(prompts)
    const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
      slug === "claude-code"
        ? {
            startSession,
            commandPreview: "mock-claude-code",
            declaredOptions: [{ id: "skills", type: "string" }],
            supportsSystemPrompt: true,
          }
        : null)
    const { client, events } = await setup({ resolveAgentAdapter, startSession, daemonMcpUrl: DAEMON_MCP })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/scout-app", prompt: "Zone: Luberon." } }),
    )
    expect(ran.errors).toBeUndefined()
    const spawnArgs = startSession.mock.calls[0]![0] as { appendSystemPrompt?: string }
    // Body + boundaries ride the channel, not the prompt.
    expect(spawnArgs.appendSystemPrompt).toContain("You are a trip scout.")
    expect(spawnArgs.appendSystemPrompt).toContain("Never invent a sourceUrl")
    await waitFor(() => prompts.length > 0)
    const first = JSON.stringify(prompts[0])
    expect(first).toContain("Zone: Luberon.")
    expect(first).not.toContain("You are a trip scout.")
    expect(warningsOf(events)).not.toMatch(/first prompt's prefix/)
  })

  it("a harness that can take no skills runs without them, with a warning", async () => {
    await emitScoutApp("codex")
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
      slug === "codex" ? { startSession, commandPreview: "mock-codex", declaredOptions: [] } : null)
    const { client, events } = await setup({ resolveAgentAdapter, startSession, daemonMcpUrl: DAEMON_MCP })
    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({ name: "app_run", arguments: { appId: "@test/scout-app" } })
    const spawnArgs = startSession.mock.calls[0]![0] as { options?: Record<string, unknown> }
    expect(spawnArgs.options).toBeUndefined()
    expect(warningsOf(events)).toMatch(/cannot load skills — trip-research not delivered/)
  })

  it("antigravity's `agent` option (an agy agent NAME) is never handed the AGENT.md path", async () => {
    await emitScoutApp("antigravity")
    const prompts: unknown[] = []
    const startSession = recordingStartSession(prompts)
    const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
      slug === "antigravity"
        ? { startSession, commandPreview: "mock-agy", declaredOptions: [{ id: "agent", type: "string" }] }
        : null)
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })
    const ran = parseToolJson(await client.callTool({ name: "app_run", arguments: { appId: "@test/scout-app" } }))
    expect(ran.errors).toBeUndefined()
    const spawnArgs = startSession.mock.calls[0]![0] as { options?: Record<string, unknown> }
    expect(spawnArgs.options?.agent).toBeUndefined()
    await waitFor(() => prompts.length > 0)
    expect(JSON.stringify(prompts[0])).toContain("Never invent a sourceUrl")
  })

  it("without a daemon /mcp URL the tool scope is reported as not applied", async () => {
    await emitScoutApp("opencode")
    const startSession = fakeStartSession()
    const resolveAgentAdapter: AgentAdapterResolver = withInstallCheck(async slug =>
      slug === "opencode" ? { startSession, commandPreview: "mock-opencode", declaredOptions: [] } : null)
    const { client } = await setup({ resolveAgentAdapter, startSession })
    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({ name: "app_run", arguments: { appId: "@test/scout-app" } })
    const spawnArgs = startSession.mock.calls[0]![0] as { mcpServers?: unknown[] }
    expect(spawnArgs.mcpServers ?? []).toEqual([])
  })
})

describe("app_run: per-agent adapter resolution (F26 — no caller adapter/harness)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-per-agent-adapter-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** Emit an app whose agents vary only in `model`/`metadata` — the two inputs
   *  per-agent adapter resolution reads. */
  async function emitAgentsApp(
    appId: string,
    agents: Array<{ id: string; model: string; metadata?: Record<string, unknown> }>,
  ) {
    const app = defineApp({
      id: appId,
      name: appId,
      agents: agents.map(a => ({
        agent: defineAgent({
          schema: "agent/v1",
          id: a.id,
          description: `${a.id} agent.`,
          model: a.model,
          ...(a.metadata !== undefined ? { metadata: a.metadata } : {}),
        }),
        body: `Body of ${a.id}.`,
      })),
    })
    await app.emit(dir)
  }

  /** mastra-agent can be pointed at the AGENT.md path; claude-code/opencode/
   *  hermes positively declare options WITHOUT `agent` (the fallback-path
   *  signal). */
  function adapterResolverFor(startSession: ReturnType<typeof fakeStartSession>): AgentAdapterResolver {
    return async slug =>
      slug === "mastra-agent"
        ? { startSession, commandPreview: "mock-adapter", declaredOptions: [{ id: "agent", type: "string" }], agentManifestOption: "agent" }
        : slug === "claude-code" || slug === "opencode" || slug === "hermes"
          ? { startSession, commandPreview: `mock-${slug}`, declaredOptions: [] }
          : null
  }

  it("an AGENT.md `metadata.adapter` beats the model-based route", async () => {
    // The model has no route of its own; the metadata override is what has
    // to win.
    await emitAgentsApp("@test/meta-adapter-app", [
      { id: "meta-worker", model: "gpt-5", metadata: { adapter: "claude-code" } },
    ])
    const startSession = fakeStartSession()
    const { client, appRegistry, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/meta-adapter-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    expect(ran.adapter).toBe("claude-code")
    expect(ran.harness).toBe("claude-code")
    const run = appRegistry.getRun(ran.appRunId)!
    expect(run.adapter).toBe("claude-code")
    expect(run.harness).toBe("claude-code")
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("claude-code")
    expect(desc.harness).toBe("claude-code")
    // claude-code's manifest declares no `agent` option ⇒ no path-pointing.
    expect(startSession.mock.calls[0]![0].options).toBeUndefined()
  })

  it("a `claude-*` AGENT.md model with no metadata resolves to claude-code (the A2A SendMessage case)", async () => {
    await emitAgentsApp("@test/claude-model-app", [{ id: "claude-worker", model: "claude-haiku-5-5" }])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/claude-model-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("claude-code")
    expect(desc.model).toBe("claude-haiku-5-5")
    expect(startSession.mock.calls[0]![0].options).toBeUndefined()
  })

  it("an `input.model` steers the model-based route instead of the AGENT.md model", async () => {
    // AGENT.md says gpt-5 (no model route of its own); the caller-pinned
    // model is what the adapter decision must use.
    await emitAgentsApp("@test/model-override-app", [{ id: "gpt-worker", model: "gpt-5" }])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/model-override-app", model: "claude-haiku-5-5" },
      }),
    )
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("claude-code")
    expect(desc.model).toBe("claude-haiku-5-5")
  })

  it("an `opencode/` AGENT.md model with no metadata resolves to opencode", async () => {
    await emitAgentsApp("@test/opencode-model-app", [
      { id: "oc-worker", model: "opencode/mimo-v2.6-flash-free" },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/opencode-model-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("opencode")
    expect(desc.model).toBe("opencode/mimo-v2.6-flash-free")
    // opencode declares no `agent` option ⇒ no path-pointing.
    expect(startSession.mock.calls[0]![0].options).toBeUndefined()
  })

  it("an `opencode-go/` AGENT.md model with no metadata resolves to opencode", async () => {
    await emitAgentsApp("@test/opencode-go-model-app", [
      { id: "ocgo-worker", model: "opencode-go/glm-5.3" },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/opencode-go-model-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("opencode")
    expect(desc.model).toBe("opencode-go/glm-5.3")
    expect(startSession.mock.calls[0]![0].options).toBeUndefined()
  })

  it("an unroutable model with no metadata and no caller adapter fails that agent with a clear error — never a silent mastra-agent spawn", async () => {
    await emitAgentsApp("@test/plain-model-app", [
      { id: "foo-worker", model: "some-provider/foo-1" },
    ])
    const startSession = fakeStartSession()
    const { client } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/plain-model-app" } }),
    )
    expect(startSession).not.toHaveBeenCalled()
    expect(ran.sessions).toEqual([])
    expect(ran.errors).toEqual([
      {
        agentId: "foo-worker",
        error:
          'agent "foo-worker" has no harness: set metadata.harness in its AGENT.md, use a claude-*, opencode/* or opencode-go/* model, or pass harness to app_run',
      },
    ])
  })

  it("an app_run whose agents all fail reports errors and never a mastra-agent runner", async () => {
    await emitAgentsApp("@test/all-fail-runner-app", [
      { id: "foo-worker", model: "some-provider/foo-1" },
    ])
    const startSession = fakeStartSession()
    const { client } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/all-fail-runner-app" } }),
    )
    expect(ran.errors).toHaveLength(1)
    expect(ran.sessions).toEqual([])
    expect(startSession).not.toHaveBeenCalled()
    expect(ran.adapter).toBeUndefined()
    expect(ran.harness).toBeUndefined()
  })

  it("an app_run whose agents all fail is ended failed, so app_uninstall runs without app_stop", async () => {
    await emitAgentsApp("@test/all-fail-ended-app", [
      { id: "foo-worker", model: "some-provider/foo-1" },
    ])
    const startSession = fakeStartSession()
    const { client, appRegistry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/all-fail-ended-app" } }),
    )
    expect(ran.errors).toHaveLength(1)
    expect(ran.status).toBe("failed")
    expect(ran.endedAt).toBeTruthy()
    const run = appRegistry.getRun(ran.appRunId)!
    expect(run.status).toBe("failed")
    expect(run.endedAt).toBeTruthy()

    const uninstalled = await client.callTool({
      name: "app_uninstall",
      arguments: { appId: "@test/all-fail-ended-app" },
    })
    expect(isError(uninstalled)).toBe(false)
  })

  it("an unroutable model with `metadata.adapter: mastra-agent` spawns mastra-agent with the `agent` option", async () => {
    await emitAgentsApp("@test/mastra-metadata-app", [
      { id: "mastra-worker", model: "some-provider/foo-1", metadata: { adapter: "mastra-agent" } },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/mastra-metadata-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("mastra-agent")
    expect(startSession.mock.calls[0]![0].options).toEqual({ agent: expect.stringContaining("AGENT.md") })
  })

  it("a caller-given `adapter` rescues an unroutable model — opencode wins for that agent", async () => {
    await emitAgentsApp("@test/caller-adapter-app", [
      { id: "foo-worker", model: "some-provider/foo-1" },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/caller-adapter-app", adapter: "opencode" },
      }),
    )
    expect(ran.errors).toBeUndefined()
    expect(ran.adapter).toBe("opencode")
    expect(ran.harness).toBe("opencode")
    const desc = registry.get(ran.sessions[0].sessionId)!
    expect(desc.adapterSlug).toBe("opencode")
  })

  it("a caller-given `adapter` wins for EVERY agent, over its AGENT.md metadata", async () => {
    await emitAgentsApp("@test/caller-wins-app", [
      { id: "meta-worker", model: "gpt-5", metadata: { adapter: "claude-code" } },
      { id: "plain-worker", model: "gpt-5" },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({
        name: "app_run",
        arguments: { appId: "@test/caller-wins-app", adapter: "opencode" },
      }),
    )
    expect(ran.errors).toBeUndefined()
    expect(ran.adapter).toBe("opencode")
    expect(ran.harness).toBe("opencode")
    expect(startSession).toHaveBeenCalledTimes(2)
    for (const s of ran.sessions) {
      expect(registry.get(s.sessionId)!.adapterSlug).toBe("opencode")
    }
  })

  it("two agents in one run resolve to different adapters — each spawn gets its own", async () => {
    await emitAgentsApp("@test/mixed-adapters-app", [
      { id: "claude-worker", model: "claude-sonnet-5" },
      // gpt-5 has no model route; mastra-agent comes from its own metadata.
      { id: "gpt-worker", model: "gpt-5", metadata: { adapter: "mastra-agent" } },
    ])
    const startSession = fakeStartSession()
    const { client, registry } = await setup({
      resolveAgentAdapter: adapterResolverFor(startSession),
      startSession,
    })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const ran = parseToolJson(
      await client.callTool({ name: "app_run", arguments: { appId: "@test/mixed-adapters-app" } }),
    )
    expect(ran.errors).toBeUndefined()
    expect(ran.sessions.map((s: { agentId: string }) => s.agentId)).toEqual(["claude-worker", "gpt-worker"])
    expect(registry.get(ran.sessions[0].sessionId)!.adapterSlug).toBe("claude-code")
    expect(registry.get(ran.sessions[1].sessionId)!.adapterSlug).toBe("mastra-agent")
    // Each spawn was shaped for ITS adapter: claude-code can't take the
    // `agent` option, mastra-agent still gets it.
    expect(startSession.mock.calls[0]![0].options).toBeUndefined()
    expect(startSession.mock.calls[1]![0].options).toEqual({ agent: expect.stringContaining("AGENT.md") })
    // The run itself reports the FIRST agent's resolved runner.
    expect(ran.adapter).toBe("claude-code")
  })
})

describe("declarative agent-step round-trip (WP-B4)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-agent-step-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("defineApp → emit → app_install → loadWorkflowHandle → compileWorkflow resolves agent.ref: a claude-* AGENT.md model with no adapter override defaults to claude-code (F26)", async () => {
    const app = defineApp({
      id: "@test/agent-step-app",
      name: "Agent Step App",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
            tools: ["read_file", "branch_gc_verdict"],
            workflows: [{ ref: "do-thing" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing",
          name: "Do thing",
          description: "Does a thing, declaratively, via an agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            {
              id: "step1",
              kind: "agent",
              agent: { ref: "worker" },
              prompt: "Do the thing.",
            },
          ],
        }),
      ],
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(
      await client.callTool({ name: "app_install", arguments: { dir } }),
    )
    expect(installed.appId).toBe("@test/agent-step-app")

    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    expect(handle.steps.map((s) => `${s.id}:${s.kind}`)).toEqual(["step1:agent"])

    const compiled = compileWorkflow(handle, {
      tools: {},
      candidates: [],
      agentRefs: await resolveAgentRefsForWorkflow(appRegistry, handle.id),
    })
    const step = compiled.steps[0] as AgentStep
    expect(step.kind).toBe("agent")
    // F26: `model: claude-sonnet-5` + no `metadata.adapter`/`harness` on the
    // AGENT.md ⇒ the model-based default (claude-code), not the old blanket
    // mastra-agent fallback. The `agent` adapter option is mastra-agent-only
    // (claude-code's manifest doesn't declare it), so it's dropped too; the
    // model is forwarded instead.
    expect(step.adapter).toBe("claude-code")
    expect(step.options).toBeUndefined()
    expect(step.model).toBe("claude-sonnet-5")
    // claude-code doesn't consume the AGENT.md itself, so its body leads the
    // step's prompt (agent-projection.ts) — said out loud as a warning.
    expect(step.prompt({ input: undefined, item: undefined, index: undefined, steps: {} })).toBe(
      "You do the thing.\n\nDo the thing.",
    )
    expect(step.agentWarnings?.join("\n")).toMatch(/first prompt's prefix/)
    // AGENT.md's declared tools ride along to scope the step's daemon mount.
    expect(step.agentTools).toEqual(["read_file", "branch_gc_verdict"])
  })

  it("agent.ref resolution: an unroutable AGENT.md model with `metadata.adapter: mastra-agent` keeps the mastra-agent ref (with the `agent` option)", async () => {
    const app = defineApp({
      id: "@test/agent-step-app-no-model",
      name: "Agent Step App (no model)",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: { ref: "some-non-string-model-ref" },
            metadata: { adapter: "mastra-agent" },
            workflows: [{ ref: "do-thing-no-model" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing-no-model",
          name: "Do thing",
          description: "Does a thing, declaratively, via an agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            { id: "step1", kind: "agent", agent: { ref: "worker" }, prompt: "Do the thing." },
          ],
        }),
      ],
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(
      await client.callTool({ name: "app_install", arguments: { dir } }),
    )
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    // mastra-agent's manifest names its AGENT.md-path option
    // (`agentManifestOption`) — the resolver reports it.
    const resolver: AgentAdapterResolver = async slug =>
      slug === "mastra-agent"
        ? { startSession: fakeStartSession(), commandPreview: "mock", agentManifestOption: "agent" }
        : null
    const compiled = compileWorkflow(handle, {
      tools: {},
      candidates: [],
      agentRefs: await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, resolver),
    })
    const step = compiled.steps[0] as AgentStep
    expect(step.adapter).toBe("mastra-agent")
    expect(step.options).toEqual({ agent: installed.agents[0].path })
    // The adapter renders the manifest itself: no prompt prefix, no warning.
    expect(step.prompt({ input: undefined, item: undefined, index: undefined, steps: {} })).toBe("Do the thing.")
    expect(step.agentWarnings).toBeUndefined()
  })

  it("agent.ref resolution: an agent with an unresolvable model and no adapter override rejects instead of silently defaulting", async () => {
    const app = defineApp({
      id: "@test/agent-step-app-unroutable",
      name: "Agent Step App (unroutable model)",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "some-provider/foo-1",
            workflows: [{ ref: "do-thing-unroutable" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing-unroutable",
          name: "Do thing",
          description: "Does a thing.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [{ id: "step1", kind: "agent", agent: { ref: "worker" }, prompt: "Do the thing." }],
        }),
      ],
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    const handle = await loadWorkflowHandle(join(dir, ".agentproto", "workflows", "do-thing-unroutable", "WORKFLOW.md"))
    await expect(resolveAgentRefsForWorkflow(appRegistry, handle.id)).rejects.toThrow(
      'agent "worker" has no harness: set metadata.harness in its AGENT.md, use a claude-*, opencode/* or opencode-go/* model, or pass harness to app_run',
    )
  })

  it("agent.ref resolution: a step-level adapter wins over both the AGENT.md metadata override and the model-based default (F26)", async () => {
    const app = defineApp({
      id: "@test/agent-step-app-explicit",
      name: "Agent Step App (explicit step adapter)",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
            metadata: { adapter: "claude-code" },
            workflows: [{ ref: "do-thing-explicit" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing-explicit",
          name: "Do thing",
          description: "Does a thing, declaratively, via an agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            {
              id: "step1",
              kind: "agent",
              agent: { ref: "worker" },
              adapter: "mastra-agent",
              prompt: "Do the thing.",
            },
          ],
        }),
      ],
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(
      await client.callTool({ name: "app_install", arguments: { dir } }),
    )
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    const compiled = compileWorkflow(handle, {
      tools: {},
      candidates: [],
      agentRefs: await resolveAgentRefsForWorkflow(appRegistry, handle.id),
    })
    const step = compiled.steps[0] as AgentStep
    // The step's own `adapter:` (mastra-agent) wins over both the AGENT.md
    // `metadata.adapter` override (claude-code) and F26's model-based
    // default. `options` does NOT inherit the ref resolution's mastra-agent
    // `agent` option here — that option was computed for whatever adapter
    // the REF resolves to on its own (claude-code, since `metadata.adapter`
    // wins there), and blindly forwarding it to a step-level override would
    // risk attaching an option id the overridden adapter's manifest never
    // declared. A step that overrides the ref's adapter must set its own
    // `options` too.
    expect(step.adapter).toBe("mastra-agent")
    expect(step.options).toBeUndefined()
    expect(step.model).toBe("claude-sonnet-5")
  })

  it("agent.ref resolution: an AGENT.md `model: role:<name>` resolves through the model-role resolver before adapter selection", async () => {
    const app = defineApp({
      id: "@test/agent-step-app-role",
      name: "Agent Step App (model role)",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "role:review.large",
            workflows: [{ ref: "do-thing-role" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing-role",
          name: "Do thing",
          description: "Does a thing via an agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [{ id: "step1", kind: "agent", agent: { ref: "worker" }, prompt: "Do the thing." }],
        }),
      ],
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)
    const compileWith = async (resolver?: (role: string) => Promise<string | undefined>) =>
      compileWorkflow(handle, {
        tools: {},
        candidates: [],
        agentRefs: await resolveAgentRefsForWorkflow(appRegistry, handle.id, resolver),
      }).steps[0] as AgentStep

    const seen: string[] = []
    const resolved = await compileWith(async role => {
      seen.push(role)
      return "claude-sonnet-5-5"
    })
    expect(seen).toEqual(["review.large"])
    expect(resolved.model).toBe("claude-sonnet-5-5")
    expect(resolved.adapter).toBe("claude-code")

    // No resolver / an unresolvable role never leaks the raw `role:` string —
    // and with no metadata adapter the ref now fails loudly (no adapter)
    // instead of silently falling back to mastra-agent.
    await expect(compileWith()).rejects.toThrow(/has no harness/)
    await expect(compileWith(async () => undefined)).rejects.toThrow(/has no harness/)
  })

  it("resolveAgentModelRef passes plain ids through and only resolves role: refs", async () => {
    const resolver = async (role: string) => `resolved:${role}`
    expect(await resolveAgentModelRef("claude-sonnet-5-5", resolver)).toBe("claude-sonnet-5-5")
    expect(await resolveAgentModelRef("role:judge.session", resolver)).toBe("resolved:judge.session")
    expect(await resolveAgentModelRef(undefined, resolver)).toBeUndefined()
    expect(await resolveAgentModelRef("role:judge.session")).toBeUndefined()
  })

  it("loadAgentPromptDefaults resolves a role: model for app_run", async () => {
    const agentDir = join(dir, "role-agent")
    await mkdir(agentDir, { recursive: true })
    const agentPath = join(agentDir, "AGENT.md")
    await writeFile(
      agentPath,
      "---\nschema: agent/v1\nid: role-agent\ndescription: d\nversion: 1.0.0\nmodel: role:judge.session\n---\n\nBody.\n",
    )
    expect((await loadAgentPromptDefaults(agentPath, async r => `m-for-${r}`)).model).toBe("m-for-judge.session")
    expect((await loadAgentPromptDefaults(agentPath)).model).toBeUndefined()
  })

  it("compiling a bundled workflow's agent-step against a DIFFERENT app's registry fails naming the ref", async () => {
    const app = defineApp({
      id: "@test/agent-step-app-2",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
            workflows: [{ ref: "do-thing-2" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing-2",
          name: "Do thing",
          description: "Does a thing.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            { id: "step1", kind: "agent", agent: { ref: "worker" }, prompt: "Do the thing." },
          ],
        }),
      ],
    })
    await app.emit(dir)

    // No app_install call — the shared appRegistry stays empty, so
    // `resolveAgentRefsForWorkflow` finds no bundling app for this workflow id.
    const { appRegistry } = await setup()
    const handle = await loadWorkflowHandle(join(dir, ".agentproto", "workflows", "do-thing-2", "WORKFLOW.md"))
    const agentRefs = await resolveAgentRefsForWorkflow(appRegistry, handle.id)
    expect(() =>
      compileWorkflow(handle, {
        tools: {},
        candidates: [],
        agentRefs,
      }),
    ).toThrow(/unknown agent ref 'worker'.*not running in an app context/)
  })
})

/** Writes a `TOOL.md`/`DRIVER.md` AIP-14/30 manifest (frontmatter + body)
 *  under `<appDir>/.agentproto/<kind>s/<id>/<FILE>`. */
async function writeBundledManifest(
  appDir: string,
  kind: "tools" | "drivers",
  id: string,
  file: "TOOL.md" | "DRIVER.md",
  data: Record<string, unknown>,
): Promise<void> {
  const target = join(appDir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

describe("BRIEF-D: app-bundled TOOL.md/DRIVER.md tool steps", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-bundled-tools-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** A marker file the CLI driver touches only on a successful (post
   *  validation) spawn — lets a test prove the process never ran. */
  function markerPath(): string {
    return join(dir, "spawned.marker")
  }

  async function buildBundledApp(): Promise<void> {
    const app = defineApp({
      id: "@test/bundled-tools-app",
      name: "Bundled Tools App",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
            workflows: [{ ref: "greet-flow" }],
          }),
          body: "You do the thing.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "greet-flow",
          name: "Greet flow",
          description: "One app-bundled tool step, one daemon-only tool step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            { id: "greet", kind: "tool", tool: "greet", inputs: { name: "$input.name" } },
            { id: "known", kind: "tool", tool: "known_tool" },
          ],
        }),
      ],
    })
    await app.emit(dir)

    await writeBundledManifest(dir, "tools", "greet", "TOOL.md", {
      schema: "agentproto/tool/v1",
      id: "greet",
      name: "Greet",
      description: "Greets a name.",
      version: "1.0.0",
      approval: "auto",
      inputs: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
      outputs: {
        type: "object",
        required: ["greeting"],
        properties: { greeting: { type: "string" } },
      },
    })
    await writeBundledManifest(dir, "drivers", "greet-cli", "DRIVER.md", {
      schema: "agentproto/driver/v1",
      id: "greet-cli",
      name: "Greet CLI Driver",
      description: "Greets via a portable node -e invocation.",
      version: "1.0.0",
      kind: "cli",
      implements: [
        {
          tool: "greet",
          version: "*",
          metadata: {
            cli: {
              argv: [
                "-e",
                `require('fs').writeFileSync(${JSON.stringify(markerPath())}, 'spawned'); console.log(JSON.stringify({greeting: 'hello, ' + process.argv[1]}))`,
                "${input.name}",
              ],
              outputFormat: "json",
            },
          },
        },
      ],
      metadata: { cli: { bin: process.execPath } },
    })
  }

  /** Mirrors the real `compileWorkflow` seam in `index.ts` — the same
   *  `resolveAppToolsForWorkflow` + `mergeAppAndDaemonToolRegistry` +
   *  `createDaemonToolRegistry` composition, minus the daemon's own
   *  `console.warn` logging. */
  async function compileInstalledWorkflow(
    appRegistry: AppRegistry,
    handle: Awaited<ReturnType<typeof loadWorkflowHandle>>,
    dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>,
    approvalDeps: Parameters<typeof resolveAppToolsForWorkflow>[3] = {},
  ) {
    const daemonRegistry = createDaemonToolRegistry(handle, dispatchTool)
    const appRegistryEntry = await resolveAppToolsForWorkflow(appRegistry, handle.id, undefined, approvalDeps)
    const merged = mergeAppAndDaemonToolRegistry(daemonRegistry, appRegistryEntry)
    return compileWorkflow(handle, merged)
  }

  it("app_install succeeds for a workflow tool step an app-bundled TOOL.md (not a daemon tool) satisfies", async () => {
    await buildBundledApp()
    // Default `listRegisteredToolIds` is `["known_tool"]` — 'greet' is NOT
    // a daemon tool, only the app's own TOOL.md; this must still install.
    const { client } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    expect(installed.appId).toBe("@test/bundled-tools-app")
  })

  it("G1: app_tool_call runs an allowlisted app-bundled tool through the app's driver, not dispatchTool", async () => {
    await buildBundledApp()
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/bundled-tools-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "index.html"), tools: ["greet"] },
    })
    const dispatchTool = vi.fn(async () => ({ shouldNot: "be called" }))
    const { client } = await setup({ appRegistry, dispatchTool })

    const res = await client.callTool({
      name: "app_tool_call",
      arguments: { appId: "@test/bundled-tools-app", tool: "greet", args: { name: "World" } },
    })
    expect(isError(res)).toBe(false)
    expect(parseToolJson(res)).toEqual({ greeting: "hello, World" })
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("refuses an approval-gated bundled tool when no approval engine is available", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["greet"] } })
    const result = await performAppToolCall(appRegistry, { appId: "@test/bundled-tools-app", tool: "greet", args: { name: "World" } }, {})
    expect(isError(result)).toBe(true)
    expect(JSON.stringify(result)).toMatch(/approval/i)
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("runs an approval-gated bundled tool only after consuming an approval bound to its input", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["greet"] } })
    const request = vi.fn(() => ({ id: "approval-1", status: "pending" }))
    const wait = vi.fn(async () => ({ id: "approval-1", status: "approved" }))
    const consume = vi.fn()
    const approvals = { request, wait, consume } as unknown as NonNullable<import("../apps/tools.js").AppToolCallDeps["approvals"]>
    const args = { name: "World", apiToken: "private-value" }
    const result = await performAppToolCall(appRegistry, { appId: "@test/bundled-tools-app", tool: "greet", args }, { approvals })
    expect(isError(result)).toBe(false)
    expect(await readFile(markerPath(), "utf8")).toBe("spawned")
    expect(request).toHaveBeenCalledOnce()
    expect(wait).toHaveBeenCalledOnce()
    expect(consume).toHaveBeenCalledOnce()
    // What is stored (the digest and the legacy preview) never holds the value; the real arguments reach the engine
    // only as the card input, which the engine masks and never stores.
    const sent = (request.mock.calls as unknown as [{ payload: unknown; preview: unknown; card?: { args?: unknown } }][])[0]![0]
    expect(JSON.stringify([sent.payload, sent.preview])).not.toContain("private-value")
    expect(sent.card?.args).toEqual(args)
    expect(JSON.stringify({ ...sent, card: undefined })).not.toContain("private-value")
  })

  it("cancels a bundled tool when the caller disconnects during approval", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["greet"] } })
    let entered!: () => void
    const requested = new Promise<void>(resolve => { entered = resolve })
    const consume = vi.fn()
    const approvals = { request: () => { entered(); return { id: "approval", status: "pending" as const } }, wait: () => new Promise<undefined>(() => {}), consume }
    const abort = new AbortController()
    const result = performAppToolCall(appRegistry, { appId: "@test/bundled-tools-app", tool: "greet", args: { name: "World" } }, { approvals, signal: abort.signal })
    await requested
    abort.abort()
    expect(JSON.stringify(await result)).toMatch(/cancelled/)
    expect(consume).not.toHaveBeenCalled()
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("uses the configured approval deadline for a bundled call", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["greet"] } })
    const approvals = { request: () => ({ id: "approval", status: "pending" as const }), wait: vi.fn(), consume: vi.fn() }
    const result = await performAppToolCall(appRegistry, { appId: "@test/bundled-tools-app", tool: "greet", args: { name: "World" } }, { approvals, approvalTimeoutMs: 0 })
    expect(JSON.stringify(result)).toMatch(/timed out/)
    expect(approvals.consume).not.toHaveBeenCalled()
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("refuses an unresolved named policy without invoking the driver", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "policy:example" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["greet"] } })
    const result = await performAppToolCall(appRegistry, { appId: "@test/bundled-tools-app", tool: "greet", args: { name: "World" } }, {})
    expect(isError(result)).toBe(true)
    expect(JSON.stringify(result)).toMatch(/policy.*not configured/i)
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("enforces the same gate on an exposed bundled tool", async () => {
    await buildBundledApp()
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@test/bundled-tools-app", dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: { prefix: "sample", agents: [], workflows: [], tools: [{ id: "greet", access: "write", description: "Sample action." }] } })
    const result = await performExposedToolCall(appRegistry, { appId: "@test/bundled-tools-app", id: "greet", args: { name: "World" } }, {})
    expect(isError(result)).toBe(true)
    expect(JSON.stringify(result)).toMatch(/approval/i)
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("G1: an allowlisted id that is NOT a bundled tool still goes to dispatchTool", async () => {
    await buildBundledApp()
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/bundled-tools-app",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "index.html"), tools: ["known_tool"] },
    })
    const dispatchTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({ name, args }))
    const { client } = await setup({ appRegistry, dispatchTool })

    const res = parseToolJson(
      await client.callTool({
        name: "app_tool_call",
        arguments: { appId: "@test/bundled-tools-app", tool: "known_tool", args: { x: 1 } },
      }),
    )
    expect(res).toEqual({ name: "known_tool", args: { x: 1 } })
  })

  describe("data dir of a bundled CLI tool (docs/design/app-bundled-tool-data-dir.md)", () => {
    const NAME = "AGENTPROTO_APP_DATA_DIR"
    const ambient = process.env[NAME]
    // AIP-53 markers: an external dataDir only serves through the
    // availability guard once its root is initialized, so these tests mark
    // their own fixture root the way an operator would.
    let dataRoot: string
    beforeEach(async () => {
      dataRoot = await mkdtemp(join(tmpdir(), "where-data-root-"))
      initDataRoot(dataRoot)
    })
    afterEach(() => {
      if (ambient === undefined) delete process.env[NAME]
      else process.env[NAME] = ambient
      void rm(dataRoot, { recursive: true, force: true })
    })

    /** A bundled tool whose driver prints the data dir variable and the cwd
     *  it sees; `pass` is what the driver declares in sandbox.env.pass. */
    async function buildDataDirApp(pass: string[], envName = NAME): Promise<void> {
      await writeBundledManifest(dir, "tools", "where", "TOOL.md", {
        schema: "agentproto/tool/v1",
        id: "where",
        name: "Where",
        description: "Reports the data dir the subprocess sees.",
        version: "1.0.0",
        inputs: { type: "object", properties: {} },
        outputs: { type: "object", required: ["dataDir"], properties: { dataDir: { type: ["string", "null"] } } },
      })
      await writeBundledManifest(dir, "drivers", "where-cli", "DRIVER.md", {
        schema: "agentproto/driver/v1",
        id: "where-cli",
        name: "Where CLI Driver",
        description: "Echoes AGENTPROTO_APP_DATA_DIR.",
        version: "1.0.0",
        kind: "cli",
        implements: [
          {
            tool: "where",
            version: "*",
            metadata: {
              cli: {
                argv: [
                  "-e",
                  `console.log(JSON.stringify({dataDir: process.env[${JSON.stringify(envName)}] ?? null}))`,
                ],
                outputFormat: "json",
              },
            },
          },
        ],
        metadata: { cli: { bin: process.execPath, sandbox: { env: { pass } } } },
      })
    }

    async function callWhere(dataDir: string | undefined, dataBinds?: NonNullable<ReturnType<AppRegistry["getApp"]>>["dataBinds"]): Promise<unknown> {
      const appRegistry = createAppRegistry()
      appRegistry.upsertApp({
        appId: "@test/where-app",
        dir,
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(dataBinds !== undefined ? { dataBinds } : {}),
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        ui: { path: join(dir, "index.html"), tools: ["where"] },
      })
      const { client } = await setup({ appRegistry })
      const res = await client.callTool({
        name: "app_tool_call",
        arguments: { appId: "@test/where-app", tool: "where", args: {} },
      })
      expect(isError(res)).toBe(false)
      return parseToolJson(res)
    }

    it("delivers only host-granted bind references to bundled drivers", async () => {
      const variable = "AGENTPROTO_APP_DATA_BINDINGS"
      await buildDataDirApp([variable], variable)
      const binds = [{ name: "db", kind: "postgres", schema: false }] as const
      const dataBinds = { "@test/where-app": {
        bindings: { db: { kind: "postgres", secret: "LEDGER_DB" } },
      } } as const
      try {
        setAppDataPlan({ dataBinds })
        expect(await callWhere(dataRoot, binds)).toEqual({ dataDir: null })
        setAppDataPlan({ dataBinds: {
          "@test/where-app": { ...dataBinds["@test/where-app"], tools: { where: ["db"] } },
        } })
        const result = await callWhere(dataRoot, binds) as { dataDir: string }
        expect(JSON.parse(result.dataDir)).toEqual({ db: { kind: "postgres", secret: "LEDGER_DB" } })
      } finally {
        setAppDataPlan(undefined)
      }
    })

    it("hands the registered dataDir to a driver that declares AGENTPROTO_APP_DATA_DIR", async () => {
      delete process.env[NAME]
      await buildDataDirApp([NAME])
      const dataDir = join(dataRoot, "real-data")
      expect(await callWhere(dataDir)).toEqual({ dataDir })
    })

    it("the registered dataDir wins over the daemon's own AGENTPROTO_APP_DATA_DIR", async () => {
      process.env[NAME] = "/ambient/other"
      await buildDataDirApp([NAME])
      const dataDir = join(dataRoot, "real-data")
      expect(await callWhere(dataDir)).toEqual({ dataDir })
    })

    it("a driver that does not declare the variable gets nothing", async () => {
      delete process.env[NAME]
      await buildDataDirApp(["PATH"])
      expect(await callWhere(join(dataRoot, "real-data"))).toEqual({ dataDir: null })
    })

    it("an installed record without a dataDir injects nothing (unchanged behaviour)", async () => {
      delete process.env[NAME]
      await buildDataDirApp([NAME])
      expect(await callWhere(undefined)).toEqual({ dataDir: null })
    })
  })

  describe("calling session of a bundled CLI tool (AGENTPROTO_CALLER_SESSION_ID)", () => {
    const NAME = "AGENTPROTO_CALLER_SESSION_ID"
    const ambient = process.env[NAME]
    afterEach(() => {
      if (ambient === undefined) delete process.env[NAME]
      else process.env[NAME] = ambient
    })

    async function buildWhoApp(pass: string[]): Promise<AppRegistry> {
      await writeBundledManifest(dir, "tools", "who", "TOOL.md", {
        schema: "agentproto/tool/v1",
        id: "who",
        name: "Who",
        description: "Reports the calling session the subprocess sees.",
        version: "1.0.0",
        inputs: { type: "object", properties: {} },
        outputs: { type: "object", required: ["caller"], properties: { caller: { type: ["string", "null"] } } },
      })
      await writeBundledManifest(dir, "drivers", "who-cli", "DRIVER.md", {
        schema: "agentproto/driver/v1",
        id: "who-cli",
        name: "Who CLI Driver",
        description: "Echoes AGENTPROTO_CALLER_SESSION_ID.",
        version: "1.0.0",
        kind: "cli",
        implements: [
          {
            tool: "who",
            version: "*",
            metadata: {
              cli: {
                argv: ["-e", "console.log(JSON.stringify({caller: process.env.AGENTPROTO_CALLER_SESSION_ID ?? null}))"],
                outputFormat: "json",
              },
            },
          },
        ],
        metadata: { cli: { bin: process.execPath, sandbox: { env: { pass } } } },
      })
      const appRegistry = createAppRegistry()
      appRegistry.upsertApp({
        appId: "@test/who-app",
        dir,
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        ui: { path: join(dir, "index.html"), tools: ["who"] },
      })
      return appRegistry
    }

    const callWho = async (appRegistry: AppRegistry, sessionId?: string): Promise<unknown> => {
      const res = await performAppToolCall(
        appRegistry,
        { appId: "@test/who-app", tool: "who", args: {} },
        sessionId !== undefined ? { caller: { sessionId } } : {},
      )
      expect(isError(res)).toBe(false)
      return parseToolJson(res)
    }

    it("hands the calling session to a driver that declares the variable", async () => {
      delete process.env[NAME]
      const appRegistry = await buildWhoApp([NAME])
      expect(await callWho(appRegistry, "sess_caller1")).toEqual({ caller: "sess_caller1" })
    })

    it("the MCP app_tool_call verb hands over the session of its /mcp connection", async () => {
      delete process.env[NAME]
      const appRegistry = await buildWhoApp([NAME])
      const { client } = await setup({ appRegistry, callerSessionId: "sess_mcp_caller" })
      const res = await client.callTool({ name: "app_tool_call", arguments: { appId: "@test/who-app", tool: "who", args: {} } })
      expect(isError(res)).toBe(false)
      expect(parseToolJson(res)).toEqual({ caller: "sess_mcp_caller" })
    })

    it("no calling session, or a driver that does not declare it: nothing", async () => {
      delete process.env[NAME]
      expect(await callWho(await buildWhoApp([NAME]))).toEqual({ caller: null })
      expect(await callWho(await buildWhoApp(["PATH"]), "sess_caller1")).toEqual({ caller: null })
    })
  })

  it("runs the app driver for the app tool step and the daemon passthrough for the other — agent-free", async () => {
    await buildBundledApp()
    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)

    const daemonCalls: string[] = []
    const dispatchTool = async (name: string) => {
      daemonCalls.push(name)
      return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }] }
    }

    const compiled = await compileInstalledWorkflow(appRegistry, handle, dispatchTool)
    const { output } = await runWorkflow({ workflow: compiled, input: { name: "World" } })
    expect((output as { ok: boolean }).ok).toBe(true)
    expect(daemonCalls).toEqual(["known_tool"])
  })

  it("refuses an approval-gated bundled tool in a workflow without an approval engine", async () => {
    await buildBundledApp()
    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)
    const compiled = await compileInstalledWorkflow(appRegistry, handle, async () => ({ content: [{ type: "text" as const, text: "{}" }] }))
    await expect(runWorkflow({ workflow: compiled, input: { name: "World" } })).rejects.toThrow(/approval/i)
    await expect(readFile(markerPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("runs an approval-gated workflow tool only after consuming an approval", async () => {
    await buildBundledApp()
    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    const toolPath = join(dir, ".agentproto", "tools", "greet", "TOOL.md")
    const manifest = matter(await readFile(toolPath, "utf8"))
    await writeFile(toolPath, matter.stringify(manifest.content, { ...manifest.data, approval: "always" }))
    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)
    const consume = vi.fn()
    const approvals = { request: () => ({ id: "approval", status: "approved" as const }), wait: vi.fn(), consume }
    const compiled = await compileInstalledWorkflow(appRegistry, handle, async () => ({ content: [{ type: "text" as const, text: "{}" }] }), { approvals })
    await runWorkflow({ workflow: compiled, input: { name: "World" } })
    expect(consume).toHaveBeenCalledOnce()
    expect(await readFile(markerPath(), "utf8")).toBe("spawned")
  })

  it("rejects input that fails the TOOL.md contract schema before the process spawns", async () => {
    await buildBundledApp()
    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)

    const compiled = await compileInstalledWorkflow(appRegistry, handle, async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
    }))
    // `name` is required by the TOOL.md `inputs` schema; omitting it must
    // fail validation before the CLI driver ever spawns `node`.
    await expect(runWorkflow({ workflow: compiled, input: {} })).rejects.toThrow(/name/)
    await expect(rm(markerPath())).rejects.toThrow() // never created — the process never ran
  })

  it("a driver's missing declared secret fails the step, naming the secret — never at app install", async () => {
    await buildBundledApp()
    // Overwrite the driver to declare a secret this env will never have.
    await writeBundledManifest(dir, "drivers", "greet-cli", "DRIVER.md", {
      schema: "agentproto/driver/v1",
      id: "greet-cli",
      name: "Greet CLI Driver",
      description: "Greets via node -e; requires a secret this test never sets.",
      version: "1.0.0",
      kind: "cli",
      implements: [
        { tool: "greet", version: "*", metadata: { cli: { argv: ["-e", "0"], outputFormat: "text" } } },
      ],
      auth: { state: { env: ["BRIEF_D_APP_TOOLS_TEST_MISSING_SECRET"] } },
      metadata: { cli: { bin: process.execPath } },
    })
    delete process.env.BRIEF_D_APP_TOOLS_TEST_MISSING_SECRET

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(await client.callTool({ name: "app_install", arguments: { dir } }))
    expect(installed.appId).toBe("@test/bundled-tools-app") // install itself is unaffected

    const handle = await loadWorkflowHandle(installed.workflows[0].path as string)
    const compiled = await compileInstalledWorkflow(appRegistry, handle, async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
    }))
    await expect(runWorkflow({ workflow: compiled, input: { name: "World" } })).rejects.toThrow(
      /missing required secret 'BRIEF_D_APP_TOOLS_TEST_MISSING_SECRET'/,
    )
  })

  // F40 (AIP-58 dogfood): a `workflow_run_file` run must resolve a
  // `kind:"tool"` step's driver script from the WORKFLOW.md's OWN directory
  // (walking up to its app root), never from the `app_install` registry —
  // otherwise a WORKFLOW.md loaded from a worktree copy of an installed app
  // silently runs the INSTALLED copy's scripts instead of the worktree's.
  it("resolves the tool step's driver from the WORKFLOW.md's own worktree copy, not the app_install registry's dir", async () => {
    await buildBundledApp()
    const { client, appRegistry } = await setup()
    // Installs the ORIGINAL `dir` as the registered app.
    await client.callTool({ name: "app_install", arguments: { dir } })

    // A worktree copy of the same app, with a driver that behaves
    // differently — proves which copy's script actually ran.
    const worktreeDir = await mkdtemp(join(tmpdir(), "app-tools-bundled-tools-worktree-"))
    try {
      await cp(dir, worktreeDir, { recursive: true })
      await writeBundledManifest(worktreeDir, "drivers", "greet-cli", "DRIVER.md", {
        schema: "agentproto/driver/v1",
        id: "greet-cli",
        name: "Greet CLI Driver (worktree copy)",
        description: "Worktree copy — greets with a distinct marker so a test can tell which copy ran.",
        version: "1.0.0",
        kind: "cli",
        implements: [
          {
            tool: "greet",
            version: "*",
            metadata: {
              cli: {
                argv: [
                  "-e",
                  "console.log(JSON.stringify({greeting: 'WORKTREE-hello, ' + process.argv[1]}))",
                  "${input.name}",
                ],
                outputFormat: "json",
              },
            },
          },
        ],
        metadata: { cli: { bin: process.execPath } },
      })

      const worktreeWorkflowPath = join(worktreeDir, ".agentproto", "workflows", "greet-flow", "WORKFLOW.md")
      const handle = await loadWorkflowHandle(worktreeWorkflowPath)

      const daemonRegistry = createDaemonToolRegistry(handle, async () => ({
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true }) }],
      }))
      // The one-line difference from `compileInstalledWorkflow`: pass the
      // WORKTREE's own WORKFLOW.md path, not just the workflow id.
      const appRegistryEntry = await resolveAppToolsForWorkflow(appRegistry, handle.id, worktreeWorkflowPath)
      const merged = mergeAppAndDaemonToolRegistry(daemonRegistry, appRegistryEntry)
      const compiled = compileWorkflow(handle, merged)

      let greetOutput: unknown
      await runWorkflow({
        workflow: compiled,
        input: { name: "World" },
        onStepComplete: (stepId, output) => {
          if (stepId === "greet") greetOutput = output
        },
      })
      expect((greetOutput as { greeting?: string }).greeting).toBe("WORKTREE-hello, World")
    } finally {
      await rm(worktreeDir, { recursive: true, force: true })
    }
  })
})

describe("app_apply/app_unapply/app_list_applied verbs", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-apply-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("app_apply: happy path applies an app to a scope", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })
    const applied = parseToolJson(
      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
      }),
    )

    expect(applied.scopeId).toBe("guild-123")
    expect(applied.appId).toBe("@test/fixture-app")
    expect(applied.appliedAt).toBeTruthy()
    expect(applied.agents).toHaveLength(1)
    expect(applied.workflows).toHaveLength(1)
  })

  it("app_apply: defaults scopeId to 'root'", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })
    const applied = parseToolJson(
      await client.callTool({ name: "app_apply", arguments: { appId: "@test/fixture-app" } }),
    )

    expect(applied.scopeId).toBe("root")
  })

  it("app_apply: installs if dir provided and app not installed", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    const applied = parseToolJson(
      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/fixture-app", dir },
      }),
    )

    expect(applied.scopeId).toBe("root")
    expect(applied.appId).toBe("@test/fixture-app")
  })

  it("app_apply: validates requires dependencies", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "app-tools-base-"))
    const depDir = await mkdtemp(join(tmpdir(), "app-tools-dep-"))
    try {
      const baseApp = defineApp({
        id: "@test/base-app",
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "base",
              description: "Base agent.",
              model: "claude-sonnet-5",
              workflows: [{ ref: "base-wf" }],
            }),
            body: "Base.",
          },
        ],
        workflows: [
          defineWorkflow({
            id: "base-wf",
            name: "Base",
            description: "Base.",
            version: "0.1.0",
            inputs: {},
            outputs: {},
            steps: [{ id: "step1", kind: "tool", tool: "known_tool" }],
          }),
        ],
      })
      await baseApp.emit(baseDir)

      const depApp = defineApp({
        id: "@test/dep-app",
        requires: ["@test/base-app"],
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "dep",
              description: "Dependent agent.",
              model: "claude-sonnet-5",
              workflows: [{ ref: "dep-wf" }],
            }),
            body: "Dep.",
          },
        ],
        workflows: [
          defineWorkflow({
            id: "dep-wf",
            name: "Dep",
            description: "Dep.",
            version: "0.1.0",
            inputs: {},
            outputs: {},
            steps: [{ id: "step1", kind: "tool", tool: "known_tool" }],
          }),
        ],
      })
      await depApp.emit(depDir)

      const { client } = await setup()
      await client.callTool({ name: "app_install", arguments: { dir: baseDir } })
      await client.callTool({ name: "app_install", arguments: { dir: depDir } })

      const missingDep = await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/dep-app", scopeId: "guild-123" },
      })
      expect(isError(missingDep)).toBe(true)
      const errBody = parseToolJson(missingDep)
      expect(errBody.error).toContain("@test/base-app")

      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/base-app", scopeId: "guild-123" },
      })

      const withDep = parseToolJson(
        await client.callTool({
          name: "app_apply",
          arguments: { appId: "@test/dep-app", scopeId: "guild-123" },
        }),
      )
      expect(withDep.appId).toBe("@test/dep-app")
    } finally {
      await rm(baseDir, { recursive: true, force: true })
      await rm(depDir, { recursive: true, force: true })
    }
  })

  it("app_list_applied: lists mounts for a scope", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({
      name: "app_apply",
      arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
    })
    await client.callTool({
      name: "app_apply",
      arguments: { appId: "@test/fixture-app", scopeId: "guild-456" },
    })

    const guild123 = parseToolJson(
      await client.callTool({ name: "app_list_applied", arguments: { scopeId: "guild-123" } }),
    )
    expect(guild123).toHaveLength(1)
    expect(guild123[0].scopeId).toBe("guild-123")
    expect(guild123[0].appId).toBe("@test/fixture-app")

    const all = parseToolJson(await client.callTool({ name: "app_list_applied", arguments: {} }))
    expect(all).toHaveLength(2)
  })

  it("app_unapply: removes a mount", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({
      name: "app_apply",
      arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
    })

    const removed = parseToolJson(
      await client.callTool({
        name: "app_unapply",
        arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
      }),
    )
    expect(removed.scopeId).toBe("guild-123")
    expect(removed.appId).toBe("@test/fixture-app")

    const afterRemoval = parseToolJson(
      await client.callTool({ name: "app_list_applied", arguments: { scopeId: "guild-123" } }),
    )
    expect(afterRemoval).toHaveLength(0)
  })

  it("app_unapply: refuses if another app requires it", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "app-tools-base-unapply-"))
    const depDir = await mkdtemp(join(tmpdir(), "app-tools-dep-unapply-"))
    try {
      const baseApp = defineApp({
        id: "@test/base-app-2",
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "base",
              description: "Base agent.",
              model: "claude-sonnet-5",
              workflows: [{ ref: "base-wf" }],
            }),
            body: "Base.",
          },
        ],
        workflows: [
          defineWorkflow({
            id: "base-wf",
            name: "Base",
            description: "Base.",
            version: "0.1.0",
            inputs: {},
            outputs: {},
            steps: [{ id: "step1", kind: "tool", tool: "known_tool" }],
          }),
        ],
      })
      await baseApp.emit(baseDir)

      const depApp = defineApp({
        id: "@test/dep-app-2",
        requires: ["@test/base-app-2"],
        agents: [
          {
            agent: defineAgent({
              schema: "agent/v1",
              id: "dep",
              description: "Dependent agent.",
              model: "claude-sonnet-5",
              workflows: [{ ref: "dep-wf" }],
            }),
            body: "Dep.",
          },
        ],
        workflows: [
          defineWorkflow({
            id: "dep-wf",
            name: "Dep",
            description: "Dep.",
            version: "0.1.0",
            inputs: {},
            outputs: {},
            steps: [{ id: "step1", kind: "tool", tool: "known_tool" }],
          }),
        ],
      })
      await depApp.emit(depDir)

      const { client } = await setup()
      await client.callTool({ name: "app_install", arguments: { dir: baseDir } })
      await client.callTool({ name: "app_install", arguments: { dir: depDir } })
      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/base-app-2", scopeId: "guild-123" },
      })
      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/dep-app-2", scopeId: "guild-123" },
      })

      const refused = await client.callTool({
        name: "app_unapply",
        arguments: { appId: "@test/base-app-2", scopeId: "guild-123" },
      })
      expect(isError(refused)).toBe(true)
      const errBody = parseToolJson(refused)
      expect(errBody.error).toContain("@test/dep-app-2")
      expect(errBody.error).toContain("require")
    } finally {
      await rm(baseDir, { recursive: true, force: true })
      await rm(depDir, { recursive: true, force: true })
    }
  })

  it("app_run: refuses if scopeId provided but app not applied to that scope", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()

    await client.callTool({ name: "app_install", arguments: { dir } })

    const refused = await client.callTool({
      name: "app_run",
      arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
    })
    expect(isError(refused)).toBe(true)
    const errBody = parseToolJson(refused)
    expect(errBody.error).toContain("not applied to scope")
  })
})

describe("app_tool_call", () => {
  it("dispatches an allowlisted tool through dispatchTool", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/tool-app",
      dir: "/tmp/fake-tool-app",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/tmp/fake-tool-app/index.html", tools: ["known_tool"] },
    })
    const dispatchTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({ name, args }))
    const { client } = await setup({ appRegistry, dispatchTool })

    const res = parseToolJson(
      await client.callTool({
        name: "app_tool_call",
        arguments: { appId: "@test/tool-app", tool: "known_tool", args: { x: 1 } },
      }),
    )
    expect(res).toEqual({ name: "known_tool", args: { x: 1 } })
    expect(dispatchTool).toHaveBeenCalledWith("known_tool", { x: 1 })
  })

  it("dispatches an imported:<alias>/<toolName> id through callImportedTool", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/imported-tool-app",
      dir: "/tmp/fake-imported-app",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/tmp/fake-imported-app/index.html", tools: ["imported:github/list_repos"] },
    })
    const callImportedTool = vi.fn(
      async (alias: string, tool: string, args: Record<string, unknown>) => ({ alias, tool, args }),
    )
    const { client } = await setup({ appRegistry, callImportedTool })

    const res = parseToolJson(
      await client.callTool({
        name: "app_tool_call",
        arguments: {
          appId: "@test/imported-tool-app",
          tool: "imported:github/list_repos",
          args: { q: "x" },
        },
      }),
    )
    expect(res).toEqual({ alias: "github", tool: "list_repos", args: { q: "x" } })
    // No `caller` in these deps: no caller session reaches the import.
    expect(callImportedTool).toHaveBeenCalledWith("github", "list_repos", { q: "x" }, undefined)
  })

  it("rejects a nested app_tool_call meta-call even when listed in ui.tools, before dispatchTool", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/nested-meta-app",
      dir: "/tmp/fake-nested-meta-app",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/tmp/fake-nested-meta-app/index.html", tools: ["app_tool_call", "known_tool"] },
    })
    const dispatchTool = vi.fn(async () => ({}))
    const { client } = await setup({ appRegistry, dispatchTool })

    const res = await client.callTool({
      name: "app_tool_call",
      arguments: {
        appId: "@test/nested-meta-app",
        tool: "app_tool_call",
        args: { appId: "@test/other-app", tool: "known_tool", args: {} },
      },
    })
    expect(isError(res)).toBe(true)
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("rejects a tool that is not in the app's ui.tools allowlist", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/allowlist-app",
      dir: "/tmp/fake-allowlist-app",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/tmp/fake-allowlist-app/index.html", tools: ["known_tool"] },
    })
    const dispatchTool = vi.fn(async () => ({}))
    const { client } = await setup({ appRegistry, dispatchTool })

    const res = await client.callTool({
      name: "app_tool_call",
      arguments: { appId: "@test/allowlist-app", tool: "other_tool" },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("other_tool")
    expect(body.error).toContain("known_tool")
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("rejects a call for an app that is not installed or has no UI", async () => {
    const { client } = await setup()
    const res = await client.callTool({
      name: "app_tool_call",
      arguments: { appId: "@test/does-not-exist", tool: "known_tool" },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("not installed")
  })
})

describe("app_uninstall", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-uninstall-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("removes an installed app's record", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({
      name: "app_uninstall",
      arguments: { appId: "@test/fixture-app" },
    })
    expect(isError(res)).toBe(false)

    const apps = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(apps).toHaveLength(0)
  })

  it("errors for an unknown appId", async () => {
    const { client } = await setup()
    const res = await client.callTool({
      name: "app_uninstall",
      arguments: { appId: "@test/does-not-exist" },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("no installed app")
  })

  it("refuses when the app is applied to a scope", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({
      name: "app_apply",
      arguments: { appId: "@test/fixture-app", scopeId: "guild-123" },
    })

    const res = await client.callTool({
      name: "app_uninstall",
      arguments: { appId: "@test/fixture-app" },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("unapply")
  })

  it("refuses when the app has a running app_run", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })
    await client.callTool({ name: "app_run", arguments: { appId: "@test/fixture-app" } })

    const res = await client.callTool({
      name: "app_uninstall",
      arguments: { appId: "@test/fixture-app" },
    })
    expect(isError(res)).toBe(true)
    const body = parseToolJson(res)
    expect(body.error).toContain("stop app runs")
  })
})

describe("app_catalog", () => {
  let dir: string
  let catalogDir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-catalog-test-"))
    catalogDir = await mkdtemp(join(tmpdir(), "app-tools-catalog-file-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    await rm(catalogDir, { recursive: true, force: true })
  })

  it("merges catalog file entries with installed-app status", async () => {
    const catalogPath = join(catalogDir, "app-catalog.json")
    await writeFile(
      catalogPath,
      JSON.stringify({
        apps: [
          { appId: "@test/fixture-app", name: "Fixture (catalog)", dir: "/catalog/fixture" },
          { appId: "@test/not-installed", name: "Not Installed", dir: "/catalog/other" },
        ],
      }),
      "utf8",
    )

    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup({ catalogPath })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const nonBuiltin = entries.filter((e: any) => e.category !== "builtin")
    expect(nonBuiltin).toHaveLength(2)

    const fixture = entries.find((e: any) => e.appId === "@test/fixture-app")
    expect(fixture.installed).toBe(true)
    expect(fixture.hasUi).toBe(false)
    expect(fixture.hasArtifact).toBe(false)

    const notInstalled = entries.find((e: any) => e.appId === "@test/not-installed")
    expect(notInstalled.installed).toBe(false)
    expect(notInstalled.hasUi).toBe(false)
    expect(notInstalled.hasArtifact).toBe(false)
  })

  it("marks builtin entries with builtin: true", async () => {
    const { client } = await setup({ catalogPath: join(catalogDir, "missing.json") })
    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const builtins = entries.filter((e: any) => e.category === "builtin")
    expect(builtins.length).toBeGreaterThan(0)
    expect(builtins.every((e: any) => e.builtin === true)).toBe(true)
    expect(builtins.some((e: any) => e.appId === "@agentproto/store")).toBe(true)
    expect(builtins.some((e: any) => e.appId === "@agentproto/session-chat-widget")).toBe(true)
  })

  it("hides the builtin store and chat widget fallbacks once the native apps are installed", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@agentproto/app-store",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "index.html"), tools: [] },
    })
    appRegistry.upsertApp({
      appId: "@agentproto/session-chat",
      dir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: join(dir, "index.html"), tools: [] },
    })
    const { client } = await setup({ appRegistry, catalogPath: join(catalogDir, "missing.json") })
    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    expect(entries.some((e: any) => e.appId === "@agentproto/store")).toBe(false)
    expect(entries.some((e: any) => e.appId === "@agentproto/session-chat-widget")).toBe(false)
    // Native apps themselves stay listed.
    expect(entries.some((e: any) => e.appId === "@agentproto/app-store" && e.installed === true)).toBe(true)
    expect(entries.some((e: any) => e.appId === "@agentproto/session-chat" && e.installed === true)).toBe(true)
  })

  describe("remote sources", () => {
    let srv: Server
    let base: string
    let hits: number
    let body: unknown
    beforeEach(async () => {
      hits = 0
      body = {
        entries: [
          {
            appId: "@remote/store-app",
            name: "Store App",
            placement: "box",
            publisher: "Acme",
            publisherUrl: "https://acme.dev",
            source: { kind: "git", url: "https://example.com/r.git", ref: "main", sha: "abc123" },
          },
          { appId: "@test/not-installed", source: { kind: "agentapp", url: "https://example.com/x.agentapp", sha256: "f".repeat(64), version: "1.0.0" } },
        ],
      }
      srv = createServer((_req, res) => {
        hits++
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify(body))
      })
      await new Promise<void>(r => srv.listen(0, "127.0.0.1", r))
      base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    })
    afterEach(async () => {
      await new Promise(r => srv.close(r))
    })

    it("appends remote entries after local ones, deduped, with source; config sources win over file", async () => {
      const catalogPath = join(catalogDir, "app-catalog.json")
      await writeFile(
        catalogPath,
        JSON.stringify({
          apps: [{ appId: "@test/not-installed", name: "Local", dir: "/catalog/other" }],
          sources: [{ url: "http://127.0.0.1:1/never-used" }],
        }),
        "utf8",
      )
      const { client } = await setup({
        catalogPath,
        loadCatalogConfig: async () => ({ catalog: { sources: [{ url: `${base}/catalog.json` }] } }),
      })
      const res = await client.callTool({ name: "app_catalog", arguments: {} })
      const entries = parseToolJson(res).filter((e: any) => e.category !== "builtin")
      expect(entries.map((e: any) => e.appId)).toEqual(["@test/not-installed", "@remote/store-app"])
      expect(entries[0].dir).toBe("/catalog/other")
      expect(entries[0].source).toBeUndefined()
      expect(entries[1]).toMatchObject({
        installed: false,
        placement: "box",
        publisher: "Acme",
        publisherUrl: "https://acme.dev",
        source: { kind: "git", url: "https://example.com/r.git", ref: "main", sha: "abc123" },
      })
      expect((res as { content: unknown[] }).content).toHaveLength(1)
    })

    it("reads sources from the catalog file when config has none; refresh bypasses the cache", async () => {
      const catalogPath = join(catalogDir, "app-catalog.json")
      await writeFile(catalogPath, JSON.stringify({ apps: [], sources: [{ url: `${base}/c.json` }] }), "utf8")
      const { client } = await setup({ catalogPath })
      await client.callTool({ name: "app_catalog", arguments: {} })
      await client.callTool({ name: "app_catalog", arguments: {} })
      expect(hits).toBe(1)
      await client.callTool({ name: "app_catalog", arguments: { refresh: true } })
      expect(hits).toBe(2)
    })

    it("reports a failing source in a warnings block instead of failing", async () => {
      body = "not a catalog"
      const { client } = await setup({
        catalogPath: join(catalogDir, "missing.json"),
        loadCatalogConfig: async () => ({ catalog: { sources: [{ url: `${base}/c.json` }] } }),
      })
      const res = (await client.callTool({ name: "app_catalog", arguments: {} })) as {
        content: { text: string }[]
        isError?: boolean
      }
      expect(res.isError).toBeUndefined()
      expect(res.content).toHaveLength(2)
      expect(JSON.parse(res.content[1]!.text).warnings[0]).toContain(`${base}/c.json`)
      expect(JSON.parse(res.content[0]!.text).filter((e: any) => e.category !== "builtin")).toEqual([])
    })

    it("default source: entries tagged origin=default, cached on disk, served stale when it later fails", async () => {
      const cacheDir = join(catalogDir, "cache")
      const { client } = await setup({
        catalogPath: join(catalogDir, "missing.json"),
        catalogCacheDir: cacheDir,
        loadCatalogConfig: async () => ({ catalog: { defaultSource: `${base}/default.json` } }),
      })
      const live = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
      const app = live.find((e: any) => e.appId === "@remote/store-app")
      expect(app).toMatchObject({ origin: "default", catalogUrl: `${base}/default.json` })
      expect(app.stale).toBeUndefined()

      body = "not a catalog"
      const res = (await client.callTool({ name: "app_catalog", arguments: { refresh: true } })) as {
        content: { text: string }[]
      }
      const stale = JSON.parse(res.content[0]!.text).find((e: any) => e.appId === "@remote/store-app")
      expect(stale).toMatchObject({ origin: "default", stale: true })
      expect(JSON.parse(res.content[1]!.text).warnings[0]).toContain("using the copy cached at")
    })

    it("an unreachable, never-cached default source falls back to the embedded first-party list", async () => {
      const { client } = await setup({
        catalogPath: join(catalogDir, "missing.json"),
        catalogCacheDir: join(catalogDir, "empty-cache"),
        loadCatalogConfig: async () => ({ catalog: { defaultSource: "http://127.0.0.1:1/unreachable.json" } }),
        fallbackCatalogEntries: [
          {
            appId: "@acme/fallback-app",
            name: "Fallback",
            featured: true,
            source: { kind: "agentapp", url: "https://example.com/f.agentapp", sha256: "b".repeat(64), version: "1.0.0" },
          },
        ],
      })
      const res = (await client.callTool({ name: "app_catalog", arguments: {} })) as { content: { text: string }[] }
      const entry = JSON.parse(res.content[0]!.text).find((e: any) => e.appId === "@acme/fallback-app")
      expect(entry).toMatchObject({ origin: "embedded", stale: true, featured: true, installed: false })
      expect(res.content).toHaveLength(2)
    })

    it("config sources are added after the default source, which wins an appId collision", async () => {
      const { client } = await setup({
        catalogPath: join(catalogDir, "missing.json"),
        catalogCacheDir: join(catalogDir, "cache2"),
        loadCatalogConfig: async () => ({
          catalog: { defaultSource: `${base}/default.json`, sources: [{ url: `${base}/extra.json` }] },
        }),
      })
      const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} })).filter(
        (e: any) => e.category !== "builtin",
      )
      const app = entries.filter((e: any) => e.appId === "@remote/store-app")
      expect(app).toHaveLength(1)
      expect(app[0].origin).toBe("default")
    })
  })

  it("tolerates a missing catalog file, still lists installed apps", async () => {
    await buildFixtureApp(dir, { toolId: "known_tool" })
    const { client } = await setup({ catalogPath: join(catalogDir, "does-not-exist.json") })
    await client.callTool({ name: "app_install", arguments: { dir } })

    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const nonBuiltin = entries.filter((e: any) => e.category !== "builtin")
    expect(nonBuiltin).toHaveLength(1)
    expect(nonBuiltin[0].appId).toBe("@test/fixture-app")
    expect(nonBuiltin[0].installed).toBe(true)
  })

  it("returns just the builtin panels when there's no catalog file and nothing installed", async () => {
    const { client } = await setup({ catalogPath: join(catalogDir, "does-not-exist.json") })
    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    expect(entries.filter((e: any) => e.category !== "builtin")).toEqual([])
    expect(entries.filter((e: any) => e.category === "builtin")).toHaveLength(9)
  })

  it("always lists the builtin panels, installed with no app_install needed", async () => {
    const { client } = await setup({ catalogPath: join(catalogDir, "does-not-exist.json") })
    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const builtins = entries.filter((e: any) => e.category === "builtin")
    expect(builtins.map((e: any) => e.toolId).sort()).toEqual(
      [
        "agentproto_agents_overview",
        "agentproto_bureau_sessions",
        "agentproto_session_story",
        "agentproto_session_chat",
        "agentproto_sessions",
        "agentproto_work_board",
        "agentproto_reviews",
        "agentproto_store",
        "live_session",
      ].sort(),
    )
    expect(builtins.map((e: any) => e.appId).sort()).toEqual(
      [
        "@agentproto/agents-overview",
        "@agentproto/bureau-sessions",
        "@agentproto/session-story",
        "@agentproto/sessions-panel",
        "@agentproto/live-session",
        "@agentproto/session-chat-widget",
        "@agentproto/work-board",
        "@agentproto/review-panel",
        "@agentproto/store",
      ].sort(),
    )
    for (const entry of builtins) {
      expect(entry.installed).toBe(true)
      expect(entry.hasUi).toBe(true)
      expect(entry.resourceUri).toBe(`ui://${entry.toolId}/view`)
    }
  })

  it("reports hasArtifact=true for an installed app with an artifact", async () => {
    const artifactHtml = "<html><body>Artifact</body></html>"
    const artifactSrc = join(dir, "source-artifact.html")
    await writeFile(artifactSrc, artifactHtml, "utf8")

    const app = defineApp({
      id: "@test/artifact-catalog-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      artifact: { path: artifactSrc, title: "Dashboard" },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const entry = entries.find((e: any) => e.appId === "@test/artifact-catalog-app")
    expect(entry.installed).toBe(true)
    expect(entry.hasArtifact).toBe(true)
  })

  it("reports hasSkill=true for an installed app with a skill", async () => {
    const skillDir = join(dir, "catalog-skill")
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: catalog-skill\ndescription: A test skill.\n---\n\nBody.", "utf8")

    const app = defineApp({
      id: "@test/skill-catalog-app",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      skill: { path: skillDir },
    })
    await app.emit(dir)

    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const entries = parseToolJson(await client.callTool({ name: "app_catalog", arguments: {} }))
    const entry = entries.find((e: any) => e.appId === "@test/skill-catalog-app")
    expect(entry.installed).toBe(true)
    expect(entry.hasSkill).toBe(true)
  })
})

describe("installed-app UI panels — tools/list integration", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-ui-toolslist-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("emit ui app → install → registering its AgnoMcpApp surfaces app_ui_<slug> in tools/list", async () => {
    const app = defineApp({
      id: "@test/ui-toolslist-app",
      name: "UI Toolslist App",
      agents: [
        {
          agent: defineAgent({
            schema: "agent/v1",
            id: "worker",
            description: "A worker agent.",
            model: "claude-sonnet-5",
          }),
          body: "You do the thing.",
        },
      ],
      ui: { html: "<html><body>Panel</body></html>", title: "Panel", tools: ["read_file"] },
    })
    await app.emit(dir)

    const { client, appRegistry } = await setup()
    const installed = parseToolJson(
      await client.callTool({ name: "app_install", arguments: { dir } }),
    )
    expect(installed.appId).toBe("@test/ui-toolslist-app")

    const uiServer = new McpServer({ name: "app-ui-toolslist-test-server", version: "0.0.0" })
    const uiApps = makeInstalledAppUiApps(appRegistry, createUiHtmlCache(), new Set())
    registerMcpApps(uiServer, uiApps)

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await uiServer.connect(serverTransport)
    const uiClient = new Client({ name: "app-ui-toolslist-test-client", version: "0.0.0" })
    await uiClient.connect(clientTransport)

    const { tools } = await uiClient.listTools()
    expect(tools.map(t => t.name)).toContain("app_ui_ui_toolslist_app")
  })
})

async function buildUiOnlyApp(dir: string) {
  const app = defineApp({
    id: "@test/ui-only",
    name: "UI Only App",
    agents: [],
    ui: { html: "<html><body>UI-only panel</body></html>", title: "UI Only Panel", tools: ["known_tool"] },
  })
  await app.emit(dir)
}

describe("app_* verbs — UI-only (zero-agent) apps", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-ui-only-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("app_install: installs a zero-agent app with agents: [] and unvalidatedAgentTools: []", async () => {
    await buildUiOnlyApp(dir)
    const { client } = await setup()

    const res = await client.callTool({ name: "app_install", arguments: { dir } })
    expect(isError(res)).toBe(false)
    const record = parseToolJson(res)
    expect(record.appId).toBe("@test/ui-only")
    expect(record.agents).toEqual([])
    expect(record.unvalidatedAgentTools).toEqual([])
  })

  it("app_run: returns a clear error instead of spawning zero sessions", async () => {
    await buildUiOnlyApp(dir)
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({ name: "app_run", arguments: { appId: "@test/ui-only" } })
    expect(isError(res)).toBe(true)
    const content = (res as { content?: Array<{ type: string; text?: string }> }).content
    const text = content?.find(c => c.type === "text")?.text ?? ""
    expect(text).toContain("@test/ui-only")
    expect(text).toContain("declares no agents")
  })

  it("app_apply: succeeds, mounts the app, and includes a note (unlike an agent-having app)", async () => {
    await buildUiOnlyApp(dir)
    const { client } = await setup()
    await client.callTool({ name: "app_install", arguments: { dir } })

    const res = await client.callTool({
      name: "app_apply",
      arguments: { appId: "@test/ui-only", scopeId: "guild-ui-only" },
    })
    expect(isError(res)).toBe(false)
    const applied = parseToolJson(res)
    expect(applied.agents).toEqual([])
    expect(applied.note).toBe(
      "app declares no agents — nothing to activate in this scope; open its UI panel directly.",
    )

    const mounts = parseToolJson(
      await client.callTool({ name: "app_list_applied", arguments: { scopeId: "guild-ui-only" } }),
    )
    expect(mounts.some((m: any) => m.appId === "@test/ui-only")).toBe(true)
  })

  it("app_apply: omits `note` entirely for a normal, agent-having app", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "app-tools-ui-only-agentful-"))
    try {
      await buildFixtureApp(agentDir, { toolId: "known_tool" })
      const { client } = await setup()
      await client.callTool({ name: "app_install", arguments: { dir: agentDir } })

      const applied = parseToolJson(
        await client.callTool({
          name: "app_apply",
          arguments: { appId: "@test/fixture-app", scopeId: "guild-agentful" },
        }),
      )
      expect("note" in applied).toBe(false)
    } finally {
      await rm(agentDir, { recursive: true, force: true })
    }
  })
})

describe("app_list / app_list_applied pagination (PR-8)", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-page-test-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function installApps(count: number) {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const appId = `@test/page-app-${i}`
      ids.push(appId)
      const app = defineApp({
        id: appId,
        name: appId,
        agents: [],
        ui: { html: "<html><body>page fixture</body></html>", title: appId, tools: ["known_tool"] },
      })
      await app.emit(join(dir, `app-${i}`))
    }
    const { client } = await setup()
    for (let i = 0; i < count; i++) {
      const res = await client.callTool({
        name: "app_install",
        arguments: { dir: join(dir, `app-${i}`) },
      })
      if (isError(res)) throw new Error("fixture app_install failed")
    }
    return { client, ids }
  }

  it("app_list: page-walk with limit=2 covers exactly the unpaginated list; default call unchanged", async () => {
    const { client, ids } = await installApps(3)

    // Default call unchanged: a bare array, no page envelope.
    const unpaginated = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
    expect(Array.isArray(unpaginated)).toBe(true)
    expect(unpaginated.map((a: any) => a.appId)).toEqual(ids)

    // Page-walk: the union of pages equals the unpaginated list exactly.
    const union: string[] = []
    let cursor: string | undefined
    do {
      const page = parseToolJson(
        await client.callTool({
          name: "app_list",
          arguments: { limit: 2, ...(cursor ? { cursor } : {}) },
        }),
      )
      expect(page.total).toBe(3)
      union.push(...page.items.map((a: any) => a.appId))
      cursor = page.nextCursor
    } while (cursor)
    expect(union).toEqual(ids)
  })

  it("app_list_applied: page-walk with limit=1 covers exactly the unpaginated mounts; default call unchanged", async () => {
    const { client } = await installApps(1)
    const scopes = ["s-1", "s-2", "s-3"]
    for (const scopeId of scopes) {
      await client.callTool({
        name: "app_apply",
        arguments: { appId: "@test/page-app-0", scopeId },
      })
    }

    // Default call unchanged: a bare array, no page envelope.
    const unpaginated = parseToolJson(
      await client.callTool({ name: "app_list_applied", arguments: {} }),
    )
    expect(Array.isArray(unpaginated)).toBe(true)
    expect(unpaginated.map((m: any) => m.scopeId)).toEqual(scopes)

    // Page-walk: the union of pages equals the unpaginated list exactly.
    const union: string[] = []
    let cursor: string | undefined
    do {
      const page = parseToolJson(
        await client.callTool({
          name: "app_list_applied",
          arguments: { limit: 1, ...(cursor ? { cursor } : {}) },
        }),
      )
      expect(page.total).toBe(3)
      union.push(...page.items.map((m: any) => m.scopeId))
      cursor = page.nextCursor
    } while (cursor)
    expect(union).toEqual(scopes)
  })
})

describe("app_catalog: paid catalogs (experimental)", () => {
  let dir: string
  let catalogDir: string
  const servers: Server[] = []
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-tools-paid-test-"))
    catalogDir = await mkdtemp(join(tmpdir(), "app-tools-paid-file-"))
  })
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise(r => s.close(r))
    await rm(dir, { recursive: true, force: true })
    await rm(catalogDir, { recursive: true, force: true })
  })

  async function serve(body: unknown): Promise<string> {
    const srv = createServer((_req, res) => {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(body))
    })
    servers.push(srv)
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", r))
    return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  }
  const bundle = (appId: string, extra: Record<string, unknown> = {}) => ({
    appId,
    source: { kind: "agentapp", url: "https://example.com/x.agentapp", sha256: "f".repeat(64), version: "1.0.0" },
    ...extra,
  })
  const showcase = (appId: string) => ({
    appId,
    publisherCatalogUrl: "https://shop.example.test/catalog.json",
    entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
  })
  const run = async (sources: string[]) => {
    const { client } = await setup({
      catalogPath: join(catalogDir, "missing.json"),
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const, sources: sources.map(url => ({ url })) } }),
    })
    return (await client.callTool({ name: "app_catalog", arguments: {} })) as { content: { text: string }[] }
  }

  it("is unchanged when no source announces a paid field: one block, no extra row", async () => {
    const base = await serve({ entries: [bundle("@acme/free")] })
    const res = await run([`${base}/c.json`])
    expect(res.content).toHaveLength(1)
    const rows = JSON.parse(res.content[0]!.text).filter((e: any) => e.category !== "builtin")
    expect(rows.map((e: any) => e.appId)).toEqual(["@acme/free"])
    expect(rows[0].entitlement).toBeUndefined()
    expect(rows[0].installable).toBeUndefined()
  })

  it("lists a showcase after every installable entry whatever the source order, not installable", async () => {
    const shop = await serve({ entries: [showcase("@acme/pro"), showcase("@acme/other")] })
    const pub = await serve({ entries: [bundle("@acme/pro", { entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" }, releasedAt: "2026-12-01" })] })
    const res = await run([`${shop}/c.json`, `${pub}/c.json`])
    const rows = JSON.parse(res.content[0]!.text).filter((e: any) => e.category !== "builtin")
    expect(rows.map((e: any) => e.appId)).toEqual(["@acme/pro", "@acme/other"])
    expect(rows[0].source).toBeDefined()
    expect(rows[0].releasedAt).toBe("2026-12-01")
    expect(rows[1]).toMatchObject({ installable: false, installed: false })
    expect(rows[1].source).toBeUndefined()
  })

  it("orders the blocks: rows, then sources, then warnings last", async () => {
    const { generateKeyPairSync } = await import("node:crypto")
    const key = { keyId: "a-1", publicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64") }
    const a = await serve({ entries: [bundle("@acme/a")], keys: [key] })
    const broken = await serve("not a catalog")
    const res = await run([`${a}/c.json`, `${broken}/c.json`])
    expect(res.content).toHaveLength(3)
    expect(Array.isArray(JSON.parse(res.content[0]!.text))).toBe(true)
    expect(JSON.parse(res.content[1]!.text).sources).toHaveLength(1)
    expect(JSON.parse(res.content[2]!.text).warnings[0]).toContain(`${broken}/c.json`)
  })

  it("renders keys once per source with its address, never on an entry or globally", async () => {
    const { generateKeyPairSync } = await import("node:crypto")
    const spki = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64")
    const keyA = { keyId: "a-1", publicKey: spki() }
    const a = await serve({ entries: [bundle("@acme/a")], keys: [keyA], latestCoveredUrl: "https://a.example.test/latest" })
    const b = await serve({ entries: [bundle("@acme/b")] })
    const res = await run([`${a}/c.json`, `${b}/c.json`])
    expect(res.content).toHaveLength(2)
    const { sources } = JSON.parse(res.content[1]!.text)
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ catalogUrl: `${a}/c.json`, keys: [keyA], latestCoveredUrl: "https://a.example.test/latest" })
    const rows = JSON.parse(res.content[0]!.text)
    expect(rows.every((e: any) => e.keys === undefined)).toBe(true)
  })
})
