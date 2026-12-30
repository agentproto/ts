/**
 * What the daemon starts on its own, on a real gateway with real
 * registrations: a session needs the owner's yes to import or change a stdio
 * server, the operator and a paired device do not, and a server the daemon
 * starts never signs as the operator.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer as createHttpServer } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../../operator-proof/client.js"
import { resetAnonymousOperatorPolicy } from "../../operator-proof/policy.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"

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
async function held(): Promise<{ id: string; caller: Who }> {
  const target = await park()
  const driver = await park()
  await aim(`${gw.url}/permissions/${target.pending.id}`, { decision: "approve" })
  return { id: target.pending.id, caller: session(driver.sessionId) }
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
