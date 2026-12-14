/**
 * AIP-53 markers + availability guard (lot A4): the root marker
 * (`.agentproto-data-root.json`, created only by `initDataRoot` behind
 * `agentproto app data init-root`), the app marker
 * (`.agentproto-app-data.json`, written at first initialization), and the
 * single guard `assertAppDataAvailable` wired into every entry point:
 * `app_run`, `app_call`, `app_tool_call` (the UI bridge shared by the MCP
 * verb and the HTTP twin), `app_data_*`, the state ledger's read and write,
 * and the service-owner ensurer. Every refusal test asserts the error code
 * AND that no file or directory was created; a restored marker brings the
 * app back with no reinstall.
 *
 * The roots live in the suite's own temp fixtures: the forbidden-locations
 * control's temp roots are narrowed package-wide (vitest.setup.ts), so a
 * fixture under os.tmpdir() is a legal data root here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import matter from "gray-matter"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"

import {
  APP_DATA_MARKER_FILE,
  APP_DATA_ROOT_MARKER_FILE,
  initDataRoot,
  readAppDataMarkerAt,
  readDataRootMarkerAt,
} from "../apps/data-markers.js"
import { assertAppDataAvailable, auditAppDataAvailability, registerAppDataTools } from "../apps/data.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import {
  buildAppServiceEnsurer,
  createAppDataAvailabilitySweep,
  performAppCall,
  performAppToolCall,
  performInstall,
  registerAppTools,
} from "../apps/tools.js"
import { createAppRegistry, type AppRegistry, type InstalledApp } from "../apps/registry.js"
import { createAppServiceStore, type SpawnServiceOwner } from "../apps/services.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const APP_ID = "@t/marked-app"

// The data plan is process-global: every harness call points it at its own
// fixture root, so reset it after each test for whatever comes next.
afterEach(() => {
  resetAppDataPlan()
})

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true

/** A one-agent app, the same shape the app-tools suite installs. */
async function emitSoloApp(id: string, appDir: string): Promise<void> {
  const app = defineApp({
    id,
    name: "Marked App",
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
  })
  await app.emit(appDir)
}

/** Every path under `root`, relative - the "nothing was created" probe. */
async function tree(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (rel: string): Promise<void> => {
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = rel === "" ? e.name : `${rel}/${e.name}`
      out.push(child)
      if (e.isDirectory()) await walk(child)
    }
  }
  await walk("")
  return out
}

function fakeStartSession() {
  return vi.fn(async (_opts: Record<string, unknown>) => ({
    sessionId: "adapter_markers_test",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  }))
}

/** The shared harness: a marked root, an emitted app installed on it, and a
 *  real McpServer with both tool families registered. `install()` runs the
 *  real performInstall so the record's init state is production-shaped. */
async function harness(opts: { root: string; appDir: string; configurePlan?: boolean }) {
  await emitSoloApp(APP_ID, opts.appDir)
  // The data plan points at this suite's own fixture root, so the installs
  // resolve their data dir under it (level 4: <root>/<encoded id>) instead
  // of the default ~/.agentproto/app-data. resetAppDataPlan in the file's
  // afterEach restores the process-global plan for other suites. A test for
  // the default-root exemption passes `configurePlan: false` so the plan
  // keeps resolving under $HOME (the daemon's own default root).
  if (opts.configurePlan === false) resetAppDataPlan()
  else setAppDataPlan({ dataRoot: opts.root })
  const appRegistry = createAppRegistry()
  const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
  const startSession = fakeStartSession()
  const resolveAgentAdapter: AgentAdapterResolver = async slug =>
    slug === "claude-code" ? { startSession, commandPreview: "mock-adapter", agentManifestOption: "agent" } : null
  const server = new McpServer({ name: "app-data-markers-test", version: "0.0.0" })
  registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER })
  registerAppTools(server, {
    registry,
    appRegistry,
    listRegisteredToolIds: async () => [],
    resolveAgentAdapter,
    waitForSessionTerminal: async () => {},
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-data-markers-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const install = (installOpts?: { dataDir?: string }) =>
    performInstall(opts.appDir, appRegistry, async () => [], resolveAgentAdapter, installOpts ?? {})
  return { client, appRegistry, registry, startSession, install }
}

/** Remove / restore the root marker (the "volume walked away" probe). */
async function removeRootMarker(root: string): Promise<Record<string, unknown>> {
  const path = join(root, APP_DATA_ROOT_MARKER_FILE)
  const marker = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  await rm(path)
  return marker
}
async function restoreRootMarker(root: string, marker: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, APP_DATA_ROOT_MARKER_FILE), JSON.stringify(marker, null, 2) + "\n", "utf8")
}

describe("initDataRoot (the operator command)", () => {
  it("creates .agentproto-data-root.json with a fresh id, creating the directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "init-root-"))
    const target = join(root, "data-root")
    const res = initDataRoot(target)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.created).toBe(true)
    expect(res.rootDir).toBe(target)
    expect(res.marker.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(readDataRootMarkerAt(target)?.id).toBe(res.marker.id)
  })

  it("is idempotent: an existing marker is kept and reported, never overwritten", async () => {
    const root = await mkdtemp(join(tmpdir(), "init-root-"))
    const first = initDataRoot(root)
    const second = initDataRoot(root)
    expect(first.ok && second.ok && first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.created).toBe(false)
    expect(second.marker.id).toBe(first.marker.id)
  })

  it("refuses a path that exists as a file", async () => {
    const root = await mkdtemp(join(tmpdir(), "init-root-"))
    const file = join(root, "not-a-dir")
    await writeFile(file, "x", "utf8")
    const res = initDataRoot(file)
    expect(res.ok).toBe(false)
  })
})

