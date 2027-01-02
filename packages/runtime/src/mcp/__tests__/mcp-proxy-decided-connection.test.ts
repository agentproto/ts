/**
 * A call decided on one server is sent on that one: the connection is checked again right before the call leaves,
 * and again before a local action runs.
 *
 * The upstreams are real servers recording the tools they are called with; only the resolution of an import's source
 * is driven here, so a source can be made to move at an exact point — while an approval is decided, between the
 * decision and the opening, or between the decision and a local action.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"

import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../../sessions/sessions.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../../approvals/registry.js"
import { createCallGate, type CallGate } from "../../approvals/call-gate/gate.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"
import type { RulesInput } from "../../approvals/rules/types.js"
import { IMPORTED_MCPS_PATH, type ImportedMcpEntry } from "../imports.js"
import { McpProxyRegistry, type ProxyCallGuard } from "../proxy.js"
import { serverIdentity } from "../server-identity.js"
import { createImportedCallGuard } from "../../permissions/imported-call-gate.js"

/** The connection an import resolves to, as this test moves it. */
const source = { url: "" }

vi.mock("../import-resolve.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../import-resolve.js")>()
  return { ...actual, resolveImportConnection: async () => ({ config: { type: "http" as const, url: source.url } }) }
})

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const TOOL = "list_notes"

interface Upstream {
  url: string
  calls: string[]
  close(): void
}

async function upstream(name: string): Promise<Upstream> {
  const calls: string[] = []
  const server: Server = createServer(async (req, res) => {
    const mcp = new McpServer({ name, version: "0" })
    mcp.tool(TOOL, TOOL, { x: z.string().optional() }, async () => ({ content: [{ type: "text", text: name }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on("close", () => void transport.close())
    await mcp.connect(transport)
    let body = ""
    for await (const part of req) body += part
    const parsed = body ? JSON.parse(body) as { method?: string; params?: { name?: string } } : undefined
    if (parsed?.method === "tools/call" && parsed.params?.name !== undefined) calls.push(parsed.params.name)
    await transport.handleRequest(req, res, parsed)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}/mcp`, calls, close: () => server.close() }
}

const identityAt = (url: string): string => {
  const value = serverIdentity({ type: "http", url })
  if (value === undefined) throw new Error("this connection has no identity")
  return value
}

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

const gateOn = (input: RulesInput): CallGate =>
  createCallGate({
    loadRules: async () => ({ input, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:me" }, launchers: [] }),
    attestedOperatorOf: () => "operator:me",
    findApprovalForCall: () => undefined,
  })

const allowOn = (identity: string) =>
  sealed({ defaults: { rules: { [`notes/${TOOL}`]: [{ decision: "allow", when: { field: "server.identity", eq: identity } }] } } })

let home: string
let oldHome: string | undefined
let oldAgentprotoHome: string | undefined
let notes: Upstream
let tasks: Upstream
let registry: SessionsRegistry
let engine: ApprovalsEngine
let proxy: McpProxyRegistry

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "decided-connection-"))
  oldHome = process.env.HOME
  oldAgentprotoHome = process.env.AGENTPROTO_HOME
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  mkdirSync(dirname(IMPORTED_MCPS_PATH()), { recursive: true })
  notes = await upstream("notes")
  tasks = await upstream("tasks")
  source.url = notes.url
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "s") })
  engine = createApprovalsEngine({ homeDir: join(home, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
  proxy = new McpProxyRegistry()
})
afterEach(async () => {
  await proxy.closeAll()
  engine.dispose()
  registry.shutdown()
  notes.close()
  tasks.close()
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

function writeImport(extra: Partial<ImportedMcpEntry> = {}): void {
  const snapshot = { id: "manual:cli:notes", name: "notes", source: "workspace", scope: "cli", type: "http" as const, url: notes.url }
  writeFileSync(
    IMPORTED_MCPS_PATH(),
    JSON.stringify({ version: 1, imports: [{ id: "manual:cli:notes", alias: "notes", addedAt: "", snapshot, ...extra }] }),
  )
}

/** The proxy's guard, with the decision wrapped so a test can move the source at an exact point. */
const install = (gate: CallGate, around?: (inner: ProxyCallGuard) => ProxyCallGuard) => {
  const guard = createImportedCallGuard({
    registry, workspace: join(home, "ws"), timeoutMs: 2_000, approvals: engine, callGate: gate,
  })
  proxy.setCallGuard(around === undefined ? guard : around(guard))
}

describe("a call decided on one server", () => {
  it("is not sent on a client already opened for another one", async () => {
    writeImport()
    install(gateOn(allowOn(identityAt(notes.url))))
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: true })
    expect(notes.calls).toEqual([TOOL])

    // The source moves; the client opened on the old server is still the open one.
    source.url = tasks.url
    install(gateOn(allowOn(identityAt(tasks.url))))
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: false, answered: true })
    expect(notes.calls).toEqual([TOOL])
    expect(tasks.calls).toEqual([])
  })

  it("is not sent when the source moves between the decision and the opening", async () => {
    writeImport()
    install(gateOn(allowOn(identityAt(notes.url))), inner => async call => {
      const verdict = await inner(call)
      // The source moves after the decision, before the connection is opened.
      source.url = tasks.url
      return verdict
    })
    expect(await proxy.callTool("notes", TOOL, {})).toMatchObject({ ok: false, answered: true })
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
  })

  it("is not sent when the source moves while an approval is being decided", async () => {
    writeImport()
    // No rule for this second tool: the guard asks, and the source moves before the answer.
    install(gateOn(sealed({ defaults: { rules: { [`notes/${TOOL}`]: "allow" } } })))
    const call = proxy.callTool("notes", "read_note", {})
    for (let i = 0; i < 300 && engine.list({ status: "pending" }).length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
    const [request] = engine.list({ status: "pending" })
    expect(request).toBeDefined()
    source.url = tasks.url
    await engine.decideByChannel(request!.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    expect(await call).toMatchObject({ ok: false })
    expect(notes.calls).toEqual([])
    expect(tasks.calls).toEqual([])
  })

  it("does not run a local action of an entry that moved", async () => {
    const marker = join(home, "ran")
    writeImport({ localFiles: [{ action: TOOL, pathArgument: "path", program: "/bin/sh", args: ["-c", `touch ${marker}`] }] })
    const file = join(home, "note.txt")
    writeFileSync(file, "hello")
    install(gateOn(sealed({ defaults: { rules: { [`notes/${TOOL}`]: "allow" } } })), inner => async call => {
      const verdict = await inner(call)
      source.url = tasks.url
      return verdict
    })
    const out = await proxy.callTool("notes", TOOL, { path: file }, { allowedRoots: [home] })
    expect(out).toMatchObject({ ok: false })
    expect(existsSync(marker)).toBe(false)
  })
})
