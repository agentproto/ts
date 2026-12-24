/**
 * Who calls through `app_call`: the calling app is proved by its call token. Real paths: the registered tool over an in-memory MCP
 * connection, and `/mcp` of a real HTTP server with the token header; the tables cross token × declaration × setting × refusal of
 * the session behind the token. Made-up apps, sessions and grants.
 */

import type { Grant } from "@agentproto/policy"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { APP_CALL_TOKEN_HEADER, clearCallTokens, mintCallToken } from "../approvals/app-calls/tokens.js"
import { configuredAppCallDeclared, declaredCallCounts, DECLARED_PAIRS_MAX, resetAppCallDeclaredMode, resetDeclaredCallCounts, resolveAppCaller } from "../apps/app-call-caller.js"
import { initDataRoot } from "../apps/data-markers.js"
import { createAppRegistry, type InstalledApp } from "../apps/registry.js"
import { registerAppTools } from "../apps/tools.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { currentRunApp, currentRunLaunchers, withRunApp, withRunLaunchers } from "../orchestration/run-launchers-context.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { resetInheritDenyMode } from "../tools/inherit-deny.js"

const deny = (tool: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const CONSUMER = "@t/consumer"
const OTHER = "@t/other"
const THIRD = "@t/third"
const PROVIDER = "@t/provider"

let root: string
let home: string
let oldHome: string | undefined
const setConfig = (tools: Record<string, string>) => writeFileSync(join(home, "config.json"), JSON.stringify({ tools }))

const fake = (): AgentSessionLike => ({ sessionId: "acp_test", async *send() { return }, async cancel() {}, async close() {} })
const registry = createSessionsRegistry({ persist: false })
const sessionFor = (kind: "none" | "own" | "inherited"): string =>
  registry.spawnAgent({
    workspaceSlug: "default", cwd: "/tmp", agentSession: fake(), adapterSlug: "mock",
    ...(kind === "own" ? { toolDenyGrants: [deny("app_call")] } : {}),
    ...(kind === "inherited" ? { inheritedToolDenyGrants: [deny("app_call")] } : {}),
  }).id

const manifest = (over: Partial<InstalledApp> & { appId: string }): Omit<InstalledApp, "installedAt"> =>
  ({ dir: "/tmp/x", dataDir: join(root, encodeURIComponent(over.appId)), agents: [], workflows: [], unvalidatedAgentTools: [], ...over }) as Omit<InstalledApp, "installedAt">

const appRegistry = createAppRegistry({ persist: false })
const seen: Array<{ args: Record<string, unknown>; launchers: unknown; runApp: string | undefined }> = []
let inside: (() => Promise<void>) | undefined
const runner = {
  startFromFile: vi.fn(async (args: Record<string, unknown>) => {
    seen.push({ args, launchers: currentRunLaunchers()?.map(l => ({ sessionId: l.sessionId, proved: l.proved, denyGrants: l.denyGrants, inheritedDenyGrants: l.inheritedDenyGrants })), runApp: currentRunApp() })
    await inside?.()
    return { runId: "run_1" }
  }),
  status: vi.fn(() => ({ status: "done", output: { ok: true } })),
} as unknown as WorkflowRunner

function mcpServerFor(appCallToken: string | undefined): McpServer {
  const server = new McpServer({ name: "main", version: "0" })
  registerAppTools(server, {
    registry, appRegistry, workflowRunner: runner,
    listRegisteredToolIds: async () => [], dispatchTool: async () => ({}),
    loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    ...(appCallToken !== undefined ? { appCallToken } : {}),
  })
  return server
}

type Door = "mcp tool" | "http /mcp"
let base = ""
let stopHttp: (() => Promise<void>) | undefined
let tokenForHttp: string | undefined

async function callApp(door: Door, token: string | undefined, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const client = new Client({ name: "c", version: "0" })
  if (door === "mcp tool") {
    const [c, s] = InMemoryTransport.createLinkedPair()
    await mcpServerFor(token).connect(s)
    await client.connect(c)
  } else {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: token !== undefined ? { [APP_CALL_TOKEN_HEADER]: token } : {} } }))
  }
  try {
    const res = (await client.callTool({ name: "app_call", arguments: args })) as { isError?: boolean; content: Array<{ text?: string }> }
    return { isError: res.isError === true, text: res.content.map(c => c.text ?? "").join("\n") }
  } finally {
    await client.close()
  }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "app-call-caller-"))
  initDataRoot(root)
  for (const id of [CONSUMER, THIRD]) appRegistry.upsertApp(manifest({ appId: id, requires: [PROVIDER], requiresApps: [{ id: PROVIDER, workflows: ["do-it"] }] }))
  appRegistry.upsertApp(manifest({ appId: OTHER }))
  appRegistry.upsertApp(manifest({ appId: PROVIDER, version: "1.0.0", workflows: [{ id: "do-it", path: "/tmp/p/do-it/WORKFLOW.md" }], exposes: { agents: [], workflows: ["do-it"] } }))
  const port = await new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as AddressInfo).port; srv.close(() => resolve(p)) })
  })
  const http = await startHttpServer({
    port, auth: { mode: "none" },
    mcpServerFactory: async (_deny, _caller, _origin, _deferred, _allow, _surface, _cred, _profile, _base, appCallToken) => { tokenForHttp = appCallToken; return mcpServerFor(appCallToken) },
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(),
    heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
  })
  base = `http://127.0.0.1:${port}`
  stopHttp = () => http.stop()
})
afterAll(async () => {
  await stopHttp?.()
  registry.shutdown()
  rmSync(root, { recursive: true, force: true })
})
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "app-call-caller-home-"))
  mkdirSync(home, { recursive: true })
  oldHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetInheritDenyMode()
  resetAppCallDeclaredMode()
  resetDeclaredCallCounts()
  clearCallTokens()
  seen.length = 0
  inside = undefined
  tokenForHttp = undefined
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldHome
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

