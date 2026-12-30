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
import { initDataRoot } from "../data-markers.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { performAppToolCall, type AppToolCallDeps } from "../tools.js"
import type { AppToolApprovals } from "../tool-approval.js"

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
    const out = await crossCall(SIGN, { approvals: as(yes()), callImportedTool: imported, recheckBeforeRun: recheck })
    expect(imported).not.toHaveBeenCalled()
    expect(out.text).toContain("access_withdrawn")
    expect(log).toEqual(["consume", "recheck"])
  })

  it("an imported tool is sent when it passes", async () => {
    const imported = vi.fn(async () => ({ content: [] }))
    await crossCall(SIGN, { approvals: as(yes()), callImportedTool: imported, recheckBeforeRun: passes })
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