describe("the availability guard at every entry point", () => {
  let root: string
  let appDir: string
  let h: Awaited<ReturnType<typeof harness>>
  let dataDir: string
  let marker: Record<string, unknown>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "markers-root-"))
    appDir = await mkdtemp(join(tmpdir(), "markers-app-"))
    initDataRoot(root)
    h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(true)
    dataDir = join(root, encodeURIComponent(APP_ID))
    // The install-time first initialization wrote the app marker and the
    // record's root id.
    expect(readAppDataMarkerAt(dataDir)?.appId).toBe(APP_ID)
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(readDataRootMarkerAt(root)?.id)
    marker = JSON.parse(await readFile(join(root, APP_DATA_ROOT_MARKER_FILE), "utf8"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  /** Remove the marker, snapshot the tree, run one refused call, assert the
   *  code + "nothing was created", then restore. */
  async function refusesUnverified(
    run: () => Promise<unknown>,
    code: string,
    probeDir = root,
  ): Promise<string> {
    await removeRootMarker(root)
    const before = await tree(probeDir)
    const result = await run()
    expect(isError(result)).toBe(true)
    const message = parseToolJson(result).error as string
    expect(message).toContain(code)
    expect(await tree(probeDir)).toEqual(before)
    await restoreRootMarker(root, marker)
    return message
  }

  it("app_data_read refuses with APP_DATA_UNAVAILABLE and names the marker", async () => {
    const message = await refusesUnverified(
      () => h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } }),
      "APP_DATA_UNAVAILABLE",
    )
    expect(message).toContain(APP_DATA_ROOT_MARKER_FILE)
    expect(message).toContain("init-root")
  })

  it("app_data_write refuses with APP_DATA_UNAVAILABLE and creates nothing", async () => {
    await refusesUnverified(
      () => h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "y/x.json", content: {} } }),
      "APP_DATA_UNAVAILABLE",
    )
    expect(existsSync(join(dataDir, "y"))).toBe(false)
  })

  it("app_data_list refuses with APP_DATA_UNAVAILABLE", async () => {
    await refusesUnverified(
      () => h.client.callTool({ name: "app_data_list", arguments: { appId: APP_ID } }),
      "APP_DATA_UNAVAILABLE",
    )
  })

  it("app_state_get (state ledger read) refuses with APP_DATA_UNAVAILABLE", async () => {
    await refusesUnverified(
      () => h.client.callTool({ name: "app_state_get", arguments: { appId: APP_ID } }),
      "APP_DATA_UNAVAILABLE",
    )
  })

  it("app_state_append (state ledger write) refuses with APP_DATA_UNAVAILABLE and creates nothing", async () => {
    await refusesUnverified(
      () =>
        h.client.callTool({
          name: "app_state_append",
          arguments: { appId: APP_ID, event: { stage: "s", kind: "note", by: "runner", payload: {} } },
        }),
      "APP_DATA_UNAVAILABLE",
    )
    expect(existsSync(join(dataDir, "state"))).toBe(false)
  })

  it("app_run refuses with APP_DATA_UNAVAILABLE and spawns nothing", async () => {
    await removeRootMarker(root)
    const before = await tree(root)
    const result = await h.client.callTool({ name: "app_run", arguments: { appId: APP_ID } })
    expect(isError(result)).toBe(true)
    expect(parseToolJson(result).error).toContain("APP_DATA_UNAVAILABLE")
    expect(await tree(root)).toEqual(before)
    expect(h.startSession).not.toHaveBeenCalled()
    expect(h.appRegistry.listRuns()).toHaveLength(0)
    await restoreRootMarker(root, marker)
  })

  it("app_call refuses the provider with errorCode data-unavailable", async () => {
    h.appRegistry.upsertApp({
      appId: "@t/caller",
      dir: appDir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      requiresApps: [{ id: APP_ID, workflows: ["do-thing"] }],
    })
    await removeRootMarker(root)
    const before = await tree(root)
    const result = await performAppCall(
      h.appRegistry,
      { callerAppId: "@t/caller", appId: APP_ID, workflow: "do-thing" },
      {},
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("data-unavailable")
    expect(result.error).toContain("APP_DATA_UNAVAILABLE")
    expect(await tree(root)).toEqual(before)
    await restoreRootMarker(root, marker)
  })

  it("app_tool_call (the MCP verb) and the UI bridge twin both refuse", async () => {
    const rec = h.appRegistry.getApp(APP_ID)!
    h.appRegistry.upsertApp({
      ...rec,
      ui: { path: join(appDir, "index.html"), tools: ["app_data_read"] },
    })
    // The shared path performAppToolCall backs: the MCP verb handler, the
    // POST /apps/:appId/tool-call twin and the panel bridge all run it.
    await removeRootMarker(root)
    const before = await tree(root)
    const viaMcpVerb = await h.client.callTool({
      name: "app_tool_call",
      arguments: { appId: APP_ID, tool: "app_data_read", args: { appId: APP_ID, path: "x.json" } },
    })
    expect(isError(viaMcpVerb)).toBe(true)
    expect(parseToolJson(viaMcpVerb).error).toContain("APP_DATA_UNAVAILABLE")

    const viaBridge = await performAppToolCall(
      h.appRegistry,
      { appId: APP_ID, tool: "app_data_read", args: { appId: APP_ID, path: "x.json" } },
      { dispatchTool: async () => ({}) },
    )
    expect(isError(viaBridge)).toBe(true)
    expect(parseToolJson(viaBridge).error).toContain("APP_DATA_UNAVAILABLE")
    expect(await tree(root)).toEqual(before)
    await restoreRootMarker(root, marker)
  })

  it("service start refuses with APP_DATA_UNAVAILABLE and spawns nothing", async () => {
    const serviceStore = createAppServiceStore({ persist: false })
    const spawnServiceOwner = vi.fn(async (): Promise<{ ok: true; sessionId: string }> => ({ ok: true, sessionId: "svc" }))
    const ensureServices = buildAppServiceEnsurer({
      registry: h.registry,
      serviceStore,
      appRegistry: h.appRegistry,
      spawnServiceOwner,
    })
    const app = h.appRegistry.getApp(APP_ID)!
    const services = [{ name: "web", entry: "noop", port: 4321 }] as never as Parameters<typeof ensureServices>[0]["services"]
    await removeRootMarker(root)
    const before = await tree(root)
    await expect(
      ensureServices({ app, dir: app.dir, services }),
    ).rejects.toThrow(/APP_DATA_UNAVAILABLE/)
    expect(spawnServiceOwner).not.toHaveBeenCalled()
    expect(serviceStore.listForApp(APP_ID)).toHaveLength(0)
    expect(await tree(root)).toEqual(before)
    await restoreRootMarker(root, marker)
  })

  it("a restored marker brings the app back with no reinstall", async () => {
    const { client } = h
    await removeRootMarker(root)
    const refused = await client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "back.json", content: 1 } })
    expect(isError(refused)).toBe(true)
    await restoreRootMarker(root, marker)
    expect(isError(await client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "back.json", content: 1 } }))).toBe(false)
    const read = parseToolJson(await client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "back.json" } }))
    expect(read.content).toBe(1)
    const run = await client.callTool({ name: "app_run", arguments: { appId: APP_ID } })
    expect(isError(run)).toBe(false)
    expect(h.startSession).toHaveBeenCalledTimes(1)
  })
})