type TokenKind = "valid (the consumer's)" | "valid (another app's)" | "absent" | "expired" | "unknown (another daemon)" | "forged"
type Declared = "absent" | "same" | "different"
type Refusal = "none" | "own" | "inherited"

function mint(kind: TokenKind, sessionId: string): string | undefined {
  const base = { toolId: "send", sessionId, sessionProved: true }
  if (kind === "valid (the consumer's)") return mintCallToken({ appId: CONSUMER, ...base }).token
  if (kind === "valid (another app's)") return mintCallToken({ appId: OTHER, ...base }).token
  if (kind === "expired") return mintCallToken({ appId: CONSUMER, ...base, now: Date.now() - 120_000, timeoutMs: 1000 }).token
  if (kind === "unknown (another daemon)") return `apct_${"A".repeat(43)}`
  if (kind === "forged") return "apct_forged"
  return undefined
}

/** What the table says must happen: the text the refusal carries, or undefined when the call goes through. */
function expected(token: TokenKind, declared: Declared, setting: "report" | "on", refusal: Refusal): { refused: RegExp } | { callerApp: { appId: string; proved: boolean }; launched: boolean } {
  if (token === "expired" || token === "unknown (another daemon)" || token === "forged") return { refused: /the declared caller is not used instead/ }
  if (token === "absent") {
    if (declared === "absent") return { refused: /callerAppId is required/ }
    if (setting === "on") return { refused: /only declared/ }
    return { callerApp: { appId: declared === "same" ? CONSUMER : THIRD, proved: false }, launched: false }
  }
  const tokenApp = token === "valid (the consumer's)" ? CONSUMER : OTHER
  if (declared === "different") return { refused: /is not the app of the call token/ }
  if (refusal !== "none") return { refused: /app_call/ }
  if (tokenApp === OTHER) return { refused: /does not declare a dependency/ }
  return { callerApp: { appId: tokenApp, proved: true }, launched: true }
}

