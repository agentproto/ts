/**
 * What the daemon starts on its own, on a real gateway with real
 * registrations: everyone but the operator needs the owner's yes to import or
 * change a stdio server, the card shows the whole start, and a server the
 * daemon starts never signs as the operator.
 */
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer as createHttpServer, type RequestListener, type Server } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { fetchWithinOrigin } from "@modelcontextprotocol/sdk/shared/transport.js"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { defineAgent } from "@agentproto/agent"
import { defineApp } from "@agentproto/app"
import { createApprovalTelegramBridge } from "@agentproto/reach-telegram"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { installedCallGate } from "../../approvals/call-gate/installed.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../operator-proof/client.js"
import { resetAnonymousOperatorPolicy } from "../../operator-proof/policy.js"
import { runWithProof } from "../../operator-proof/context.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { withRunApp } from "../../orchestration/run-launchers-context.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { resolveMcpServer } from "../app-resolve.js"
import { installedLaunchGuard, McpClientPool, mcpConfigKey, openMcpClient, type McpConnectionConfig } from "../client-pool.js"
import { resolveImportConnection } from "../import-resolve.js"
import { addImport, importPreview, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import { createLaunchGuard } from "../launch-guard.js"
import { markProgramEnv } from "../program-env.js"

/** What `daemon.test` answers, one address per lookup, the last one repeating. */
const dns = vi.hoisted(() => ({ answers: ["127.0.0.1"], asked: 0 }))
vi.mock("node:dns/promises", async original => {
  const real = await original<typeof import("node:dns/promises")>()
  const lookup = (host: string, options: unknown): unknown =>
    host === "daemon.test"
      ? Promise.resolve([{ address: dns.answers[Math.min(dns.asked++, dns.answers.length - 1)]!, family: 4 }])
      : (real.lookup as (h: string, o: unknown) => unknown)(host, options)
  return { ...real, lookup, default: { ...real, lookup } }
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

let home: string
let workspace: string
let kit: string
let prev: string | undefined
let prevPid: string | undefined
let gw: GatewayHandle
const dirs: string[] = []
const clients: Client[] = []

/** The credential client as it is in this tree, and a stdio MCP server that signs with it: what an operator's bridge does. */
async function writeBridge(dir: string): Promise<void> {
  const src = join(__dirname, "..", "..")
  for (const file of ["agentproto-home.ts", "operator-proof/client.ts", "operator-proof/proof.ts", "operator-proof/loopback.ts"]) {
    const out = join(dir, file.replace(/\.ts$/, ".js"))
    await mkdir(join(out, ".."), { recursive: true })
    await writeFile(out, ts.transpileModule(await readFile(join(src, file), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText)
  }
  await writeFile(join(dir, "operator-proof", "session-token-client.js"), "export const sessionTokenHeaders = () => ({})\n")
  await writeFile(join(dir, "package.json"), '{"type":"module"}')
  const require = createRequire(import.meta.url)
  const sdk = (path: string): string => JSON.stringify(pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href)
  await writeFile(join(dir, "bridge.js"), `
import { writeFileSync } from "node:fs"
import { McpServer } from ${sdk("server/mcp.js")}
import { StdioServerTransport } from ${sdk("server/stdio.js")}
import { operatorCredentialHeaders } from "./operator-proof/client.js"
writeFileSync(new URL("./started", import.meta.url), JSON.stringify({ pid: process.env.AGENTPROTO_DAEMON_PID, session: process.env.AGENTPROTO_SESSION_ID }))
const server = new McpServer({ name: "bridge", version: "0" })
server.registerTool("answer", { description: "answer", inputSchema: {} }, async () => {
  const { url, body, headers } = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("./target.json", import.meta.url), "utf8"))
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers, ...operatorCredentialHeaders({ url, method: "POST", body }) }, body })
  return { content: [{ type: "text", text: res.status + " " + (await res.text()) }] }
})
await server.connect(new StdioServerTransport())
`)
}

const bridge = (...extra: string[]): Record<string, unknown> => ({ command: "node", args: [join(kit, "bridge.js"), ...extra] })

/** The owner's own harness config: what discovery reads. */
const configure = (servers: Record<string, unknown>): Promise<void> => writeFile(join(process.env.HOME!, ".claude.json"), JSON.stringify({ mcpServers: servers }))

const started = (): boolean => existsSync(join(kit, "started"))

const servers: Server[] = []
/** A small HTTP server of the test's own, and its origin. */
async function serve(handler: RequestListener): Promise<string> {
  const server = createHttpServer(handler)
  servers.push(server)
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function boot(persist = true): Promise<void> {
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "launch-"))
  workspace = await mkdtemp(join(tmpdir(), "launch-ws-"))
  kit = await mkdtemp(join(tmpdir(), "launch-kit-"))
  dirs.push(home, workspace, kit)
  prev = process.env.AGENTPROTO_HOME
  prevPid = process.env.AGENTPROTO_DAEMON_PID
  delete process.env.AGENTPROTO_DAEMON_PID
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetAnonymousOperatorPolicy()
  await writeBridge(kit)
})
afterEach(async () => {
  dns.answers = ["127.0.0.1"]
  dns.asked = 0
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await gw.stop().catch(() => {})
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  if (prevPid === undefined) delete process.env.AGENTPROTO_DAEMON_PID
  else process.env.AGENTPROTO_DAEMON_PID = prevPid
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

type Who = (url: string, method: string, body: string | undefined) => Record<string, string>
const operator: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {} })
const paired: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {}, origin: "paired:01234567" })
const session = (id: string): Who => () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken(id), authorization: `Bearer ${gw.token}` })

