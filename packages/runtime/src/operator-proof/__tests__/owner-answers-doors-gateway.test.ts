/**
 * The other ways to answer in the owner's place, on a real gateway with no
 * identity setting: the form of the 2026-07-28 protocol, a parked workflow
 * step, and (the owner's own way) an app opened from a Telegram link.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { mintAppLinkSessionToken } from "../../apps/link-token.js"
import { answerAuthority } from "../../approvals/delegated.js"
import { initDataRoot } from "../../apps/data-markers.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"
import { createHumanGate, createMrtrStateStore } from "../../mcp-modern/index.js"
import { runWithProof } from "../context.js"
import type { CallerProof } from "../caller.js"

const VERSION = "2026-07-28"
const OWNER_ID = "42"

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
let gw: GatewayHandle
let workspace: string
const dirs: string[] = []
const clients: Client[] = []

async function boot(config: Record<string, unknown> = { approvals: { humanTelegramIds: [OWNER_ID] } }): Promise<void> {
  await writeFile(join(home, "config.json"), JSON.stringify(config))
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
  // An adapter resolver is what mounts the workflow tools; no step here ever starts a session.
  const resolveAgentAdapter = async () => null
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false, resolveAgentAdapter })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "owner-doors-"))
  workspace = await mkdtemp(join(tmpdir(), "owner-doors-ws-"))
  dirs.push(home, workspace)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  await boot()
})
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {})
  await gw.stop().catch(() => {})
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

type Who = (url: string, method: string, body: string | undefined) => Record<string, string>
const anonymous: Who = () => ({})
const operator: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {} })
const provenSession = (id: string): Who => () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken(id) })

const park = () => parkHeld(gw.sessions, { toolName: "send_message", cwd: workspace })
const stillPending = (id: string): boolean => gw.sessions.listPendingPermissions().some(p => p.id === id)

type Json = Record<string, any>

async function modern(who: Who, params: Json, query = ""): Promise<{ status: number; body: Json }> {
  const url = `${gw.url}/mcp${query}`
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      ...params,
      _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
    },
  })
  const headers = { "content-type": "application/json", "mcp-protocol-version": VERSION, "mcp-method": "tools/call", "mcp-name": String(params.name), ...who(url, "POST", body) }
  const res = await fetch(url, { method: "POST", headers, body })
  return { status: res.status, body: (await res.json()) as Json }
}

/** The form `permissions_list` answers with, when it offers one. */
async function form(who: Who, sessionId: string, query = ""): Promise<Json> {
  return (await modern(who, { name: "permissions_list", arguments: { sessionId } }, query)).body.result
}

async function accept(who: Who, sessionId: string, offered: Json, query = ""): Promise<{ status: number; body: Json }> {
  const key = Object.keys(offered.inputRequests)[0]!
  return modern(
    who,
    {
      name: "permissions_list",
      arguments: { sessionId },
      requestState: offered.requestState,
      inputResponses: { [key]: { action: "accept", content: { decision: "approve" } } },
    },
    query,
  )
}

describe("the 2026-07-28 form", { timeout: 30_000 }, () => {
  it("is not offered to a program that does not name itself", async () => {
    const held = await park()
    expect((await form(anonymous, held.sessionId)).resultType).not.toBe("input_required")
  })

  it("refuses an anonymous answer to a form the owner was offered", async () => {
    const held = await park()
    const offered = await form(operator, held.sessionId)
    expect(offered.resultType).toBe("input_required")
    const res = await accept(anonymous, held.sessionId, offered)
    expect(JSON.stringify(res.body)).toContain("operator_proof_required")
    expect(stillPending(held.pending.id)).toBe(true)
  })

  it.each([
    ["named", (_id: string): Who => anonymous],
    ["proven", provenSession],
  ])("gives no answer to a %s parent session without a delegation", async (_n, who) => {
    const parent = await park()
    const child = await park()
    gw.sessions.get(child.sessionId)!.parentSessionId = parent.sessionId
    const query = `?callerSessionId=${parent.sessionId}`
    const offered = await form(who(parent.sessionId), child.sessionId, query)
    if (offered.resultType === "input_required") await accept(who(parent.sessionId), child.sessionId, offered, query)
    expect(stillPending(child.pending.id)).toBe(true)
  })

  it("is answered by the signed owner", async () => {
    const held = await park()
    const offered = await form(operator, held.sessionId)
    expect((await accept(operator, held.sessionId, offered)).status).toBe(200)
    expect(stillPending(held.pending.id)).toBe(false)
  })
})

async function mcp(who: Who): Promise<Client> {
  const client = new Client({ name: "owner-doors", version: "0" })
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
  return client
}
const call = async (client: Client, name: string, args: Json): Promise<string> =>
  ((await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }> }).content.map(c => c.text ?? "").join("")

