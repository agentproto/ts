/**
 * A link-session token carrying an `approvalId` claim reads and decides
 * exactly that one daemon approval, through `GET /approvals/:id` and
 * `POST /approvals/:id/decision/telegram`, and only when its verified
 * `telegramUserId` is in the owner-only `approvals.humanTelegramIds` list.
 * Everything else under `/approvals` stays behind the tunnel bearer.
 *
 * Real `startHttpServer` + real `ApprovalsEngine`; the tunnel boundary is
 * simulated like `app-link-token-http.test.ts` does it (a loopback socket
 * carrying `X-Forwarded-For` reads as "crossed the network").
 */

import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { mintAppLinkToken } from "../apps/link-token.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createAppRegistry } from "../apps/registry.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import type { ApprovalRecord } from "../approvals/types.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { installApprovalPageSettings } from "../apps/link-gate.js"
import { openAnswering } from "./helpers/open-answering.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

const APP_ID = "@acme/browser"
const PAGE_APP = "@agentproto/session-chat"
const OLD_PAGE_APP = "@agentik/session-chat"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }
const BOT_SECRET = "bot-bridge-secret"
const OWNER_TG = "4242"
const PREVIEW_MARKER = "preview-secret-marker-7f3a"
const FORBIDDEN = { error: "approval_link_forbidden" }

let dir: string
let keyPath: string
let engine: ApprovalsEngine
let events: SessionEvent[]
let errorSpy: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentproto-approval-link-"))
  keyPath = join(dir, "app_link_hmac")
  events = []
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  openAnswering()
})

afterEach(async () => {
  errorSpy.mockRestore()
  engine?.dispose()
  resetAppLinkSigningKeyCacheForTests()
  await rm(dir, { recursive: true, force: true })
})

