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
import { nativeTarget } from "../permissions/target-id.js"
import { WEB_CLICK_CHANNEL as CLICK } from "../approvals/registry.js"
import { createActionGate } from "../permissions/action-gate.js"
import { installActionGate } from "../permissions/action-gate.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createImportedCallGuard } from "../permissions/imported-call-gate.js"
import { importedExposedNames } from "../apps/reachable-names.js"

const APP = "@example/notes"
const CRM = "@example/crm"
const DENY = (name: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${name}` }] })
let dir: string
const hinted = new Set<string>() // the daemon tools registered as read-only

/** The sentence a caller of the route receives: the error inside the result, once. */
const errorOf = (body: string): string => JSON.parse((JSON.parse(body) as { content: Array<{ text: string }> }).content[0]!.text).error as string
const SENT_REFUSAL = 'app_tool_call: imported "fake".send: an explicit deny (policy input 0, grant 0) refuses agentproto/crm_send; nothing was sent.'

/** What the daemon does for an imported tool: the real guard (with the names the installed apps expose it under) decides, and only then is the call sent. */
const importedThroughGuard = (
  registry: ReturnType<typeof createSessionsRegistry>, appRegistry: ReturnType<typeof createAppRegistry>, engine: ReturnType<typeof createApprovalsEngine>,
  sent: Array<{ alias: string; tool: string; sessionId: string | undefined }>,
) => {
  const guard = createImportedCallGuard({ registry, workspace: dir, approvals: engine, exposedNames: (alias, tool) => importedExposedNames(appRegistry.listApps(), alias, tool) })
  return async (alias: string, tool: string, args: unknown, sessionId?: string) => {
    const verdict = await guard({ alias, toolName: tool, args, ...(sessionId ? { context: { callerSessionId: sessionId } } : {}) } as never)
    // As `callImportedAppTool` (index.ts) does: a refusal is thrown, with the same words.
    if (!verdict.allow) throw new Error(`app_tool_call: imported "${alias}".${tool}: ${verdict.reason}`)
    sent.push({ alias, tool, sessionId })
    return { content: [{ type: "text", text: "sent" }] }
  }
}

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
  hinted.clear()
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
  installActionGate(undefined)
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
  engine: ReturnType<typeof createApprovalsEngine>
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
    appToolCallDeps: { callImportedTool: importedThroughGuard(registry, appRegistry, engine, imported), dispatchTool: Object.assign(async (tool: string) => { dispatched.push(tool); return { content: [{ type: "text", text: "pong" }] } }, { readOnlyHintOf: async (tool: string) => (hinted.has(tool) ? true : undefined) }) },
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
      engine,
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
      // The words the caller receives, with the verb's name said once.
      expect(errorOf(r.text)).toBe(SENT_REFUSAL)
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
    const sent: Array<{ alias: string; tool: string; sessionId: string | undefined }> = []
    const sessions = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions-2") })
    const engine = createApprovalsEngine({ homeDir: join(dir, "approvals-2"), sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
    try {
      const d = sessions.spawnAgent({ workspaceSlug: "default", cwd: process.cwd(), agentSession: quietSession(), adapterSlug: "claude-code", label: "s" })
      sessions.setToolDenyGrants(d.id, [DENY("crm_send")] as never)
      const refused = await performAppToolCall(appRegistry, { appId: CRM, tool: "imported:fake/send" }, { callImportedTool: importedThroughGuard(sessions, appRegistry, engine, sent), caller: { sessionId: d.id, denyGrants: [DENY("crm_send")] as never } } as never)
      expect(errorOf(JSON.stringify(refused))).toBe(SENT_REFUSAL)
      expect(sent).toEqual([])
    } finally {
      engine.dispose()
      sessions.shutdown()
    }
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

describe("a daemon tool the app lists, under a rule written for the session", () => {
  const ruled = (decision: "deny" | "ask", engine: ReturnType<typeof createApprovalsEngine>) => installCallGate(createCallGate({
    loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [nativeTarget("demo_ping")]: decision } } }), unsealed: { state: "absent" as const } }, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
    engine: engine as never,
  }))

  it("a written deny refuses it, and it is never dispatched", async () => {
    await withDaemon(async api => {
      ruled("deny", api.engine)
      const who = api.session([])
      const r = await api.post("demo_ping", { id: who })
      expect(r.text).toMatch(/refus|denied|deny/i)
      expect(api.dispatched).toEqual([])
      expect(api.pending()).toBe(0)
    })
  })

  it("a written ask opens one card, and the tool runs after the yes, never before", async () => {
    await withDaemon(async api => {
      ruled("ask", api.engine)
      const who = api.session([])
      const call = api.post("demo_ping", { id: who })
      for (let i = 0; i < 200 && api.pending() < 1; i++) await new Promise(r => setTimeout(r, 10))
      expect(api.pending()).toBe(1)
      expect(api.dispatched).toEqual([])
      const [card] = api.engine.list({ status: "pending" })
      await api.engine.decideByChannel(card!.id, "approve", CLICK, { ipAddress: "127.0.0.1", userAgent: "test" })
      const r = await call
      expect(r.text).toContain("pong")
      expect(api.dispatched).toEqual(["demo_ping"])
      expect(api.engine.list({ status: "pending" })).toHaveLength(0)
    })
  })
})

describe("the action gate in enforce: a daemon tool announced read-only is judged the same through /mcp and through the app tool route", () => {
  it("through /mcp the registration's hint lets it run; the dispatcher reads that same registration for the route", async () => {
    installActionGate(createActionGate({ mode: "enforce" }))
    const server = new McpServer({ name: "t", version: "0" })
    const gated = withToolDenyGate(server, [], "sess_x", (await import("../permissions/action-gate.js")).installedActionGate())
    gated.registerTool("demo_ping", { description: "d", annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }))
    // the shape the daemon's dispatcher reads the hint from
    const registered = (server as unknown as { _registeredTools: Record<string, { annotations?: { readOnlyHint?: boolean }; handler?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> })._registeredTools
    expect(registered.demo_ping?.annotations?.readOnlyHint).toBe(true)
    const out = await registered.demo_ping!.handler!({}, {})
    expect(JSON.stringify(out)).toContain("pong")
  })
  it("through the route the same tool runs when the dispatcher knows its hint, and is refused as unclassified when it does not", async () => {
    installActionGate(createActionGate({ mode: "enforce" }))
    await withDaemon(async api => {
      const who = api.session([])
      hinted.add("demo_ping")
      expect((await api.post("demo_ping", { id: who })).text).toContain("pong")
      expect(api.dispatched).toEqual(["demo_ping"])
      hinted.clear()
      const refused = await api.post("demo_ping", { id: who })
      expect(refused.text).toMatch(/unclassified|refus|denied/i)
      expect(api.dispatched).toEqual(["demo_ping"])
    })
  })
})
