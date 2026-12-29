/**
 * Tools an app reserves to its own page (`ui.pageTools`): the page runs them, no session does, whatever else it is granted.
 * Made-up app and tools; the real `POST /apps/:appId/tool-call`, the real injected page bridge, a real session credential.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import matter from "gray-matter"
import { defineApp, loadAppBundledTools } from "@agentproto/app"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createAppRegistry, type InstalledApp } from "../registry.js"
import { createRuntimeEvents } from "../../events.js"
import { startHttpServer } from "../../http/http-server.js"
import { handleAppUiToolCall } from "../../http/routes/apps.js"
import { clearSessionCredentials, mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { CALLER_SESSION_ID_HEADER } from "../../sessions/env.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { performAppToolCall, performExposedToolCall } from "../tools.js"
import { decideCrossAppCall } from "../cross-app/decide.js"
import { resolveAppToolsForWorkflow } from "../workflow-tools.js"
import { planExposedTools } from "../../tools/exposed-tools-policy.js"
import { DAEMON_TOOL_NAMES } from "../../tools/daemon-tool-names.generated.js"
import { STANDALONE_REST_BRIDGE_SCRIPT } from "../ui-apps.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { registerAppTools } from "../tools.js"
import { installedUiRecord } from "../install/installed-ui.js"
import { namesNoSession, pageToolsDaemonProblem, withoutPageTools } from "../page-only/index.js"

const APP = "@example/desk"
const DUAL = "@example/dual"
const NOTE = "panel-note"
let dir: string
let ran: string[]

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** Two bundled tools whose drivers answer at once; each prints its id so a refusal is visible as the absence of the answer. */
async function buildApp(): Promise<void> {
  for (const id of [NOTE, "list-notes"]) {
    await writeManifest("tools", id, "TOOL.md", {
      schema: "agentproto/tool/v1", id, name: id, description: `Runs ${id}.`, version: "1.0.0", approval: "auto",
      inputs: { type: "object", properties: {} },
      outputs: { type: "object", required: ["ran"], properties: { ran: { type: "string" } } },
    })
    await writeManifest("drivers", `${id}-cli`, "DRIVER.md", {
      schema: "agentproto/driver/v1", id: `${id}-cli`, name: `${id} driver`, description: "Answers at once.", version: "1.0.0", kind: "cli",
      implements: [{ tool: id, version: "*", metadata: { cli: { argv: ["-e", `console.log(JSON.stringify({ ran: "${id}" }))`], outputFormat: "json" } } }],
      metadata: { cli: { bin: process.execPath } },
    })
  }
}