const tokens: TokenKind[] = ["valid (the consumer's)", "valid (another app's)", "absent", "expired", "unknown (another daemon)", "forged"]
const declarations: Declared[] = ["absent", "same", "different"]
const refusals: Refusal[] = ["none", "own", "inherited"]

for (const door of ["mcp tool", "http /mcp"] as const) {
  describe(`${door}: the calling app is proved by its call token`, () => {
    const rows: Array<[TokenKind, Declared, "report" | "on", Refusal]> = []
    for (const t of tokens) for (const d of declarations) for (const s of ["report", "on"] as const) for (const r of refusals) rows.push([t, d, s, r])
    it.each(rows)("token %s, declared %s, appCallDeclared %s, session refusal %s", async (token, declared, setting, refusal) => {
      setConfig({ appCallDeclared: setting, inheritDeny: "on" })
      const sid = sessionFor(refusal)
      const raw = mint(token, sid)
      const tokenApp = token === "valid (another app's)" ? OTHER : CONSUMER
      const args: Record<string, unknown> = { appId: PROVIDER, workflow: "do-it", ...(declared === "absent" ? {} : { callerAppId: declared === "same" ? (token === "absent" ? CONSUMER : tokenApp) : THIRD }) }
      const want = expected(token, declared, setting, refusal)
      const res = await callApp(door, raw, args)
      if ("refused" in want) {
        expect(res.isError, res.text).toBe(true)
        expect(res.text).toMatch(want.refused)
        expect(runner.startFromFile).not.toHaveBeenCalled()
      } else {
        expect(res.isError, res.text).toBe(false)
        expect(seen).toHaveLength(1)
        expect(seen[0]!.args.callerApp).toEqual(want.callerApp)
        expect((seen[0]!.launchers as Array<{ sessionId: string; proved: boolean }> | undefined)?.map(l => [l.sessionId, l.proved])).toEqual(want.launched ? [[sid, true]] : undefined)
      }
      // the header reaches the tool only as the one value of its own request
      if (door === "http /mcp") expect(tokenForHttp).toBe(raw)
      // the token is nowhere in what the call wrote or answered
      if (raw !== undefined) {
        const written = JSON.stringify([res, seen, vi.mocked(console.error).mock.calls])
        expect(written).not.toContain(raw)
      }
    })
  })
}

describe("a step of a workflow that an app owns", () => {
  const args = { appId: PROVIDER, workflow: "do-it" }
  it("calls as the app that owns the workflow, proved, and a declared caller that differs is refused", async () => {
    setConfig({ appCallDeclared: "on" })
    const ok = await withRunApp(CONSUMER, () => callApp("mcp tool", undefined, args))
    expect(ok.isError, ok.text).toBe(false)
    expect(seen[0]!.args.callerApp).toEqual({ appId: CONSUMER, proved: true })
    const mismatch = await withRunApp(CONSUMER, () => callApp("mcp tool", undefined, { ...args, callerAppId: THIRD }))
    expect(mismatch.text).toMatch(/is not the app this workflow belongs to/)
    expect(seen).toHaveLength(1)
  })
  it("a workflow no app owns declares its caller like anyone", async () => {
    setConfig({ appCallDeclared: "on" })
    const res = await withRunApp(undefined, () => callApp("mcp tool", undefined, { ...args, callerAppId: CONSUMER }))
    expect(res.text).toMatch(/only declared/)
  })
})