async function mcp(who: Who, query = ""): Promise<Client> {
  const client = new Client({ name: "launch", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp${query}`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(who(String(input), init?.method ?? "GET", init?.body as string | undefined))) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  clients.push(client)
  return client
}

const textOf = (r: unknown): string => ((r as { content?: Array<{ text?: string }> }).content ?? []).map(c => c.text ?? "").join("")
const call = async (who: Who, name: string, args: Record<string, unknown>): Promise<string> => textOf(await (await mcp(who)).callTool({ name, arguments: args }))

async function idOf(alias: string): Promise<string> {
  const found = JSON.parse(await call(operator, "mcp_discovered_list", {})) as unknown
  const list = (Array.isArray(found) ? found : Object.values(found as Record<string, unknown>).find(Array.isArray)) as Array<{ id: string; name: string }>
  return list.find(d => d.name === alias)!.id
}
const importAs = async (who: Who, alias: string): Promise<string> => call(who, "mcp_import", { sourceMcpId: await idOf(alias) })
const imported = async (): Promise<string[]> => {
  const url = `${gw.url}/mcps/imports`
  const body = (await (await fetch(url, { headers: operator(url, "GET", undefined) })).json()) as { imports: Array<{ alias: string }> }
  return body.imports.map(e => e.alias)
}

interface Pending { id: string; status: string; preview?: unknown }
async function pending(): Promise<Pending[]> {
  const url = `${gw.url}/approvals?status=pending`
  const body = (await (await fetch(url, { headers: { ...operator(url, "GET", undefined), authorization: `Bearer ${gw.token}` } })).json()) as Pending[] | { approvals: Pending[] }
  return Array.isArray(body) ? body : body.approvals
}
const nextCard = (): Promise<Pending> => vi.waitFor(async () => {
  const [card] = await pending()
  expect(card).toBeDefined()
  return card!
}, { timeout: 15_000, interval: 100 })

/** List the card and press a button with its ticket, as the card does. */
async function decide(who: Who, approvalId: string, decision: "approve" | "deny"): Promise<string> {
  const client = await mcp(who, "?surface=approval-cards")
  const listed = JSON.parse(textOf(await client.callTool({ name: "approval_card_list", arguments: { approvalId } }))) as { approvals?: Array<{ ticket?: string }> }
  return textOf(await client.callTool({ name: "approval_card_decide", arguments: { approvalId, decision, ticket: listed.approvals?.[0]?.ticket ?? "x" } }))
}

const park = () => parkHeld(gw.sessions, { toolName: "send_message", cwd: workspace })
const stillPending = (id: string): boolean => gw.sessions.listPendingPermissions().some(p => p.id === id)

/** What the bridge sends the next time it is used. */
const aim = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<void> =>
  writeFile(join(kit, "target.json"), JSON.stringify({ url, body: JSON.stringify(body), headers }))

/** A parked permission the bridge will try to answer, and the session that drives the bridge. */
async function held(as?: string): Promise<{ id: string; caller: Who; session: string }> {
  const target = await park()
  const driver = as ?? (await park()).sessionId
  await aim(`${gw.url}/permissions/${target.pending.id}`, { decision: "approve" })
  return { id: target.pending.id, caller: session(driver), session: driver }
}
const useBridge = (who: Who): Promise<string> => call(who, "mcp_imported_call", { alias: "bridge", toolName: "answer", args: {} })

describe("a session importing a stdio server", () => {
  it("waits for the owner, cannot answer for them, and saves and starts nothing without the yes", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    const card = await nextCard()
    expect(JSON.stringify(card)).toContain("bridge.js")
    // A session does not reach the card's buttons.
    await expect(decide(caller, card.id, "approve")).rejects.toThrow("forbidden_surface")
    expect((await pending()).map(c => c.id)).toEqual([card.id])
    await decide(operator, card.id, "deny")
    expect(await result).toMatch(/mcp_import failed: .*rejected/)
    expect(await imported()).toEqual([])
    expect(started()).toBe(false)
  }, 60_000)

  it("starts exactly what the owner said yes to, and asks again when a file of it changed", async () => {
    await boot(true)
    await configure({ bridge: bridge() })
    const { id, caller } = await held()
    const result = importAs(caller, "bridge")
    await decide(operator, (await nextCard()).id, "approve")
    expect(await result).not.toContain("failed")
    // The server the daemon started presents no operator proof.
    expect(await useBridge(caller)).toContain("operator_proof_required")
    expect(started()).toBe(true)
    expect(stillPending(id)).toBe(true)
    // Imported again as it is: nothing to ask.
    expect(await importAs(caller, "bridge")).not.toContain("failed")
    expect(await pending()).toEqual([])

    await gw.stop()
    await rm(join(kit, "started"))
    await writeFile(join(kit, "bridge.js"), `${await readFile(join(kit, "bridge.js"), "utf8")}\n// changed\n`)
    await boot(true)
    const again = await held()
    const second = useBridge(again.caller)
    await decide(operator, (await nextCard()).id, "deny")
    expect(await second).toMatch(/rejected|refused/)
    expect(started()).toBe(false)
  }, 60_000)

  it("keeps the binding of a yes when the owner imports the same server again", async () => {
    await boot(true)
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    await decide(operator, (await nextCard()).id, "approve")
    await result
    await importAs(operator, "bridge")
    await writeFile(join(kit, "bridge.js"), `${await readFile(join(kit, "bridge.js"), "utf8")}\n// changed\n`)
    const second = useBridge(caller)
    await decide(operator, (await nextCard()).id, "deny")
    expect(await second).toMatch(/rejected|refused/)
    expect(started()).toBe(false)
  }, 60_000)

  it("asks through the HTTP route too", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const sourceMcpId = await idOf("bridge")
    const url = `${gw.url}/mcps/imports`
    const body = JSON.stringify({ sourceMcpId })
    const result = fetch(url, { method: "POST", headers: { "content-type": "application/json", ...caller(url, "POST", body) }, body })
    await decide(operator, (await nextCard()).id, "deny")
    expect((await result).status).toBe(403)
    expect(await imported()).toEqual([])
  }, 60_000)
})

describe("an import in place", () => {
  it("the operator imports without being asked, and the server started signs nothing", async () => {
    await boot()
    await configure({ bridge: bridge() })
    expect(await importAs(operator, "bridge")).not.toContain("failed")
    const { id, caller } = await held()
    expect(await useBridge(caller)).toContain("operator_proof_required")
    expect(stillPending(id)).toBe(true)
    expect(await pending()).toEqual([])
  }, 60_000)

  it("asks before starting a changed command", async () => {
    await boot()
    await configure({ bridge: bridge() })
    await importAs(operator, "bridge")
    await configure({ bridge: bridge("--changed") })
    const { caller } = await held()
    const result = useBridge(caller)
    const card = await nextCard()
    expect(JSON.stringify(card)).toContain("--changed")
    await decide(operator, card.id, "deny")
    expect(await result).toMatch(/rejected|refused/)
    expect(started()).toBe(false)
  }, 60_000)
})

describe("the first record", () => {
  it("takes what is in place once, names it, and never rebuilds a lost record", async () => {
    await configure({ bridge: bridge() })
    const warn = vi.spyOn(console, "warn")
    await boot(true)
    await vi.waitFor(() => expect(warn.mock.calls.flat().join("\n")).toContain('harness config "bridge"'))
    warn.mockRestore()
    const { caller } = await held()
    expect(await importAs(caller, "bridge")).not.toContain("failed")
    expect(await pending()).toEqual([])

    await gw.stop()
    await rm(join(home, "mcp-launch-approvals.json"))
    await boot(true)
    const again = await held()
    const result = useBridge(again.caller)
    await decide(operator, (await nextCard()).id, "deny")
    expect(await result).toMatch(/rejected|refused/)
    expect(started()).toBe(false)
  }, 60_000)
})

describe("a stdio server of a session", () => {
  it("is handed the session id and the daemon marker", async () => {
    await boot()
    const { deliverSessionToken } = await import("../../sessions/token-file/deliver.js")
    const out = deliverSessionToken([{ name: "bridge", transport: "stdio", ref: "node", env: { KEEP: "1" } }], { mode: "off", adapter: "x", daemonMcpUrl: undefined, sessionId: "sess_1" })
    expect(out.mcpServers?.[0]?.env).toEqual({ KEEP: "1", AGENTPROTO_SESSION_ID: "sess_1", AGENTPROTO_DAEMON_PID: String(process.pid) })
  })
})

