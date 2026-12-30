/**
 * The two seams of an app tool call: a re-check between a person's yes and the run, and the identity of an imported call
 * apart from "unidentified caller". "It ran" is read from what the tool itself did (a file its driver writes, a counter in
 * the dispatcher or the imported server), never from the answer.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import matter from "gray-matter"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createCallGate, type CallGateDeps } from "../../approvals/call-gate/gate.js"
import { installCallGate } from "../../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"
import type { RulesInput } from "../../approvals/rules/types.js"
import { APP_CALL_TOKEN_ENV, clearCallTokens, mintCallToken } from "../../approvals/app-calls/tokens.js"
import { openWithCallToken } from "../../approvals/app-calls/open.js"
import { createApprovalsEngine } from "../../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../../approvals/registry.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { runWithProof } from "../../operator-proof/context.js"
import { appToolModeTarget } from "../../tool-mode/index.js"
import { nativeTarget } from "../../permissions/target-id.js"
import { handleAppUiToolCall } from "../../http/routes/apps.js"
import { installActionGate, type ActionGate } from "../../permissions/action-gate.js"
import { withRunLaunchers } from "../../orchestration/run-launchers-context.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { inProcessTools } from "../../tools/guarded-call/in-process-tools.js"
import { registerExposedAppTools } from "../exposed-tools.js"
import { initDataRoot } from "../data-markers.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { performAppToolCall, performBuiltinPanelToolCall, performExposedToolCall, registerAppTools, type AppToolCallDeps } from "../tools.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import type { AppToolApprovals } from "../tool-approval.js"

/** Run in the middle of the bundled path's own awaits (secrets, data bindings): where an access can be withdrawn. */
const during = vi.hoisted(() => ({ secrets: (): void => {}, bindings: (): void => {} }))
vi.mock("../secret-resolution.js", async load => {
  const real = await load<typeof import("../secret-resolution.js")>()
  return { ...real, mergeDeclaredSecrets: async (input: Parameters<typeof real.mergeDeclaredSecrets>[0]) => { const out = await real.mergeDeclaredSecrets(input); during.secrets(); return out } }
})
vi.mock("../data-bindings.js", async load => {
  const real = await load<typeof import("../data-bindings.js")>()
  return { ...real, resolveToolBindings: async (...args: Parameters<typeof real.resolveToolBindings>) => { const out = await real.resolveToolBindings(...args); during.bindings(); return out } }
})

/** The names registered in the process, held here so each test starts with none. */
const registeredNames = vi.hoisted(() => new Map<string, string>())
vi.mock("../../tool-jobs/exposed-targets.js", () => ({
  rememberExposedTarget: (name: string, target: string) => void registeredNames.set(name, target),
  exposedTargetOf: (name: string) => registeredNames.get(name),
}))

const APP = "@example/notes"
const FRONT = "@example/front"
const IMPORTED = "imported:media/list"
const SIGN = "imported:media/sign"
let dir: string
let apps: AppRegistry
let oldHome: string | undefined
let log: string[]
let rules: RulesInput

const ran = (): number => (existsSync(join(dir, "ran")) ? readFileSync(join(dir, "ran"), "utf8").length : 0)
const text = (r: unknown): string => JSON.stringify(r)
const codeOf = (r: unknown): string | undefined => (JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as { errorCode?: string }).errorCode

async function writeManifest(kind: "tools" | "drivers", id: string, file: "TOOL.md" | "DRIVER.md", data: Record<string, unknown>): Promise<void> {
  const target = join(dir, ".agentproto", kind, id, file)
  await mkdir(join(target, ".."), { recursive: true })
  await writeFile(target, matter.stringify("", data), "utf8")
}

/** A bundled tool whose driver appends one character to `ran` each time it runs. */
async function buildTool(id: string, approval: string): Promise<void> {
  await writeManifest("tools", id, "TOOL.md", {
    schema: "agentproto/tool/v1", id, name: id, description: "Sends a note.", version: "1.0.0", approval,
    inputs: { type: "object", properties: { approvalId: { type: "string" } } },
    outputs: { type: "object", required: ["done"], properties: { done: { type: "boolean" } } },
  })
  const script = `require("fs").appendFileSync(${JSON.stringify(join(dir, "ran"))}, "x"); console.log(JSON.stringify({ done: true }))`
  await writeManifest("drivers", `${id}-cli`, "DRIVER.md", {
    schema: "agentproto/driver/v1", id: `${id}-cli`, name: "Driver", description: "Marks the run.", version: "1.0.0", kind: "cli",
    implements: [{ tool: id, version: "*", metadata: { cli: { argv: ["-e", script], outputFormat: "json" } } }],
    metadata: { cli: { bin: process.execPath, sandbox: { env: { pass: [APP_CALL_TOKEN_ENV] } } } },
  })
}