const base = (appId: string): Omit<InstalledApp, "installedAt" | "updatedAt"> => ({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html") } })

function registryOf(): ReturnType<typeof createAppRegistry> {
  const r = createAppRegistry()
  r.upsertApp({ ...base(APP), ui: { path: join(dir, "index.html"), tools: ["list-notes"], pageTools: [NOTE] } })
  // A record written by hand: the reserved id is also in `ui.tools`, `ui.toolScope` and `exposes.tools`.
  r.upsertApp({
    ...base(DUAL),
    exposes: { prefix: "dual", agents: [], workflows: [], tools: [{ id: NOTE, access: "read", description: "Reads." }] },
    ui: { path: join(dir, "index.html"), tools: [NOTE, "list-notes"], pageTools: [NOTE], toolScope: { [NOTE]: { sessionId: "$link.sessionId" } } },
  })
  r.upsertApp({ ...base("@example/plain"), ui: { path: join(dir, "index.html"), tools: [NOTE, "list-notes"] } })
  return r
}

const quietSession = (): AgentSessionLike => ({
  sessionId: "acp-quiet", pid: 987_654_243, async *send() { await new Promise<void>(() => {}) }, respondPermission: () => true, async cancel() {}, async close() {},
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })
}

beforeEach(async () => {
  ran = []
  dir = mkdtempSync(join(tmpdir(), "page-only-tools-"))
  clearSessionCredentials()
  await buildApp()
})
afterEach(() => { clearSessionCredentials(); rmSync(dir, { recursive: true, force: true }) })

const RESERVED = /reserved to the app's own page/
const ran_ = (text: string, id: string) => text.includes(`ran\\":\\"${id}`) || text.includes(`ran":"${id}`)

async function withDaemon(fn: (api: {
  base: string
  post: (appId: string, tool: string, as?: { id: string; query?: boolean; header?: boolean; token?: boolean }) => Promise<string>
  session: () => string
  /** The page's injected bridge, run as the browser would: its `callTool` posts to the real route. */
  page: (appId: string) => Promise<{ callTool: (name: string, args?: unknown) => Promise<unknown> }>
}) => Promise<void>): Promise<void> {
  const appRegistry = registryOf()
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const port = await freePort()
  const http = await startHttpServer({
    port, auth: { mode: "none" }, mcpServerFactory: async () => { throw new Error("not used") },
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(), heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions: registry, appRegistry, meta: { workspace: process.cwd(), registered: [] },
    appToolCallDeps: { dispatchTool: async (tool: string) => { ran.push(tool); return { content: [{ type: "text", text: "daemon" }] } } },
  } as never)
  const origin = `http://127.0.0.1:${port}`
  try {
    await fn({
      base: origin,
      post: async (appId, tool, as) => {
        const res = await fetch(`${origin}/apps/${encodeURIComponent(appId)}/tool-call${as && as.query !== false ? `?callerSessionId=${as.id}` : ""}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(as && as.token !== false ? { [SESSION_TOKEN_HEADER]: mintSessionToken(as.id) } : {}),
            ...(as?.header ? { [CALLER_SESSION_ID_HEADER]: as.id } : {}),
          },
          body: JSON.stringify({ tool, args: {} }),
        })
        return res.text()
      },
      session: () => registry.spawnAgent({ workspaceSlug: "default", cwd: process.cwd(), agentSession: quietSession(), adapterSlug: "claude-code", label: "s" }).id,
      page: async appId => {
        const html = STANDALONE_REST_BRIDGE_SCRIPT.replace(/^<script>|<\/script>\s*$/g, "")
        const window: Record<string, unknown> = {}
        const location = new URL(`${origin}/apps/${encodeURIComponent(appId)}/ui`)
        vm.runInNewContext(html, { window, location, fetch: (u: string | URL, init?: RequestInit) => fetch(new URL(String(u), location), init), URL, URLSearchParams, history: {}, Promise, JSON })
        return (await (window.McpApp as { connect: () => Promise<never> }).connect()) as never
      },
    })
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

describe("a page-only tool through the app tool route", () => {
  it("the page, through the injected bridge, runs it", async () => {
    await withDaemon(async api => {
      const page = await api.page(APP)
      expect(JSON.stringify(await page.callTool(NOTE))).toMatch(/ran.*panel-note/)
    })
  })
  it("the page runs it through the one-level app_tool_call meta-call too", async () => {
    await withDaemon(async api => {
      const page = await api.page(APP)
      expect(JSON.stringify(await page.callTool("app_tool_call", { appId: APP, tool: NOTE, args: {} }))).toMatch(/ran.*panel-note/)
    })
  })
  it("a session is refused, and the tool does not run, whatever it is granted (it has no deny and no rule)", async () => {
    await withDaemon(async api => {
      const text = await api.post(APP, NOTE, { id: api.session() })
      expect(text).toMatch(RESERVED)
      expect(ran_(text, NOTE)).toBe(false)
    })
  })
  it("a session named by the header alone, or by a credential alone, is refused too", async () => {
    await withDaemon(async api => {
      const id = api.session()
      expect(await api.post(APP, NOTE, { id, query: false, token: false, header: true })).toMatch(RESERVED)
      // A credential without a query claim: the request carries a sign of a session, so the page route does not open.
      expect(await api.post(APP, NOTE, { id, query: false })).toMatch(RESERVED)
    })
  })
  it("the id as a driver would name it (tools/<id>) is reserved too", async () => {
    await withDaemon(async api => {
      expect(await api.post(APP, `tools/${NOTE}`, { id: api.session() })).toMatch(RESERVED)
    })
  })
  it("a record that also lists the id in ui.tools, ui.toolScope and exposes.tools: still refused to a session, and not served as an exposed tool", async () => {
    await withDaemon(async api => {
      const text = await api.post(DUAL, NOTE, { id: api.session() })
      expect(text).toMatch(RESERVED)
      expect(ran_(text, NOTE)).toBe(false)
    })
  })
  it("a tool of ui.tools is unchanged for a session and for the page", async () => {
    await withDaemon(async api => {
      expect(ran_(await api.post(APP, "list-notes", { id: api.session() }), "list-notes")).toBe(true)
      expect(JSON.stringify(await (await api.page(APP)).callTool("list-notes"))).toMatch(/list-notes/)
    })
  })
  it("with no declaration nothing changes: an app without pageTools serves the same id to a session", async () => {
    await withDaemon(async api => {
      expect(ran_(await api.post("@example/plain", NOTE, { id: api.session() }), NOTE)).toBe(true)
    })
  })
})

describe("the other doors", () => {
  const call = async (appId: string, tool: string, deps: Parameters<typeof performAppToolCall>[2], claims?: Record<string, string>) =>
    JSON.stringify(await performAppToolCall(registryOf(), { appId, tool, args: {} }, deps, claims))

  it("the app_tool_call verb, with or without a session, is refused", async () => {
    expect(await call(APP, NOTE, {})).toMatch(RESERVED)
    expect(await call(APP, NOTE, { caller: { sessionId: "s1" } })).toMatch(RESERVED)
  })
  it("a link token is refused even when the route says it is the page", async () => {
    expect(await call(APP, NOTE, { pageCall: true }, { sessionId: "s1" })).toMatch(RESERVED)
  })
  it("the page flag alone opens it, and only for the page route (control)", async () => {
    expect(ran_(await call(APP, NOTE, { pageCall: true }), NOTE)).toBe(true)
  })
  it("a hand-written record naming a daemon tool or an imported id as page-only: the page does not reach it either", async () => {
    const r = createAppRegistry()
    r.upsertApp({ ...base(APP), ui: { path: "x", pageTools: ["demo_ping", "imported:fake/send"] } })
    const dispatched: string[] = []
    const deps = { pageCall: true, dispatchTool: async (t: string) => { dispatched.push(t); return "daemon" }, callImportedTool: async () => { dispatched.push("imported"); return "imported" } }
    for (const tool of ["demo_ping", "imported:fake/send"]) {
      expect(JSON.stringify(await performAppToolCall(r, { appId: APP, tool, args: {} }, deps as never))).toMatch(/not bundled/)
    }
    expect(dispatched).toEqual([])
  })
  it("a page-only id that is app_install does not reach the install preview: it is not the app's own tool, so it is refused as such", async () => {
    const r = createAppRegistry()
    r.upsertApp({ ...base(APP), ui: { path: "x", pageTools: ["app_install"] } })
    const dispatched: string[] = []
    const out = JSON.stringify(await performAppToolCall(r, { appId: APP, tool: "app_install", args: { url: "https://example.invalid/app.git" } }, { pageCall: true, dispatchTool: async (t: string) => { dispatched.push(t); return "daemon" } } as never))
    expect(out).toMatch(/not bundled/)
    expect(out).not.toMatch(/confirm|preview/i)
    expect(dispatched).toEqual([])
  })
  it("a daemon tool name in pageTools is refused where the daemon's names are known", () => {
    expect(pageToolsDaemonProblem([NOTE, "app_install"], DAEMON_TOOL_NAMES)).toMatch(/app_install.*daemon tool/)
    expect(pageToolsDaemonProblem(["tools/session_list"], DAEMON_TOOL_NAMES)).toMatch(/daemon tool/)
    expect(pageToolsDaemonProblem([NOTE], DAEMON_TOOL_NAMES)).toBeUndefined()
    expect(pageToolsDaemonProblem(undefined, DAEMON_TOOL_NAMES)).toBeUndefined()
  })
  it("the exposed-tool door refuses it, and the gateway plan does not register it", async () => {
    const r = registryOf()
    expect(JSON.stringify(await performExposedToolCall(r, { appId: DUAL, id: NOTE }, {}))).toMatch(RESERVED)
    expect((await planExposedTools(r)).tools.map(t => t.appId)).not.toContain(DUAL)
  })
  it("another app's page is refused by the cross-app decision", () => {
    const r = registryOf()
    r.upsertApp({ ...base("@example/other"), ui: { path: "x", crossApp: [{ app: DUAL, tools: [NOTE] }] } })
    expect(decideCrossAppCall(r, "@example/other", DUAL, NOTE)).toMatchObject({ ok: false, code: "page_only" })
  })
  it("a workflow step is not handed the tool (from the record, or from APP.md alone), and the others stay", async () => {
    await defineApp({ id: APP, agents: [], workflows: [], tools: (await loadAppBundledTools(dir)).tools, ui: { html: "<html></html>", tools: ["list-notes"], pageTools: [NOTE] } }).emit(dir)
    const wf = join(dir, ".agentproto", "workflows", "wf", "WORKFLOW.md")
    const fromRecord = await resolveAppToolsForWorkflow(registryOf(), "wf", wf)
    expect(Object.keys(fromRecord?.tools ?? {})).toEqual(["list-notes"])
    // The record names nothing; the app's own APP.md still does.
    const bare = createAppRegistry()
    bare.upsertApp({ ...base(APP), ui: { path: join(dir, "index.html"), tools: ["list-notes"] } })
    expect(Object.keys((await resolveAppToolsForWorkflow(bare, "wf", wf))?.tools ?? {})).toEqual(["list-notes"])
    // The reserved id is alone in its driver: that driver is gone, and the other one stays with its own entry.
    expect((fromRecord?.candidates ?? []).map(d => d.id)).toEqual(["list-notes-cli"])
    expect((fromRecord?.candidates ?? []).flatMap(d => d.implements.map(i => i.tool))).toEqual(["list-notes"])
    for (const reg of [fromRecord]) {
      const executes = (reg?.candidates ?? []).flatMap(d => Object.keys(d.execute))
      expect(executes.map(id => id.replace(/^.*\//, ""))).not.toContain(NOTE)
    }
  })
  it("the listing an agent reads leaves the field out", () => {
    const app = registryOf().getApp(APP)!
    expect(JSON.stringify(withoutPageTools(app))).not.toContain("pageTools")
    const plain = registryOf().getApp("@example/plain")!
    expect(withoutPageTools(plain)).toBe(plain)
  })
})

describe("the page route's own gates", () => {
  /** A bare server around `handleAppUiToolCall`, with the flags a door would set. */
  async function viaRoute(flags: { device?: boolean; anonymousOperator?: "read" | "refuse"; caller?: boolean; crossCall?: boolean; hostPageCall?: boolean }, headers: Record<string, string> = {}): Promise<string> {
    const appRegistry = registryOf()
    const srv = createServer((req, res) => {
      void handleAppUiToolCall(req, res, APP, appRegistry, { ...(flags.caller ? { caller: { sessionId: "s1" } } : {}), ...(flags.hostPageCall ? { pageCall: true } : {}) }, undefined, flags.anonymousOperator, flags.device, undefined)
    })
    await new Promise<void>(r => srv.listen(0, "127.0.0.1", () => r()))
    try {
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/apps/x/tool-call`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ tool: NOTE, args: {} }) })
      return res.text()
    } finally { srv.close() }
  }
  it("the control: no flag, no session sign: runs", async () => {
    expect(ran_(await viaRoute({}), NOTE)).toBe(true)
  })
  it("a paired device is refused", async () => {
    expect(await viaRoute({ device: true })).toMatch(RESERVED)
  })
  it("a request that carries an operator grant (a session's page) is refused", async () => {
    expect(await viaRoute({}, { "x-agentproto-app-operator": "grant" })).toMatch(/app_operator_required|reserved/)
    expect(ran_(await viaRoute({}, { "x-agentproto-app-operator": "grant" }), NOTE)).toBe(false)
  })
  it("a request that carries a session sign is refused", async () => {
    expect(await viaRoute({}, { [SESSION_TOKEN_HEADER]: "t" })).toMatch(RESERVED)
  })
  it("a host that supplies pageCall: true opens nothing to a session, a device or a session sign", async () => {
    expect(await viaRoute({ caller: true, hostPageCall: true })).toMatch(RESERVED)
    expect(await viaRoute({ device: true, hostPageCall: true })).toMatch(RESERVED)
    expect(await viaRoute({ hostPageCall: true }, { [SESSION_TOKEN_HEADER]: "t" })).toMatch(RESERVED)
  })
  it("a caller session is refused", async () => {
    expect(await viaRoute({ caller: true })).toMatch(RESERVED)
  })
  it("an operator-mode page without a grant is refused", async () => {
    expect(ran_(await viaRoute({ anonymousOperator: "read" }), NOTE)).toBe(false)
  })
  it("namesNoSession reads every carrier", () => {
    const req = (url: string, headers: Record<string, string> = {}) => ({ url, headers }) as never
    expect(namesNoSession(req("/apps/a/tool-call"))).toBe(true)
    expect(namesNoSession(req("/apps/a/tool-call?callerSessionId=s"))).toBe(false)
    expect(namesNoSession(req("/apps/a/tool-call", { "x-agentproto-claude-session": "c" }))).toBe(false)
  })
})