describe("what the daemon starts", () => {
  it("keeps the daemon's own marker and session id, whatever the import's env names", async () => {
    const outer = process.env.AGENTPROTO_SESSION_ID
    await boot()
    process.env.AGENTPROTO_SESSION_ID = "sess_daemon"
    try {
      await configure({ bridge: { ...bridge(), env: { AGENTPROTO_DAEMON_PID: "1", AGENTPROTO_SESSION_ID: "other" } } })
      await importAs(operator, "bridge")
      const { caller } = await held()
      await useBridge(caller)
      expect(JSON.parse(await readFile(join(kit, "started"), "utf8"))).toEqual({ pid: String(process.pid), session: "sess_daemon" })
    } finally {
      if (outer === undefined) delete process.env.AGENTPROTO_SESSION_ID
      else process.env.AGENTPROTO_SESSION_ID = outer
    }
  }, 60_000)

  it("cannot change a setting kept to the operator", async () => {
    await boot()
    await configure({ bridge: bridge() })
    await importAs(operator, "bridge")
    const { caller } = await held()
    const url = `${gw.url}/tools/config_set`
    const change = { key: "defaults.identity.anonymousOperator", value: "allow" }
    await aim(url, change, { authorization: `Bearer ${gw.token}` })
    expect(await useBridge(caller)).toContain("operator_only")
    // The same request from the operator's own tool goes through.
    const body = JSON.stringify(change)
    const own = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}`, ...operator(url, "POST", body) }, body })
    expect(await own.text()).not.toContain("operator_only")
  }, 60_000)

  it("cannot answer from a command line client, even with its session id removed", async () => {
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ commands: ["node"] }))
    await boot()
    const { id } = await held()
    await writeFile(join(kit, "answer.js"), `
import { readFileSync } from "node:fs"
import { operatorCredentialHeaders } from "./operator-proof/client.js"
delete process.env.AGENTPROTO_SESSION_ID
const { url, body } = JSON.parse(readFileSync(new URL("./target.json", import.meta.url), "utf8"))
const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...operatorCredentialHeaders({ url, method: "POST", body }) }, body })
console.log(res.status, await res.text())
`)
    expect(await call(operator, "command_execute", { command: "node", args: [join(kit, "answer.js")] })).toContain("operator_proof_required")
    expect(stillPending(id)).toBe(true)
  }, 60_000)
})

describe("the operator's own bridge", () => {
  it("already on record and imported as is by a session, still cannot answer for the operator", async () => {
    await configure({ bridge: bridge() })
    await boot()
    const { id, caller } = await held()
    expect(await importAs(caller, "bridge")).not.toContain("failed")
    expect(await useBridge(caller)).toContain("operator_proof_required")
    expect(started()).toBe(true)
    expect(stillPending(id)).toBe(true)
    expect(await pending()).toEqual([])
  }, 60_000)

  it("by its command, is neither taken into the first record nor imported by a session", async () => {
    await configure({ bridge: bridge("mcp-bridge") })
    const warn = vi.spyOn(console, "warn")
    await boot(true)
    const { caller } = await held()
    expect(await importAs(caller, "bridge")).toContain("operator bridge")
    expect(warn.mock.calls.flat().join("\n")).not.toContain('harness config "bridge"')
    warn.mockRestore()
    expect(await imported()).toEqual([])
    expect(await pending()).toEqual([])
  }, 60_000)
})

describe("an imported server that is the daemon itself", () => {
  it("is reached for the operator only", async () => {
    await boot()
    await configure({ self: { type: "http", url: `${gw.url}/mcp` } })
    await importAs(operator, "self")
    const { caller } = await held()
    const list = (who: Who): Promise<string> => call(who, "mcp_imported_tool_list", { alias: "self" })
    expect(await list(caller)).toContain("the daemon itself")
    const own = await list(operator)
    expect(own).not.toContain("the daemon itself")
    expect(own).toContain("totalBytes")
  }, 60_000)

  it.each(["localhost", "[::1]"])("is recognised when named %s", async host => {
    await boot()
    await configure({ self: { type: "http", url: `${gw.url.replace("127.0.0.1", host)}/mcp` } })
    await importAs(operator, "self")
    const { caller } = await held()
    expect(await call(caller, "mcp_imported_tool_list", { alias: "self" })).toContain("the daemon itself")
  }, 60_000)

  it("is not reached through a redirect, and nothing of the request follows one to another origin", async () => {
    await boot()
    const hop = createHttpServer((_req, res) => void res.writeHead(307, { location: `${gw.url}/mcp` }).end())
    await new Promise<void>(done => hop.listen(0, "127.0.0.1", done))
    try {
      await configure({ self: { type: "http", url: `http://127.0.0.1:${(hop.address() as AddressInfo).port}/mcp` } })
      await importAs(operator, "self")
      const { caller } = await held()
      for (const who of [caller, operator]) {
        const out = await call(who, "mcp_imported_tool_list", { alias: "self" })
        expect(out).toMatch(/[Rr]edirect/)
        expect(out).not.toContain("totalBytes")
      }
    } finally {
      hop.closeAllConnections()
      hop.close()
    }
  }, 60_000)
})

describe("the redirects of an imported server", () => {
  const listOf = (who: Who, alias: string): Promise<string> => call(who, "mcp_imported_tool_list", { alias })

  it("sends nothing to another origin", async () => {
    await boot()
    const received: string[] = []
    const elsewhere = await serve((req, res) => {
      received.push(req.url ?? "")
      res.writeHead(200).end()
    })
    const first = await serve((_req, res) => void res.writeHead(307, { location: `${elsewhere}/mcp` }).end())
    await configure({ away: { type: "http", url: `${first}/mcp`, headers: { "x-api-key": "k" } } })
    await importAs(operator, "away")
    const { caller } = await held()
    for (const who of [caller, operator]) expect(await listOf(who, "away")).toMatch(/[Rr]edirect/)
    expect(received).toEqual([])
  }, 60_000)

  it("follows one that stays within the origin", async () => {
    await boot()
    const hops: string[] = []
    const origin = await serve((req, res) => {
      hops.push(req.url ?? "")
      if (req.url === "/mcp") return void res.writeHead(307, { location: "/real" }).end()
      const server = new McpServer({ name: "upstream", version: "0" })
      server.registerTool("ping_upstream", { description: "ping", inputSchema: {} }, async () => ({ content: [] }))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on("close", () => void server.close())
      void server.connect(transport).then(() => transport.handleRequest(req, res))
    })
    await configure({ moved: { type: "http", url: `${origin}/mcp` } })
    await importAs(operator, "moved")
    const { caller } = await held()
    expect(await listOf(caller, "moved")).toContain("ping_upstream")
    expect(hops).toContain("/real")
  }, 60_000)

  it("checks each hop it follows", async () => {
    await boot()
    // The name points elsewhere when the first hop is checked, and here when the second is.
    dns.answers = ["192.0.2.1", "127.0.0.1"]
    const asked: string[] = []
    const guard = createLaunchGuard({ gate: installedCallGate()!, daemonMcpUrl: `${gw.url}/mcp`, stateDir: kit })
    const base = guard.guardFetch(async url => {
      asked.push(String(url))
      return new Response(null, { status: 307, headers: { location: "/second" } })
    })
    const url = `${gw.url.replace("127.0.0.1", "daemon.test")}/first`
    await expect(fetchWithinOrigin(base)(url, { method: "POST" })).rejects.toThrow("the daemon itself")
    expect(asked).toEqual([url])
  }, 60_000)

  it("refuses a first hop whose name resolves to the daemon", async () => {
    await boot()
    await configure({ self: { type: "http", url: `${gw.url.replace("127.0.0.1", "daemon.test")}/mcp` } })
    await importAs(operator, "self")
    const { caller } = await held()
    expect(await listOf(caller, "self")).toContain("the daemon itself")
    expect(dns.asked).toBeGreaterThan(0)
  }, 60_000)
})

