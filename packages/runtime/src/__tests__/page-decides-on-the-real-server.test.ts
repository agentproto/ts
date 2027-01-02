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
import { readFileSync, writeFileSync } from "node:fs"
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

/** The page as it ships: the very file the approvals panel is built from, served here as the app's ui. */
const PAGE_HTML = readFileSync(new URL("../../../../packages/apps/src/approvals/ui/index.html", import.meta.url), "utf8")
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
  writeFileSync(join(dir, "ui.html"), PAGE_HTML)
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
let seq = 0
function proof(token = BOT, id: number | string = Number(OWNER_TG), age = 0, more: Record<string, string> = {}): string {
  const f = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id }), query_id: `q${++seq}`, ...more })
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

const ON = { approvalsPageDecides: true, approvalsPageDecidesNow: async () => true }
/** La valeur que le bouton de la carte transporte, et que l'echange doit rendre. */
const CARD_KEY = "0123456789abcdef"
/** L'etat EXACT que le pont Telegram ecrit (postCard). */
const card = (id: string, r: Record<string, unknown> = {}) => {
  const receipt = { botId: "123456", chatId: OWNER_TG, alias: "default", pageKey: CARD_KEY, ...r }
  // SONDE_PLAT=1 : recu pose a la racine, la ou la route le cherche, pour essayer la suite malgre le defaut 1.
  engine.putAdapterState(id, "telegram", { token: "t", ordinal: 1, messageId: 7, text: "x", receipt, ...(process.env.SONDE_PLAT ? receipt : {}), actions: { approve: false, refuse: false }, previousTokens: [] })
}
const bearer = (t: unknown) => ({ authorization: `Bearer ${String(t)}` })
const on = (fn: (b: string) => Promise<void>) => withServer([OWNER_TG], fn, true, ON)
const open = async (base: string, id: string, p = proof()) => post(base, AUTH, { approvalId: id, initData: p, pageKey: CARD_KEY })
const ok = async (base: string, id: string) => { const r = await open(base, id); expect(r.status).toBe(200); return r.json.token as string }