describe("the field is kept", () => {
  it("the record built at install and resync carries it, and a restarted registry reads it back", async () => {
    const handle = defineApp({ id: APP, agents: [], workflows: [], tools: (await loadAppBundledTools(dir)).tools, ui: { html: "<html></html>", pageTools: [NOTE] } })
    const ui = installedUiRecord(join(dir, "index.html"), handle.ui, false)
    expect(ui.pageTools).toEqual([NOTE])
    const persistPath = join(dir, "apps.json")
    createAppRegistry({ persistPath }).upsertApp({ ...base(APP), ui })
    expect(createAppRegistry({ persistPath }).getApp(APP)?.ui?.pageTools).toEqual([NOTE])
  })
})

describe("app_install", () => {
  async function installWith(pageTools: string[], extraTool?: string): Promise<{ text: string; installed: ReturnType<ReturnType<typeof createAppRegistry>["getApp"]> }> {
    if (extraTool) {
      await writeManifest("tools", extraTool, "TOOL.md", { schema: "agentproto/tool/v1", id: extraTool, name: extraTool, description: "x", version: "1.0.0", inputs: { type: "object", properties: {} }, outputs: { type: "object", properties: {} } })
    }
    await defineApp({ id: APP, agents: [], workflows: [], tools: (await loadAppBundledTools(dir)).tools, ui: { html: "<html></html>", pageTools } }).emit(dir)
    const appRegistry = createAppRegistry()
    const server = new McpServer({ name: "t", version: "0" })
    registerAppTools(server, {
      registry: createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false }),
      listRegisteredToolIds: async () => [],
      appRegistry,
      resolveAgentAdapter: async () => ({ startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }), commandPreview: "mock" }),
    } as never)
    const [c, srv] = InMemoryTransport.createLinkedPair()
    await server.connect(srv)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(c)
    try {
      const out = await client.callTool({ name: "app_install", arguments: { dir } })
      return { text: (out.content as Array<{ text: string }>)[0]!.text, installed: appRegistry.getApp(APP) }
    } finally { await client.close() }
  }
  it("refuses a page-only id that is a daemon tool name, and installs nothing", async () => {
    const r = await installWith(["session_list"], "session_list")
    expect(r.text).toMatch(/session_list.*daemon tool/)
    expect(r.installed).toBeUndefined()
  })
  it("installs an app whose page-only tool is its own, and the record keeps it", async () => {
    const r = await installWith([NOTE])
    expect(r.installed?.ui?.pageTools).toEqual([NOTE])
  })
})
