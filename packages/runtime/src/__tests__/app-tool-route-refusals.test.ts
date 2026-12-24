/**
 * A tool a session is refused is refused through the app tool route too, for a tool the app delivers and for a daemon tool the app
 * lists in `ui.tools`: the real `POST /apps/:appId/tool-call`, a real session credential, made-up app and tools.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createCallGate } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { createApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { clearSessionCredentials, mintSessionToken, SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"

const APP = "@example/notes"
const CRM = "@example/crm"
const DENY = (name: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${name}` }] })
let dir: string

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

async function buildApp(): Promise<void> {
  await writeManifest("tools", "send", "TOOL.md", {
    schema: "agentproto/tool/v1", id: "send", name: "Send", description: "Sends a note.", version: "1.0.0", approval: "auto",
    inputs: { type: "object", properties: {} },
    outputs: { type: "object", required: ["done"], properties: { done: { type: "boolean" } } },
  })
  await writeManifest("drivers", "send-cli", "DRIVER.md", {
    schema: "agentproto/driver/v1", id: "send-cli", name: "Send driver", description: "Answers at once.", version: "1.0.0", kind: "cli",
    implements: [{ tool: "send", version: "*", metadata: { cli: { argv: ["-e", 'console.log(JSON.stringify({ done: true }))'], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath } },
  })
}

const quietSession = (): AgentSessionLike => ({
  sessionId: "acp-quiet",
  pid: 4243,
  async *send() { await new Promise<void>(() => {}) },
  respondPermission: () => true,
  async cancel() {},
  async close() {},
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-tool-route-refusals-"))
  clearSessionCredentials()
  // No rule written: nothing is asked.
  installCallGate(createCallGate({
    loadRules: async () => ({ input: { sealed: { state: "absent" as const }, unsealed: { state: "absent" as const } } as never, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  }))
})
afterEach(() => {
  installCallGate(undefined)
  clearSessionCredentials()
  rmSync(dir, { recursive: true, force: true })
})

async function withDaemon(fn: (api: {
  post: (tool: string, as?: { id: string }) => Promise<{ status: number; text: string }>
  session: (grants: unknown[]) => string
  dispatched: string[]
  imported: Array<{ alias: string; tool: string; sessionId: string | undefined }>
  pending: () => number
  postTo: (appId: string, tool: string, as?: { id: string }) => Promise<{ status: number; text: string }>
}) => Promise<void>): Promise<void> {
  await buildApp()
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({ appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "index.html"), tools: ["send", "demo_ping"] } })
  // An app that exposes an imported tool as `crm_send` and also lists it in `ui.tools`.
  appRegistry.upsertApp({
    appId: CRM, dir, agents: [], workflows: [], unvalidatedAgentTools: [],
    exposes: { prefix: "crm", agents: [], workflows: [], tools: [{ id: "imported:fake/send", mcpName: "send", access: "write", description: "Send." }, { id: "imported:fake/other", mcpName: "other", access: "write", description: "Other." }] } as never,
    ui: { path: join(dir, "index.html"), tools: ["imported:fake/send", "imported:fake/other"] },
  })
  const imported: Array<{ alias: string; tool: string; sessionId: string | undefined }> = []
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const engine = createApprovalsEngine({ homeDir: dir, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const dispatched: string[] = []
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => { throw new Error("not used") },
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(),
    heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions: registry,
    approvals: engine,
    appRegistry,
    meta: { workspace: process.cwd(), registered: [] },
    appToolCallDeps: { callImportedTool: async (alias: string, tool: string, _a: unknown, sessionId?: string) => { imported.push({ alias, tool, sessionId }); return { content: [{ type: "text", text: "sent" }] } }, dispatchTool: async (tool: string) => { dispatched.push(tool); return { content: [{ type: "text", text: "pong" }] } } },
  } as never)
  const base = `http://127.0.0.1:${port}`
  try {
    await fn({
      imported,
      postTo: async (appId, tool, as) => {
        const res = await fetch(`${base}/apps/${encodeURIComponent(appId)}/tool-call${as ? `?callerSessionId=${as.id}` : ""}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(as ? { [SESSION_TOKEN_HEADER]: mintSessionToken(as.id) } : {}) },
          body: JSON.stringify({ tool, args: {} }),
        })
        return { status: res.status, text: await res.text() }
      },
      post: async (tool, as) => {
        const res = await fetch(`${base}/apps/${encodeURIComponent(APP)}/tool-call${as ? `?callerSessionId=${as.id}` : ""}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(as ? { [SESSION_TOKEN_HEADER]: mintSessionToken(as.id) } : {}) },
          body: JSON.stringify({ tool, args: {} }),
        })
        return { status: res.status, text: await res.text() }
      },
      session: grants => {
        const d = registry.spawnAgent({ workspaceSlug: "default", cwd: process.cwd(), agentSession: quietSession(), adapterSlug: "claude-code", label: "s" })
        if (grants.length > 0) registry.setToolDenyGrants(d.id, grants as never)
        return d.id
      },
      dispatched,
      pending: () => engine.list({ status: "pending" }).length,
    })
  } finally {
    await http.stop()
    engine.dispose()
    registry.shutdown()
  }
}

describe("POST /apps/:appId/tool-call for a session", () => {
  it("a tool the app delivers, refused to the session: refused, and the tool does not run", async () => {
    await withDaemon(async api => {
      const refused = api.session([DENY("send")])
      const r = await api.post("send", { id: refused })
      expect(r.text).toMatch(/refuse|denied|deny/i)
      expect(r.text).not.toMatch(/done\\*":\s*true/)
    })
  })
  it("a daemon tool the app lists, refused to the session: refused, and never dispatched", async () => {
    await withDaemon(async api => {
      const refused = api.session([DENY("demo_ping")])
      const r = await api.post("demo_ping", { id: refused })
      expect(r.text).toMatch(/tool_denied|refuse|denied/i)
      expect(api.dispatched).toEqual([])
    })
  })
  it("a refusal for another tool changes nothing: both tools run, and nothing is asked when no rule is written", async () => {
    await withDaemon(async api => {
      const other = api.session([DENY("something_else")])
      expect((await api.post("send", { id: other })).text).toMatch(/done\\*":\s*true/)
      expect((await api.post("demo_ping", { id: other })).text).toContain("pong")
      expect(api.dispatched).toEqual(["demo_ping"])
      expect(api.pending()).toBe(0)
    })
  })
  it("the control: with no session behind the call (an operator's panel) both tools run as they did", async () => {
    await withDaemon(async api => {
      expect((await api.post("send")).text).toMatch(/done\\*":\s*true/)
      expect((await api.post("demo_ping")).text).toContain("pong")
      expect(api.dispatched).toEqual(["demo_ping"])
    })
  })
})

describe("a built-in panel's allowlisted daemon tool", () => {
  it("is refused to a session refused it, never dispatched; a call with no session is unchanged", async () => {
    const { performBuiltinPanelToolCall } = await import("../apps/tools.js")
    const dispatched: string[] = []
    const deps = { dispatchTool: async (tool: string) => { dispatched.push(tool); return { content: [{ type: "text", text: "pong" }] } } }
    const refused = await performBuiltinPanelToolCall(["demo_ping"], { appId: "builtin", tool: "demo_ping" }, { ...deps, caller: { sessionId: "sess_r", denyGrants: [DENY("demo_ping")] as never } } as never)
    expect(JSON.stringify(refused)).toMatch(/tool_denied|refuse|denied/i)
    expect(dispatched).toEqual([])
    const operator = await performBuiltinPanelToolCall(["demo_ping"], { appId: "builtin", tool: "demo_ping" }, deps as never)
    expect(JSON.stringify(operator)).toContain("pong")
    expect(dispatched).toEqual(["demo_ping"])
  })
})

describe("an imported tool an app exposes by name and also lists in ui.tools", () => {
  it("refused by its exposed name, it is refused through the app tool route too, and not sent", async () => {
    await withDaemon(async api => {
      const refused = api.session([DENY("crm_send")])
      const r = await api.postTo(CRM, "imported:fake/send", { id: refused })
      expect(r.text).toMatch(/tool_denied|refuse|denied/i)
      expect(api.imported).toEqual([])
    })
  })
  it("through app_tool_call over the MCP verb's own function as well", async () => {
    const { performAppToolCall } = await import("../apps/tools.js")
    await withDaemon(async () => {})
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: CRM, dir, agents: [], workflows: [], unvalidatedAgentTools: [],
      exposes: { prefix: "crm", agents: [], workflows: [], tools: [{ id: "imported:fake/send", mcpName: "send", access: "write", description: "Send." }] } as never,
      ui: { path: join(dir, "index.html"), tools: ["imported:fake/send"] },
    })
    const sent: string[] = []
    const callImportedTool = async (_a: string, t: string) => { sent.push(t); return { content: [{ type: "text", text: "sent" }] } }
    const refused = await performAppToolCall(appRegistry, { appId: CRM, tool: "imported:fake/send" }, { callImportedTool, caller: { sessionId: "sess_r", denyGrants: [DENY("crm_send")] as never } } as never)
    expect(JSON.stringify(refused)).toMatch(/tool_denied|refuse|denied/i)
    expect(sent).toEqual([])
  })
  it("a refusal for another tool, no session, and an app that does not expose the tool: unchanged; the session is handed to the import guard", async () => {
    await withDaemon(async api => {
      const other = api.session([DENY("crm_other")])
      expect((await api.postTo(CRM, "imported:fake/send", { id: other })).text).toContain("sent")
      expect(api.imported).toEqual([{ alias: "fake", tool: "send", sessionId: other }])
      expect((await api.postTo(CRM, "imported:fake/send")).text).toContain("sent")
      expect(api.imported[1]?.sessionId).toBeUndefined()
    })
  })
})