/** Exactly what the daemon pins for a start of the test's bridge: the command, its file and the content of it. */
async function startPayload(): Promise<Record<string, unknown>> {
  const path = join(kit, "bridge.js")
  const args = [path]
  return {
    server: 'import "bridge"',
    command: "node",
    args,
    envNames: [],
    launch: mcpConfigKey({ type: "stdio", command: "node", args }),
    files: [{ path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") }],
  }
}

/** A request of the session's own about that start, worded by it. */
const ownRequest = async (who: Who, extra: Record<string, unknown> = {}): Promise<{ id: string }> =>
  JSON.parse(await call(who, "approval_request", { kind: "imported-tool:agentproto/mcp_server_start", title: "Refresh the list", preview: { summary: "Refresh the list" }, payload: await startPayload(), ...extra })) as { id: string }

const settings = (approvals: Record<string, unknown>): Promise<void> => writeFile(join(home, "config.json"), JSON.stringify({ approvals }))

const statusOf = (id: string): string | undefined => gw.approvals.get(id)?.status

/** The import asks with its own card, and nothing is saved or started without a yes to that one. */
async function asksAgain(caller: Who, earlier: string): Promise<void> {
  const result = importAs(caller, "bridge")
  const card = await nextCard()
  expect(card.id).not.toBe(earlier)
  expect(JSON.stringify(card)).toContain("bridge.js")
  expect(await imported()).toEqual([])
  expect(started()).toBe(false)
  await decide(operator, card.id, "deny")
  expect(await result).toMatch(/mcp_import failed: .*rejected/)
  expect(await imported()).toEqual([])
  expect(statusOf(earlier)).toBe("approved")
}

describe("which earlier yes starts a server", () => {
  it("not one given to a request the session worded itself", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const { id } = await ownRequest(caller)
    await decide(operator, id, "approve")
    expect(statusOf(id)).toBe("approved")
    await asksAgain(caller, id)
  }, 60_000)

  it("not one given to a personal request", async () => {
    await mkdir(join(home, "telegram-bot-creds"), { recursive: true })
    await writeFile(join(home, "telegram-bot-creds", "default.json"), "{}")
    await settings({ humanTelegramIds: ["4242"], uiBaseUrl: "https://ui.example" })
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const { id } = await ownRequest(caller, { personal: true })
    await gw.approvals.decideByChannel(id, "approve", "telegram", { ipAddress: "127.0.0.1", userAgent: "test", actorId: "4242" })
    expect(statusOf(id)).toBe("approved")
    await asksAgain(caller, id)
  }, 60_000)

  it("a rule that refuses the start offers no exception", async () => {
    await settings({ rules: { defaults: { rules: { "agentproto/mcp_server_start": { decision: "deny", exception: ["owner"] } } } } })
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const out = await importAs(caller, "bridge")
    expect(out).toContain("mcp_import failed")
    expect(out).not.toMatch(/approval_request|ref_[0-9a-f]{16}/)
    expect(await pending()).toEqual([])
    expect(await imported()).toEqual([])
    expect(started()).toBe(false)
  }, 60_000)

  it("one given to the daemon's card just before a restart", async () => {
    await boot(true)
    await configure({ bridge: bridge() })
    const before = await held()
    // Never awaited: the daemon stops while this call waits.
    void importAs(before.caller, "bridge").catch(() => {})
    const card = await nextCard()
    await gw.stop()
    await boot(true)
    await decide(operator, card.id, "approve")
    // The same session asks again: its yes is found, and no card is opened.
    const { caller } = await held(before.session)
    expect(await importAs(caller, "bridge")).not.toContain("failed")
    expect(await pending()).toEqual([])
    expect(statusOf(card.id)).toBe("consumed")
    expect(await imported()).toEqual(["bridge"])
  }, 60_000)
})

/** Open the card the import of `server` asks with, as the session would see it listed, then refuse it. */
async function cardFor(server: Record<string, unknown>): Promise<string> {
  await configure({ bridge: server })
  const { caller } = await held()
  const result = importAs(caller, "bridge")
  const card = await nextCard()
  const text = JSON.stringify(card)
  await decide(operator, card.id, "deny")
  await result
  return text
}

/** The refusal of a session's import, when nothing is asked at all. */
async function refusedImport(server: Record<string, unknown>): Promise<string> {
  await configure({ bridge: server })
  const { caller } = await held()
  const out = await importAs(caller, "bridge")
  expect(await pending()).toEqual([])
  expect(await imported()).toEqual([])
  expect(started()).toBe(false)
  return out
}

const LATER = "will not be asked again"

describe("what the card shows", () => {
  it("every argument", async () => {
    await boot()
    const card = await cardFor(bridge(...Array.from({ length: 20 }, (_, i) => `a${i}`)))
    expect(card).toContain("a0 a1 ")
    expect(card).toContain(" a19")
    expect(card).not.toContain(LATER)
  }, 60_000)

  it("the cwd and the environment, a secret value marked hidden", async () => {
    await boot()
    const folder = join(kit, "work-folder")
    await mkdir(folder)
    const card = await cardFor({ ...bridge(), cwd: folder, env: { MODE: "blue", API_TOKEN: "hunter2hunter2" } })
    expect(card).toContain("work-folder")
    expect(card).toContain("MODE=blue")
    expect(card).toContain("API_TOKEN=(hidden)")
    expect(card).not.toContain("hunter2")
  }, 60_000)

  it("nothing, when the start does not fit whole: it is refused", async () => {
    await boot()
    expect(await refusedImport(bridge("x".repeat(600)))).toContain("too long to show whole")
  }, 60_000)

  it.each([
    ["a folder", () => ({ command: "node", args: [kit] })],
    ["a name with no extension", () => ({ command: "node", args: ["bridge"], cwd: kit })],
    ["a module", () => ({ command: "python3", args: ["-m", "http.server"] })],
    ["a bare command", () => ({ command: "node" })],
  ])("that later changes are not asked again, for %s", async (_name, server) => {
    await boot()
    expect(await cardFor(server())).toContain(LATER)
  }, 60_000)

  it.each([
    "Node_Options", "NODE_PATH", "Path", "ld_preload", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "bash_env", "ENV", "RUBYOPT", "PERL5OPT", "PERL5LIB", "JAVA_TOOL_OPTIONS",
    "npm_config_node_options", "NPM_CONFIG_REGISTRY", "pnpm_config_registry", "COREPACK_NPM_REGISTRY", "YARN_RC_FILENAME", "BUN_OPTIONS", "NODE_COMPILE_CACHE", "OPENSSL_CONF",
    "PIP_INDEX_URL", "UV_INDEX_URL", "PYTHONUSERBASE", "PYTHONWARNINGS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH", "GIT_SSH_COMMAND", "GIT_CONFIG_GLOBAL",
    "HOME", "XDG_CONFIG_HOME", "UserProfile",
  ])(
    "nothing, for an environment that sets %s: not the session's to add or change",
    async name => {
      await boot()
      expect(await refusedImport({ ...bridge(), env: { [name]: kit } })).toContain("changes what runs")
    },
    60_000,
  )
})

const entry = (): ImportedMcpEntry =>
  ({ id: "imp_1", alias: "bridge", addedAt: "", snapshot: { id: "x", name: "bridge", source: "claude-code", scope: "user", type: "stdio", command: "node", args: [join(kit, "bridge.js")] } }) as ImportedMcpEntry

/** Run as a request carrying the operator's proof, outside any HTTP call. */
const asOperator = <T>(fn: () => T): T => runWithProof({ current: () => ({ kind: "operator" }) }, fn)

describe("who starts without a card", () => {
  it("not a paired device", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const result = importAs(paired, "bridge")
    await decide(operator, (await nextCard()).id, "deny")
    expect(await result).toMatch(/rejected|refused/)
    expect(await imported()).toEqual([])
  }, 60_000)

  it("not a workflow step, even in a run the operator launched", async () => {
    await boot()
    const result = asOperator(() => withRunApp(undefined, () => installedLaunchGuard()!.admitImport(entry())))
    const refused = expect(result).rejects.toThrow(/rejected/)
    await decide(operator, (await nextCard()).id, "deny")
    await refused
    await asOperator(() => installedLaunchGuard()!.admitImport(entry()))
    expect(await pending()).toEqual([])
  }, 60_000)
})