describe("page qui decide", () => {
  it("1. avec l'etat ecrit par la carte, le proprietaire ouvre la demande", () => on(async base => {
    const a = requestApproval(); card(a.id)
    expect((await open(base, a.id)).status).toBe(200)
  }))
  it("2. tous les refus d'identite : meme reponse, sans acte", () => on(async base => {
    const a = requestApproval(); card(a.id)
    const g = requestApproval(); card(g.id, { chatId: "-100200" })
    const n = requestApproval()
    const o = requestApproval(); card(o.id, { alias: "autre" })
    const out = [
      await open(base, a.id, proof(OTHER)), await open(base, a.id, proof(BOT, 77)), await open(base, a.id, proof(BOT, Number(OWNER_TG), 400)),
      await open(base, a.id, "n'importe quoi"), await open(base, g.id), await open(base, n.id), await open(base, o.id), await open(base, "apr_absente"),
      await open(base, o.id, proof(OTHER)),
    ]
    expect(new Set(out.map(r => JSON.stringify([r.status, r.text, r.headers]))).size).toBe(1)
    expect(out[0]!.status).toBe(403)
    expect(out[0]!.text).not.toContain(a.payloadHash)
  }))
  it("3. une preuve ne s'echange qu'une fois", () => on(async base => {
    const a = requestApproval(); card(a.id); const p = proof()
    expect((await open(base, a.id, p)).status).toBe(200)
    expect((await open(base, a.id, p)).status).toBe(403)
  }))
  it("4. une preuve prise pour une demande n'en ouvre pas une autre", () => on(async base => {
    const a = requestApproval(), b = requestApproval(); card(a.id); card(b.id); const p = proof()
    expect((await open(base, a.id, p)).status).toBe(200)
    expect((await open(base, b.id, p)).status).toBe(403)
  }))
  it("5a. la session ne lit pas une autre demande, la liste, ni un outil d'app", () => on(async base => {
    const a = requestApproval(), b = requestApproval(); card(a.id); const t = await ok(base, a.id)
    const get = async (p: string) => (await fetch(base + p, { headers: { ...FORWARDED, ...bearer(t) } })).status
    expect([await get(`/approvals/${a.id}`), await get(`/approvals/${b.id}`), await get("/approvals"), await get("/approvals/inbox"), await get("/approvals/rules"), await get("/sessions")]).toEqual([200, 403, 401, 403, 403, 401])
    expect((await post(base, `/apps/${encodeURIComponent(PAGE_APP)}/tool-call`, { tool: "x", args: {} }, bearer(t))).status).toBeGreaterThanOrEqual(400)
    expect((await post(base, `/approvals/${b.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: b.payloadHash }, bearer(t))).status).toBe(403)
    expect((await post(base, `/approvals/${a.id}/cancel`, {}, bearer(t))).status).toBeGreaterThanOrEqual(400)
    expect(engine.get(a.id)!.status).toBe("pending")
  }))
  it("5b. la session ne rouvre pas un refus", () => on(async base => {
    const a = requestApproval(); card(a.id); const t = await ok(base, a.id)
    expect((await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "deny", viewedPayloadHash: a.payloadHash }, bearer(t))).status).toBe(200)
    const spy = vi.spyOn(engine, "reopen").mockResolvedValue(engine.get(a.id)!)
    const r = await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "reopen" }, bearer(t))
    expect(spy).not.toHaveBeenCalled(); expect(r.status).toBe(403)
  }))
  it("5c. le panneau complet reste injoignable par le tunnel, avant comme apres l'echange", () => on(async base => {
    const a = requestApproval(); card(a.id)
    const statusOf = async (path: string, headers: Record<string, string>) => (await fetch(base + path, { headers: { ...FORWARDED, ...headers } })).status
    const panel = `/apps/${encodeURIComponent("@agentproto/approvals")}/ui`
    // Before any exchange: the panel's own origin stays out of reach, and the two reads the panel makes answer "no session".
    expect([await statusOf(panel, {}), await statusOf("/approvals/inbox", {}), await statusOf("/approvals/rules", {})]).toEqual([403, 401, 401])
    // After it: the page holds one act, and nothing of the panel — the session opens no door of its own beyond that act.
    const t = await ok(base, a.id)
    expect([await statusOf(panel, bearer(t)), await statusOf("/approvals/inbox", bearer(t)), await statusOf("/approvals/rules", bearer(t))]).toEqual([403, 403, 403])
  }))
  it("5d. la page annonce son referent, ne se met en cache nulle part, et n'accepte qu'un cadre : Telegram Web", () => on(async base => {
    const res = await fetch(`${base}/apps/${encodeURIComponent("@agentproto/approval-page")}/ui?approval=apr_1`, { headers: FORWARDED })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    // Telegram Web mounts a Mini App in its own iframe: that origin, and nothing else — not even a second Telegram client.
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors https://web.telegram.org")
    expect(res.headers.get("x-frame-options")).toBeNull()
    // Another app's page keeps the shared posture: this is one page's own rule, not a change for every page.
    const other = await fetch(`${base}/apps/${encodeURIComponent(APP_ID)}/ui`, { headers: FORWARDED })
    expect(other.headers.get("cache-control")).not.toBe("no-store")
    expect(other.headers.get("referrer-policy")).toBeNull()
  }))
  it("5e. une origine du reglage general n'entre pas dans le cadre de la page", () => withServer([OWNER_TG], async base => {
    const page = await fetch(`${base}/apps/${encodeURIComponent("@agentproto/approval-page")}/ui`, { headers: FORWARDED })
    const csp = page.headers.get("content-security-policy") ?? ""
    // The daemon's own list is widened below; the page's frame stays exactly Telegram Web's origin.
    expect(csp).toBe("frame-ancestors https://web.telegram.org")
    expect(csp).not.toContain("https://elsewhere.example")
    // The same request for another app's page does carry the daemon's list: the knob is honoured everywhere but here.
    const other = await fetch(`${base}/apps/${encodeURIComponent(APP_ID)}/ui`, { headers: FORWARDED })
    expect(other.headers.get("content-security-policy")).toContain("https://elsewhere.example")
  }, true, { ...ON, frameAncestors: ["https://elsewhere.example"] }))
  it("6. acte change apres l'affichage : la session ne decide pas le nouvel acte", () => on(async base => {
    const a = requestApproval(); card(a.id); const t = await ok(base, a.id)
    const real = engine.get.bind(engine)
    vi.spyOn(engine, "get").mockImplementation(id => { const r = real(id); return r && id === a.id ? { ...r, payloadHash: "acte-nouveau" } : r })
    const old = await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: a.payloadHash }, bearer(t))
    expect(old.status).toBe(403)
    const neu = await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: "acte-nouveau" }, bearer(t))
    expect(neu.status).toBe(403)
  }))
  it("7. deux pages ouvertes : la premiere decide, la seconde est refusee ; decision sans empreinte refusee", () => on(async base => {
    const a = requestApproval(); card(a.id); const t1 = await ok(base, a.id)
    const t2 = (await open(base, a.id, proof(BOT, Number(OWNER_TG), 1))).json.token
    const d = (t: unknown, decision: string, h?: string) => post(base, `/approvals/${a.id}/decision/telegram`, { decision, ...(h ? { viewedPayloadHash: h } : {}) }, bearer(t))
    expect((await d(t1, "approve")).status).toBe(403)
    const both = await Promise.all([d(t1, "deny", a.payloadHash), d(t2, "approve", a.payloadHash)])
    expect(both.map(r => r.status).sort()).toEqual([200, 403])
  }))
  it("8. le proprietaire retire de la liste : la session deja donnee ne decide plus", async () => {
    let t = ""; let id = ""
    await on(async base => { const a = requestApproval(); card(a.id); id = a.id; t = await ok(base, a.id) })
    void id
    await withServer(["777"], async base => { const a = requestApproval(); card(a.id)
      const own = mintAppLinkSessionToken({ appId: PAGE_APP, claims: { approvalId: a.id, telegramUserId: OWNER_TG, authBot: "default", pageOnly: "approval" }, ttlMs: 60_000, keyPath }).token
      expect((await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: a.payloadHash }, bearer(own))).status).toBe(403) }, true, ON)
    expect(t).not.toBe("")
  })
  it("9. les autres liens (sans demande) marchent encore, drapeau allume", () => on(async base => {
    const link = mintAppLinkToken({ appId: APP_ID, claims: { telegramUserId: OWNER_TG, sessionId: "sess_x" }, ttlMs: 60_000, pendingTelegramAuth: true, keyPath }).token
    expect((await post(base, `/apps/${encodeURIComponent(APP_ID)}/link-auth`, { linkToken: link, initData: proof() })).status).toBe(200)
  }))
  it("3b. la meme preuve reecrite (ordre, casse, suffixe) ne resert pas non plus", () => on(async base => {
    const a = requestApproval(); card(a.id); const p = proof(BOT, Number(OWNER_TG), 2)
    expect((await open(base, a.id, p)).status).toBe(200)
    const f = new URLSearchParams(p); const h = f.get("hash")!
    for (const x of [h.toUpperCase(), h + "zz"]) { f.set("hash", x); expect((await open(base, a.id, f.toString())).status).toBe(403) }
    expect((await open(base, a.id, new URLSearchParams([...new URLSearchParams(p).entries()].reverse()).toString())).status).toBe(403)
  }))
  it("5c. drapeau eteint : la session deja donnee ne decide pas une reponse sans empreinte", async () => {
    await withServer([OWNER_TG], async base => { const a = requestApproval()
      const own = mintAppLinkSessionToken({ appId: PAGE_APP, claims: { approvalId: a.id, telegramUserId: OWNER_TG, authBot: "default", pageOnly: "approval", viewedPayloadHash: a.payloadHash }, ttlMs: 60_000, keyPath }).token
      expect((await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve" }, bearer(own))).status).toBe(403) }, true)
  })
  it("13. la page servie ne charge rien d'exterieur : sa preuve vient de l'adresse Telegram", () => on(async base => {
    const res = await fetch(`${base}/apps/${encodeURIComponent(PAGE_APP)}/ui/`, { headers: { accept: "text/html" } })
    expect(res.status).toBe(200)
    const html = await res.text()
    // Nothing of this page is fetched from a host other than the daemon: the signed proof rides in the address Telegram opens it
    // with (`#tgWebAppData=`), which is the way the daemon's own opening page has always read it.
    expect(html).toContain("./main.ts")
    // Nothing is fetched from another host to make the page work: no Telegram script, no script from outside at all.
    expect(html).not.toContain("telegram-web-app.js")
    expect(/<script[^>]+src="https?:/i.test(html)).toBe(false)
  }))
  it("12. le drapeau eteint a chaud : la session deja donnee ne decide plus", async () => {
    let decides = true
    await withServer([OWNER_TG], async base => {
      const a = requestApproval(); card(a.id)
      const t = await ok(base, a.id)
      // The setting is read at the decision, not at boot: off, the session this page was given answers nothing more.
      decides = false
      const out = await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: a.payloadHash }, bearer(t))
      expect(out.status).toBe(403)
      expect(engine.get(a.id)?.status).toBe("pending")
    }, true, { ...ON, approvalsPageDecidesNow: async () => decides })
  })
  it("11. par le tunnel : la lecture directe est refusee, l'echange rend la demande et la page decide", () => on(async base => {
    const a = requestApproval(); card(a.id)
    // What a phone cannot do: the page's own read of the request, with no token, through the tunnel — refused before it reads.
    const direct = await fetch(`${base}/approvals/${a.id}`, { headers: { ...FORWARDED, accept: "application/json" } })
    expect(direct.status).toBe(401)
    expect(await direct.text()).not.toContain(a.id)
    const opened = await open(base, a.id)
    expect(opened.status).toBe(200)
    // What the daemon handed back IS the request, whole: nothing else is asked for.
    const act = opened.json.act as Record<string, unknown>
    expect(act.record).toMatchObject({ id: a.id, status: "pending", title: a.title, preview: a.preview, payloadHash: a.payloadHash })
    // and the session this exchange minted answers it, naming the hash of the act it displayed.
    const decided = await post(base, `/approvals/${a.id}/decision/telegram`, { decision: "approve", viewedPayloadHash: act.payloadHash }, bearer(opened.json.token))
    expect(decided.status).toBe(200)
  }))
  it("10. les essais d'un etranger n'empechent pas le proprietaire d'ouvrir la sienne", () => on(async base => {
    const a = requestApproval(); card(a.id)
    // A stranger's attempts run out on an allowance of their own, and not one of them is charged to the answer of the human this
    // card reached: the page still opens for them, however many strangers tried.
    let refusedToStranger = false
    for (let i = 0; i < 40 && !refusedToStranger; i++) refusedToStranger = (await open(base, a.id, "faux")).status === 429
    expect(refusedToStranger).toBe(true)
    expect((await open(base, a.id)).status).toBe(200)
  }))
})
