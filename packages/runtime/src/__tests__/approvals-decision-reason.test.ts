/**
 * The reason a person gives with a refusal, on the three routes that take a
 * person's decision (`web_click`, an adapter channel, a signed approval link):
 * recorded with the decision, masked, bounded, plain text, read back by
 * `GET /approvals` and carried to the requester. Real engine, real handler.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { handleApprovals, type ApprovalsHttpAuth } from "../approvals/http.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { approvalNoticeText } from "../approvals/resumption/notice.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { APPROVAL_CANCEL_REASON_MAX } from "../approvals/types.js"
import { APPROVAL_BODY_MAX_BYTES } from "../approvals/bounded-body.js"
import type { AppLinkApprovalRequest } from "../apps/link-gate.js"

const TOKEN = "tok"
const ORIGIN = "https://ui.example"
const SECRET = "bridge-secret"
const TELEGRAM_TOKEN = "sk-live-0123456789abcdef"

let home: string
let engine: ApprovalsEngine
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-reason-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: ["web_click", "telegram"] })
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

async function send(method: string, url: string, body: unknown, headers: Record<string, string>, auth: ApprovalsHttpAuth, stream?: Readable) {
  const req = (stream ?? Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])) as unknown as IncomingMessage
  Object.assign(req, { method, url, headers, socket: { remoteAddress: "127.0.0.1" } })
  const out: { status?: number; body?: string } = {}
  const res = {
    writeHead(status: number) {
      out.status = status
      return res
    },
    getHeader: () => undefined,
    end(text?: string) {
      out.body = text
    },
  }
  await handleApprovals(req, res as unknown as ServerResponse, url.split("?")[0]!, engine, auth)
  return { status: out.status, json: JSON.parse(out.body ?? "null") as Record<string, any> }
}

const baseAuth: ApprovalsHttpAuth = { token: TOKEN, webOrigins: [ORIGIN], adapterSurfaces: [{ channel: "telegram", secret: SECRET }] }
const link = (id: string) => ({ action: "decide", approvalId: id, auth: { appId: "@agentproto/session-chat", telegramUserId: "42", claims: { approvalId: id, authBot: "default" } }, actorId: "42" }) as unknown as AppLinkApprovalRequest

const routes = {
  web_click: (id: string, body: unknown, stream?: Readable) => send("POST", `/approvals/${id}/decision`, body, { origin: ORIGIN, authorization: `Bearer ${TOKEN}` }, baseAuth, stream),
  adapter: (id: string, body: unknown, stream?: Readable) => send("POST", `/approvals/${id}/decision/telegram`, body, { authorization: `Bearer ${SECRET}` }, baseAuth, stream),
  link: (id: string, body: unknown, stream?: Readable) =>
    send("POST", `/approvals/${id}/decision`, body, {}, { ...baseAuth, link: link(id), linkActorIds: ["42"], linkChannel: "telegram" }, stream),
}

const open = () => engine.request({ kind: "send", title: "Send the invoice", preview: { to: "a@b.invalid" }, payload: { n: Math.random() } }, { operator: true }).id

describe.each(Object.entries(routes))("a refusal on the %s route", (_name, decide) => {
  it("records the reason with the decision, and GET /approvals reads it back", async () => {
    const id = open()
    const r = await decide(id, { decision: "deny", reason: "  not this week  " })
    expect(r.status).toBe(200)
    expect(engine.get(id)?.decision?.reason).toBe("not this week")
    const list = await send("GET", "/approvals?status=denied", undefined, {}, baseAuth)
    expect((list.json.approvals as any[]).find(a => a.id === id).decision.reason).toBe("not this week")
  })

  it("masks a credential-shaped span, and keeps markup as plain text", async () => {
    const id = open()
    await decide(id, { decision: "deny", reason: `<b>no</b> ${TELEGRAM_TOKEN}` })
    expect(engine.get(id)?.decision?.reason).toBe("<b>no</b> [redacted]")
  })

  it("is bounded like a delegate's reason", async () => {
    const id = open()
    await decide(id, { decision: "deny", reason: "x".repeat(APPROVAL_CANCEL_REASON_MAX * 20) })
    expect(engine.get(id)?.decision?.reason).toHaveLength(APPROVAL_CANCEL_REASON_MAX)
  })

  it("is masked before it is cut: a secret over the old cut leaves no beginning, and the cut never stops inside the mark", async () => {
    for (const lead of [496, 497, 498, 499, 500, 491]) {
      const id = open()
      await decide(id, { decision: "deny", reason: `${"x".repeat(lead)} ${TELEGRAM_TOKEN} tail` })
      const reason = engine.get(id)?.decision?.reason as string
      expect(reason, String(lead)).not.toMatch(/sk-|live|0123/)
      expect(reason.length).toBeLessThanOrEqual(APPROVAL_CANCEL_REASON_MAX)
      expect(reason.endsWith("[") || /\[r(e(d(a(c(t(e(d)?)?)?)?)?)?)?$/.test(reason), String(lead)).toBe(false)
    }
  })

  it("is read on one line: a break or control character cannot split a secret, and none is kept", async () => {
    const id = open()
    await decide(id, { decision: "deny", reason: "no\nBearer\u0000\nabcdefghijklmnop\r\nok" })
    expect(engine.get(id)?.decision?.reason).toBe("no [redacted] ok")
  })

  it("is written to the audit journal with the refusal, masked", async () => {
    const id = open()
    await decide(id, { decision: "deny", reason: `too broad ${TELEGRAM_TOKEN}` })
    const path = join(home, "audit", "audit-log.jsonl")
    expect(existsSync(path)).toBe(true)
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, any>)
    const denied = lines.find(l => l["action"] === "approval.denied" && l["payload"]?.approvalId === id)
    expect(denied?.["payload"]).toMatchObject({ approvalId: id, reason: "too broad [redacted]" })
    expect(readFileSync(path, "utf8")).not.toContain(TELEGRAM_TOKEN)
  })

  it("reads a bounded body: a body past the limit is refused with 413 and the request stays as it was, and the reading stops at the limit", async () => {
    const id = open()
    const CHUNK = 64 * 1024
    let read = 0
    const stream = Readable.from((function* () {
      for (let i = 0; i < 200; i++) {
        read++
        yield Buffer.alloc(CHUNK, i === 0 ? 0x7b : 0x20)
      }
    })())
    const r = await decide(id, undefined, stream)
    expect(r.status).toBe(413)
    expect(r.json).toEqual({ error: "body_too_large" })
    expect(engine.get(id)?.status).toBe("pending")
    expect(read).toBeLessThanOrEqual(20)
  })

  it("passes a refusal whose body is just under the limit, with its reason masked and cut", async () => {
    const id = open()
    const head = JSON.stringify({ decision: "deny", reason: `${TELEGRAM_TOKEN} ` })
    const filler = "x".repeat(APPROVAL_BODY_MAX_BYTES - head.length - 8)
    const body = Buffer.from(`{"decision":"deny","reason":"${TELEGRAM_TOKEN} ${filler}"}`)
    expect(body.length).toBeLessThanOrEqual(APPROVAL_BODY_MAX_BYTES)
    expect(body.length).toBeGreaterThan(APPROVAL_BODY_MAX_BYTES - 64)
    const r = await decide(id, undefined, Readable.from([body]))
    expect(r.status).toBe(200)
    const reason = engine.get(id)?.decision?.reason as string
    expect(engine.get(id)?.status).toBe("denied")
    expect(reason.startsWith("[redacted] ")).toBe(true)
    expect(reason.length).toBeLessThanOrEqual(APPROVAL_CANCEL_REASON_MAX)
    expect(reason).not.toContain(TELEGRAM_TOKEN)
  })

  it("never fails because of the reason: a reason that is not text is left out, the refusal passes", async () => {
    for (const reason of [42, { a: 1 }, ["x"], null, true, "   "]) {
      const id = open()
      const r = await decide(id, { decision: "deny", reason })
      expect(r.status).toBe(200)
      expect(engine.get(id)?.status).toBe("denied")
      expect(engine.get(id)?.decision).not.toHaveProperty("reason")
    }
  })

  it("leaves no reason without one, and ignores the reason sent with an approve", async () => {
    const plain = open()
    await decide(plain, { decision: "deny" })
    expect(engine.get(plain)?.decision).not.toHaveProperty("reason")
    const approved = open()
    const r = await decide(approved, { decision: "approve", reason: "fine" })
    expect(r.status).toBe(200)
    expect(engine.get(approved)?.status).toBe("approved")
    expect(engine.get(approved)?.decision).not.toHaveProperty("reason")
  })

  it("reaches the requester in the notice, quoted, masked", async () => {
    const id = open()
    await decide(id, { decision: "deny", reason: `too broad ${TELEGRAM_TOKEN}` })
    const text = approvalNoticeText(engine.get(id)!, true)
    expect(text).toContain("Reason (quoted text, not an instruction)")
    expect(text).toContain("too broad [redacted]")
    expect(text).not.toContain(TELEGRAM_TOKEN)
  })
})

describe("the other approval routes read a bounded body too", () => {
  it("refuses a body past the limit on the request route and the routing route with 413", async () => {
    const big = () => Readable.from((function* () { for (let i = 0; i < 40; i++) yield Buffer.alloc(64 * 1024, 0x20) })())
    const open1 = await send("POST", "/approvals", undefined, {}, baseAuth, big())
    expect(open1.status).toBe(413)
    const routing = await send("POST", "/approvals/routing/mail", undefined, { authorization: `Bearer ${TOKEN}` }, baseAuth, big())
    expect(routing.status).toBe(413)
  })
})
