/**
 * Accepting a policy's commit, or attaching a policy that commits without
 * asking, is the owner's: on a real gateway with no identity setting.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

type Json = Record<string, any>
type Who = (url: string, method: string, body: string | undefined) => Record<string, string>

const anonymous: Who = () => ({})
const operator: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {} })
const provenSession = (id: string): Who => () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken(id) })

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
let prev: string | undefined
let gw: GatewayHandle
const dirs: string[] = []
const clients: Client[] = []

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "policy-commit-"))
  workspace = await mkdtemp(join(tmpdir(), "policy-commit-ws-"))
  dirs.push(home, workspace)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  await mkdir(join(workspace, ".agentproto"), { recursive: true })
  await writeFile(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ commands: ["node"] }))
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
})
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await gw.stop().catch(() => {})
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const park = () => parkHeld(gw.sessions, { toolName: "send_message", cwd: workspace })

async function http(who: Who, path: string, body?: Json): Promise<{ status: number; body: Json }> {
  const url = `${gw.url}${path}`
  const method = body ? "POST" : "GET"
  const raw = body ? JSON.stringify(body) : undefined
  const res = await fetch(url, { method, headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}`, ...who(url, method, raw) }, body: raw })
  return { status: res.status, body: (await res.json()) as Json }
}

async function tool(who: Who, name: string, args: Json): Promise<string> {
  const client = new Client({ name: "policy-commit", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp`), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(who(String(input), init?.method ?? "GET", init?.body as string | undefined))) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  clients.push(client)
  const out = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }
  return out.content.map(c => c.text ?? "").join("")
}

const rule = (sessionId: string, requireHumanAck?: boolean): Json => ({
  sessionId,
  gate: { command: "node", args: ["-e", ""] },
  then: "commit",
  commit: { paths: ["a.txt"], message: "a", ...(requireHumanAck === undefined ? {} : { requireHumanAck }) },
})

const policies = async (): Promise<Json[]> => (await http(operator, "/policies")).body.policies as Json[]

/** A policy whose gate passed and that waits for `policy_ack`. */
async function awaitingAck(): Promise<{ policyId: string; status: () => Promise<string> }> {
  const held = await park()
  const attached = await http(operator, "/policies", rule(held.sessionId))
  expect(attached.status).toBe(201)
  const policyId = attached.body.policyId as string
  const status = async (): Promise<string> => (await policies()).find(p => p.policyId === policyId)?.status as string
  // Answering the held request ends the session's turn, which runs the gate.
  expect((await http(operator, `/permissions/${held.pending.id}`, { decision: "approve" })).status).toBe(200)
  for (let i = 0; i < 300 && (await status()) !== "awaiting-ack"; i++) await new Promise(r => setTimeout(r, 20))
  expect(await status()).toBe("awaiting-ack")
  return { policyId, status }
}

const WHOS: Array<[string, (id: string) => Who]> = [
  ["a program that does not name itself", () => anonymous],
  ["an agent session", provenSession],
]

describe("policy_ack", { timeout: 30_000 }, () => {
  it.each(WHOS)("is refused to %s, and the commit keeps waiting", async (_n, who) => {
    const policy = await awaitingAck()
    const caller = who((await park()).sessionId)
    const res = await http(caller, `/policies/${policy.policyId}/ack`, { approve: true })
    expect(res.status).toBe(403)
    expect(res.body.message).toContain("agentproto policy ack")
    expect(await tool(caller, "policy_ack", { policyId: policy.policyId, approve: true })).toContain("operator_proof_required")
    expect(await policy.status()).toBe("awaiting-ack")
  })

  it("is answered by the signed owner", async () => {
    const policy = await awaitingAck()
    expect((await http(operator, `/policies/${policy.policyId}/ack`, { approve: false })).status).toBe(200)
    expect(await policy.status()).toBe("cancelled")
  })
})

describe("a policy that commits without acknowledgement", { timeout: 30_000 }, () => {
  const shapes: Array<[string, (id: string) => Json]> = [
    ["at the top", id => rule(id, false)],
    ["in a chained rule", id => ({ ...rule(id), next: rule(id, false) })],
    ["two rules down", id => ({ ...rule(id), next: { ...rule(id), next: rule(id, false) } })],
  ]

  describe.each(WHOS)("from %s", (_n, who) => {
    it.each(shapes)("is not attached %s", async (_s, shape) => {
      const held = await park()
      const caller = who((await park()).sessionId)
      const res = await http(caller, "/policies", shape(held.sessionId))
      expect(res.status).toBe(403)
      expect(res.body.message).toContain("requireHumanAck")
      expect(await tool(caller, "policy_attach", shape(held.sessionId))).toContain("operator_proof_required")
      expect(await policies()).toEqual([])
    })
  })

  it.each(shapes)("is attached %s for the signed owner", async (_s, shape) => {
    const held = await park()
    expect((await http(operator, "/policies", shape(held.sessionId))).status).toBe(201)
  })

  it("leaves a policy that asks first open to the same callers", async () => {
    const held = await park()
    expect((await http(anonymous, "/policies", rule(held.sessionId))).status).toBe(201)
  })
})

// A real firing: cron's finest grain is a minute, so this one test waits for it.
describe("a job a session scheduled", { timeout: 130_000 }, () => {
  it("does not answer for the owner when it fires", async () => {
    const policy = await awaitingAck()
    const who = provenSession((await park()).sessionId)
    const target = (await park()).sessionId
    const held = await park()
    const schedule = (name: string, inputs: Json) => tool(who, "cron_create", { schedule: "* * * * *", recurring: false, action: { kind: "tool", tool: name, inputs } })
    await schedule("policy_ack", { policyId: policy.policyId, approve: false })
    await schedule("policy_attach", rule(target, false))
    await schedule("permissions_respond", { sessionId: held.sessionId, decision: "deny" })
    const fired = async (): Promise<number> => (JSON.stringify(await tool(operator, "cron_runs", {})).match(/operator_proof_required/g) ?? []).length
    for (let i = 0; i < 90 && (await fired()) < 3; i++) await new Promise(r => setTimeout(r, 1000))
    expect(await fired()).toBeGreaterThanOrEqual(3)
    expect(await policy.status()).toBe("awaiting-ack")
    expect((await policies()).map(p => p.policyId)).toEqual([policy.policyId])
    // Not the pending list: the held request may end on its own while waiting for the minute.
    const outcome = await Promise.race([held.outcome, new Promise(r => setTimeout(() => r("unanswered"), 200))])
    expect(outcome).not.toMatchObject({ decision: "deny" })
  })
})