/** An approvals engine where a person says yes at once. */
const yes = (during: () => void = () => {}) => {
  const request = vi.fn((_input: unknown, _requester: unknown) => ({ id: "apr_1", status: "pending" as const }))
  const consume = vi.fn(() => { log.push("consume") })
  return { request, consume, wait: vi.fn(async () => { during(); return { id: "apr_1", status: "approved" as const } }) }
}
const as = (a: unknown): AppToolApprovals => a as AppToolApprovals

const refuses = async () => { log.push("recheck"); return "revoked" }
const passes = async () => { log.push("recheck"); return undefined }
const throws = async (): Promise<string | undefined> => { log.push("recheck"); throw new Error("store at /private/path is unreadable") }

function gate(extra: Partial<CallGateDeps> = {}): void {
  installCallGate(createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:writer" }, launchers: [] }),
    attestedOperatorOf: () => "operator:writer",
    findApprovalForCall: () => undefined,
    ...extra,
  }))
}
const sealed = (target: string, decision: unknown): void => {
  rules = { sealed: parseRulesBlock({ defaults: { rules: { [target]: decision } } }), unsealed: { state: "absent" } }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "app-call-seams-"))
  oldHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = join(dir, "home")
  initDataRoot(join(dir, "home", "app-data"))
  log = []
  registeredNames.clear()
  during.secrets = () => {}
  during.bindings = () => {}
  rules = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
  clearCallTokens()
  gate()
  await buildTool("send", "always")
  await buildTool("peek", "auto")
  apps = createAppRegistry()
  const imp = (id: string, access: "read" | "approve") => ({ id, mcpName: id.replace(/\W/g, "_"), access, description: "A tool." })
  apps.upsertApp({
    appId: APP, dir, agents: [], workflows: [], unvalidatedAgentTools: [],
    ui: { path: join(dir, "ui.html"), tools: ["send", "peek", "demo_ping", IMPORTED, "mcp_imported_call"], toolScope: { [IMPORTED]: { instance: "$link.instance" } } },
    exposes: { prefix: "notes", agents: [], workflows: [], tools: [imp(SIGN, "approve"), imp("send", "approve"), imp("imported:media/peek", "read")] },
  } as never)
  apps.upsertApp({ appId: FRONT, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: [], crossApp: [{ app: APP, tools: ["send", SIGN] }] } } as never)
  await writeFile(join(dir, "home", "imported-mcps.json"), JSON.stringify({ version: 1, imports: [{ id: "media", alias: "media", appId: APP, addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "media", type: "stdio", command: "x", args: [] } }] }))
})
afterEach(() => {
  installCallGate(undefined)
  installActionGate(undefined)
  clearCallTokens()
  if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldHome
  rmSync(dir, { recursive: true, force: true })
})

const call = (tool: string, deps: AppToolCallDeps, claims?: Record<string, string>) => performAppToolCall(apps, { appId: APP, tool, args: {} }, deps, claims)