describe("APP_DATA_MISSING - an initialized app whose data vanished", () => {
  let root: string
  let appDir: string
  let h: Awaited<ReturnType<typeof harness>>
  let dataDir: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "missing-root-"))
    appDir = await mkdtemp(join(tmpdir(), "missing-app-"))
    initDataRoot(root)
    h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(true)
    dataDir = join(root, encodeURIComponent(APP_ID))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  it("refuses with APP_DATA_MISSING and never recreates the dir (emptied app dir)", async () => {
    await rm(dataDir, { recursive: true, force: true })
    const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
    expect(isError(read)).toBe(true)
    expect(parseToolJson(read).error).toContain("APP_DATA_MISSING")
    expect(existsSync(dataDir)).toBe(false)

    const write = await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "x.json", content: 1 } })
    expect(isError(write)).toBe(true)
    expect(parseToolJson(write).error).toContain("APP_DATA_MISSING")
    expect(existsSync(dataDir)).toBe(false)
  })

  it("refuses with APP_DATA_MISSING when only the app marker is gone", async () => {
    await rm(join(dataDir, APP_DATA_MARKER_FILE))
    const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
    expect(isError(read)).toBe(true)
    expect(parseToolJson(read).error).toContain("APP_DATA_MISSING")
  })
})

describe("APP_DATA_UNAVAILABLE - a marker naming another root", () => {
  it("refuses although a marker exists (the volume is not the recorded root)", async () => {
    const root = await mkdtemp(join(tmpdir(), "wrong-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "wrong-app-"))
    try {
      initDataRoot(root)
      const h = await harness({ root, appDir })
      expect((await h.install()).ok).toBe(true)
      // A different root id at the same place: a renamed volume recreated
      // empty, a placeholder, a wrong restore target.
      const marker = readDataRootMarkerAt(root)!
      await writeFile(
        join(root, APP_DATA_ROOT_MARKER_FILE),
        JSON.stringify({ id: "00000000-0000-4000-8000-000000000000", createdAt: marker.createdAt }, null, 2) + "\n",
        "utf8",
      )
      const result = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
      expect(isError(result)).toBe(true)
      expect(parseToolJson(result).error).toContain("APP_DATA_UNAVAILABLE")
      expect(parseToolJson(result).error).toContain("00000000-0000-4000-8000-000000000000")
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("APP_DATA_CONFLICT - a suspect data dir is never adopted or overwritten", () => {
  let root: string
  let appDir: string
  let dataDir: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "conflict-root-"))
    appDir = await mkdtemp(join(tmpdir(), "conflict-app-"))
    dataDir = join(root, encodeURIComponent(APP_ID))
    initDataRoot(root)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  it("a first initialization finding a foreign app marker is refused at install", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      join(dataDir, APP_DATA_MARKER_FILE),
      JSON.stringify({ appId: "@t/other-app", rootId: readDataRootMarkerAt(root)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
      "utf8",
    )
    const h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(false)
    if (installed.ok) return
    expect(installed.error).toContain("APP_DATA_CONFLICT")
    expect(readAppDataMarkerAt(dataDir)?.appId).toBe("@t/other-app")
  })

  it("a first initialization ADOPTS a non-empty dir without a marker (pre-A4 install)", async () => {
    await mkdir(join(dataDir, "hand-copied"), { recursive: true })
    await writeFile(join(dataDir, "hand-copied", "data.json"), "{}", "utf8")
    const h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(true)
    // The files were left in place, the app marker was written, and the root
    // id was recorded - nothing was overwritten or dropped.
    expect(existsSync(join(dataDir, "hand-copied", "data.json"))).toBe(true)
    expect(readAppDataMarkerAt(dataDir)?.appId).toBe(APP_ID)
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(readDataRootMarkerAt(root)?.id)
  })

  it("a first initialization finding an unreadable marker file is still refused", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, APP_DATA_MARKER_FILE), "not json at all", "utf8")
    const h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(false)
    if (installed.ok) return
    expect(installed.error).toContain("APP_DATA_CONFLICT")
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBeUndefined()
  })

  it("a matching dir (same app, same root) is adopted as-is", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      join(dataDir, APP_DATA_MARKER_FILE),
      JSON.stringify({ appId: APP_ID, rootId: readDataRootMarkerAt(root)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
      "utf8",
    )
    await writeFile(join(dataDir, "kept.json"), "{\"kept\":true}", "utf8")
    const h = await harness({ root, appDir })
    const installed = await h.install()
    expect(installed.ok).toBe(true)
    const read = parseToolJson(await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "kept.json" } }))
    expect(read.content).toEqual({ kept: true })
  })
})