async function withServer(
  humanTelegramIds: readonly string[] | undefined,
  fn: (base: string) => Promise<void>,
  linksOnly = false,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const bus = createSessionEventBus()
  bus.onAny(ev => events.push(ev))
  // The host's wiring for a configured human link: the telegram channel is
  // enabled by that configuration alone — no bot-bridge secret, no cards
  // flag, no vendor switch on the engine (the closed #2971 behavior).
  engine = createApprovalsEngine({ homeDir: join(dir, "approvals"), sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"] })
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const port = await freePort()
  const appRegistry = createAppRegistry()
  for (const appId of [PAGE_APP, APP_ID]) appRegistry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["app_data_read"] } } as never)
  const opts: RuntimeHttpServerOptions = {
    port,
    auth: { mode: "bearer", token: "tunnel-bearer-secret" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    approvals: engine,
    approvalsWebOrigins: [],
    approvalsAdapterSurfaces: [
      { channel: "telegram", ...(linksOnly ? {} : { secret: BOT_SECRET }) },
    ],
    approvalsLinkChannel: "telegram",
    appLinkKeyPath: keyPath,
    appRegistry, appToolCallDeps: { exposedToolsMode: "read", callImportedTool: async () => ({ content: [] }), dispatchTool: async () => ({}), linkOwner: { telegramIds: [OWNER_TG], botAliases: ["default"] } } as never,
    telegramCreds: { read: async (a: string) => (a === "default" ? { token: BOT } : a === "autre" ? { token: OTHER } : undefined) } as never,
    ...(extra as object),
    ...(humanTelegramIds !== undefined ? { approvalsHumanTelegramIds: humanTelegramIds } : {}),
  }
  const http = await startHttpServer(opts)
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

function requestApproval(opts: { channels?: Array<"telegram" | "ui_card">; expiresAt?: string } = {}): ApprovalRecord {
  return engine.request(
    {
      kind: "send",
      title: "Submit application",
      preview: { note: PREVIEW_MARKER },
      payload: { x: 1 },
      ...(opts.channels ? { channels: opts.channels } : {}),
      ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
    },
    { operator: true },
  )
}

function linkToken(claims: Record<string, string>, appId: string = PAGE_APP): string {
  return mintAppLinkSessionToken({ appId, claims, ttlMs: 60_000, keyPath }).token
}

function ownerToken(approvalId: string): string {
  return linkToken({ approvalId, telegramUserId: OWNER_TG, authBot: "default" })
}

async function getApproval(base: string, id: string, token: string, extra: Record<string, string> = {}) {
  const res = await fetch(`${base}/approvals/${id}`, { headers: { ...FORWARDED, authorization: `Bearer ${token}`, ...extra } })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

async function decide(base: string, id: string, token: string, decision: "approve" | "deny") {
  const res = await fetch(`${base}/approvals/${id}/decision/telegram`, {
    method: "POST",
    headers: { ...FORWARDED, authorization: `Bearer ${token}`, "content-type": "application/json", origin: base },
    body: JSON.stringify({ decision }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

function auditLines(): string[] {
  return errorSpy.mock.calls.map(args => String(args[0])).filter(line => line.startsWith("approval-link:"))
}


const BOT = "123456:the-secret"
const OTHER = "999999:autre-secret"
void getApproval; void decide; void auditLines
function proof(token = BOT, id: number | string = Number(OWNER_TG), age = 0, more: Record<string, string> = {}): string {
  const f = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id }), ...more })
  const text = [...f.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n")
  f.set("hash", createHmac("sha256", createHmac("sha256", "WebAppData").update(token).digest()).update(text).digest("hex"))
  return f.toString()
}
const post = async (base: string, path: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { ...FORWARDED, origin: base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const text = await r.text()
  let json: Record<string, unknown> = {}
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, text, json, headers: [...r.headers.entries()].filter(([k]) => k !== "date").map(x => x.join(": ")).sort() }
}
const AUTH = `/apps/${encodeURIComponent(PAGE_APP)}/link-auth`

it("matrice drapeau eteint", async () => {
  await withServer([OWNER_TG], async base => {
    const a = requestApproval(), b = requestApproval()
    const link = (claims: Record<string, string>, app = PAGE_APP) => mintAppLinkToken({ appId: app, claims: { telegramUserId: OWNER_TG, ...claims }, ttlMs: 60_000, pendingTelegramAuth: true, keyPath }).token
    const L = link({ approvalId: a.id }), p = proof(), t = ownerToken(a.id), tb = ownerToken(b.id)
    const auth = { authorization: `Bearer ${t}` }, authb = { authorization: `Bearer ${tb}` }
    const rows: unknown[] = []
    const add = async (name: string, r: Promise<{ status: number; text: string; headers: string[] }>) => { const x = await r; rows.push([name, x.status, x.headers.filter(h => !h.startsWith("content-length")), x.text]) }
    for (const [n, body] of Object.entries({ vide: {}, nul: null, liste: [], page: { approvalId: a.id, initData: p }, pageHash: { approvalId: a.id, initData: p, viewedPayloadHash: a.payloadHash }, deux: { approvalId: a.id, initData: p, linkToken: L }, mauvaisHash: { linkToken: L, initData: p, viewedPayloadHash: "x" }, lien: { linkToken: L, initData: p }, lienSession: { linkToken: link({ sessionId: "s1" }), initData: p }, faux: { linkToken: "a.b", initData: p }, autrui: { linkToken: L, initData: proof(BOT, 7) } }))
      await add(`auth ${n}`, post(base, AUTH, body))
    const g = async (path: string, h: Record<string, string>) => { const r = await fetch(base + path, { headers: { ...FORWARDED, ...h } }); return { status: r.status, text: await r.text(), headers: [...r.headers.entries()].filter(([k]) => k !== "date").map(x => x.join(": ")).sort() } }
    await add("lire", g(`/approvals/${a.id}`, auth)); await add("lire autre", g(`/approvals/${b.id}`, auth)); await add("liste", g("/approvals", auth)); await add("operateur", g(`/approvals/${a.id}`, { authorization: "Bearer tunnel-bearer-secret" }))
    await add("sans jeton", g(`/approvals/${a.id}`, {}))
    const d = (id: string, body: unknown, h: Record<string, string>) => post(base, `/approvals/${id}/decision/telegram`, body, h)
    await add("decide autre", d(b.id, { decision: "approve" }, auth)); await add("decide invalide", d(a.id, { decision: "x" }, auth)); await add("reopen", d(a.id, { decision: "reopen" }, auth))
    await add("decide mauvais hash", d(a.id, { decision: "approve", viewedPayloadHash: "x" }, auth)); await add("redecide", d(a.id, { decision: "deny" }, auth)); await add("decide bon hash", d(b.id, { decision: "deny", viewedPayloadHash: b.payloadHash }, authb))
    let out = JSON.stringify(rows, null, 1)
    out = out.replaceAll(a.id, "A").replaceAll(b.id, "B").replaceAll(a.payloadHash, "HA").replaceAll(base, "BASE")
      .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, "DATE").replace(/\\"exp\\":\d+/g, "EXP").replace(/eyJ[\w-]+\.[a-f0-9]{64}/g, "JETON").replace(/W?\/?\\"[\w-]{20,}\\"/g, "ETAG")
    // The answers this daemon gave before the page could decide, recorded once and kept: with the switch off, every one of these
    // requests must still get the same status, the same headers and the same body.
    const expected = readFileSync(join(import.meta.dirname, "helpers", "page-decides-flag-off.expected.json"), "utf8")
    expect(out).toBe(expected)
  }, true)
  void installApprovalPageSettings; void UI_CARD_CHANNEL
})
