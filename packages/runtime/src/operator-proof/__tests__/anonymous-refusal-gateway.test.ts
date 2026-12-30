/** The refusal on a real gateway: MCP tools (including the cards surface) and the configuration key itself. */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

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
let prev: string | undefined
let gw: GatewayHandle | undefined
const dirs: string[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-refuse-gw-"))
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

const setting = async (value: unknown): Promise<void> => {
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: value === undefined ? {} : { anonymousOperator: value } } }))
  noteAnonymousOperatorChange()
}

async function boot(): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "op-refuse-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
  return gw
}

async function connect(url: string, signed: boolean | string, query = ""): Promise<Client> {
  const client = new Client({ name: "op-refuse", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp${query}`), {
      fetch: (input, init) => {
        if (!signed) return fetch(input, init)
        const extra = operatorCredentialHeaders({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, env: {}, ...(typeof signed === "string" ? { origin: signed } : {}) })
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(extra)) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  return client
}

type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> }
const textOf = (r: unknown): string => ((r as ToolResult).content ?? []).map(c => c.text ?? "").join("")
const refused = (r: unknown): boolean => (r as ToolResult).isError === true && textOf(r).includes("operator_proof_required")

describe("refusal of MCP tools", () => {
  it("a bare call to a closed act fails with the stable body, the same signed call passes, other acts are untouched", async () => {
    const g = await boot()
    await setting({ refuse: ["permission_answer"] })
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    const call = (c: Client, name: string, args: Record<string, unknown>): Promise<unknown> => c.callTool({ name, arguments: args })
    const denied = await call(bare, "permissions_respond", { id: "nope", decision: "deny" })
    expect(refused(denied)).toBe(true)
    expect(JSON.parse(textOf(denied))).toMatchObject({ error: "operator_proof_required", act: "permission_answer" })
    expect(refused(await call(signed, "permissions_respond", { id: "nope", decision: "deny" }))).toBe(false)
    // another act, not closed, still works for the bare call
    expect(refused(await call(bare, "tool_modes_get", {}))).toBe(false)
    await bare.close()
    await signed.close()
  })

  it("the approval-cards surface gives no right to decide without proof", async () => {
    const g = await boot()
    await setting({ refuse: ["approval_card_decision"] })
    const bare = await connect(g.url, false, "?surface=approval-cards")
    const signed = await connect(g.url, true, "?surface=approval-cards")
    const args = { approvalId: "none", decision: "deny", ticket: "x" }
    const names = (await bare.listTools()).tools.map(t => t.name)
    if (names.includes("approval_card_decide")) {
      const r = await bare.callTool({ name: "approval_card_decide", arguments: args }).catch(e => ({ thrown: String(e) }))
      expect(refused(r)).toBe(true)
      expect(refused(await signed.callTool({ name: "approval_card_decide", arguments: args }).catch(() => ({})))).toBe(false)
    }
    await bare.close()
    await signed.close()
  })

  it("with no setting, a bare call cannot answer; the other acts work as before", async () => {
    const g = await boot()
    const bare = await connect(g.url, false)
    expect(refused(await bare.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }))).toBe(true)
    expect(refused(await bare.callTool({ name: "tool_modes_get", arguments: {} }))).toBe(false)
    await bare.close()
  })
})

describe("who may change the setting", () => {
  const KEY = "defaults.identity.anonymousOperator"
  const set = (c: Client, args: Record<string, unknown>): Promise<unknown> => c.callTool({ name: "config_set", arguments: args })
  const failed = (r: unknown): boolean => /operator proof|operator_only|only the operator/i.test(textOf(r)) && (r as ToolResult).isError !== false

  it("only a call with the operator proof: the key, its ancestors and its removal, whatever the value", async () => {
    const g = await boot()
    const bare = await connect(g.url, false)
    for (const args of [
      { key: KEY, value: "allow" },
      { key: KEY, value: { refuse: ["permission_answer"] } },
      { key: KEY, unset: true },
      { key: "defaults.identity", value: {} },
      { key: "defaults", value: {} },
    ]) {
      expect(failed(await set(bare, args).catch(e => ({ isError: true, content: [{ type: "text", text: String(e) }] })))).toBe(true)
    }
    await bare.close()
    const raw = await readFile(join(home, "config.json"), "utf8").catch(() => "")
    expect(raw).not.toContain("anonymousOperator")
  })

  it("a call that comes through a paired device cannot change it, and is not refused for the closed acts", async () => {
    const g = await boot()
    const paired = await connect(g.url, "paired:01234567")
    for (const args of [{ key: KEY, value: "allow" }, { key: KEY, value: { refuse: ["permission_answer"] } }, { key: KEY, unset: true }, { key: "defaults.identity", value: {} }]) {
      expect(failed(await set(paired, args).catch(e => ({ isError: true, content: [{ type: "text", text: String(e) }] })))).toBe(true)
    }
    const raw = await readFile(join(home, "config.json"), "utf8").catch(() => "")
    expect(raw).not.toContain("anonymousOperator")
    await setting({ refuse: ["permission_answer"] })
    expect(refused(await paired.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }))).toBe(false)
    await paired.close()
  })

  it("a call with the operator proof writes it, and it is hot: the next bare call is refused", async () => {
    const g = await boot()
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    const written = await set(signed, { key: KEY, value: { refuse: ["permission_answer"] } })
    expect((written as ToolResult).isError).not.toBe(true)
    expect(refused(await bare.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }))).toBe(true)
    // removing the key goes back to the default, which stays closed; "allow" is what opens it
    await set(signed, { key: KEY, unset: true })
    expect(refused(await bare.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }))).toBe(true)
    await set(signed, { key: KEY, value: "allow" })
    expect(refused(await bare.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }))).toBe(false)
    await bare.close()
    await signed.close()
  })

  it("is shown by GET /identity next to the counts, and an invalid value is not accepted", async () => {
    const g = await boot()
    const signed = await connect(g.url, true)
    expect((await set(signed, { key: KEY, value: { refuse: ["bogus"] } }).catch(() => ({ isError: true }))) as ToolResult).toMatchObject({ isError: true })
    await set(signed, { key: KEY, value: { refuse: ["config_write"] } })
    const id = (await (await fetch(`${g.url}/identity`)).json()) as { anonymousOperator: unknown; anonymousOperatorRefusals: unknown }
    expect(id.anonymousOperator).toEqual({ refuse: ["config_write"] })
    expect(id.anonymousOperatorRefusals).toEqual({})
    await signed.close()
  })
})
