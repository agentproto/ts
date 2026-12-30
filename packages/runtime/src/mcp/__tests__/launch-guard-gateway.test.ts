/**
 * What the daemon starts on its own, on a real gateway with real
 * registrations: a session needs the owner's yes to import or change a stdio
 * server, the operator and a paired device do not, and a server the daemon
 * starts never signs as the operator.
 */
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer as createHttpServer, type RequestListener, type Server } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { fetchWithinOrigin } from "@modelcontextprotocol/sdk/shared/transport.js"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { installedCallGate } from "../../approvals/call-gate/installed.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../operator-proof/client.js"
import { resetAnonymousOperatorPolicy } from "../../operator-proof/policy.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { mcpConfigKey } from "../client-pool.js"
import { createLaunchGuard } from "../launch-guard.js"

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

async function boot(persist = false): Promise<void> {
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
  it.each([["the operator", operator], ["a paired device", paired]])("%s imports without being asked, and the server started signs nothing", async (_name, who) => {
    await boot()
    await configure({ bridge: bridge() })
    expect(await importAs(who, "bridge")).not.toContain("failed")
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
    const base = guard.guardImportedFetch(async url => {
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

  it("not an exception to a rule that refuses the start", async () => {
    await settings({ rules: { defaults: { rules: { "agentproto/mcp_server_start": { decision: "deny", exception: ["owner"] } } } } })
    await boot()
    await configure({ bridge: bridge() })
    const { caller } = await held()
    const refusal = /ref_[0-9a-f]{16}/.exec(await importAs(caller, "bridge"))![0]
    const { id } = JSON.parse(await call(caller, "approval_request", { exception: { refusal } })) as { id: string }
    await decide(operator, id, "approve")
    expect(statusOf(id)).toBe("approved")
    expect(await importAs(caller, "bridge")).toContain("mcp_import failed")
    expect(await imported()).toEqual([])
    expect(started()).toBe(false)
    expect(statusOf(id)).toBe("approved")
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