const WORKFLOW = `---
name: Signoff
id: trial-signoff
description: A sign-off.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: signoff
    kind: approval
    prompt: Approve?
    approvers:
      - role: maintainer
---
`

async function parkWorkflow(): Promise<{ runId: string; approvalId: string; status: () => Promise<Json> }> {
  const path = join(workspace, "WORKFLOW.md")
  await writeFile(path, WORKFLOW)
  const owner = await mcp(operator)
  const raw = await call(owner, "workflow_run_file", { path })
  const started = JSON.parse(raw) as Json
  const runId = started.runId as string
  const status = async (): Promise<Json> => JSON.parse(await call(owner, "workflow_status", { runId })) as Json
  for (let i = 0; i < 200; i++) {
    const approvalId = (await status()).awaitingApproval?.approvalId as string | undefined
    if (approvalId) return { runId, approvalId, status }
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`the run never parked: ${JSON.stringify(started)}`)
}

describe("a parked workflow step", { timeout: 30_000 }, () => {
  it("is not approved by a program that does not name itself", async () => {
    const run = await parkWorkflow()
    const out = await call(await mcp(anonymous), "workflow_escalation_resolve", { runId: run.runId, approvalId: run.approvalId, approved: true })
    expect(out).toContain("operator_proof_required")
    expect((await run.status()).awaitingApproval?.approvalId).toBe(run.approvalId)
  })

  it("is not answered over HTTP without proof", async () => {
    const run = await parkWorkflow()
    const res = await fetch(`${gw.url}/workflows/${run.runId}/escalation/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stageIndex: 0, stepIndex: 0, response: "ok" }),
    })
    expect(res.status).toBe(403)
  })

  it("is approved by the signed owner", async () => {
    const run = await parkWorkflow()
    await call(await mcp(operator), "workflow_escalation_resolve", { runId: run.runId, approvalId: run.approvalId, approved: true })
    expect((await run.status()).awaitingApproval).toBeUndefined()
  })
})

/** A session that presents its own token, with or without naming itself, answers none of these: the request stays as it was. */
describe.each([
  ["its token alone", (_id: string) => ""],
  ["its token and its id", (id: string) => `?callerSessionId=${id}`],
])("an agent session with %s", { timeout: 30_000 }, (_n, queryOf) => {
  const as = async (): Promise<{ id: string; who: Who; query: string; call: (name: string, args: Json, extra?: string) => Promise<string> }> => {
    const { sessionId: id } = await park()
    const who = provenSession(id)
    const query = queryOf(id)
    return {
      id,
      who,
      query,
      call: async (name, args, extra = "") => {
        const url = `${gw.url}/mcp${query || "?"}${extra}`
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...who(url, "POST", undefined) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        })
        return res.text()
      },
    }
  }
  const openApproval = async (): Promise<string> => {
    const out = await call(await mcp(operator), "approval_request", { kind: "trial", title: "Harmless", preview: { summary: "nothing" }, payload: {} })
    return /apr_[a-z0-9]+/.exec(out)![0]
  }
  const approvalStatus = async (id: string): Promise<string> => {
    const url = `${gw.url}/approvals/${id}`
    return ((await (await fetch(url, { headers: operator(url, "GET", undefined) })).json()) as { status: string }).status
  }

  it("gets no ticket and no yes on the card surface", async () => {
    const s_ = await as()
    const id = await openApproval()
    const listed = await s_.call("approval_card_list", { approvalId: id }, "&surface=approval-cards")
    expect(listed).not.toContain("ticket\\\\")
    await s_.call("approval_card_decide", { approvalId: id, decision: "approve", ticket: "x" }, "&surface=approval-cards")
    expect(await approvalStatus(id)).toBe("pending")
  })

  it("does not answer a permission request", async () => {
    const s_ = await as()
    const held = await park()
    await s_.call("permissions_respond", { id: held.pending.id, decision: "approve" })
    expect(stillPending(held.pending.id)).toBe(true)
  })

  it("does not answer its own permission request", async () => {
    const s_ = await as()
    const own = gw.sessions.listPendingPermissions().find(p => p.sessionId === s_.id)!
    await s_.call("permissions_respond", { id: own.id, decision: "approve" })
    expect(stillPending(own.id)).toBe(true)
  })

  it("does not resolve a parked workflow step", async () => {
    const s_ = await as()
    const run = await parkWorkflow()
    await s_.call("workflow_escalation_resolve", { runId: run.runId, approvalId: run.approvalId, approved: true })
    expect((await run.status()).awaitingApproval?.approvalId).toBe(run.approvalId)
  })

  it("does not answer through an app's tool call", async () => {
    const { defineApp } = await import("@agentproto/app")
    initDataRoot(join(home, "app-data"))
    const appDir = await mkdtemp(join(tmpdir(), "owner-doors-app-"))
    dirs.push(appDir)
    await defineApp({ id: "@trial/answers", name: "answers", ui: { html: "<!doctype html><p></p>", tools: ["permissions_respond"] } } as never).emit(appDir)
    await (await mcp(operator)).callTool({ name: "app_install", arguments: { dir: appDir } })
    const s_ = await as()
    const held = await park()
    const url = `${gw.url}/apps/${encodeURIComponent("@trial/answers")}/tool-call`
    const body = JSON.stringify({ tool: "permissions_respond", args: { id: held.pending.id, decision: "approve" } })
    await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}`, ...s_.who(url, "POST", body) }, body })
    expect(stillPending(held.pending.id)).toBe(true)
  })

  it("does not withdraw another's approval request, by tool or over HTTP", async () => {
    const s_ = await as()
    const id = await openApproval()
    await s_.call("approval_cancel", { id })
    const url = `${gw.url}/approvals/${id}/cancel`
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${gw.token}`, ...s_.who(url, "POST", "{}") }, body: "{}" })
    expect(res.status).toBe(403)
    expect(await approvalStatus(id)).toBe("pending")
  })

  it("is not offered the 2026-07-28 form", async () => {
    const s_ = await as()
    const held = await park()
    expect((await form(s_.who, held.sessionId, s_.query)).resultType).not.toBe("input_required")
  })
})

it("answerAuthority: an orchestrator's scope still delegates; a session without one is refused", async () => {
  const at = <T>(kind: CallerProof["kind"], fn: () => T): T => runWithProof({ current: (): CallerProof => ({ kind }) as CallerProof }, fn)
  expect(at("session", () => answerAuthority({ callerScope: { ownerSessionId: "sess_orch" } } as never))).toEqual({ kind: "delegate", sessionId: "sess_orch" })
  for (const kind of ["session", "claim", "app"] as const) expect(at(kind, () => answerAuthority({})).kind).toBe("refused")
  expect(at("operator", () => answerAuthority({})).kind).toBe("operator")
})

describe("an app opened from a Telegram link", () => {
  const APP = "@trial/answers"

  async function install(): Promise<void> {
    const { defineApp } = await import("@agentproto/app")
    initDataRoot(join(home, "app-data"))
    const appDir = await mkdtemp(join(tmpdir(), "owner-doors-app-"))
    dirs.push(appDir)
    await defineApp({
      id: APP,
      name: "answers",
      ui: { html: "<!doctype html><p></p>", tools: ["permissions_respond"], toolScope: { permissions_respond: {} } },
    } as never).emit(appDir)
    await (await mcp(operator)).callTool({ name: "app_install", arguments: { dir: appDir } })
  }

  async function viaLink(claims: (sessionId: string) => Record<string, string>): Promise<{ out: string; pending: boolean }> {
    const held = await park()
    const { token } = mintAppLinkSessionToken({ appId: APP, claims: claims(held.sessionId), ttlMs: 60_000 })
    const res = await fetch(`${gw.url}/apps/${encodeURIComponent(APP)}/tool-call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: "permissions_respond", args: { id: held.pending.id, decision: "approve" } }),
    })
    return { out: await res.text(), pending: stillPending(held.pending.id) }
  }

  it("lets the owner answer for the link's own session", async () => {
    await install()
    const r = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID, authBot: "default" }))
    expect(r.pending, r.out).toBe(false)
  }, 30_000)

  it.each([
    ["another Telegram account", { telegramUserId: "7", authBot: "default" }],
    ["a link verified by another bot", { telegramUserId: OWNER_ID, authBot: "other" }],
    ["a token that says no bot", { telegramUserId: OWNER_ID }],
  ])("refuses %s", async (_n, extra) => {
    await install()
    const r = await viaLink(sessionId => ({ sessionId, ...extra }))
    expect(r.out).toContain("operator_proof_required")
    expect(r.pending).toBe(true)
  }, 30_000)

  it("lets the owner answer through a bot listed in approvals.linkAnswerBots, and no other", async () => {
    await gw.stop()
    await boot({ approvals: { humanTelegramIds: [OWNER_ID], linkAnswerBots: ["second-bot"] } })
    await install()
    const listed = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID, authBot: "second-bot" }))
    expect(listed.pending, listed.out).toBe(false)
    const other = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID, authBot: "other-bot" }))
    expect(other.pending).toBe(true)
  }, 30_000)

  it("tells the owner why when the link's bot may not answer, and logs it without the bot or the account", async () => {
    await install()
    const warn = vi.spyOn(console, "warn")
    const r = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID, authBot: "other-bot" }))
    const logged = warn.mock.calls.map(c => c.join(" ")).filter(l => l.includes("approvals.linkAnswerBots"))
    warn.mockRestore()
    expect(r.out).toContain("approvals.linkAnswerBots")
    expect(logged).toHaveLength(1)
    expect(logged[0]).not.toMatch(/other-bot|\b42\b/)
  }, 30_000)

  it("says nothing about bots for a token that names none", async () => {
    await install()
    const r = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID }))
    expect(r.out).not.toContain("linkAnswerBots")
  }, 30_000)

  it.each([[5], ["second-bot"], [[7]]])("starts, with no bot added, when linkAnswerBots is %j", async bad => {
    await gw.stop()
    await boot({ approvals: { humanTelegramIds: [OWNER_ID], linkAnswerBots: bad } })
    await install()
    const r = await viaLink(sessionId => ({ sessionId, telegramUserId: OWNER_ID, authBot: "s" }))
    expect(r.pending).toBe(true)
  }, 30_000)

  it("says nothing about bots to another account", async () => {
    await install()
    const r = await viaLink(sessionId => ({ sessionId, telegramUserId: "7", authBot: "other-bot" }))
    expect(r.out).not.toContain("linkAnswerBots")
  }, 30_000)

  it("refuses the owner's link for another session", async () => {
    await install()
    const other = await park()
    const r = await viaLink(() => ({ sessionId: other.sessionId, telegramUserId: OWNER_ID, authBot: "default" }))
    expect(r.out).toContain("not a pending permission of this link's session")
    expect(r.pending).toBe(true)
  }, 30_000)
})