describe("installing on an unmarked root", () => {
  it("succeeds (the diagnostics report it), initializes nothing, and the first use names init-root", async () => {
    const root = await mkdtemp(join(tmpdir(), "unmarked-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "unmarked-app-"))
    try {
      const h = await harness({ root, appDir })
      const installed = await h.install()
      expect(installed.ok).toBe(true)
      const dataDir = join(root, encodeURIComponent(APP_ID))
      expect(existsSync(dataDir)).toBe(false)
      expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBeUndefined()
      // The install records the issue IMMEDIATELY (not only at the next
      // audit/sweep): app_list shows the app as data-unavailable naming
      // init-root right away.
      const immediate = h.appRegistry.listIssues().find(i => i.appId === APP_ID && i.kind === "data-unavailable")
      expect(immediate?.problems[0]).toContain("init-root")
      // The registry's report: a data-unavailable issue naming init-root.
      const issues = await auditAppDataAvailability(h.appRegistry)
      const issue = issues.find(i => i.appId === APP_ID)
      expect(issue?.kind).toBe("data-unavailable")
      expect(issue?.problems[0]).toContain("init-root")
      // The first use refuses and creates nothing.
      const result = await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "x.json", content: 1 } })
      expect(isError(result)).toBe(true)
      expect(parseToolJson(result).error).toContain("APP_DATA_UNAVAILABLE")
      expect(existsSync(dataDir)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("legacy default root (the daemon's own, no marker) keeps a pre-A4 install working", () => {
  it("serves the default data root without a root marker (a)", async () => {
    const setupHome = process.env.HOME
    const home = await mkdtemp(join(tmpdir(), "legacy-home-"))
    process.env.HOME = home
    const appDir = await mkdtemp(join(tmpdir(), "legacy-app-"))
    try {
      resetAppDataPlan()
      const h = await harness({ root: join(home, ".agentproto", "app-data"), appDir, configurePlan: false })
      // Nothing under the fake home carries a root marker (a pre-A4 host).
      expect(existsSync(join(home, ".agentproto", APP_DATA_ROOT_MARKER_FILE))).toBe(false)
      expect((await h.install()).ok).toBe(true)
      const dataDir = join(home, ".agentproto", "app-data", encodeURIComponent(APP_ID))
      // The install did not initialize, and the first read/write still work.
      expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBeUndefined()
      const write = await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "x.json", content: 1 } })
      expect(isError(write)).toBe(false)
      expect(existsSync(join(dataDir, "x.json"))).toBe(true)
      const read = parseToolJson(await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } }))
      expect(read.content).toBe(1)
    } finally {
      process.env.HOME = setupHome
      await rm(home, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })

  it("still refuses the default data root once a root id is recorded (e)", async () => {
    const setupHome = process.env.HOME
    const home = await mkdtemp(join(tmpdir(), "legacy-e-home-"))
    process.env.HOME = home
    const appDir = await mkdtemp(join(tmpdir(), "legacy-e-app-"))
    try {
      resetAppDataPlan()
      const appRegistry = createAppRegistry()
      const dataDir = join(home, ".agentproto", "app-data", encodeURIComponent(APP_ID))
      const app: InstalledApp = {
        appId: APP_ID,
        dir: appDir,
        dataDir,
        // An app that WAS initialized under a root whose marker is now gone.
        dataRootId: "recorded-root-id",
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        installedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      appRegistry.upsertApp(app)
      await expect(assertAppDataAvailable(appRegistry, app, { plane: "data", mode: "read" })).rejects.toThrow(
        "APP_DATA_UNAVAILABLE",
      )
    } finally {
      process.env.HOME = setupHome
      await rm(home, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })

  it("serves the default state root without a marker, and refuses once a state root id is recorded", async () => {
    const setupHome = process.env.HOME
    const home = await mkdtemp(join(tmpdir(), "legacy-state-home-"))
    process.env.HOME = home
    const appDir = await mkdtemp(join(tmpdir(), "legacy-state-app-"))
    try {
      resetAppDataPlan()
      const appRegistry = createAppRegistry()
      const stateDir = join(home, ".agentproto", "app-state", encodeURIComponent(APP_ID))
      const base: InstalledApp = {
        appId: APP_ID,
        dir: appDir,
        dataDir: join(home, ".agentproto", "app-data", encodeURIComponent(APP_ID)),
        stateDir,
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        installedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      appRegistry.upsertApp(base)
      await expect(assertAppDataAvailable(appRegistry, base, { plane: "state", mode: "read" })).resolves.toBeUndefined()
      const recorded = { ...base, stateRootId: "recorded-state-root-id" }
      appRegistry.upsertApp(recorded)
      await expect(assertAppDataAvailable(appRegistry, recorded, { plane: "state", mode: "read" })).rejects.toThrow(
        "APP_DATA_UNAVAILABLE",
      )
    } finally {
      process.env.HOME = setupHome
      await rm(home, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("recorded data/state dirs outside the plan are served legacy (pre-plan installs)", () => {
  let planRoot: string
  let appDir: string
  let h: Awaited<ReturnType<typeof harness>>

  beforeEach(async () => {
    planRoot = await mkdtemp(join(tmpdir(), "recorded-plan-"))
    appDir = await mkdtemp(join(tmpdir(), "recorded-app-"))
    h = await harness({ root: planRoot, appDir })
  })
  afterEach(async () => {
    await rm(planRoot, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  function record(over: Partial<InstalledApp>): InstalledApp {
    const now = new Date().toISOString()
    return {
      appId: APP_ID,
      dir: appDir,
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      installedAt: now,
      updatedAt: now,
      ...over,
    }
  }

  it("(a) serves a recorded dataDir outside the plan with no marker, and writes into it", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "recorded-data-outside-"))
    try {
      h.appRegistry.upsertApp(record({ dataDir }))
      const app = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, app, { plane: "data", mode: "read" })).resolves.toBeUndefined()
      const write = await h.client.callTool({
        name: "app_data_write",
        arguments: { appId: APP_ID, path: "x.json", content: { ok: true } },
      })
      expect(isError(write)).toBe(false)
      expect(existsSync(join(dataDir, "x.json"))).toBe(true)
      const read = parseToolJson(await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } }))
      expect(read.content).toEqual({ ok: true })
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it("(b) still refuses a recorded dataDir UNDER a configured apps.dataRoot with no marker", async () => {
    const configuredRoot = await mkdtemp(join(tmpdir(), "recorded-dataroot-"))
    try {
      setAppDataPlan({ dataRoot: configuredRoot })
      const dataDir = join(configuredRoot, "recorded")
      await mkdir(dataDir, { recursive: true })
      h.appRegistry.upsertApp(record({ dataDir }))
      const app = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, app, { plane: "data", mode: "read" })).rejects.toThrow(
        "APP_DATA_UNAVAILABLE",
      )
      const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
      expect(isError(read)).toBe(true)
      expect(parseToolJson(read).error).toContain("APP_DATA_UNAVAILABLE")
    } finally {
      await rm(configuredRoot, { recursive: true, force: true })
    }
  })

  it("(c) still refuses a recorded dataDir that IS a configured apps.dataDirs entry, with no marker", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "recorded-datadirs-"))
    try {
      setAppDataPlan({ dataDirs: { [APP_ID]: dataDir } })
      h.appRegistry.upsertApp(record({ dataDir }))
      const app = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, app, { plane: "data", mode: "read" })).rejects.toThrow(
        "APP_DATA_UNAVAILABLE",
      )
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it("(d) still refuses a legacy outside-plan dataDir whose marker names another app", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "recorded-foreign-"))
    try {
      await writeFile(
        join(dataDir, APP_DATA_MARKER_FILE),
        JSON.stringify({ appId: "@t/other-app", rootId: "some-root", createdAt: "2026-12-01T00:00:00.000Z" }),
        "utf8",
      )
      h.appRegistry.upsertApp(record({ dataDir }))
      const app = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, app, { plane: "data", mode: "read" })).rejects.toThrow(
        "APP_DATA_CONFLICT",
      )
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it("(e) serves a recorded stateDir outside the effective state root, refuses one under apps.stateRoot", async () => {
    const outside = await mkdtemp(join(tmpdir(), "recorded-state-outside-"))
    const configuredStateRoot = await mkdtemp(join(tmpdir(), "recorded-state-root-"))
    try {
      h.appRegistry.upsertApp(record({ stateDir: outside }))
      const served = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, served, { plane: "state", mode: "read" })).resolves.toBeUndefined()

      setAppDataPlan({ stateRoot: configuredStateRoot })
      const inside = join(configuredStateRoot, "state")
      await mkdir(inside, { recursive: true })
      h.appRegistry.upsertApp(record({ stateDir: inside }))
      const refused = h.appRegistry.getApp(APP_ID)!
      await expect(assertAppDataAvailable(h.appRegistry, refused, { plane: "state", mode: "read" })).rejects.toThrow(
        "APP_DATA_UNAVAILABLE",
      )
    } finally {
      await rm(outside, { recursive: true, force: true })
      await rm(configuredStateRoot, { recursive: true, force: true })
    }
  })
})

describe("read mode of a never-initialized app (a root that came back with foreign data)", () => {
  let root: string
  let appDir: string
  let dataDir: string
  let h: Awaited<ReturnType<typeof harness>>

  beforeEach(async () => {
    // Install while the root is unmarked: the install is not fatal, the app
    // stays never-initialized, the issue names init-root. Then the operator
    // initializes the root and the volume turns out to hold data already.
    root = await mkdtemp(join(tmpdir(), "readconf-root-"))
    appDir = await mkdtemp(join(tmpdir(), "readconf-app-"))
    h = await harness({ root, appDir })
    expect((await h.install()).ok).toBe(true)
    initDataRoot(root)
    dataDir = join(root, encodeURIComponent(APP_ID))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  it("reads fine from a dir that does not exist (the app's honest empty state)", async () => {
    const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
    expect(isError(read)).toBe(false)
    expect(parseToolJson(read).exists).toBe(false)
  })

  it("reads fine from an empty dir", async () => {
    await mkdir(dataDir, { recursive: true })
    const listed = await h.client.callTool({ name: "app_data_list", arguments: { appId: APP_ID } })
    expect(isError(listed)).toBe(false)
  })

  it("adopts nothing but SERVES a dir whose marker names this app under this root", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      join(dataDir, APP_DATA_MARKER_FILE),
      JSON.stringify({ appId: APP_ID, rootId: readDataRootMarkerAt(root)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
      "utf8",
    )
    await writeFile(join(dataDir, "kept.json"), '{"kept":true}', "utf8")
    const read = parseToolJson(await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "kept.json" } }))
    expect(read.content).toEqual({ kept: true })
    // A read records nothing: the write path is what adopts.
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBeUndefined()
  })

  it("refuses APP_DATA_CONFLICT on a foreign app marker instead of serving another app's files", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      join(dataDir, APP_DATA_MARKER_FILE),
      JSON.stringify({ appId: "@t/other-app", rootId: readDataRootMarkerAt(root)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
      "utf8",
    )
    await writeFile(join(dataDir, "secret.json"), '{"someone":"else"}', "utf8")
    const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "secret.json" } })
    expect(isError(read)).toBe(true)
    expect(parseToolJson(read).error).toContain("APP_DATA_CONFLICT")
    const listed = await h.client.callTool({ name: "app_data_list", arguments: { appId: APP_ID } })
    expect(isError(listed)).toBe(true)
    expect(parseToolJson(listed).error).toContain("APP_DATA_CONFLICT")
  })

  it("refuses APP_DATA_CONFLICT on an unreadable marker file", async () => {
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, APP_DATA_MARKER_FILE), "not json at all", "utf8")
    const read = await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "x.json" } })
    expect(isError(read)).toBe(true)
    expect(parseToolJson(read).error).toContain("APP_DATA_CONFLICT")
  })

  it("serves a non-empty dir with no marker, then adopts it on the first write", async () => {
    // The pre-A4 install: data on disk, no `.agentproto-app-data.json` yet.
    await mkdir(join(dataDir, "hand-copied"), { recursive: true })
    await writeFile(join(dataDir, "hand-copied", "data.json"), '{"kept":true}', "utf8")
    // A read serves the existing files instead of refusing, and records nothing.
    const read = parseToolJson(
      await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "hand-copied/data.json" } }),
    )
    expect(read.exists).toBe(true)
    expect(read.content).toEqual({ kept: true })
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBeUndefined()
    expect(existsSync(join(dataDir, APP_DATA_MARKER_FILE))).toBe(false)
    // The first write adopts: app marker written, root id recorded, files kept.
    const write = await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "new.json", content: 1 } })
    expect(isError(write)).toBe(false)
    expect(readAppDataMarkerAt(dataDir)?.appId).toBe(APP_ID)
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(readDataRootMarkerAt(root)?.id)
    expect(await readFile(join(dataDir, "hand-copied", "data.json"), "utf8")).toBe('{"kept":true}')
  })
})