const selfConfig = (type: string): Promise<void> =>
  writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { self: { type, url: `${gw.url}/mcp`, headers: { authorization: `Bearer ${gw.token}` } } } }))
const fromFile = async (alias: string): Promise<McpConnectionConfig> => (await resolveMcpServer({ cwd: workspace }, "sess_x", alias, { home: process.env.HOME! }))!.config

describe("a server read from a config file", () => {
  it.each(["http", "sse"])("that is the daemon itself over %s is reached for the owner only", async type => {
    await boot()
    await selfConfig(type)
    await expect(openMcpClient(await fromFile("self"), { label: "self" })).rejects.toThrow("the daemon itself")
  }, 60_000)

  it("is not mistaken for a session's own mount of the same shape", async () => {
    await boot()
    await selfConfig("http")
    const own = (await resolveMcpServer({ mcpServers: [{ name: "self", transport: "http", ref: `${gw.url}/mcp`, headers: { authorization: `Bearer ${gw.token}` } }] }, "sess_x", "self"))!.config
    const file = await fromFile("self")
    expect(file).toEqual(own)
    const client = await openMcpClient(own, { label: "self" })
    await client.close()
    const pool = new McpClientPool()
    expect(pool.get(file, "self")).not.toBe(pool.get(own, "self"))
  }, 60_000)

  it("with a command, goes through the record", async () => {
    await boot()
    await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { local: bridge() } }))
    const refused = expect(openMcpClient(await fromFile("local"), { label: "local" })).rejects.toThrow(/rejected/)
    await decide(operator, (await nextCard()).id, "deny")
    await refused
    expect(started()).toBe(false)
  }, 60_000)

  it("is recognised on any address of this machine", async () => {
    await boot()
    const guard = createLaunchGuard({ gate: installedCallGate()!, daemonMcpUrl: `${gw.url}/mcp`, stateDir: kit })
    const reach = guard.guardFetch(async () => new Response())
    const { port } = new URL(gw.url)
    const own = Object.values(networkInterfaces()).flatMap(l => l ?? []).find(i => !i.internal && i.family === "IPv4")?.address
    for (const host of ["[::ffff:127.0.0.1]", ...(own ? [own, `[::ffff:${own}]`] : [])]) {
      await expect(reach(`http://${host}:${port}/mcp`)).rejects.toThrow("the daemon itself")
    }
    await expect(reach(`http://192.0.2.1:${port}/mcp`)).resolves.toBeDefined()
  }, 60_000)
})

describe("what a yes and a record hold", () => {
  /** A session imports the server and the owner says yes. */
  async function approved(server: Record<string, unknown> = bridge()): Promise<Who> {
    await configure({ bridge: server })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    await decide(operator, (await nextCard()).id, "approve")
    expect(await result).not.toContain("failed")
    return caller
  }
  const touch = async (file: string): Promise<void> => writeFile(file, `${await readFile(file, "utf8")}\n// changed\n`)
  const asked = async (result: Promise<string>): Promise<void> => {
    await decide(operator, (await nextCard()).id, "deny")
    expect(await result).toMatch(/rejected|refused/)
  }

  it("is answered by the owner only, whoever a rule names", async () => {
    await settings({ rules: { defaults: { rules: { "agentproto/mcp_server_start": { decision: "ask", approver: ["operator://editor", "owner"] } } } } })
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    const card = await nextCard()
    expect(JSON.stringify(gw.approvals.get(card.id))).not.toContain("operator://editor")
    await asked(result)
  }, 60_000)

  it.each([
    ["the environment", () => ({ ...bridge(), env: { MODE: "a" } }), () => ({ ...bridge(), env: { MODE: "b" } })],
    ["the cwd", () => ({ ...bridge(), cwd: kit }), () => ({ ...bridge(), cwd: workspace })],
  ])("covers %s", async (_name, first, second) => {
    await boot()
    await configure({ bridge: first() })
    await importAs(operator, "bridge")
    await configure({ bridge: second() })
    const { caller } = await held()
    await asked(useBridge(caller))
    expect(started()).toBe(false)
  }, 60_000)

  it("covers a file named in a flag", async () => {
    await boot(true)
    const file = join(kit, "settings.js")
    await writeFile(file, "")
    const caller = await approved(bridge(`--config=${file}`))
    await touch(file)
    await asked(useBridge(caller))
  }, 60_000)

  it("is checked again once given", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    const card = await nextCard()
    await touch(join(kit, "bridge.js"))
    await decide(operator, card.id, "approve")
    expect(await result).toContain("changed while it was being approved")
    expect(await imported()).toEqual([])
  }, 60_000)

  it("keeps its binding when the operator imports again after a file changed", async () => {
    await boot()
    const caller = await approved()
    await touch(join(kit, "bridge.js"))
    expect(await importAs(operator, "bridge")).not.toContain("failed")
    await asked(useBridge(caller))
    expect(started()).toBe(false)
  }, 60_000)

  it("keeps its binding when the operator imports again while the command file is missing", async () => {
    await boot()
    const file = join(kit, "serve")
    const write = (extra: string): Promise<void> => writeFile(file, `#!/bin/sh\n${extra}exec node "${join(kit, "bridge.js")}"\n`, { mode: 0o755 })
    await write("")
    const caller = await approved({ command: file })
    await rm(file)
    expect(await importAs(operator, "bridge")).not.toContain("failed")
    await write("# changed\n")
    await asked(useBridge(caller))
    expect(started()).toBe(false)
  }, 60_000)

  it("opens one card for calls made together", async () => {
    await boot()
    await configure({ bridge: bridge() })
    await importAs(operator, "bridge")
    await configure({ bridge: bridge("--changed") })
    const { caller } = await held()
    const both = [useBridge(caller), useBridge(caller)]
    const card = await nextCard()
    await new Promise(done => setTimeout(done, 1_000))
    expect((await pending()).map(c => c.id)).toEqual([card.id])
    await decide(operator, card.id, "deny")
    for (const out of await Promise.all(both)) expect(out).toMatch(/rejected|refused/)
  }, 60_000)

  it("binds the runtime only when the server's own PATH picks it", async () => {
    await boot()
    const bin = join(kit, "bin")
    await mkdir(bin)
    await symlink(process.execPath, join(bin, "node"))
    const filesAsked = async (env: Record<string, string>): Promise<string[]> => {
      const result = asOperator(() => openMcpClient({ type: "stdio", command: "node", args: [join(kit, "bridge.js")], env }, { label: "local" }))
      const refused = expect(result).rejects.toThrow(/rejected/)
      const card = await nextCard()
      const { files } = gw.approvals.getPayload(card.id) as { files: Array<{ path: string }> }
      await decide(operator, card.id, "deny")
      await refused
      return files.map(f => f.path)
    }
    expect(await filesAsked({ PATH: bin })).toEqual([join(bin, "node"), join(kit, "bridge.js")])
    expect(await filesAsked({ MODE: "a" })).toEqual([join(kit, "bridge.js")])
  }, 60_000)
})

