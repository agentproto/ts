/**
 * Only the owner answers, on a real gateway with NO identity setting: a local
 * program that does not name itself, one that invents an Origin, and an agent
 * session are refused and the request stays pending; each of the owner's ways
 * to answer still works.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { parkHeld } from "../../__tests__/helpers/held-permission.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { applyReachAnswer } from "../../reach/answer.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts } from "../reserved-acts.js"

const WEB_ORIGIN = "http://localhost:4871"
const TELEGRAM_SECRET = "t".repeat(32)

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

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "owner-answers-"))
  workspace = await mkdtemp(join(tmpdir(), "owner-answers-ws-"))
  dirs.push(home, workspace)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  // No `defaults.identity` at all: what a fresh install has.
  await writeFile(join(home, "config.json"), JSON.stringify({ approvals: { webOrigins: [WEB_ORIGIN], telegramBotSecret: TELEGRAM_SECRET } }))
  ensureOperatorCredentialFile()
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

type Headers_ = Record<string, string>
/** The headers a caller adds to one request. */
type Who = (url: string, method: string, body: string | undefined) => Headers_

const anonymous: Who = () => ({})
const inventedOrigin: Who = () => ({ origin: "http://localhost:3000" })
const daemonOrigin: Who = () => ({ origin: gw.url })
const session = (id: string): Who => () => ({ [SESSION_TOKEN_HEADER]: mintSessionToken(id), authorization: `Bearer ${gw.token}` })
const claim = (id: string): Who => () => ({ "x-agentproto-caller-session-id": id, authorization: `Bearer ${gw.token}` })
/** The CLI and the MCP bridge (Claude Desktop) on this machine. */
const operator: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {} })
/** A paired device's page: the daemon signs the relayed call and names the device. */
const paired: Who = (url, method, body) => operatorCredentialHeaders({ url, method, body, env: {}, origin: "paired:01234567" })

async function post(path: string, body: unknown, who: Who, extra: Headers_ = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = `${gw.url}${path}`
  const text = JSON.stringify(body)
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...who(url, "POST", text), ...extra }, body: text })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function mcp(who: Who, query = ""): Promise<Client> {
  const client = new Client({ name: "owner-answers", version: "0" })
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

async function openApproval(): Promise<string> {
  const r = await post("/approvals", { kind: "trial", title: "Harmless trial", preview: { summary: "nothing" }, payload: {} }, operator, { authorization: `Bearer ${gw.token}` })
  expect(r.status).toBe(201)
  return r.body.id as string
}

const statusOf = async (id: string): Promise<string> => ((await (await fetch(`${gw.url}/approvals/${id}`, { headers: operator(`${gw.url}/approvals/${id}`, "GET", undefined) })).json()) as { status: string }).status

/** List the card and press Approve with its ticket, as the card does. */
async function approveByCard(who: Who, approvalId: string): Promise<string> {
  const client = await mcp(who, "?surface=approval-cards")
  const listed = JSON.parse(textOf(await client.callTool({ name: "approval_card_list", arguments: { approvalId } }))) as { approvals?: Array<{ ticket?: string }> }
  return textOf(await client.callTool({ name: "approval_card_decide", arguments: { approvalId, decision: "approve", ticket: listed.approvals?.[0]?.ticket ?? "x" } }))
}

const park = () => parkHeld(gw.sessions, { toolName: "send_message", cwd: workspace })
const stillPending = (id: string): boolean => gw.sessions.listPendingPermissions().some(p => p.id === id)

describe("a permission request: through an app's tool call", () => {
  it("refuses an anonymous caller and an invented Origin, and lets the signed owner through", async () => {
    const { defineApp } = await import("@agentproto/app")
    const { initDataRoot } = await import("../../apps/data-markers.js")
    initDataRoot(join(home, "app-data"))
    const appDir = await mkdtemp(join(tmpdir(), "answers-app-"))
    await defineApp({
      id: "@trial/answers",
      name: "answers",
      ui: { html: "<!doctype html><p></p>", tools: ["permissions_respond"] },
    } as never).emit(appDir)
    await (await mcp(operator)).callTool({ name: "app_install", arguments: { dir: appDir } })
    const call = async (who: Who, extra: Record<string, string> = {}) => {
      const held = await park()
      const res = await post(
        `/apps/${encodeURIComponent("@trial/answers")}/tool-call`,
        { tool: "permissions_respond", args: { id: held.pending.id, decision: "approve" } },
        who,
        extra,
      )
      return { out: JSON.stringify(res.body), pending: stillPending(held.pending.id) }
    }

    for (const who of [anonymous, daemonOrigin]) {
      const refused = await call(who)
      expect(refused.out).toContain("operator_proof_required")
      expect(refused.pending).toBe(true)
    }
    const owner = await call(operator, { authorization: `Bearer ${gw.token}` })
    expect(owner.pending).toBe(false)
    await rm(appDir, { recursive: true, force: true })
  }, 30_000)
})

describe("a permission request: who is refused", () => {
  it.each([
    ["a local program that does not name itself", anonymous],
    ["an invented Origin", inventedOrigin],
    ["the daemon's own Origin, invented", daemonOrigin],
  ])("%s cannot answer, and the request stays pending", async (_name, who) => {
    const held = await park()
    const r = await post(`/permissions/${held.pending.id}`, { decision: "approve" }, who)
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ error: "operator_proof_required", act: "permission_answer" })
    expect(r.body.message).toMatch(/Telegram.*paired device.*agentproto permissions approve/s)
    expect(stillPending(held.pending.id)).toBe(true)
  })

  it("an agent session cannot answer over HTTP, proven or claimed", async () => {
    const held = await park()
    const other = await park()
    for (const who of [session(other.sessionId), claim(other.sessionId)]) {
      const r = await post(`/permissions/${held.pending.id}`, { decision: "approve" }, who)
      expect(r.status).toBe(403)
      expect(r.body.message).toContain("permissions_respond")
    }
    expect(stillPending(held.pending.id)).toBe(true)
  })

  it("a program that does not name itself cannot answer through the permissions_respond tool", async () => {
    const held = await park()
    const out = textOf(await (await mcp(anonymous)).callTool({ name: "permissions_respond", arguments: { id: held.pending.id, decision: "approve" } }))
    expect(out).toContain("operator_proof_required")
    expect(stillPending(held.pending.id)).toBe(true)
  })
})