describe("a setting that leaves answering open", () => {
  it.each([
    [{}, 0],
    [{ defaults: { identity: { anonymousOperator: "allow" } } }, 1],
    [{ defaults: { identity: { anonymousOperator: { refuse: ["config_write"] } } } }, 1],
  ])("says so at start: %j", async (config, lines) => {
    await gw.stop()
    const warn = vi.spyOn(console, "warn")
    await boot(config)
    expect(warn.mock.calls.filter(c => String(c[0]).includes("open to calls without operator proof"))).toHaveLength(lines)
    warn.mockRestore()
  })
})

/** The two paths of the form that no `tools/call` of a permission goes through: `tasks/update` and a parked run's question. */
describe("the form, under tasks/update and a parked run", () => {
  const as = <T>(kind: "anonymous" | "operator", fn: () => T): T => runWithProof({ current: (): CallerProof => ({ kind }) }, fn)
  const yes = { action: "accept", content: { decision: "approve" } }

  it("tasks/update applies the signed owner's answer only", async () => {
    const held = await park()
    const gate = createHumanGate({ sessions: gw.sessions, stateStore: createMrtrStateStore({ dir: join(home, "mrtr") }) })
    const responses = { [`perm_${held.pending.id}`]: yes }
    await expect(as("anonymous", () => gate.applyResponsesForSession(held.sessionId, undefined, responses))).rejects.toThrow(/operator proof/)
    await expect(as("operator", () => gate.applyResponsesForSession(held.sessionId, "sess_parent", responses))).resolves.toBeUndefined()
    expect(stillPending(held.pending.id)).toBe(true)
    await as("operator", () => gate.applyResponsesForSession(held.sessionId, undefined, responses))
    expect(stillPending(held.pending.id)).toBe(false)
  })

  it("a parked run is not resumed by a program that does not name itself", async () => {
    const resumed: unknown[] = []
    const gate = createHumanGate({
      sessions: gw.sessions,
      stateStore: createMrtrStateStore({ dir: join(home, "mrtr") }),
      surfaces: () => ({ approvals: false, runs: true }),
      workflowRunner: {
        status: () => ({
          status: "awaiting-input",
          awaitingSuspend: { stepId: "ask", reason: "input-required", prompt: "Go?", schema: { type: "object", properties: { go: { type: "boolean" } }, required: ["go"] } },
        }),
        resumeSuspend: (_runId, input) => (resumed.push(input), { ok: true }),
      },
    })
    const params = { name: "workflow_status", arguments: { runId: "wfrun_1" } }
    const ctx = { tool: "workflow_status", clientCapabilities: { elicitation: { form: {} } } }
    const forward = async () => ({})
    const offered = (await as("operator", () => gate.handleToolCall({ ...ctx, params }, forward))) as Json
    const replay = { ...params, requestState: offered.requestState, inputResponses: { run_wfrun_1: { action: "accept", content: { go: true } } } }
    await expect(as("anonymous", () => gate.handleToolCall({ ...ctx, params: replay }, forward))).rejects.toThrow(/operator proof/)
    expect(resumed).toEqual([])
  })
})