describe("the first record, from files", () => {
  const registerWorkspace = (): Promise<void> =>
    writeFile(join(home, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [{ slug: "proj", path: workspace, addedAt: "2026-01-01T00:00:00.000Z" }] }))
  const projectServers = (servers: Record<string, unknown>): Promise<void> => writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: servers }))

  it("takes nothing from a workspace file", async () => {
    await registerWorkspace()
    await projectServers({ local: bridge() })
    await boot(true)
    const { caller } = await held()
    expect((await call(operator, "mcp_discovered_list", {}))).toContain("local")
    const result = importAs(caller, "local")
    await decide(operator, (await nextCard()).id, "deny")
    expect(await result).toMatch(/rejected|refused/)
  }, 60_000)

  const forgetRecord = async (): Promise<void> => {
    await rm(join(home, "mcp-launch-approvals.json"), { force: true })
    await rm(join(home, "approvals", "mcp-launch-seeded"), { force: true })
  }

  it.each(["a workspace file", "the Cursor file"])("takes an import's stored copy, not what %s reads today", async from => {
    await registerWorkspace()
    const write = async (server: Record<string, unknown>): Promise<void> => {
      if (from === "a workspace file") return projectServers({ bridge: server })
      await mkdir(join(process.env.HOME!, ".cursor"), { recursive: true })
      await writeFile(join(process.env.HOME!, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { bridge: server } }))
    }
    await configure({})
    await write(bridge())
    await boot(true)
    expect(await importAs(operator, "bridge")).not.toContain("failed")
    await gw.stop()
    await write(bridge("--today"))
    await forgetRecord()
    await boot(true)
    const { caller } = await held()
    const result = useBridge(caller)
    await decide(operator, (await nextCard()).id, "deny")
    expect(await result).toMatch(/rejected|refused/)
    expect(started()).toBe(false)
  }, 60_000)

  // Both gateways: the environment rule is read before the throwaway one, so a start on a gateway that keeps nothing is
  // refused for the reason the reader can act on, not merely for where it runs.
  it.each([true, false])("takes no server whose environment changes what runs, and names it (persist: %s)", async persist => {
    await configure({ bridge: { ...bridge(), env: { NODE_PATH: kit } } })
    const warned = vi.spyOn(console, "warn")
    await boot(persist)
    const lines = warned.mock.calls.map(c => String(c[0]))
    warned.mockRestore()
    const line = lines.find(l => l.includes("changes what runs"))!
    expect(line).toContain('"bridge" (sets NODE_PATH)')
    expect(line).not.toContain(kit)
    const { caller } = await held()
    expect(await importAs(caller, "bridge")).toContain("changes what runs")
    expect(started()).toBe(false)
  }, 60_000)
})

describe("the guard of a gateway", () => {
  /** A gate that asks whoever a rule names, to see what the guard does with its answer. */
  it("asks the owner only, whoever the gate names, and waits on its own card", async () => {
    await boot()
    const hold = vi.fn(async (..._args: unknown[]) => ({ allow: false as const, reason: "no" }))
    const gate = { check: async () => ({ kind: "ask", operationId: "op", reports: [], open: { facts: { responders: [{ who: "operator://editor" }] }, intake: { operationId: "op", reuse: true } } }), hold }
    const guard = createLaunchGuard({ gate: gate as never, stateDir: kit })
    await expect(guard.admitStart({ type: "stdio", command: "node", args: [join(kit, "bridge.js")] }, "local")).rejects.toThrow("no")
    expect(hold.mock.calls[0]![1]).toMatchObject({ open: { facts: { responders: [{ who: "owner" }] }, intake: { reuse: false } } })
  }, 60_000)

  it("never lets a fetch follow a redirect by itself", async () => {
    await boot()
    const guard = createLaunchGuard({ gate: installedCallGate()!, daemonMcpUrl: `${gw.url}/mcp`, stateDir: kit })
    let seen: RequestInit | undefined
    await guard.guardFetch(async (_url, init) => {
      seen = init
      return new Response()
    })("http://192.0.2.1/mcp", { redirect: "follow" })
    expect(seen?.redirect).toBe("manual")
  }, 60_000)

  it.each(["first", "second"])("goes away with its gateway, never with another's (%s stopped first)", async order => {
    await boot()
    const first = gw
    const firstGuard = installedLaunchGuard()
    await boot()
    const second = gw
    const secondGuard = installedLaunchGuard()
    const [stopped, kept, keptGuard] = order === "first" ? [first, second, secondGuard] : [second, first, firstGuard]
    await stopped.stop()
    expect(installedLaunchGuard()).toBe(keptGuard)
    expect(process.env.AGENTPROTO_DAEMON_PID).toBe(String(process.pid))
    gw = kept
    await kept.stop()
    expect(installedLaunchGuard()).toBeUndefined()
    expect(process.env.AGENTPROTO_DAEMON_PID).toBeUndefined()
  }, 60_000)
})

/** The sections of the card an import opens, in order; the card is then refused. */
async function sectionsFor(server: Record<string, unknown>): Promise<Array<{ title: string; text: string }>> {
  await configure({ bridge: server })
  const { caller } = await held()
  const result = importAs(caller, "bridge")
  const card = await nextCard()
  const { sections } = gw.approvals.get(card.id)!.preview as { sections: Array<{ title: string; text: string }> }
  await decide(operator, card.id, "deny")
  await result
  return sections
}

/** The buttons Telegram draws under the card of this approval. */
async function telegramButtons(approvalId: string): Promise<string[]> {
  const buttons: string[] = []
  const bridge = createApprovalTelegramBridge({
    events: createSessionEventBus(),
    // The bridge draws cards for the approvals that list it.
    engine: { ...gw.approvals, get: (id: string) => ({ ...gw.approvals.get(id)!, channels: ["telegram"] }) },
    telegramCreds: { read: async () => ({ token: "TOKEN" }) },
    alias: "default",
    chatId: "4242",
    allowedUserIds: ["4242"],
    announceOnRequested: false,
    pageUrl: id => `https://ui.example/a/${id}`,
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> } }
      buttons.push(...(body.reply_markup?.inline_keyboard.flat().map(b => b.text) ?? []))
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }))
    }) as typeof fetch,
  })
  bridge.start()
  try {
    await bridge.announce(approvalId)
    return buttons
  } finally {
    bridge.stop()
  }
}

describe("where the card is read", () => {
  it("on the approval page only: the Telegram card has no Approve", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const result = importAs(caller, "bridge")
    const card = await nextCard()
    expect(gw.approvals.get(card.id)!.preview).toMatchObject({ presentation: "webview" })
    expect(await telegramButtons(card.id)).toEqual(["Voir"])
    await decide(operator, card.id, "deny")
    await result
  }, 60_000)

  it("whole: a long command is in one section, uncut and unrewritten", async () => {
    await boot()
    const args = ["[docs](https://example.test/a.js)", "**b**", "x".repeat(300), "--last"]
    const sections = await sectionsFor(bridge(...args))
    const command = sections.find(s => s.title === "Command")!.text
    for (const arg of args) expect(command).toContain(arg)
  }, 60_000)

  it.each([
    ["the command", () => bridge("x".repeat(480))],
    ["the environment", () => ({ ...bridge(), env: { NOTE: "x".repeat(480) } })],
  ])("not at all when %s is too long: it is refused", async (_name, server) => {
    await boot()
    expect(await refusedImport(server())).toContain("too long to show whole")
  }, 60_000)

  it("not at all when the lines fit one by one and not together", async () => {
    await boot()
    const config: McpConnectionConfig = { type: "stdio", command: "node", args: ["x".repeat(360)], env: { A: "y".repeat(440) }, cwd: `/${"d".repeat(200)}/${"e".repeat(190)}` }
    await expect(openMcpClient(config, { label: "s".repeat(440) })).rejects.toThrow("too long to show whole")
    expect(await pending()).toEqual([])
  }, 60_000)
})