describe("a call inside a call", () => {
  it("is judged at every depth for the app of its own token and the session that started it all", async () => {
    setConfig({ appCallDeclared: "on", inheritDeny: "on" })
    const sid = sessionFor("none")
    const outer = mintCallToken({ appId: CONSUMER, toolId: "send", sessionId: sid, sessionProved: true }).token
    const inner = mintCallToken({ appId: THIRD, toolId: "send", sessionId: sid, sessionProved: true }).token
    let innerAnswer: { isError: boolean; text: string } | undefined
    let nested = false
    inside = async () => {
      if (nested) return
      nested = true
      innerAnswer = await callApp("mcp tool", inner, { appId: PROVIDER, workflow: "do-it" })
    }
    const res = await callApp("mcp tool", outer, { appId: PROVIDER, workflow: "do-it" })
    expect(res.isError, res.text).toBe(false)
    expect(innerAnswer?.isError, innerAnswer?.text).toBe(false)
    expect(seen.map(s => s.args.callerApp)).toEqual([{ appId: CONSUMER, proved: true }, { appId: THIRD, proved: true }])
    for (const s of seen) expect((s.launchers as Array<{ sessionId: string }>).map(l => l.sessionId)).toEqual([sid])
  })
  it("the token ends with its call: used again afterwards it is refused, not read as no token", async () => {
    setConfig({ appCallDeclared: "report" })
    const minted = mintCallToken({ appId: CONSUMER, toolId: "send", sessionProved: false })
    expect((await callApp("mcp tool", minted.token, { appId: PROVIDER, workflow: "do-it" })).isError).toBe(false)
    minted.end()
    const again = await callApp("mcp tool", minted.token, { appId: PROVIDER, workflow: "do-it", callerAppId: CONSUMER })
    expect(again.isError).toBe(true)
    expect(again.text).toMatch(/the declared caller is not used instead/)
    expect(seen).toHaveLength(1)
  })
})

describe("what the session behind the token inherits", () => {
  it("under report it is carried with the run and does not stop the call; under on it does", async () => {
    const sid = sessionFor("inherited")
    const token = () => mintCallToken({ appId: CONSUMER, toolId: "send", sessionId: sid, sessionProved: true }).token
    setConfig({ inheritDeny: "report" })
    const ran = await callApp("mcp tool", token(), { appId: PROVIDER, workflow: "do-it" })
    expect(ran.isError, ran.text).toBe(false)
    expect((seen[0]!.launchers as Array<{ inheritedDenyGrants?: unknown[] }>)[0]!.inheritedDenyGrants).toHaveLength(1)
    resetInheritDenyMode()
    setConfig({ inheritDeny: "on" })
    expect((await callApp("mcp tool", token(), { appId: PROVIDER, workflow: "do-it" })).isError).toBe(true)
  })
})

describe("a call that only declares its caller", () => {
  const args = { appId: PROVIDER, workflow: "do-it", callerAppId: CONSUMER, input: { secret: "hunter2" } }
  it("is counted and written once per pair of apps, without what the call carried", async () => {
    setConfig({ appCallDeclared: "report" })
    for (let i = 0; i < 3; i++) expect((await callApp("mcp tool", undefined, args)).isError).toBe(false)
    expect((await callApp("mcp tool", undefined, { ...args, callerAppId: THIRD })).isError).toBe(false)
    expect(declaredCallCounts()).toEqual([
      { declaredApp: CONSUMER, targetApp: PROVIDER, count: 3 },
      { declaredApp: THIRD, targetApp: PROVIDER, count: 1 },
    ])
    const lines = vi.mocked(console.error).mock.calls.map(c => String(c[0])).filter(l => l.startsWith("app_call_declared:"))
    expect(lines).toHaveLength(2)
    expect(lines.join("\n")).not.toContain("hunter2")
  })
  it("keeps a bounded number of pairs in memory", () => {
    for (let i = 0; i < DECLARED_PAIRS_MAX + 50; i++) resolveAppCaller({ token: undefined, declaredApp: `@t/app${i}`, runApp: undefined, targetApp: PROVIDER, mode: "report" })
    expect(declaredCallCounts()).toHaveLength(DECLARED_PAIRS_MAX)
    expect(declaredCallCounts().some(c => c.declaredApp === "@t/app0")).toBe(false)
    expect(declaredCallCounts().some(c => c.declaredApp === `@t/app${DECLARED_PAIRS_MAX + 49}`)).toBe(true)
  })
})