describe("re-check after a yes: the app's own bundled tool", () => {
  it("a refusal runs nothing, and the yes is spent", async () => {
    const approvals = yes()
    const out = await call("send", { approvals: as(approvals), recheckBeforeRun: refuses })
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
    expect(log).toEqual(["consume", "recheck"])
  })

  it("a re-check that throws runs nothing, and its own text is not passed on", async () => {
    const out = await call("send", { approvals: as(yes()), recheckBeforeRun: throws })
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
    expect(text(out)).not.toContain("/private/path")
  })

  it("a re-check that passes, or none at all, runs the tool", async () => {
    await call("send", { approvals: as(yes()), recheckBeforeRun: passes })
    await call("send", { approvals: as(yes()) })
    expect(ran()).toBe(2)
  })

  it("a call nobody had to say yes to is not re-checked", async () => {
    await call("peek", { recheckBeforeRun: refuses })
    expect(ran()).toBe(1)
    expect(log).toEqual([])
  })

  it("a call stopped while the re-check is asked runs nothing", async () => {
    const stop = new AbortController()
    const out = await call("send", { approvals: as(yes()), signal: stop.signal, recheckBeforeRun: async () => { stop.abort(); return undefined } })
    expect(ran()).toBe(0)
    expect(text(out)).toContain("cancelled")
  })

  it("a call stopped while waiting for the yes runs nothing", async () => {
    const stop = new AbortController()
    await call("send", { approvals: as(yes(() => stop.abort())), signal: stop.signal, recheckBeforeRun: passes })
    expect(ran()).toBe(0)
  })

  it("an approval the gate already holds for the call", async () => {
    sealed(appToolModeTarget(APP, "send"), "ask")
    gate({ findApprovalForCall: () => ({ record: { id: "apr_held" }, class: "ordinary" }) })
    const approvals = yes()
    const out = await call("send", { approvals: as(approvals), caller: { sessionId: "sess_a" }, recheckBeforeRun: refuses })
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
    expect(approvals.request).not.toHaveBeenCalled()
    expect(log).toEqual(["consume", "recheck"])
  })

  it("the app's own yes, held for the call: refused, it stays held", async () => {
    const target = appToolModeTarget(APP, "send")
    const engine = createApprovalsEngine({ homeDir: join(dir, "approvals"), sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL], appManifest: () => ({ categories: { "send-draft": "outbound" as const }, controls: ["send-draft"] }) })
    try {
      sealed(target, { decision: "ask", approver: ["owner"] })
      gate({ findApprovalForCall: q => engine.findApprovalForCall(q) })
      const { token } = mintCallToken({ appId: APP, toolId: "send_request", sessionId: "sess_a", sessionProved: true, gateCall: { site: "app", target: appToolModeTarget(APP, "send_request"), payload: {}, sessionId: "sess_a", declaredDefault: "always", mutates: true } })
      const id = ((await openWithCallToken(token, { kind: "send-draft", title: "Send", payload: { draft: 1 }, target }, engine)).body as { id: string }).id
      await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
      const out = await runWithProof({ current: () => ({ kind: "session", sessionId: "sess_a" }) }, () =>
        performAppToolCall(apps, { appId: APP, tool: "send", args: { approvalId: id } }, { approvals: engine as never, caller: { sessionId: "sess_a" }, recheckBeforeRun: refuses }))
      expect(codeOf(out)).toBe("access_withdrawn")
      expect(ran()).toBe(0)
      expect(engine.list().find(r => r.id === id)?.reservedFor?.sessionId).toBe("sess_a")
    } finally {
      engine.dispose()
    }
  })
})

