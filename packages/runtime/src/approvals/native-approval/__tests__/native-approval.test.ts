/**
 * A native tool declared `access: "approve"` asks a person on every entry: `/mcp` (with and without a session), `POST /tools`
 * (with and without a claim), `agentproto call` (the same request, carrying the operator proof), a cron job (`kind: "tool"`,
 * the guarded call) and a workflow step. Observation is the default: the call runs and the log says it would have asked.
 * A real approvals engine and call gate; made-up sessions; a test-only tool.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { RunLauncher } from "@agentproto/run"
import { z } from "zod"

import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../engine.js"
import { WEB_CLICK_CHANNEL } from "../../registry.js"
import { createCallGate, type CallGate, type LoadedRules } from "../../call-gate/gate.js"
import { installCallGate } from "../../call-gate/installed.js"
import { gateServerFor } from "../../../tools/tool-deny-gate.js"
import { withSessionRestrictions } from "../../../tools/session-restrictions/gateway.js"
import { createGuardedToolCall, type ToolPrincipal } from "../../../tools/guarded-call/guarded-call.js"
import { launcherRefusal } from "../../../tools/launcher-gate.js"
import { serveTools, type ToolsRouteDeps } from "../../../tools/rest-call/route.js"
import { runWithProof } from "../../../operator-proof/context.js"
import { parseRulesBlock } from "../../rules/parse.js"
import { NATIVE_APPROVALS_ENV, nativeApprovalsReport, nativePayloadOf, resetNativeApprovalObservations, useNativeDeclarationsForTest } from "../index.js"

// Not an `approval_*` name: those are answer tools (`call-gate/exempt.ts`), never held.
const TOOL = "native_probe"
const TARGET = `agentproto/${TOOL}`
const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
const SESSION = "sess_a"
const sessions = { get: (id: string) => (id === SESSION ? ({ id } as never) : undefined) }

let home: string
let engine: ApprovalsEngine
let gate: CallGate
let runs = 0

const noRules = async (): Promise<LoadedRules> => ({ input: { sealed: { state: "absent" }, unsealed: { state: "absent" } }, sealMissing: false })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "native-approval-"))
  runs = 0
  useNativeDeclarationsForTest([{ name: TOOL, access: "approve" }])
  resetNativeApprovalObservations()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    operatorOfSession: () => undefined,
  })
  gate = createCallGate({
    loadRules: noRules,
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
    engine: engine as never,
  })
  installCallGate(gate)
})
afterEach(() => {
  vi.unstubAllEnvs()
  useNativeDeclarationsForTest(undefined)
  installCallGate(undefined)
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

/** Registers the test-only tool on `server`; a run counts once. */
function register(server: McpServer): void {
  server.tool(TOOL, "a test-only tool declared approve", { v: z.string().optional() }, async () => {
    runs++
    return { content: [{ type: "text" as const, text: "ran" }] }
  })
}

/** The answer of a call: undefined when the tool ran, else what refused it. */
type Call = (args: Record<string, unknown>) => Promise<string | undefined>

/**
 * The `/mcp` factory as the daemon serves it: `withSessionRestrictions` (gateway.ts) around a factory that gates its server
 * with `gateServerFor`, the branch `mcpServerFactory` (index.ts) takes. Called with the arguments `http-server.ts` passes.
 */
const factory = withSessionRestrictions(async (_deny, callerSessionId, _origin, _deferred, _allow, _surface, credentialSessionId, _profile, _base, _token, _bare, entry) => {
  const raw = new McpServer({ name: "t", version: "1" })
  register(gateServerFor(raw, { callerSessionId, credentialSessionId, entry }))
  return raw
}, sessions)

function viaMcp(caller: { callerSessionId?: string; credentialSessionId?: string }): Call {
  return async args => {
    const raw = await factory(undefined, caller.callerSessionId, undefined, undefined, undefined, undefined, caller.credentialSessionId, undefined, undefined, undefined, undefined, "mcp")
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([raw.connect(a), client.connect(b)])
    try {
      const out = await client.callTool({ name: TOOL, arguments: args })
      return out.isError === true ? (out.content as Array<{ text: string }>)[0]!.text : undefined
    } finally {
      await client.close()
    }
  }
}