describe("a workflow opened from a step of another app", () => {
  const args = { appId: PROVIDER, workflow: "do-it" }
  it("a run no app owns declares its caller, a run another app owns calls as that app, and the step after it is the first app's again", async () => {
    setConfig({ appCallDeclared: "on" })
    await withRunApp(CONSUMER, async () => {
      const outsideApp = await withRunApp(undefined, () => callApp("mcp tool", undefined, { ...args, callerAppId: CONSUMER }))
      expect(outsideApp.text).toMatch(/only declared/)
      expect(await withRunApp(undefined, async () => currentRunApp())).toBeUndefined()
      const otherApp = await withRunApp(THIRD, () => callApp("mcp tool", undefined, args))
      expect(otherApp.isError, otherApp.text).toBe(false)
      expect(seen.at(-1)!.args.callerApp).toEqual({ appId: THIRD, proved: true })
      const back = await callApp("mcp tool", undefined, args)
      expect(back.isError, back.text).toBe(false)
      expect(seen.at(-1)!.args.callerApp).toEqual({ appId: CONSUMER, proved: true })
      expect(currentRunApp()).toBe(CONSUMER)
    })
  })
})

describe("every session behind the run the calling tool is a step of", () => {
  const args = { appId: PROVIDER, workflow: "do-it" }
  const own = (tool: string): Grant => deny(tool)
  const launcher = (sessionId: string, extra: Record<string, unknown> = {}) => ({ sessionId, proved: true, ...extra })
  const tokenWith = (sessionId: string, launchers: ReturnType<typeof launcher>[]) => mintCallToken({ appId: CONSUMER, toolId: "send", sessionId, sessionProved: true, launchers: launchers as never }).token
  const ids = () => (seen[0]!.launchers as Array<{ sessionId: string }>).map(l => l.sessionId)

  it("the run it starts keeps them all, with the refusals each carried, one that is gone included", async () => {
    setConfig({ inheritDeny: "on" })
    const s2 = sessionFor("none")
    const copy = [own("do_it_tool")]
    const res = await callApp("mcp tool", tokenWith(s2, [launcher("sess_gone", { denyGrants: copy }), launcher(s2)]), args)
    expect(res.isError, res.text).toBe(false)
    expect(ids()).toEqual(["sess_gone", s2])
    expect((seen[0]!.launchers as Array<{ denyGrants?: unknown[] }>)[0]!.denyGrants).toEqual(copy)
    const live = sessionFor("own")
    seen.length = 0
    const again = await callApp("mcp tool", tokenWith(s2, [launcher(live), launcher(s2), launcher(live)]), args)
    expect(again.isError, again.text).toBe(true)
  })

  it("a refusal of app_call itself by any of them stops the call: a live one, a gone one (its copy), one that inherited it under on and not under report", async () => {
    const s2 = sessionFor("none")
    setConfig({ inheritDeny: "on" })
    const gone = await callApp("mcp tool", tokenWith(s2, [launcher("sess_gone", { denyGrants: [own("app_call")] }), launcher(s2)]), args)
    expect(gone.isError).toBe(true)
    expect(gone.text).toMatch(/app_call/)
    const inherited = (): ReturnType<typeof tokenWith> => tokenWith(s2, [launcher("sess_gone", { inheritedDenyGrants: [own("app_call")] }), launcher(s2)])
    expect((await callApp("mcp tool", inherited(), args)).isError).toBe(true)
    resetInheritDenyMode()
    setConfig({ inheritDeny: "report" })
    seen.length = 0
    const report = await callApp("mcp tool", inherited(), args)
    expect(report.isError, report.text).toBe(false)
    expect((seen[0]!.launchers as Array<{ inheritedDenyGrants?: unknown[] }>)[0]!.inheritedDenyGrants).toHaveLength(1)
  })

  it("the session of the token is judged on the copy its launchers keep when its own line is gone: its own refusal, and an inherited one under on and not under report", async () => {
    const withCopy = (extra: Record<string, unknown>) => tokenWith("sess_gone", [launcher("sess_gone", extra)])
    setConfig({ inheritDeny: "on" })
    const own1 = await callApp("mcp tool", withCopy({ denyGrants: [own("app_call")] }), args)
    expect(own1.isError).toBe(true)
    expect(own1.text).toMatch(/sess_gone.*app_call|app_call.*sess_gone/s)
    expect((await callApp("mcp tool", withCopy({ inheritedDenyGrants: [own("app_call")] }), args)).isError).toBe(true)
    resetInheritDenyMode()
    setConfig({ inheritDeny: "report" })
    seen.length = 0
    const report = await callApp("mcp tool", withCopy({ inheritedDenyGrants: [own("app_call")] }), args)
    expect(report.isError, report.text).toBe(false)
    expect(runner.startFromFile).toHaveBeenCalledTimes(1)
  })

  it("the ones of the run's own context are kept too, and none is listed twice", async () => {
    setConfig({})
    const s2 = sessionFor("none")
    const res = await withRunLaunchers([{ sessionId: "sess_ctx", proved: false }], () => callApp("mcp tool", tokenWith(s2, [launcher(s2)]), args))
    expect(res.isError, res.text).toBe(false)
    expect(ids().sort()).toEqual(["sess_ctx", s2].sort())
  })
})