describe("relocating an initialized app (a reinstall with a different dataDir)", () => {
  let rootA: string
  let rootB: string
  let appDir: string
  let h: Awaited<ReturnType<typeof harness>>

  beforeEach(async () => {
    rootA = await mkdtemp(join(tmpdir(), "reloc-root-a-"))
    rootB = await mkdtemp(join(tmpdir(), "reloc-root-b-"))
    appDir = await mkdtemp(join(tmpdir(), "reloc-app-"))
    initDataRoot(rootA)
    initDataRoot(rootB)
    h = await harness({ root: rootA, appDir })
    expect((await h.install()).ok).toBe(true)
    const write = parseToolJson(
      await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "state.json", content: { step: 1 } } }),
    )
    expect(write.size).toBeGreaterThan(0)
  })
  afterEach(async () => {
    await rm(rootA, { recursive: true, force: true })
    await rm(rootB, { recursive: true, force: true })
    await rm(appDir, { recursive: true, force: true })
  })

  it("re-initializes under the new root instead of stranding the app on the old root id", async () => {
    const idA = readDataRootMarkerAt(rootA)!.id
    const idB = readDataRootMarkerAt(rootB)!.id
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(idA)
    // Relocation: the same app reinstalled with its data dir under root B.
    const newDataDir = join(rootB, "moved", encodeURIComponent(APP_ID))
    const reinstalled = await h.install({ dataDir: newDataDir })
    expect(reinstalled.ok).toBe(true)
    if (!reinstalled.ok) return
    // The stale root id was dropped: the install re-initialized under B.
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(idB)
    // The app is usable on the new dir, no refusal left over.
    const write = await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "y.json", content: 2 } })
    expect(isError(write)).toBe(false)
    expect(existsSync(join(newDataDir, "y.json"))).toBe(true)
  })

  it("adopts a same-root dir whose marker names this app (data moved within the root)", async () => {
    const idA = readDataRootMarkerAt(rootA)!.id
    // The operator moves the data dir within the same root, marker included.
    const oldDataDir = join(rootA, encodeURIComponent(APP_ID))
    const movedDataDir = join(rootA, "moved", encodeURIComponent(APP_ID))
    await mkdir(dirname(movedDataDir), { recursive: true })
    await rename(oldDataDir, movedDataDir)
    const reinstalled = await h.install({ dataDir: movedDataDir })
    expect(reinstalled.ok).toBe(true)
    if (!reinstalled.ok) return
    expect(h.appRegistry.getApp(APP_ID)?.dataRootId).toBe(idA)
    // The moved data survived the relocation.
    const read = parseToolJson(
      await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "state.json" } }),
    )
    expect(read.content).toEqual({ step: 1 })
  })

  it("refuses the relocation onto a dir holding a foreign marker (nothing overwritten)", async () => {
    const foreignDir = join(rootB, "foreign", encodeURIComponent(APP_ID))
    await mkdir(foreignDir, { recursive: true })
    await writeFile(
      join(foreignDir, APP_DATA_MARKER_FILE),
      JSON.stringify({ appId: "@t/other-app", rootId: readDataRootMarkerAt(rootB)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
      "utf8",
    )
    const reinstalled = await h.install({ dataDir: foreignDir })
    expect(reinstalled.ok).toBe(false)
    if (reinstalled.ok) return
    expect(reinstalled.error).toContain("APP_DATA_CONFLICT")
    expect(readAppDataMarkerAt(foreignDir)?.appId).toBe("@t/other-app")
  })
})