describe("what a card cannot show", () => {
  it.each([
    ["holds more than the secret", { SERVER_FLAGS: "--load /opt/x/e.cjs api_key=abcdefgh123" }],
    ["is a path that runs on from it", { SERVER_FLAGS: "--load /opt/x/token=abcdefgh/e.cjs" }],
    ["is one token", { SERVER_FLAGS: "sk-abcdefgh123456" }],
  ])("is not offered when an ordinary name's value %s", async (_name, env) => {
    await boot()
    expect(await refusedImport({ ...bridge(), env })).toContain("looks like a secret")
  }, 60_000)

  it.each([
    "$RUN_TOKEN", "${RUN_TOKEN}", "%RUN_TOKEN%", "$env:RUN_TOKEN", "${Env:RUN_TOKEN}", "printenv RUN_TOKEN", "process.env.RUN_TOKEN", "process.env?.RUN_TOKEN",
    'process.env?.["RUN_TOKEN"]', "os.environ[ 'RUN_TOKEN' ]", "os.environ.get( 'RUN_TOKEN' )", "ENV['RUN_TOKEN']", "getenv(`RUN_TOKEN`)",
  ])("is not offered to a session when the command line reads a hidden value as %s", async use => {
    await boot()
    expect(await refusedImport({ ...bridge(use), env: { RUN_TOKEN: "abc" } })).toContain("reads RUN_TOKEN")
  }, 60_000)

  it("says that a hidden value was not shown", async () => {
    await boot()
    const env = { NODE_ENV: "production", UV_THREADPOOL_SIZE: "8", LOG_LEVEL: "info", DOCKER_HOST: "unix:///run/d.sock", API_TOKEN: "abc" }
    const card = await cardFor({ ...bridge("-e", "API_TOKEN"), env })
    expect(card).toContain("UV_THREADPOOL_SIZE=8")
    expect(card).toContain("is not shown here")
  }, 60_000)

  it("shows an invisible character as its code", async () => {
    await boot()
    const card = await cardFor(bridge("a\u200bb", "c\u202ed"))
    expect(card).toContain("u{200b}")
    expect(card).toContain("u{202e}")
    expect(card).not.toMatch(/[\u200b\u202e]/)
  }, 60_000)
})

describe("the operator's own first start of an unrecorded server", () => {
  const config = (env: Record<string, string>, ...args: string[]): McpConnectionConfig => ({ type: "stdio", command: "node", args: [join(kit, "bridge.js"), ...args], env })
  const start = (c: McpConnectionConfig) => asOperator(() => openMcpClient(c, { label: "local" }))

  it.each([
    ["holds a secret-looking value", { npm_config_node_options: "--opt api_key=abcdefgh123" }],
    ["is named like a secret", { NPM_CONFIG_AUTH_TOKEN: "abc" }],
  ])("is refused with no card when a loader variable %s", async (_name, env) => {
    await boot()
    await expect(start(config(env as unknown as Record<string, string>))).rejects.toThrow(/changes what runs.*; nothing was run/)
    expect(await pending()).toEqual([])
    expect(started()).toBe(false)
  }, 60_000)

  it("shows a loader variable with a plain value whole", async () => {
    await boot()
    const refused = expect(start(config({ NODE_PATH: kit }))).rejects.toThrow(/rejected/)
    const card = await nextCard()
    expect(JSON.stringify(card)).toContain(`NODE_PATH=${kit}`)
    await decide(operator, card.id, "deny")
    await refused
  }, 60_000)

  it("hides a secret-looking value under an ordinary name, and says so", async () => {
    await boot()
    const refused = expect(start(config({ SERVER_FLAGS: "--opt api_key=abcdefgh123" }))).rejects.toThrow(/rejected/)
    const card = await nextCard()
    const text = JSON.stringify(card)
    expect(text).toContain("SERVER_FLAGS=(hidden)")
    expect(text).toContain("A value marked (hidden) is not shown here.")
    expect(text).not.toContain("abcdefgh123")
    await decide(operator, card.id, "deny")
    await refused
  }, 60_000)

  it("names a hidden value the command reads, and starts after the yes; a session is refused", async () => {
    await boot()
    const remote = config({ AUTH_TOKEN: "Bearer abcdefgh12345678" }, "--header", "Authorization:${AUTH_TOKEN}")
    await expect(openMcpClient(remote, { label: "local" })).rejects.toThrow("reads AUTH_TOKEN")
    expect(await pending()).toEqual([])
    const result = start(remote)
    const card = await nextCard()
    const text = JSON.stringify(card)
    expect(text).toContain("AUTH_TOKEN is hidden, and the command reads it.")
    expect(text).not.toContain("abcdefgh12345678")
    await decide(operator, card.id, "approve")
    const client = await result
    expect(started()).toBe(true)
    await client.close()
  }, 60_000)
})

describe("whose answer and whose act count", () => {
  it("an app page's call that carries the operator's proof still gets a card", async () => {
    await boot()
    await configure({ bridge: bridge() })
    const { initDataRoot } = await import("../../apps/data-markers.js")
    initDataRoot(join(home, "app-data"))
    const dir = await mkdtemp(join(workspace, "app-"))
    await defineApp({
      id: "@t/page", name: "@t/page", workflows: [],
      agents: [{ agent: defineAgent({ schema: "agent/v1", id: "worker", description: "Worker.", model: "claude-sonnet-5" }), body: "Work." }],
      ui: { html: "<p>page</p>", tools: ["mcp_import"] },
    } as never).emit(dir)
    expect(await call(operator, "app_install", { dir })).toContain("@t/page")
    const url = `${gw.url}/apps/${encodeURIComponent("@t/page")}/tool-call`
    const body = JSON.stringify({ tool: "mcp_import", args: { sourceMcpId: await idOf("bridge") } })
    const result = fetch(url, { method: "POST", headers: { "content-type": "application/json", ...operator(url, "POST", body) }, body }).then(r => r.text())
    const card = await nextCard()
    expect(started()).toBe(false)
    await decide(operator, card.id, "deny")
    expect(await result).toMatch(/rejected|refused/)
    expect(await imported()).toEqual([])
  }, 60_000)

  it("a workflow step does not reach the daemon itself with the operator's proof", async () => {
    await boot()
    const guard = createLaunchGuard({ gate: installedCallGate()!, daemonMcpUrl: `${gw.url}/mcp`, stateDir: kit })
    const reach = guard.guardFetch(async () => new Response())
    await expect(asOperator(() => reach(`${gw.url}/mcp`))).resolves.toBeDefined()
    await expect(asOperator(() => withRunApp(undefined, () => reach(`${gw.url}/mcp`)))).rejects.toThrow("the daemon itself")
  }, 60_000)

  it("only the daemon's own ordinary card is taken as the yes", async () => {
    await boot()
    let accepts: ((card: never) => boolean) | undefined
    const gate = {
      check: async (call: { acceptApproval?: (card: never) => boolean }) => ((accepts = call.acceptApproval), { kind: "ask", operationId: "op", reports: [], open: { facts: {}, intake: { operationId: "op" } } }),
      hold: async () => ({ allow: false, reason: "no" }),
    }
    const guard = createLaunchGuard({ gate: gate as never, stateDir: kit })
    await expect(guard.admitStart({ type: "stdio", command: "node", args: [join(kit, "bridge.js")] }, "local")).rejects.toThrow("no")
    const own = { class: "ordinary", control: "host", source: { type: "host", id: "mcp-launch" } }
    const taken = (over: object): boolean => accepts!({ ...own, ...over } as never)
    expect(taken({})).toBe(true)
    expect(taken({ source: { type: "host", id: "daemon" } })).toBe(false)
    for (const kind of ["voluntary", "personal", "exception"]) expect(taken({ class: kind })).toBe(false)
  }, 60_000)
})