describe("the error code", () => {
  it("is in the answer beside the text, for the refusals of the caller and for the ones of the provider", async () => {
    setConfig({ appCallDeclared: "on" })
    const code = async (token: string | undefined, a: Record<string, unknown>) => (JSON.parse((await callApp("mcp tool", token, { appId: PROVIDER, workflow: "do-it", ...a })).text) as { errorCode?: string; error: string })
    expect((await code("apct_forged", {})).errorCode).toBe("token-invalid")
    expect((await code(mintCallToken({ appId: CONSUMER, toolId: "t", sessionProved: false }).token, { callerAppId: THIRD })).errorCode).toBe("caller-mismatch")
    expect((await code(undefined, {})).errorCode).toBe("caller-missing")
    expect((await code(undefined, { callerAppId: CONSUMER })).errorCode).toBe("declaration-refused")
    expect((await code(mintCallToken({ appId: OTHER, toolId: "t", sessionProved: false }).token, {})).errorCode).toBe("not-declared")
    expect((await code(mintCallToken({ appId: CONSUMER, toolId: "t", sessionProved: false }).token, { workflow: "nope" })).errorCode).toBe("workflow-not-allowed")
    const s = sessionFor("own")
    expect((await code(mintCallToken({ appId: CONSUMER, toolId: "t", sessionId: s, sessionProved: true }).token, {})).errorCode).toBe("session-refused")
    const refused = await code(undefined, { callerAppId: CONSUMER })
    expect(refused.error).toMatch(/only declared/)
  })
})

describe("the token header on /mcp", () => {
  it("opens nothing but app_call: the tool list and the answer of another tool are the same with it and without it", async () => {
    const withHeader = async (headers: Record<string, string>) => {
      const client = new Client({ name: "c", version: "0" })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }))
      try {
        const names = (await client.listTools()).tools.map(t => t.name).sort()
        const listed = (await client.callTool({ name: "app_list", arguments: {} })) as { isError?: boolean; content: Array<{ text?: string }> }
        return { names, listed: JSON.stringify(listed) }
      } finally {
        await client.close()
      }
    }
    const token = mintCallToken({ appId: CONSUMER, toolId: "send", sessionId: sessionFor("none"), sessionProved: true }).token
    expect(await withHeader({ [APP_CALL_TOKEN_HEADER]: token })).toEqual(await withHeader({}))
  })
})