/** `POST /tools/<name>` on the real route, its server built the way the daemon's factory builds it for that caller. */
function viaRest(opts: { claim?: string; operatorProof?: boolean }): Call {
  return async args => {
    const deps: ToolsRouteDeps = {
      claim: opts.claim,
      credentialSession: undefined,
      claimClass: () => "unknown",
      foreignCredential: undefined,
      buildServer: c => factory(undefined, c.callerSessionId, undefined, false, undefined, undefined, c.credentialSessionId, undefined, undefined, undefined, c.bareClaim, "rest"),
    }
    const http = createServer((req, res) => {
      const run = (): void => void serveTools(req, res, `/tools/${TOOL}`, deps)
      if (opts.operatorProof === true) runWithProof({ current: () => ({ kind: "operator" }) }, run)
      else run()
    })
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", () => resolve()))
    try {
      const port = (http.address() as AddressInfo).port
      const res = await fetch(`http://127.0.0.1:${port}/tools/${TOOL}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) })
      const body = (await res.json()) as Record<string, unknown>
      return res.status === 200 ? undefined : `${res.status} ${JSON.stringify(body)}`
    } finally {
      http.close()
    }
  }
}

/** A cron job's `kind: "tool"` action fires through the guarded call, as its creator. */
function viaCron(principal: ToolPrincipal): Call {
  const guard = createGuardedToolCall({ tools: { call: async () => { runs++; return "ran" }, hint: async () => undefined }, sessions })
  return async args => {
    try {
      await guard.call(principal, TOOL, args)
      return undefined
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }
}

/** A workflow step on a daemon tool is judged by `launcherRefusal` before it is dispatched (`workflows/subsystem.ts`). */
function viaWorkflow(launchers: readonly RunLauncher[] | undefined): Call {
  return async args => {
    const why = await launcherRefusal({ tool: TOOL, args, launchers, sessions })
    if (why !== undefined) return why
    runs++
    return undefined
  }
}

interface Entry { entry: string; call: Call; /** The surfaces that answer the neutral result (`approval_required`). */ neutral: boolean }

const ENTRIES: Entry[] = [
  { entry: "mcp, session", call: viaMcp({ callerSessionId: SESSION }), neutral: true },
  { entry: "mcp, no session", call: viaMcp({}), neutral: true },
  { entry: "mcp, session proved by its token, none named", call: viaMcp({ credentialSessionId: SESSION }), neutral: true },
  { entry: "rest, claim", call: viaRest({ claim: SESSION }), neutral: true },
  { entry: "rest, no claim", call: viaRest({}), neutral: true },
  { entry: "cli (agentproto call: POST /tools with the operator proof)", call: viaRest({ operatorProof: true }), neutral: true },
  { entry: "cron kind:tool, session creator", call: viaCron({ kind: "session", sessionId: SESSION }), neutral: false },
  { entry: "cron kind:tool, operator creator", call: viaCron({ kind: "operator" }), neutral: false },
  { entry: "workflow step, launched by a session", call: viaWorkflow([{ sessionId: SESSION, proved: true }]), neutral: false },
  { entry: "workflow step, nobody launched it", call: viaWorkflow(undefined), neutral: false },
]

const pendingFor = async (args: Record<string, unknown>): Promise<string> => {
  let id = ""
  await vi.waitFor(() => {
    const open = engine.list({ status: "pending" }).filter(r => r.target === TARGET)
    expect(open).toHaveLength(1)
    id = open[0]!.id
  }, { timeout: 5_000 })
  // The request pins the exact call: the tool and its arguments.
  expect(engine.getPayload(id)).toEqual(nativePayloadOf(TOOL, args))
  return id
}

describe("enforcement: a tool declared approve asks a person on every entry", () => {
  beforeEach(() => {
    vi.stubEnv(NATIVE_APPROVALS_ENV, "enforce")
  })

  it.each(ENTRIES)("$entry: asks, runs once on yes", async ({ entry, call }) => {
    const args = { v: "one" }
    const done = call(args)
    const id = await pendingFor(args)
    expect(runs).toBe(0)
    // A session the daemon can name is the requester; a call with none is the operator's.
    const named = entry.startsWith("mcp, session") || entry.startsWith("rest, claim") || entry.includes("session creator") || entry.includes("launched by a session")
    const by = engine.get(id)?.requestedBy as Record<string, unknown> | undefined
    expect(by?.sessionId).toBe(named ? SESSION : undefined)
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(done).resolves.toBeUndefined()
    expect(runs).toBe(1)
    expect(engine.get(id)?.status).toBe("consumed")
  })

  it.each(ENTRIES)("$entry: refused on no, nothing runs", async ({ call, neutral }) => {
    const done = call({ v: "two" })
    const id = await pendingFor({ v: "two" })
    await engine.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, OWNER)
    const refused = await done
    expect(refused).toBeDefined()
    // MCP, REST and the CLI answer the same neutral code.
    if (neutral) expect(refused).toContain("approval_required")
    expect(runs).toBe(0)
    expect(nativeApprovalsReport().byTool[TOOL]).toMatchObject({ refused: 1, approved: 0, would_ask: 0 })
  })

  it("an approval binds the arguments: changed arguments are refused, the approved ones run once", async () => {
    const a = { v: "approved" }
    const b = { v: "changed" }
    const { record } = engine.openRequest({
      kind: `tool:${TARGET}`, target: TARGET, title: `Approve ${TARGET}`, preview: { target: TARGET },
      payload: nativePayloadOf(TOOL, a),
      facts: { attested: true, source: { type: "host", id: "daemon", verified: true }, control: "host" },
    }, { sessionId: SESSION })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    // The yes cannot be used for another content.
    expect(() => gate.consume(record.id, SESSION, nativePayloadOf(TOOL, b))).toThrow()

    const mcp = viaMcp({ callerSessionId: SESSION })
    const changed = mcp(b)
    // The changed call is not let through by the yes given to `a`: it asks again, for its own content.
    const asked = await pendingFor(b)
    expect(asked).not.toBe(record.id)
    await engine.decideByChannel(asked, "deny", WEB_CLICK_CHANNEL, OWNER)
    expect(await changed).toContain("approval_required")
    expect(runs).toBe(0)
    expect(engine.get(record.id)?.status).toBe("approved")

    await expect(mcp(a)).resolves.toBeUndefined()
    expect(runs).toBe(1)
    expect(engine.get(record.id)?.status).toBe("consumed")
  })

  it("without an approval gate, the call is refused rather than run", async () => {
    installCallGate(undefined)
    for (const { call } of ENTRIES) expect(await call({ v: "x" })).toBeDefined()
    expect(runs).toBe(0)
  })
})

describe("observation (the default): nothing blocks, the log says what would have asked", () => {
  it.each(ENTRIES)("$entry: runs, opens no request, and is counted", async ({ call }) => {
    expect(await call({ v: "seen" })).toBeUndefined()
    expect(runs).toBe(1)
    expect(engine.list({ status: "pending" })).toEqual([])
    const report = nativeApprovalsReport()
    expect(report.mode).toBe("observe")
    expect(report.switch).toContain(NATIVE_APPROVALS_ENV)
    expect(report.byTool[TOOL]).toMatchObject({ would_ask: 1, approved: 0, refused: 0 })
    expect(Object.values(report.byTool[TOOL]!.byEntry).reduce((n, c) => n + (c?.would_ask ?? 0), 0)).toBe(1)
    // `GET /identity` is open: counts only, never a session id nor anything about the arguments.
    expect(JSON.stringify(report)).not.toContain(SESSION)
    expect(JSON.stringify(report)).not.toContain("seen")
  })

  it("a call a rule refuses is not counted as a question", async () => {
    gate = createCallGate({
      loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { [TARGET]: "deny" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
      chainOf: () => ({ agent: {}, launchers: [] }),
      attestedOperatorOf: () => undefined,
      findApprovalForCall: q => engine.findApprovalForCall(q),
    })
    installCallGate(gate)
    expect(await viaMcp({ callerSessionId: SESSION })({ v: "x" })).toBeDefined()
    expect(runs).toBe(0)
    expect(nativeApprovalsReport().byTool[TOOL]).toBeUndefined()
  })

  it("a tool not declared approve is neither logged nor asked", async () => {
    useNativeDeclarationsForTest([])
    vi.stubEnv(NATIVE_APPROVALS_ENV, "enforce")
    for (const { call } of ENTRIES) expect(await call({ v: "plain" })).toBeUndefined()
    expect(runs).toBe(ENTRIES.length)
    expect(nativeApprovalsReport().byTool).toEqual({})
  })
})

describe("creating a cron job does not ask: the run does", () => {
  it("the creation check leaves the declared approval out", async () => {
    vi.stubEnv(NATIVE_APPROVALS_ENV, "enforce")
    const guard = createGuardedToolCall({ tools: { call: async () => "ran", hint: async () => undefined }, sessions })
    await expect(guard.refusal({ kind: "operator" }, TOOL, { v: "x" }, { nativeApproval: false })).resolves.toBeUndefined()
    await expect(guard.refusal({ kind: "session", sessionId: SESSION }, TOOL, { v: "x" }, { nativeApproval: false })).resolves.toBeUndefined()
    expect(engine.list({ status: "pending" })).toEqual([])
  })
})

describe("the daemon wires every entry", () => {
  const src = (file: string): string => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", file), "utf8")
  it("a server for an external caller with no session asks for a tool declared approve; the in-process one does not", () => {
    expect(src("index.ts")).toMatch(/wrap: s => withDoorTools\(withReservedActCounting\(gateServerFor\(s, \{ callerSessionId, credentialSessionId, entry, [^\n]*\}\)\)\),\n/)
    expect(src("index.ts")).toMatch(/mcpServerFactory: withSessionRestrictions\(mcpServerFactory,/)
    const http = src("http/http-server.ts")
    expect(http).toMatch(/c\.bareClaim, "rest"\)/)
    expect(http).toMatch(/appCallTokenOf\(req\), undefined, "mcp",/)
  })
  it("a workflow step is judged even when nobody started the run", () => {
    expect(src("workflows/subsystem.ts")).toMatch(/createDaemonToolRegistry\(handle, deps\.dispatchTool, \(tool, args\) => \{/)
  })
})