describe("relocating state (a reinstall with a different state dir)", () => {
  it("drops the stale stateRootId when the state dir changes, keeps it when it does not", async () => {
    const stateRootA = await mkdtemp(join(tmpdir(), "relocstate-a-"))
    const stateRootB = await mkdtemp(join(tmpdir(), "relocstate-b-"))
    const appDir = await mkdtemp(join(tmpdir(), "relocstate-app-"))
    try {
      initDataRoot(stateRootA)
      initDataRoot(stateRootB)
      const idA = readDataRootMarkerAt(stateRootA)!.id
      const appRegistry = createAppRegistry()
      const base = {
        appId: APP_ID,
        dir: appDir,
        dataDir: join(stateRootA, encodeURIComponent(APP_ID)),
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        installedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as InstalledApp
      const stateDirA = join(stateRootA, encodeURIComponent(APP_ID))
      appRegistry.upsertApp({ ...base, stateDir: stateDirA } as InstalledApp)
      appRegistry.markAppDataInitialized(APP_ID, { stateRootId: idA })
      expect(appRegistry.getApp(APP_ID)?.stateRootId).toBe(idA)
      // Same state dir on reinstall: the init state is kept.
      appRegistry.upsertApp({ ...base, stateDir: stateDirA } as InstalledApp)
      expect(appRegistry.getApp(APP_ID)?.stateRootId).toBe(idA)
      // A different state dir is a relocation: the stale root id is dropped
      // instead of stranding the app, and the next state use re-initializes.
      appRegistry.upsertApp({ ...base, stateDir: join(stateRootB, encodeURIComponent(APP_ID)) } as InstalledApp)
      expect(appRegistry.getApp(APP_ID)?.stateRootId).toBeUndefined()
    } finally {
      await rm(stateRootA, { recursive: true, force: true })
      await rm(stateRootB, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("reserved marker filenames", () => {
  it("app_data_read and app_data_write refuse them; app_data_list still shows them", async () => {
    const root = await mkdtemp(join(tmpdir(), "reserved-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "reserved-app-"))
    try {
      initDataRoot(root)
      const h = await harness({ root, appDir })
      expect((await h.install()).ok).toBe(true)
      const read = await h.client.callTool({
        name: "app_data_read",
        arguments: { appId: APP_ID, path: APP_DATA_MARKER_FILE },
      })
      expect(isError(read)).toBe(true)
      expect(parseToolJson(read).error).toContain(APP_DATA_MARKER_FILE)
      const write = await h.client.callTool({
        name: "app_data_write",
        arguments: { appId: APP_ID, path: APP_DATA_MARKER_FILE, content: { forged: true } },
      })
      expect(isError(write)).toBe(true)
      // The marker still names the app - nothing was rewritten through the plane.
      expect(readAppDataMarkerAt(join(root, encodeURIComponent(APP_ID)))?.appId).toBe(APP_ID)
      const listed = parseToolJson(await h.client.callTool({ name: "app_data_list", arguments: { appId: APP_ID } }))
      expect(listed.entries.map((e: { name: string }) => e.name)).toContain(APP_DATA_MARKER_FILE)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })

  it("the reservation is case-insensitive (a cased spelling is the same file on APFS)", async () => {
    const root = await mkdtemp(join(tmpdir(), "cased-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "cased-app-"))
    try {
      initDataRoot(root)
      const h = await harness({ root, appDir })
      expect((await h.install()).ok).toBe(true)
      const read = await h.client.callTool({
        name: "app_data_read",
        arguments: { appId: APP_ID, path: ".Agentproto-App-Data.JSON" },
      })
      expect(isError(read)).toBe(true)
      expect(parseToolJson(read).error).toContain("reserved marker file")
      const write = await h.client.callTool({
        name: "app_data_write",
        arguments: { appId: APP_ID, path: ".AGENTPROTO-DATA-ROOT.JSON", content: { forged: true } },
      })
      expect(isError(write)).toBe(true)
      // The identity the guard trusts is untouched either way.
      expect(readAppDataMarkerAt(join(root, encodeURIComponent(APP_ID)))?.appId).toBe(APP_ID)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("the legacy root fallback stays cut once data is outside the code dir", () => {
  it("a moved app never reads or writes under its recreated <dir>/data", async () => {
    const root = await mkdtemp(join(tmpdir(), "moved-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "moved-app-"))
    try {
      initDataRoot(root)
      const h = await harness({ root, appDir })
      expect((await h.install()).ok).toBe(true)
      // The old folder reappears under the code dir after the move.
      await mkdir(join(appDir, "data"), { recursive: true })
      await writeFile(join(appDir, "data", "legacy.txt"), "old", "utf8")
      const read = parseToolJson(
        await h.client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "legacy.txt" } }),
      )
      expect(read.exists).toBe(false)
      expect(isError(await h.client.callTool({ name: "app_data_write", arguments: { appId: APP_ID, path: "legacy.txt", content: "new" } }))).toBe(false)
      expect(existsSync(join(root, encodeURIComponent(APP_ID), "legacy.txt"))).toBe(true)
      expect(await readFile(join(appDir, "data", "legacy.txt"), "utf8")).toBe("old")
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("the state root is guarded on its own", () => {
  it("a state dir on another root is refused while unmarked, then served once marked", async () => {
    const root = await mkdtemp(join(tmpdir(), "state-root-"))
    const stateRoot = await mkdtemp(join(tmpdir(), "state-state-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "state-app-"))
    try {
      initDataRoot(root)
      // The state root is plan-managed here (apps.stateRoot): an unmarked
      // state dir under it is still refused. A recorded state dir OUTSIDE
      // every plan root is the legacy case served elsewhere in this file.
      setAppDataPlan({ stateRoot })
      const appRegistry = createAppRegistry()
      const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
      const server = new McpServer({ name: "state-guard-test", version: "0.0.0" })
      registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      const client = new Client({ name: "state-guard-test", version: "0.0.0" })
      await client.connect(clientTransport)
      const stateDir = join(stateRoot, encodeURIComponent(APP_ID))
      const app: InstalledApp = {
        appId: APP_ID,
        dir: appDir,
        dataDir: join(root, encodeURIComponent(APP_ID)),
        stateDir,
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
        installedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      appRegistry.upsertApp({ ...app, installedAt: undefined as never, updatedAt: undefined as never } as never)
      const append = { name: "app_state_append", arguments: { appId: APP_ID, event: { stage: "s", kind: "note", by: "runner", payload: {} } } }
      const refused = await client.callTool(append)
      expect(isError(refused)).toBe(true)
      expect(parseToolJson(refused).error).toContain("APP_DATA_UNAVAILABLE")
      expect(existsSync(stateDir)).toBe(false)
      // Marked: the same call records the state root's identity and works.
      initDataRoot(stateRoot)
      expect(isError(await client.callTool(append))).toBe(false)
      expect(appRegistry.getApp(APP_ID)?.stateRootId).toBe(readDataRootMarkerAt(stateRoot)?.id)
      expect(existsSync(join(stateDir, "events.jsonl"))).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(stateRoot, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("the registry report (auditAppDataAvailability)", () => {
  it("reports data-unavailable, then data-missing, and a re-run clears them", async () => {
    const root = await mkdtemp(join(tmpdir(), "audit-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "audit-app-"))
    try {
      initDataRoot(root)
      const h = await harness({ root, appDir })
      expect((await h.install()).ok).toBe(true)
      expect((await auditAppDataAvailability(h.appRegistry)).find(i => i.appId === APP_ID)).toBeUndefined()
      expect(h.appRegistry.listIssues().some(i => i.appId === APP_ID)).toBe(false)

      const marker = JSON.parse(await readFile(join(root, APP_DATA_ROOT_MARKER_FILE), "utf8")) as Record<string, unknown>
      await removeRootMarker(root)
      await auditAppDataAvailability(h.appRegistry)
      const unavailable = h.appRegistry.listIssues().find(i => i.appId === APP_ID)
      expect(unavailable?.kind).toBe("data-unavailable")
      expect(unavailable?.dir).toBe(join(root, encodeURIComponent(APP_ID)))

      await restoreRootMarker(root, marker)
      await rm(join(root, encodeURIComponent(APP_ID)), { recursive: true, force: true })
      await auditAppDataAvailability(h.appRegistry)
      const missing = h.appRegistry.listIssues().find(i => i.appId === APP_ID)
      expect(missing?.kind).toBe("data-missing")

      // A reinstall clears the per-app availability issues like any other.
      await mkdir(join(root, encodeURIComponent(APP_ID)), { recursive: true })
      await writeFile(
        join(root, encodeURIComponent(APP_ID), APP_DATA_MARKER_FILE),
        JSON.stringify({ appId: APP_ID, rootId: readDataRootMarkerAt(root)!.id, createdAt: "2026-12-01T00:00:00.000Z" }),
        "utf8",
      )
      const reinstalled = await h.install()
      expect(reinstalled.ok).toBe(true)
      expect(reinstalled.ok && reinstalled.record.dataRootId).toBe(readDataRootMarkerAt(root)?.id)
      expect(h.appRegistry.listIssues().some(i => i.appId === APP_ID)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})

describe("the periodic sweep relaunches services when a root comes back", () => {
  it("re-ensures the services of an app whose root just became available", async () => {
    const root = await mkdtemp(join(tmpdir(), "sweep-root-"))
    const appDir = await mkdtemp(join(tmpdir(), "sweep-app-"))
    try {
      // An app whose APP.md declares one service.
      await emitSoloApp(APP_ID, appDir)
      const appMd = join(appDir, ".agentproto", "APP.md")
      const parsed = matter(await readFile(appMd, "utf8"))
      parsed.data.services = [{ name: "web", entry: "noop", port: 4321 }]
      await writeFile(appMd, matter.stringify(parsed.content, parsed.data))

      initDataRoot(root)
      setAppDataPlan({ dataRoot: root })
      const appRegistry = createAppRegistry()
      const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
      const resolveAgentAdapter: AgentAdapterResolver = async () => null
      const installed = await performInstall(appDir, appRegistry, async () => [], resolveAgentAdapter, {})
      expect(installed.ok).toBe(true)
      const app = appRegistry.getApp(APP_ID)!
      const marker = JSON.parse(await readFile(join(root, APP_DATA_ROOT_MARKER_FILE), "utf8")) as Record<string, unknown>

      const ensureServices = vi.fn(async () => ({ spawned: [], kept: [], errors: [], removed: [] }))
      const sweep = createAppDataAvailabilitySweep({ appRegistry, ensureServices })

      await removeRootMarker(root)
      await sweep.tick()
      expect(ensureServices).not.toHaveBeenCalled()
      expect(appRegistry.listIssues().some(i => i.appId === APP_ID && i.kind === "data-unavailable")).toBe(true)

      await restoreRootMarker(root, marker)
      const { reensured } = await sweep.tick()
      expect(ensureServices).toHaveBeenCalledTimes(1)
      expect(reensured).toEqual([APP_ID])
      expect(appRegistry.listIssues().some(i => i.appId === APP_ID)).toBe(false)

      sweep.start()
      sweep.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(appDir, { recursive: true, force: true })
    }
  })
})