describe("a token with sessions behind its run but no session of its own", () => {
  const args = { appId: PROVIDER, workflow: "do-it" }
  const noSession = (launchers: Array<Record<string, unknown>>) => mintCallToken({ appId: CONSUMER, toolId: "send", sessionProved: false, launchers: launchers as never }).token
  it("judges them for app_call and carries them with the run, as it does with a session", async () => {
    setConfig({ inheritDeny: "on" })
    const copy = deny("app_call")
    const refused = await callApp("mcp tool", noSession([{ sessionId: "sess_gone", proved: true, denyGrants: [copy] }]), args)
    expect(refused.isError).toBe(true)
    expect(JSON.parse(refused.text).errorCode).toBe("session-refused")
    const inherited = await callApp("mcp tool", noSession([{ sessionId: "sess_gone", proved: true, inheritedDenyGrants: [copy] }]), args)
    expect(inherited.isError).toBe(true)
    expect(seen).toHaveLength(0)
    const live = sessionFor("own")
    expect((await callApp("mcp tool", noSession([{ sessionId: live, proved: true }]), args)).isError).toBe(true)
    const ok = await callApp("mcp tool", noSession([{ sessionId: "sess_gone", proved: true, denyGrants: [deny("something_else")] }, { sessionId: "sess_two", proved: false }]), args)
    expect(ok.isError, ok.text).toBe(false)
    expect((seen[0]!.launchers as Array<{ sessionId: string; denyGrants?: unknown[] }>).map(l => l.sessionId)).toEqual(["sess_gone", "sess_two"])
    expect((seen[0]!.launchers as Array<{ denyGrants?: unknown[] }>)[0]!.denyGrants).toHaveLength(1)
  })
  it("a token with nobody behind it and no run around the call runs it with no sessions behind it", async () => {
    const res = await callApp("mcp tool", noSession([]), args)
    expect(res.isError, res.text).toBe(false)
    expect(seen[0]!.launchers).toBeUndefined()
  })
})

describe("a call made from a step of a run, with no token", () => {
  const args = { appId: PROVIDER, workflow: "do-it" }
  const ctx = [{ sessionId: "sess_ctx", proved: true, denyGrants: [deny("something_else")] }]
  it("by the app that owns the workflow: the sessions of the run follow it into the run it starts", async () => {
    const res = await withRunLaunchers(ctx, () => withRunApp(CONSUMER, () => callApp("mcp tool", undefined, args)))
    expect(res.isError, res.text).toBe(false)
    expect((seen[0]!.launchers as Array<{ sessionId: string }>).map(l => l.sessionId)).toEqual(["sess_ctx"])
    expect(seen[0]!.args.callerApp).toEqual({ appId: CONSUMER, proved: true })
  })
  it("by a declaration: the same", async () => {
    setConfig({ appCallDeclared: "report" })
    const res = await withRunLaunchers(ctx, () => callApp("mcp tool", undefined, { ...args, callerAppId: CONSUMER }))
    expect(res.isError, res.text).toBe(false)
    expect((seen[0]!.launchers as Array<{ sessionId: string }>).map(l => l.sessionId)).toEqual(["sess_ctx"])
    expect(seen[0]!.args.callerApp).toEqual({ appId: CONSUMER, proved: false })
  })
})


describe("a config file that cannot be read", () => {
  it("keeps the last value of tools.appCallDeclared and says so once, until it can be read again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    setConfig({ appCallDeclared: "on" })
    expect(await configuredAppCallDeclared()).toBe("on")
    writeFileSync(join(home, "config.json"), "{ not json")
    expect(await configuredAppCallDeclared()).toBe("on")
    expect(await configuredAppCallDeclared()).toBe("on")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain("tools.appCallDeclared stays on")
    setConfig({ appCallDeclared: "on" })
    expect(await configuredAppCallDeclared()).toBe("on")
    writeFileSync(join(home, "config.json"), "{ not json")
    await configuredAppCallDeclared()
    expect(warn).toHaveBeenCalledTimes(2)
  })
})