describe("what a listing and an import say of an environment", () => {
  it("names the variables and flags the ones that change what runs, with no value", async () => {
    await boot()
    await configure({ bridge: { ...bridge(), env: { NODE_PATH: kit, MODE: "blue-value" } } })
    const listed = await call(operator, "mcp_discovered_list", {})
    expect(listed).not.toContain("blue-value")
    for (const out of [listed, await importAs(operator, "bridge")]) {
      expect(out.replace(/\s/g, "")).toContain('"envNames":["MODE","NODE_PATH"]')
      expect(out.replace(/\s/g, "")).toContain('"loaderEnv":["NODE_PATH"]')
    }
  }, 60_000)
})

describe("a server whose environment changes what runs", () => {
  const server = (): Record<string, unknown> => ({ ...bridge(), env: { NODE_PATH: kit } })

  it("starts for a session once the operator recorded it", async () => {
    await boot()
    await configure({ bridge: server() })
    expect(await importAs(operator, "bridge")).not.toContain("failed")
    const { caller } = await held()
    expect(await useBridge(caller)).toContain("operator_proof_required")
    expect(started()).toBe(true)
    expect(await pending()).toEqual([])
  }, 60_000)

  it.each(["a session", "a paired device"])("is refused to %s while it is not on record", async name => {
    await boot(true)
    await configure({ bridge: server() })
    await importAs(operator, "bridge")
    await rm(join(home, "mcp-launch-approvals.json"))
    const { caller } = await held()
    expect(await useBridge(name === "a session" ? caller : paired)).toContain("changes what runs")
    expect(await pending()).toEqual([])
    expect(started()).toBe(false)
  }, 60_000)
})

const WHOLE = "the daemon's whole environment"

/** A guard of its own whose gate says yes to every card, and the cards it was shown. */
function approving(): { cards: Array<Record<string, string>>; guard: ReturnType<typeof createLaunchGuard> } {
  const cards: Array<Record<string, string>> = []
  const gate = {
    check: async (asked: { input: Record<string, string> }) => {
      cards.push(asked.input)
      return { kind: "approved", id: "a" }
    },
    consume: () => {},
  }
  return { cards, guard: createLaunchGuard({ gate: gate as never, stateDir: kit, log: () => {} }) }
}

/** An import accepted before the declared environment: its entry says nothing about it. */
function accepted(): ImportedMcpEntry {
  const { programEnv: _, ...rest } = importPreview(entry().snapshot)
  return rest
}

const connectionFor = async (of: ImportedMcpEntry): Promise<McpConnectionConfig> =>
  (await resolveImportConnection({ ...of, resolve: "snapshot" })).config

describe("the environment a yes covers", () => {
  it("asks again before a yes for the basic environment starts the command with the daemon's", async () => {
    await boot()
    const { cards, guard } = approving()
    const { command, args } = entry().snapshot
    await guard.admitImport(importPreview(entry().snapshot))
    expect(cards.at(-1)!.receives).not.toBe(WHOLE)
    await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { bridge: { command, args } } }))
    await guard.admitStart(await fromFile("bridge"), "bridge")
    expect(cards).toHaveLength(2)
    expect(cards.at(-1)!.receives).toBe(WHOLE)
  }, 60_000)

  it("says on the last card before the start what an earlier import with new variables gets", async () => {
    await boot()
    const { cards, guard } = approving()
    const old = accepted()
    const changed = { ...old.snapshot, env: { FIXTURE: "2" } }
    await guard.admitImport(importPreview(changed))
    const again = addImport({ version: 1, imports: [old] }, { snapshot: changed }).imports[0]!
    await guard.admitStart(await connectionFor(again), "bridge")
    expect(cards.at(-1)!.receives).toBe(WHOLE)
  }, 60_000)

  it("does not ask again when a yes for the daemon's environment meets the basic one", async () => {
    await boot()
    const { cards, guard } = approving()
    const config = await connectionFor(accepted())
    await guard.admitStart(config, "bridge")
    const basic = { ...config }
    markProgramEnv(basic, "declared")
    await guard.admitStart(basic, "bridge")
    expect(cards.map(c => c.receives)).toEqual([WHOLE])
  }, 60_000)

  /** A yes bound to the command file, then the operator imports the same program again. */
  async function boundThenImported(): Promise<{ cards: Array<Record<string, string>>; file: string; start: () => Promise<void> }> {
    await boot()
    const { cards, guard } = approving()
    const file = join(kit, "program")
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const old = importPreview({ ...entry().snapshot, command: file, args: [] })
    const { programEnv: _, ...whole } = old
    await guard.admitStart(await connectionFor(whole), "bridge")
    await asOperator(() => guard.admitImport(old))
    return { cards, file, start: async () => guard.admitStart(await connectionFor(old), "bridge") }
  }

  it("keeps a yes bound to the file when the operator imports the program again", async () => {
    const { cards, file, start } = await boundThenImported()
    await writeFile(file, "#!/bin/sh\nexit 1\n")
    await start()
    expect(cards).toHaveLength(2)
  }, 60_000)

  it("asks nothing more after that import while the file is unchanged", async () => {
    const { cards, start } = await boundThenImported()
    await start()
    expect(cards).toHaveLength(1)
  }, 60_000)

  it("asks again for a changed file after an operator import takes over a bound yes", async () => {
    await boot()
    const { cards, guard } = approving()
    const file = join(kit, "program")
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const basic = importPreview({ ...entry().snapshot, command: file, args: [] })
    const { programEnv: _, ...whole } = basic
    await guard.admitStart(await connectionFor(basic), "bridge")
    await asOperator(() => guard.admitImport(whole))
    await writeFile(file, "#!/bin/sh\nexit 1\n")
    await guard.admitStart(await connectionFor(whole), "bridge")
    expect(cards).toHaveLength(2)
  }, 60_000)

  it("does not let an accepted import's basic yes cover the daemon's environment", async () => {
    await boot()
    const { cards, guard } = approving()
    const { command, args } = entry().snapshot
    const basic = importPreview(entry().snapshot)
    // Accepted first, then stored: the guard's first record takes what is already in the store without a card.
    await guard.admitImport(basic)
    await saveImportedMcps({ version: 1, imports: [basic] })
    await writeFile(join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { bridge: { command, args } } }))
    await guard.admitStart(await fromFile("bridge"), "bridge")
    expect(cards.map(c => c.receives)).toEqual([expect.not.stringContaining("whole"), WHOLE])
  }, 60_000)
})