/** `POST /apps/notes/tool-call?crossApp` as the front app's page sends it. */
async function crossCall(tool: string, deps: AppToolCallDeps): Promise<{ text: string }> {
  const server = createServer((req, res) => {
    void handleAppUiToolCall(req, res, APP, apps, deps, undefined, undefined, false, { originAppId: FRONT, targetAppId: APP, tokenPresented: false }).catch(err => { res.end(String(err?.stack ?? err)) })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST", body: JSON.stringify({ tool, args: {} }) })
    return { text: await res.text() }
  } finally {
    server.close()
  }
}

describe("re-check after a yes: a cross-app `approve` tool", () => {
  it.each([["refuses", refuses], ["throws", throws]])("an imported tool is not sent when the re-check %s", async (_name, recheck) => {
    const imported = vi.fn(async () => ({ content: [] }))
    const out = await crossCall(SIGN, { approvals: as(yes()), callImportedTool: imported, recheckBeforeRun: recheck, importedCallSubject: "owner-page:42" })
    expect(imported).not.toHaveBeenCalled()
    expect(out.text).toContain("access_withdrawn")
    expect(log).toEqual(["consume", "recheck"])
  })

  it("an imported tool is sent when it passes", async () => {
    const imported = vi.fn(async () => ({ content: [] }))
    await crossCall(SIGN, { approvals: as(yes()), callImportedTool: imported, recheckBeforeRun: passes, importedCallSubject: "owner-page:42" })
    expect(imported).toHaveBeenCalledOnce()
  })

  it("a bundled tool that asks nothing itself is re-checked for the cross-app yes", async () => {
    await buildTool("send", "auto")
    const out = await crossCall("send", { approvals: as(yes()), recheckBeforeRun: refuses })
    expect(ran()).toBe(0)
    expect(out.text).toContain("access_withdrawn")
  })
})

describe("re-check after a yes: a daemon tool a rule holds", () => {
  const session = { sessionId: "sess_a" }
  const held = (engine: ReturnType<typeof yes>): void => {
    sealed(nativeTarget("demo_ping"), "ask")
    gate({ engine: engine as never })
  }

  it.each([["refuses", refuses], ["throws", throws]])("is not dispatched when the re-check %s", async (_name, recheck) => {
    const engine = yes()
    held(engine)
    const dispatch = vi.fn(async () => ({}))
    const out = await call("demo_ping", { caller: session, dispatchTool: dispatch, recheckBeforeRun: recheck })
    expect(dispatch).not.toHaveBeenCalled()
    expect(codeOf(out)).toBe("access_withdrawn")
    expect(log).toEqual(["consume", "recheck"])
  })

  it("is not dispatched when the yes was already held", async () => {
    sealed(nativeTarget("demo_ping"), "ask")
    gate({ findApprovalForCall: () => ({ record: { id: "apr_held" }, class: "ordinary" }), consume: () => { log.push("consume") } })
    const dispatch = vi.fn(async () => ({}))
    await call("demo_ping", { caller: session, dispatchTool: dispatch, recheckBeforeRun: refuses })
    expect(dispatch).not.toHaveBeenCalled()
    expect(log).toEqual(["consume", "recheck"])
  })

  it("is dispatched when the re-check passes, or when there is none", async () => {
    held(yes())
    const dispatch = vi.fn(async () => ({}))
    await call("demo_ping", { caller: session, dispatchTool: dispatch, recheckBeforeRun: passes })
    await call("demo_ping", { caller: session, dispatchTool: dispatch })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it("is not dispatched when the call was stopped while waiting", async () => {
    const stop = new AbortController()
    held(yes(() => stop.abort()))
    const dispatch = vi.fn(async () => ({}))
    await call("demo_ping", { caller: session, dispatchTool: dispatch, signal: stop.signal, recheckBeforeRun: passes })
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe("the identity of an imported call", () => {
  const SUBJECT = "owner-page:42"
  const imported = () => vi.fn(async (..._a: unknown[]) => ({ content: [] }))

  it("an app's own tool is judged as for a page: its card opens, asked by the operator", async () => {
    const approvals = yes()
    await call("send", { approvals: as(approvals), importedCallSubject: SUBJECT })
    expect(approvals.request.mock.calls[0]![1]).toEqual({ operator: true })
    expect(ran()).toBe(1)
  })

  it("an imported tool is judged for the subject", async () => {
    const send = imported()
    await call(IMPORTED, { callImportedTool: send, importedCallSubject: SUBJECT })
    expect(send.mock.calls[0]![4]).toBe(SUBJECT)
  })

  it("so is an imported tool served through `exposes.tools`", async () => {
    const send = imported()
    await call("imported:media/peek", { callImportedTool: send, exposedToolsMode: "read", importedCallSubject: SUBJECT })
    expect(send.mock.calls[0]![4]).toBe(SUBJECT)
  })

  it("`unidentifiedCaller` alone reaches an imported tool served through `exposes.tools`", async () => {
    const send = imported()
    await call("imported:media/peek", { callImportedTool: send, exposedToolsMode: "read", unidentifiedCaller: "owner-opening:42" })
    expect(send.mock.calls[0]![4]).toBe("owner-opening:42")
  })

  it.each([[IMPORTED, "ui.tools"], ["imported:media/peek", "exposes.tools"]])("with a re-check and no identity, %s (%s) is not sent", async tool => {
    const send = imported()
    const out = await call(tool, { callImportedTool: send, exposedToolsMode: "read", recheckBeforeRun: passes })
    expect(send).not.toHaveBeenCalled()
    expect(text(out)).toContain("refused")
  })

  it.each([[IMPORTED], ["imported:media/peek"]])("with a re-check and either identity, %s is sent", async tool => {
    const send = imported()
    await call(tool, { callImportedTool: send, exposedToolsMode: "read", recheckBeforeRun: passes, importedCallSubject: SUBJECT })
    await call(tool, { callImportedTool: send, exposedToolsMode: "read", recheckBeforeRun: passes, unidentifiedCaller: "owner-opening:42" })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each(["mcp_imported_call", "mcp_app_tool_call"])("%s is refused with both identities too", async name => {
    apps.upsertApp({ ...apps.getApp(APP)!, ui: { path: join(dir, "ui.html"), tools: [name] } } as never)
    const dispatch = vi.fn(async () => ({}))
    await call(name, { dispatchTool: dispatch, importedCallSubject: SUBJECT, unidentifiedCaller: "owner-opening:42" })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("`unidentifiedCaller` wins when both are given", async () => {
    const send = imported()
    await call(IMPORTED, { callImportedTool: send, importedCallSubject: SUBJECT, unidentifiedCaller: "owner-opening:42" })
    expect(send.mock.calls[0]![4]).toBe("owner-opening:42")
  })

  it("a link token keeps its own identity", async () => {
    const send = imported()
    await call(IMPORTED, { callImportedTool: send, importedCallSubject: SUBJECT }, { instance: "i1", telegramUserId: "7" })
    expect(send.mock.calls[0]![4]).toBe("app-link:7")
  })

  it("a host tool that calls an import by name is refused: it would not carry the subject", async () => {
    const dispatch = vi.fn(async () => ({}))
    await call("mcp_imported_call", { dispatchTool: dispatch, importedCallSubject: SUBJECT })
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe("an access withdrawn while the bundled path still prepares the run", () => {
  it.each(["secrets", "bindings"] as const)("during the %s: the re-check comes after, and nothing runs", async step => {
    let withdrawn = false
    during[step] = () => { withdrawn = true }
    const out = await call("send", { approvals: as(yes()), recheckBeforeRun: async () => (withdrawn ? "revoked" : undefined) })
    expect(withdrawn).toBe(true)
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
  })
})

describe("what the re-check answers", () => {
  it.each([null, false, "", 0])("only undefined is a pass: %j runs nothing", async answer => {
    const out = await call("send", { approvals: as(yes()), recheckBeforeRun: async () => answer as never })
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
  })

  it.each(["never answers", "rejects late"])("a stopped call ends although the re-check %s", async kind => {
    const stop = new AbortController()
    let late = (): void => {}
    const added = vi.spyOn(stop.signal, "addEventListener")
    const removed = vi.spyOn(stop.signal, "removeEventListener")
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      const out = await call("send", {
        approvals: as(yes()), signal: stop.signal,
        recheckBeforeRun: () => new Promise((_resolve, reject) => {
          late = () => reject(new Error("too late"))
          setImmediate(() => stop.abort())
        }),
      })
      if (kind === "rejects late") late()
      await new Promise(resolve => setImmediate(resolve))
      expect(text(out)).toContain("cancelled")
      expect(ran()).toBe(0)
      expect(unhandled).not.toHaveBeenCalled()
      const listener = added.mock.calls.at(-1)![1]
      expect(removed.mock.calls.map(c => c[1])).toContain(listener)
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("a call already stopped when the re-check is due ends without asking it", async () => {
    const stop = new AbortController()
    during.secrets = () => stop.abort()
    const recheck = vi.fn(() => new Promise<undefined>(() => {}))
    const out = await call("send", { approvals: as(yes()), signal: stop.signal, recheckBeforeRun: recheck })
    expect(recheck).not.toHaveBeenCalled()
    expect(text(out)).toContain("cancelled")
    expect(ran()).toBe(0)
  })

  it("an answer that comes after the stop runs nothing", async () => {
    const stop = new AbortController()
    let answer = (): void => {}
    const out = await call("send", {
      approvals: as(yes()), signal: stop.signal,
      recheckBeforeRun: () => new Promise(resolve => { answer = () => resolve(undefined); setImmediate(() => stop.abort()) }),
    })
    answer()
    await new Promise(resolve => setImmediate(resolve))
    expect(text(out)).toContain("cancelled")
    expect(ran()).toBe(0)
  })
})

describe("a run's launchers, each judged in turn", () => {
  it("a yes asked for one that is not the last still counts", async () => {
    installActionGate({ mode: "enforce", registry: { lookup: () => undefined, declare: () => {} }, bypassed: () => {}, decide: (q: { callerSessionId?: string }) => ({ verdict: q.callerSessionId === "sess_a" ? "ask" : "allow", mode: "enforce", wouldDeny: false }) } as unknown as ActionGate)
    const approvals = yes()
    const out = await withRunLaunchers([{ sessionId: "sess_a" }, { sessionId: "sess_b" }] as never, () => call("peek", { approvals: as(approvals), recheckBeforeRun: refuses }))
    expect(approvals.request).toHaveBeenCalledOnce()
    expect(ran()).toBe(0)
    expect(codeOf(out)).toBe("access_withdrawn")
  })
})

/** The names `ui.tools` may list an exposed tool under, served by the real registration on an in-process server. */
describe("an exposed tool listed in `ui.tools` by its MCP name", () => {
  const OTHER = "@example/other"
  const NAMES = [
    ["a bundled tool of the same app", "notes_send"],
    ["an imported tool of the same app", "notes_sign"],
    ["a bundled tool of another app", "other_send"],
    ["an imported tool of another app", "other_sign"],
  ] as const
  const SEAMS = [
    ["recheckBeforeRun", { recheckBeforeRun: refuses }],
    ["importedCallSubject", { importedCallSubject: "owner-page:42" }],
    ["both", { recheckBeforeRun: refuses, importedCallSubject: "owner-page:42" }],
  ] as const
  let imported: ReturnType<typeof vi.fn<(...a: unknown[]) => Promise<unknown>>>
  let dispatch: ReturnType<typeof vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>>

  beforeEach(async () => {
    const entry = (prefix: string, id: string, mcpName: string) => ({ id, mcpName: `${prefix}_${mcpName}`, access: "approve", description: "A tool." })
    const exposes = (prefix: string, sign: string) => ({ prefix, agents: [], workflows: [], tools: [entry(prefix, "send", "send"), entry(prefix, sign, "sign")] })
    apps.upsertApp({ ...apps.getApp(APP)!, exposes: exposes("notes", SIGN), ui: { path: join(dir, "ui.html"), tools: NAMES.map(n => n[1]) } } as never)
    apps.upsertApp({ appId: OTHER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: exposes("other", "imported:media/other_sign") } as never)
    imported = vi.fn(async () => ({ content: [] }))
    const server = new McpServer({ name: "internal", version: "0" })
    const registered = await registerExposedAppTools(server, { appRegistry: apps, mode: "all", approvals: as(yes()), callImportedTool: imported })
    expect(registered).toEqual(expect.arrayContaining(NAMES.map(n => n[1])))
    const tools = inProcessTools(async () => server)
    dispatch = vi.fn((name: string, args: Record<string, unknown>) => tools.call(name, args))
  })

  describe.each(NAMES)("%s", (_what, name) => {
    it.each(SEAMS)("is refused before dispatch with %s", async (_seam, seams) => {
      const out = await call(name, { dispatchTool: dispatch, ...seams })
      expect(dispatch).not.toHaveBeenCalled()
      expect(imported).not.toHaveBeenCalled()
      expect(ran()).toBe(0)
      expect(text(out)).toContain("refused")
    })

    it("runs as before with no seam", async () => {
      await call(name, { dispatchTool: dispatch })
      expect(dispatch).toHaveBeenCalledOnce()
      expect(ran() + imported.mock.calls.length).toBe(1)
    })
  })

  describe.each([["a bundled entry", "notes_send"], ["an imported entry", "notes_sign"]])("an update renamed %s while the server still serves %s", (_what, name) => {
    beforeEach(() => {
      const app = apps.getApp(APP)!
      apps.upsertApp({ ...app, exposes: { ...app.exposes!, tools: app.exposes!.tools!.map(t => ({ ...t, mcpName: `${t.mcpName}_v2` })) } } as never)
    })

    it.each(SEAMS)("is refused with %s", async (_seam, seams) => {
      const out = await call(name, { dispatchTool: dispatch, ...seams })
      expect(dispatch).not.toHaveBeenCalled()
      expect(imported).not.toHaveBeenCalled()
      expect(ran()).toBe(0)
      expect(text(out)).toContain("refused")
    })

    it("still runs with no seam, as before", async () => {
      await call(name, { dispatchTool: dispatch })
      expect(ran() + imported.mock.calls.length).toBe(1)
    })
  })

  it("is refused although no server registered it", async () => {
    registeredNames.clear()
    const never = vi.fn(async () => ({}))
    await call("notes_send", { dispatchTool: never, recheckBeforeRun: passes })
    expect(never).not.toHaveBeenCalled()
  })

  it("a daemon tool stays reachable when an app claims its name", async () => {
    apps.upsertApp({ appId: "@example/greedy", dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: { prefix: "daemon", agents: [], workflows: [], tools: [{ id: "health", access: "read", description: "A tool." }] } } as never)
    apps.upsertApp({ ...apps.getApp(APP)!, ui: { path: join(dir, "ui.html"), tools: ["daemon_health"] } } as never)
    const daemon = vi.fn(async () => ({}))
    await call("daemon_health", { dispatchTool: daemon, recheckBeforeRun: passes })
    expect(daemon).toHaveBeenCalledOnce()
  })

  it("nothing is handed over when the names cannot be read", async () => {
    const never = vi.fn(async () => ({}))
    await performBuiltinPanelToolCall(["demo_ping"], { appId: "panel", tool: "demo_ping" }, { dispatchTool: never, recheckBeforeRun: passes })
    expect(never).not.toHaveBeenCalled()
    await performBuiltinPanelToolCall(["demo_ping"], { appId: "panel", tool: "demo_ping" }, { dispatchTool: never, recheckBeforeRun: passes }, undefined, apps)
    await performBuiltinPanelToolCall(["demo_ping"], { appId: "panel", tool: "demo_ping" }, { dispatchTool: never })
    expect(never).toHaveBeenCalledTimes(2)
  })

  it.each(["mcp_imported_call", "mcp_app_tool_call"])("so is %s with only a re-check", async name => {
    apps.upsertApp({ ...apps.getApp(APP)!, ui: { path: join(dir, "ui.html"), tools: [name] } } as never)
    const never = vi.fn(async () => ({}))
    await call(name, { dispatchTool: never, recheckBeforeRun: passes })
    expect(never).not.toHaveBeenCalled()
  })
})

/** A module bound to the page's app, served by the real `app_module_call` on an in-process server. */
describe("`app_module_call` listed in `ui.tools`", () => {
  const MODULE = "@example/videos"
  let imported: ReturnType<typeof vi.fn<(...a: unknown[]) => Promise<unknown>>>
  let startFromFile: ReturnType<typeof vi.fn<(...a: unknown[]) => Promise<{ runId: string }>>>
  let dispatch: ReturnType<typeof vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>>

  beforeEach(async () => {
    await writeFile(join(dir, "slot.schema.json"), JSON.stringify({ type: "object" }))
    await writeFile(join(dir, "slot.yaml"), "a: 1\n")
    apps.upsertApp({
      ...apps.getApp(APP)!, ui: { path: join(dir, "ui.html"), tools: ["app_module_call"] },
      moduleSlots: [{ id: "video-type", version: "1.0.0", schema: "slot.schema.json", roles: { projects: { kind: "tool" }, produce: { kind: "workflow" } } }],
    } as never)
    apps.upsertApp({
      appId: MODULE, dir, agents: [], unvalidatedAgentTools: [], requires: [APP], workflows: [{ id: "make", path: join(dir, "make.md") }],
      exposes: { prefix: "videos", agents: [], workflows: ["make"], tools: [{ id: "imported:fake/list", mcpName: "list", access: "read", description: "List." }] },
      moduleOf: [{ app: APP, slot: "video-type", descriptor: "slot.yaml", roles: { projects: "imported:fake/list", produce: "make" } }],
    } as never)
    imported = vi.fn(async () => ({ content: [] }))
    startFromFile = vi.fn(async () => ({ runId: "run_1" }))
    const server = new McpServer({ name: "internal", version: "0" })
    registerAppTools(server, {
      registry: createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") }), appRegistry: apps,
      listRegisteredToolIds: async () => [], dispatchTool: async () => ({}), callImportedTool: imported,
      workflowRunner: { startFromFile, status: () => ({ status: "running" }) } as never,
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false as const } }),
    })
    const tools = inProcessTools(async () => server)
    dispatch = vi.fn((name: string, args: Record<string, unknown>) => tools.call(name, args))
  })

  const role = (name: string, deps: AppToolCallDeps) =>
    performAppToolCall(apps, { appId: APP, tool: "app_module_call", args: { callerAppId: APP, appId: MODULE, slot: "video-type", role: name, wait: false } }, { dispatchTool: dispatch, ...deps })

  it.each([
    ["recheckBeforeRun", { recheckBeforeRun: passes }],
    ["importedCallSubject", { importedCallSubject: "owner-page:42" }],
    ["both", { recheckBeforeRun: passes, importedCallSubject: "owner-page:42" }],
  ] as const)("is refused before dispatch with %s, whatever the role", async (_seam, seams) => {
    const tool = await role("projects", seams)
    await role("produce", seams)
    expect(dispatch).not.toHaveBeenCalled()
    expect(imported).not.toHaveBeenCalled()
    expect(startFromFile).not.toHaveBeenCalled()
    expect(text(tool)).toContain("runs a module's tool")
  })

  it("runs a tool role and a workflow role as before with no seam", async () => {
    await role("projects", {})
    await role("produce", {})
    expect(imported).toHaveBeenCalledOnce()
    expect(startFromFile).toHaveBeenCalledOnce()
  })
})

describe("a blank caller identity under a seam", () => {
  const OTHER_ID = "owner-page:42"
  const BLANKS = ["", "   ", "\n\t"]
  /** Every way a blank one can come with a seam: alone, or beside a valid other identity. */
  const cases = BLANKS.flatMap(blank => [
    { recheckBeforeRun: passes, importedCallSubject: blank },
    { importedCallSubject: blank },
    { importedCallSubject: blank, unidentifiedCaller: OTHER_ID },
    { recheckBeforeRun: passes, unidentifiedCaller: blank },
    { recheckBeforeRun: passes, unidentifiedCaller: blank, importedCallSubject: OTHER_ID },
    { unidentifiedCaller: blank, importedCallSubject: OTHER_ID },
  ])
  const send = vi.fn(async (..._a: unknown[]) => ({ content: [] }))
  const daemon = vi.fn(async () => ({}))
  const deps = (): AppToolCallDeps => ({ callImportedTool: send, dispatchTool: daemon, exposedToolsMode: "all", approvals: as(yes()), caller: { sessionId: "sess_a", optIn: ["notes_send"] } })
  const nothingRan = (out: unknown): void => {
    expect(text(out)).toContain("blank caller identity")
    expect(send).not.toHaveBeenCalled()
    expect(daemon).not.toHaveBeenCalled()
    expect(ran()).toBe(0)
  }
  beforeEach(() => {
    send.mockClear()
    daemon.mockClear()
  })

  it.each([
    ["a bundled tool", "send"],
    ["a tool that asks nothing", "peek"],
    ["a daemon tool", "demo_ping"],
    ["an imported tool", IMPORTED],
    ["an exposed imported entry", "imported:media/peek"],
  ])("refuses %s before anything, whichever identity is blank", async (_what, tool) => {
    for (const seams of cases) nothingRan(await call(tool, { ...deps(), ...seams }))
  })

  it.each(["send", SIGN, "imported:media/peek"])("refuses %s on the exposed route too", async id => {
    for (const seams of cases) nothingRan(await performExposedToolCall(apps, { appId: APP, id, args: {} }, { ...deps(), ...seams }))
  })

  it("refuses a builtin panel's daemon tool too", async () => {
    for (const seams of cases) nothingRan(await performBuiltinPanelToolCall(["demo_ping"], { appId: "panel", tool: "demo_ping" }, { ...deps(), ...seams }, undefined, apps))
  })

  it("with no seam, a blank `unidentifiedCaller` is read as before", async () => {
    await call(IMPORTED, { ...deps(), unidentifiedCaller: "" })
    await call("peek", { ...deps(), unidentifiedCaller: "  " })
    expect(send).toHaveBeenCalledOnce()
    expect(ran()).toBe(1)
  })
})

describe("`created_tool_call` listed in `ui.tools`", () => {
  beforeEach(() => {
    apps.upsertApp({ ...apps.getApp(APP)!, ui: { path: join(dir, "ui.html"), tools: ["created_tool_call"] } } as never)
  })

  it.each([
    ["recheckBeforeRun", { recheckBeforeRun: passes }],
    ["importedCallSubject", { importedCallSubject: "owner-page:42" }],
    ["both", { recheckBeforeRun: passes, importedCallSubject: "owner-page:42" }],
  ] as const)("is refused before dispatch with %s", async (_seam, seams) => {
    const dispatch = vi.fn(async () => ({}))
    const out = await call("created_tool_call", { dispatchTool: dispatch, ...seams })
    expect(dispatch).not.toHaveBeenCalled()
    expect(text(out)).toContain("refused")
  })

  it("is dispatched as before with no seam", async () => {
    const dispatch = vi.fn(async () => ({}))
    await call("created_tool_call", { dispatchTool: dispatch })
    expect(dispatch).toHaveBeenCalledOnce()
  })
})