describe("a permission request: the owner's ways", () => {
  it.each([
    ["the CLI on this machine", operator],
    ["a paired device's page", paired],
  ])("%s answers", async (_name, who) => {
    const held = await park()
    const r = await post(`/permissions/${held.pending.id}`, { decision: "approve" }, who, { authorization: `Bearer ${gw.token}` })
    expect(r.status).toBe(200)
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
  })

  it("a Telegram tap answers (the in-process judge, which no HTTP gate sits in front of)", async () => {
    const held = await park()
    const out = await applyReachAnswer(
      { permissions: { channels: ["telegram"], listPendingPermissions: () => gw.sessions.listPendingPermissions(), respondPermission: (id, input) => gw.sessions.respondPermission(id, input) } },
      { channel: "telegram" },
      { dedupeKey: `permission:${held.pending.id}`, option: "allow_once", actor: { kind: "telegram-callback", id: "1", verifiedBy: "chat+allowlist" } } as never,
    )
    expect(out).toMatchObject({ ok: true, applied: "permission" })
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
  })
})

describe("an approval", () => {
  it("a program that does not name itself cannot take the ticket and say yes", async () => {
    const id = await openApproval()
    expect(await approveByCard(anonymous, id)).toContain("operator_proof_required")
    expect(await statusOf(id)).toBe("pending")
  })

  it("the refusal names the terminal command, with the request's id", async () => {
    const id = await openApproval()
    expect(await approveByCard(anonymous, id)).toContain(`agentproto approvals confirm ${id}`)
    const r = await post(`/approvals/${id}/decision`, { decision: "approve" }, () => ({ origin: WEB_ORIGIN, authorization: `Bearer ${gw.token}` }))
    expect(r.body.message).toContain(`agentproto approvals confirm ${id}`)
  })

  it("a session with its own token is not served the card surface", async () => {
    const id = await openApproval()
    const held = await park()
    await expect(approveByCard(session(held.sessionId), id)).rejects.toThrow(/forbidden_surface/)
    expect(await statusOf(id)).toBe("pending")
  })

  it("an invented Origin, and a session, cannot decide it by web click even with the daemon token", async () => {
    const id = await openApproval()
    const held = await park()
    const invented: Who = () => ({ origin: WEB_ORIGIN, authorization: `Bearer ${gw.token}` })
    const asSession: Who = (...a) => ({ ...session(held.sessionId)(...a), origin: WEB_ORIGIN })
    for (const who of [invented, asSession]) {
      const r = await post(`/approvals/${id}/decision`, { decision: "approve" }, who)
      expect(r.status).toBe(403)
      expect(r.body).toMatchObject({ error: "operator_proof_required", act: "approval_card_decision" })
    }
    expect(await statusOf(id)).toBe("pending")
  })

  it.each([
    ["the approval cards in Claude Desktop (the bridge signs each call)", operator],
    ["a paired device's page", paired],
  ])("is approved through %s", async (_name, who) => {
    const id = await openApproval()
    await approveByCard(who, id)
    expect(await statusOf(id)).toBe("approved")
  })

  it("is approved by web click from a paired device's page", async () => {
    const id = await openApproval()
    const r = await post(`/approvals/${id}/decision`, { decision: "approve", actorId: "owner" }, paired, { authorization: `Bearer ${gw.token}`, origin: WEB_ORIGIN })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await statusOf(id)).toBe("approved")
  })

  it("is approved through the Telegram channel", async () => {
    const id = await openApproval()
    const r = await post(`/approvals/${id}/decision/telegram`, { decision: "approve", telegramUserId: 1, from: { id: 1 } }, anonymous, { authorization: `Bearer ${TELEGRAM_SECRET}` })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await statusOf(id)).toBe("approved")
  })
})
