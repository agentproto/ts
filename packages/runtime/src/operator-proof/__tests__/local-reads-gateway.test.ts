/**
 * Reads and unclassified acts under `defaults.identity.anonymousOperator`, on a real gateway:
 * `/mcp`, `/tools`, GET routes, writes the route table does not know, and MCP resources.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { OPEN_ROUTES } from "../open-routes.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { actOfCall, gateActOf, reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

let home: string
let prev: string | undefined
let gw: GatewayHandle | undefined
const dirs: string[] = []

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-reads-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe("what is a read, what is unclassified", () => {
  it("a known read, an unknown tool and a reserved act are told apart", () => {
    expect(gateActOf("session_list")).toBe("local_read")
    expect(gateActOf("a_tool_added_next_month")).toBe("unclassified")
    expect(gateActOf("config_set")).toBe("config_write")
    // the counter's own helper still says "not counted" for a known read
    expect(actOfCall("session_list")).toBeUndefined()
  })

  it("the list of open routes is short and each entry says why", () => {
    expect(OPEN_ROUTES.map(r => r.id)).toEqual([
      "health", "app-ui-shell", "inbound-endpoint", "device-pairing", "link-auth", "parent-relay", "credential-relay",
      "device-token-tool-call", "device-token-session-read", "link-session-read", "link-session-approval-read",
    ])
    for (const r of OPEN_ROUTES) expect(r.reason.length, r.id).toBeGreaterThan(20)
  })
})
async function boot(): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "op-reads-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
  return gw
}

const setting = async (value: unknown): Promise<void> => {
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: value === undefined ? {} : { anonymousOperator: value } } }))
  noteAnonymousOperatorChange()
}

const signedHeaders = (url: string, method: string, body?: string): Record<string, string> => ({
  ...(body !== undefined ? { "content-type": "application/json" } : {}),
  ...operatorCredentialHeaders({ url, method, ...(body !== undefined ? { body } : {}), env: {} }),
})

async function http(base: string, method: string, path: string, signed: boolean, body?: string): Promise<{ status: number; text: string }> {
  const url = `${base}${path}`
  const res = await fetch(url, { method, ...(body !== undefined ? { body } : {}), headers: signed ? signedHeaders(url, method, body) : body !== undefined ? { "content-type": "application/json" } : {} })
  return { status: res.status, text: await res.text() }
}

async function connect(base: string, signed: boolean): Promise<Client> {
  const client = new Client({ name: "op-reads", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      fetch: (input, init) => {
        if (!signed) return fetch(input, init)
        const extra = operatorCredentialHeaders({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, env: {} })
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(extra)) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  return client
}

const CLOSED = { refuse: ["local_read", "unclassified"] }
const refusedText = (text: string): boolean => text.includes("operator_proof_required")
type ToolResult = { isError?: boolean; content?: Array<{ text?: string }> }
const toolText = (r: unknown): string => ((r as ToolResult).content ?? []).map(c => c.text ?? "").join("")

describe("on a real gateway", () => {
  it("with no setting nothing is refused, and the reads are counted", async () => {
    const g = await boot()
    expect((await http(g.url, "GET", "/sessions", false)).status).toBe(200)
    expect((await http(g.url, "POST", "/something/new", false, "{}")).status).toBe(404)
    const bare = await connect(g.url, false)
    expect(refusedText(toolText(await bare.callTool({ name: "session_list", arguments: {} })))).toBe(false)
    await bare.close()
    const r = reservedActsReport().reservedActs.local_read!
    expect(r.via["GET /sessions"]).toBeGreaterThanOrEqual(1)
    expect(r.via.session_list).toBeGreaterThanOrEqual(1)
    // counted by tool name or route template, never an identifier
    expect(Object.keys(r.via).every(k => !/[0-9a-f]{8,}/.test(k))).toBe(true)
  })

  it("closed: GET routes, MCP tools and REST tools refuse a call without proof and serve the signed one", async () => {
    const g = await boot()
    await setting(CLOSED)
    const refusedGet = await http(g.url, "GET", "/sessions", false)
    expect(refusedGet.status).toBe(403)
    expect(JSON.parse(refusedGet.text)).toMatchObject({ error: "operator_proof_required", act: "local_read" })
    expect((await http(g.url, "GET", "/sessions", true)).status).toBe(200)
    // an unknown write is unclassified
    const refusedPost = await http(g.url, "POST", "/something/new", false, "{}")
    expect(refusedPost.status).toBe(403)
    expect(JSON.parse(refusedPost.text)).toMatchObject({ act: "unclassified" })
    expect((await http(g.url, "POST", "/something/new", true, "{}")).status).toBe(404)
    // the health probe stays open
    expect((await http(g.url, "GET", "/health", false)).status).toBe(200)
    // /mcp: a read tool and an unclassified tool
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    for (const name of ["session_list", "tool_modes_get"]) {
      expect(refusedText(toolText(await bare.callTool({ name, arguments: {} }))), name).toBe(true)
      expect(refusedText(toolText(await signed.callTool({ name, arguments: {} }))), name).toBe(false)
    }
    // /tools/<name> goes through the same wrapper
    const viaTools = await http(g.url, "POST", "/tools/session_list", false, "{}")
    expect(refusedText(viaTools.text)).toBe(true)
    expect(refusedText((await http(g.url, "POST", "/tools/session_list", true, "{}")).text)).toBe(false)
    await bare.close()
    await signed.close()
  })

  it("closed: an MCP resource is not read without proof (a panel resource carries a credential)", async () => {
    const g = await boot()
    const signed0 = await connect(g.url, true)
    const uri = (await signed0.listResources()).resources[0]?.uri
    await signed0.close()
    expect(uri, "the gateway lists at least one resource").toBeDefined()
    await setting(CLOSED)
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    await expect(bare.readResource({ uri: uri! })).rejects.toThrow(/operator_proof_required/)
    await expect(signed.readResource({ uri: uri! })).resolves.toBeDefined()
    await bare.close()
    await signed.close()
  })

  it("only the listed acts close: unclassified alone leaves reads open, local_read alone leaves unknown tools open", async () => {
    const g = await boot()
    await setting({ refuse: ["unclassified"] })
    expect((await http(g.url, "GET", "/sessions", false)).status).toBe(200)
    expect((await http(g.url, "POST", "/something/new", false, "{}")).status).toBe(403)
    await setting({ refuse: ["local_read"] })
    expect((await http(g.url, "GET", "/sessions", false)).status).toBe(403)
    expect((await http(g.url, "POST", "/something/new", false, "{}")).status).toBe(404)
  })
})
