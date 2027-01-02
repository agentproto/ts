/**
 * Direct tests for `handleApprovals` (approvals/http.ts): route dispatch,
 * body validation, the web_click and adapter decide gates, the link mode,
 * and the error → status mapping. Driven with a stub engine and in-memory
 * request/response doubles, so no daemon or store is involved.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { handleApprovals, type ApprovalsHttpAuth } from "../approvals/http.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { createApprovalsEngine } from "../approvals/engine.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { ApprovalError, ApprovalNotPendingError } from "../approvals/types.js"
import type { AppLinkApprovalRequest } from "../apps/link-gate.js"

interface FakeRes {
  status?: number
  headers?: Record<string, unknown>
  body?: string
}

function fakeReq(opts: {
  method: string
  url: string
  body?: unknown
  headers?: Record<string, string>
}): IncomingMessage {
  const chunks = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body), "utf8")]
  const req = Readable.from(chunks) as unknown as IncomingMessage
  Object.assign(req, {
    method: opts.method,
    url: opts.url,
    headers: opts.headers ?? {},
    socket: { remoteAddress: "127.0.0.1" },
  })
  return req
}

function fakeRes(): { res: ServerResponse; out: FakeRes } {
  const out: FakeRes = {}
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      out.status = status
      out.headers = headers
      return res
    },
    getHeader() {
      return undefined
    },
    end(body?: string) {
      out.body = body
    },
  }
  return { res: res as unknown as ServerResponse, out }
}

function parsed(out: FakeRes): Record<string, unknown> {
  return JSON.parse(out.body ?? "null") as Record<string, unknown>
}

function stubEngine() {
  return {
    list: vi.fn((_filter?: unknown) => [{ id: "a1", kind: "send", status: "pending", requestedBy: { operator: true } }]),
    request: vi.fn((input: Record<string, unknown>, _requester: unknown) => ({ id: "a1", ...input })),
    get: vi.fn((id: string): Record<string, unknown> | undefined => (id === "a1" ? { id: "a1", status: "pending", channels: ["web_click", "telegram"] } : undefined)),
    decideByChannel: vi.fn(async (id: string, decision: string, channel: string, _meta: unknown) => ({ id, status: decision === "approve" ? "approved" : "denied", channel })),
    wait: vi.fn(async (id: string, _timeoutMs: number) => (id === "a1" ? { id: "a1" } : undefined)),
    consume: vi.fn((id: string, _requester: unknown, _payload: unknown) => ({ id, status: "consumed" })),
    cancel: vi.fn(async (id: string, _requester: unknown, _opts?: unknown) => ({ id, status: "cancelled" })),
    reopen: vi.fn(async (id: string, _channel: string, _meta: unknown) => ({ id, status: "denied", reopened: { at: "now" } })),
  }
}

type Stub = ReturnType<typeof stubEngine>

async function call(
  engine: Stub,
  auth: ApprovalsHttpAuth,
  opts: { method: string; url: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ handled: boolean; out: FakeRes }> {
  const { res, out } = fakeRes()
  const path = opts.url.split("?")[0] ?? opts.url
  const handled = await handleApprovals(fakeReq(opts), res, path, engine as unknown as ApprovalsEngine, auth)
  return { handled, out }
}

const baseAuth: ApprovalsHttpAuth = { token: "tok", webOrigins: ["https://ui.example"] }

let engine: Stub
beforeEach(() => {
  engine = stubEngine()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("GET /approvals", () => {
  it("passes a known status filter through", async () => {
    const { out } = await call(engine, baseAuth, { method: "GET", url: "/approvals?status=pending" })
    expect(out.status).toBe(200)
    expect(engine.list).toHaveBeenCalledWith({ status: "pending" })
    expect((parsed(out).approvals as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "a1",
      view: { category: "outbound", categoryVerified: false, control: "unknown", reason: "unknown", state: "pending" },
    })
  })
  it("reads the origin, category, space, session, identity and state filters", async () => {
    await call(engine, baseAuth, {
      method: "GET",
      url: "/approvals?source=app&sourceId=%40a%2Fb&category=money&space=app&session=sess_1&identity=unidentified&state=pending&sourceVerified=false",
    })
    expect(engine.list).toHaveBeenCalledWith({
      sourceType: "app",
      sourceId: "@a/b",
      category: "money",
      space: "app",
      sessionId: "sess_1",
      identity: "unidentified",
      state: "pending",
      sourceVerified: false,
    })
  })
  it.each([
    ["status", "bogus", /pending/],
    ["state", "bogus", /consumed/],
    ["category", "bogus", /outbound/],
  ])("answers 400 naming the admitted values for an unknown %s", async (name, value, admitted) => {
    const { out } = await call(engine, baseAuth, { method: "GET", url: `/approvals?${name}=${value}` })
    expect(out.status).toBe(400)
    expect(parsed(out).error).toBe("invalid_filter")
    expect(String(parsed(out).message)).toMatch(admitted)
    expect(engine.list).not.toHaveBeenCalled()
  })
  it("a state is read from the known list, with no cast", async () => {
    await call(engine, baseAuth, { method: "GET", url: "/approvals?state=consumed" })
    expect(engine.list).toHaveBeenCalledWith({ state: "consumed" })
  })
  it("an unknown source or space is an empty result, not an error (those lists are open)", async () => {
    const { out } = await call(engine, baseAuth, { method: "GET", url: "/approvals?source=from-the-future&space=elsewhere" })
    expect(out.status).toBe(200)
  })
})

describe("POST /approvals", () => {
  it("a requestable target needs no kind or title: the daemon writes them", async () => {
    const { out } = await call(engine, baseAuth, { method: "POST", url: "/approvals", body: { target: "action:pull-request:merge", payload: { repo: "o/n", number: 1, headSha: "a".repeat(40) } } })
    expect(out.status).toBe(201)
  })
  it("rejects a body without kind, title or payload", async () => {
    const { out } = await call(engine, baseAuth, { method: "POST", url: "/approvals", body: { kind: "k", title: "t" } })
    expect(out.status).toBe(400)
    expect(parsed(out).error).toBe("invalid_body")
    expect(String(parsed(out).message)).toMatch(/payload|kind and title/)
    expect(engine.request).not.toHaveBeenCalled()
  })

  it("rejects an invalid reach", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals",
      body: { kind: "k", title: "t", payload: {}, reach: { urgency: "later" } },
    })
    expect(out.status).toBe(400)
    expect(parsed(out).error).toBe("invalid_reach")
  })

  it("creates the request as the operator with reach, and does not take a wake target from the body", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals",
      body: {
        kind: "k",
        title: "t",
        preview: "p",
        payload: { x: 1 },
        taskId: "task-1",
        wake: { sessionId: " sess_1 ", agent: "" },
        reach: { urgency: "now" },
      },
    })
    expect(out.status).toBe(201)
    // The caller is told, not ignored in silence.
    expect(parsed(out).wakeIgnored).toMatchObject({ reason: "unproven_target" })
    expect(engine.request).toHaveBeenCalledWith(
      {
        kind: "k",
        title: "t",
        preview: "p",
        payload: { x: 1 },
        taskId: "task-1",
        reach: { urgency: "now" },
        // The call enters the daemon here: the daemon names its operation.
        intake: { operationId: expect.stringMatching(/^op_/) },
      },
      { operator: true },
    )
  })

  it("refuses a field only the daemon writes, instead of dropping it", async () => {
    for (const field of ["operationId", "subjects", "voluntary", "policyRuleId", "control"]) {
      const { out } = await call(engine, baseAuth, {
        method: "POST",
        url: "/approvals",
        body: { kind: "k", title: "t", preview: "p", payload: { x: 1 }, [field]: "x" },
      })
      expect(out.status, field).toBe(400)
      expect(JSON.parse(String(out.body)), field).toMatchObject({ error: "field_not_allowed" })
    }
  })

  it("ignores approver in the body: the request is human-only", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals",
      body: { kind: "k", title: "t", payload: { x: 1 }, approver: "agent", approverOperator: "operator:brain" },
    })
    expect(out.status).toBe(201)
    const sent = engine.request.mock.calls[0]?.[0]
    expect(sent).not.toHaveProperty("approver")
    expect(sent).not.toHaveProperty("approverOperator")
  })

  it("passes a well-formed target and a declared category, and refuses the rest", async () => {
    const ok = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals",
      body: { kind: "k", title: "t", payload: 1, appId: "@a/b", target: "app:@a/b/t", category: "money" },
    })
    expect(ok.out.status).toBe(201)
    expect(engine.request.mock.calls[0]?.[0]).toMatchObject({ target: "app:@a/b/t", declaredCategory: "money" })
    for (const [body, error] of [
      [{ target: "harness:claude-code/Bash" }, "target_not_allowed"],
      [{ target: "mail/send" }, "target_not_allowed"],
      [{ target: "app:@a/b/t" }, "target_app_mismatch"],
      [{ target: "app:@a/b/t", appId: "@c/d" }, "target_app_mismatch"],
      [{ target: "zzz:a/b" }, "invalid_target"],
      [{ category: "banana" }, "invalid_category"],
    ] as const) {
      const r = await call(engine, baseAuth, { method: "POST", url: "/approvals", body: { kind: "k", title: "t", payload: 1, ...body } })
      expect(r.out.status).toBe(400)
      expect(parsed(r.out).error).toBe(error)
    }
  })

  it("accepts reach: false", async () => {
    await call(engine, baseAuth, { method: "POST", url: "/approvals", body: { kind: "k", title: "t", payload: 1, reach: false } })
    expect(engine.request.mock.calls[0]?.[0]).toMatchObject({ reach: false })
  })

  it("maps an engine throw to 400 with its message", async () => {
    engine.request.mockImplementation(() => {
      throw new Error("bad kind")
    })
    const { out } = await call(engine, baseAuth, { method: "POST", url: "/approvals", body: { kind: "k", title: "t", payload: 1 } })
    expect(out.status).toBe(400)
    expect(parsed(out)).toEqual({ error: "bad kind" })
  })
})

describe("POST /approvals/:id/decision (web_click)", () => {
  const goodHeaders = { origin: "https://ui.example", authorization: "Bearer tok" }

  it("403s without an allowlisted Origin, before the token", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals/a1/decision",
      body: { decision: "approve" },
      headers: { authorization: "Bearer tok" },
    })
    expect(out.status).toBe(403)
    expect(parsed(out).error).toBe("forbidden_origin")
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("401s with a wrong token", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals/a1/decision",
      body: { decision: "approve" },
      headers: { origin: "https://ui.example", authorization: "Bearer nope" },
    })
    expect(out.status).toBe(401)
  })

  it("401s when the daemon has no token", async () => {
    const { out } = await call(engine, { webOrigins: ["https://ui.example"] }, {
      method: "POST",
      url: "/approvals/a1/decision",
      body: { decision: "approve" },
      headers: goodHeaders,
    })
    expect(out.status).toBe(401)
  })

  it("400s on an invalid decision", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals/a1/decision",
      body: { decision: "maybe" },
      headers: goodHeaders,
    })
    expect(out.status).toBe(400)
    expect(parsed(out).error).toBe("invalid_decision")
  })

  it("decides as web_click with the request metadata", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals/a1/decision",
      body: { decision: "deny" },
      headers: { ...goodHeaders, "user-agent": "ua/1" },
    })
    expect(out.status).toBe(200)
    expect(engine.decideByChannel).toHaveBeenCalledWith("a1", "deny", "web_click", {
      ipAddress: "127.0.0.1",
      userAgent: "ua/1",
    })
  })

  it("maps engine errors to statuses", async () => {
    engine.decideByChannel.mockRejectedValueOnce(new ApprovalError("approval_not_found", "nope"))
    let r = await call(engine, baseAuth, { method: "POST", url: "/approvals/zz/decision", body: { decision: "approve" }, headers: goodHeaders })
    expect(r.out.status).toBe(404)
    expect(parsed(r.out)).toEqual({ error: "approval_not_found", message: "nope" })

    engine.decideByChannel.mockRejectedValueOnce(new ApprovalNotPendingError("approved"))
    r = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/decision", body: { decision: "approve" }, headers: goodHeaders })
    expect(r.out.status).toBe(409)
    expect(parsed(r.out).error).toBe("not_pending")

    engine.decideByChannel.mockRejectedValueOnce(new Error("boom"))
    r = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/decision", body: { decision: "approve" }, headers: goodHeaders })
    expect(r.out.status).toBe(400)
    expect(parsed(r.out)).toEqual({ error: "boom" })
  })
})

describe("POST /approvals/:id/decision/:channel (adapter)", () => {
  it("403s for a channel with no registered surface", async () => {
    const { out } = await call(engine, baseAuth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve" },
      headers: { authorization: "Bearer s3cret" },
    })
    expect(out.status).toBe(403)
    expect(parsed(out).error).toBe("forbidden_channel")
  })

  it("403s for a surface without a secret", async () => {
    const auth = { ...baseAuth, adapterSurfaces: [{ channel: "telegram" }] }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve" },
      headers: { authorization: "Bearer undefined" },
    })
    expect(out.status).toBe(403)
  })

  it("403s forbidden_actor when verifyActor returns nothing", async () => {
    const auth = { ...baseAuth, adapterSurfaces: [{ channel: "telegram", secret: "s3cret", verifyActor: () => undefined }] }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve" },
      headers: { authorization: "Bearer s3cret" },
    })
    expect(out.status).toBe(403)
    expect(parsed(out)).toEqual({ error: "forbidden_actor" })
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("decides as the channel with the verified actor", async () => {
    const verifyActor = vi.fn(() => "user-7")
    const auth = { ...baseAuth, adapterSurfaces: [{ channel: "telegram", secret: "s3cret", verifyActor }] }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve", from: 7 },
      headers: { authorization: "Bearer s3cret" },
    })
    expect(out.status).toBe(200)
    expect(verifyActor).toHaveBeenCalledWith({ decision: "approve", from: 7 }, { approvalId: "a1", decision: "approve" })
    expect(engine.decideByChannel).toHaveBeenCalledWith("a1", "approve", "telegram", {
      ipAddress: "127.0.0.1",
      userAgent: "unknown",
      actorId: "user-7",
    })
  })
})

describe("GET /approvals/:id/wait", () => {
  it("caps the timeout at 45s and defaults invalid values", async () => {
    await call(engine, baseAuth, { method: "GET", url: "/approvals/a1/wait?timeoutMs=999999" })
    expect(engine.wait).toHaveBeenLastCalledWith("a1", 45_000)
    await call(engine, baseAuth, { method: "GET", url: "/approvals/a1/wait?timeoutMs=-5" })
    expect(engine.wait).toHaveBeenLastCalledWith("a1", 45_000)
    await call(engine, baseAuth, { method: "GET", url: "/approvals/a1/wait?timeoutMs=1000" })
    expect(engine.wait).toHaveBeenLastCalledWith("a1", 1000)
  })
  it("404s an unknown approval", async () => {
    const { out } = await call(engine, baseAuth, { method: "GET", url: "/approvals/zz/wait" })
    expect(out.status).toBe(404)
    expect(parsed(out)).toEqual({ error: "approval_not_found", approvalId: "zz" })
  })
})

describe("POST /approvals/:id/consume and /cancel", () => {
  it("consume requires a payload", async () => {
    const { out } = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/consume", body: {} })
    expect(out.status).toBe(400)
    expect(parsed(out).error).toBe("invalid_body")
  })
  it("consume passes the payload as the operator", async () => {
    const { out } = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/consume", body: { payload: { x: 1 } } })
    expect(out.status).toBe(200)
    expect(engine.consume).toHaveBeenCalledWith("a1", { operator: true }, { x: 1 })
  })
  it("consume maps ApprovalError codes", async () => {
    engine.consume.mockImplementation(() => {
      throw new ApprovalError("payload_mismatch", "differs")
    })
    let r = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/consume", body: { payload: 1 } })
    expect(r.out.status).toBe(400)
    engine.consume.mockImplementation(() => {
      throw new ApprovalError("approval_expired", "late")
    })
    r = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/consume", body: { payload: 1 } })
    expect(r.out.status).toBe(409)
    engine.consume.mockImplementation(() => {
      throw new ApprovalError("not_requester", "who")
    })
    r = await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/consume", body: { payload: 1 } })
    expect(r.out.status).toBe(403)
  })
  it("cancel forwards supersedeBy as an operator override", async () => {
    await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/cancel", body: { supersedeBy: "a2" } })
    expect(engine.cancel).toHaveBeenCalledWith("a1", { operator: true }, { supersedeBy: "a2", operatorOverride: true })
    await call(engine, baseAuth, { method: "POST", url: "/approvals/a1/cancel" })
    expect(engine.cancel).toHaveBeenLastCalledWith("a1", { operator: true }, { operatorOverride: true })
  })
})

describe("GET /approvals/:id and fallthrough", () => {
  it("returns the record or 404", async () => {
    let r = await call(engine, baseAuth, { method: "GET", url: "/approvals/a1" })
    expect(r.out.status).toBe(200)
    r = await call(engine, baseAuth, { method: "GET", url: "/approvals/zz" })
    expect(r.out.status).toBe(404)
  })
  it("405s a wrong method on a known route", async () => {
    const r = await call(engine, baseAuth, { method: "DELETE", url: "/approvals/a1" })
    expect(r.handled).toBe(true)
    expect(r.out.status).toBe(405)
  })
  it("does not handle other paths", async () => {
    const r = await call(engine, baseAuth, { method: "GET", url: "/elsewhere" })
    expect(r.handled).toBe(false)
    expect(r.out.status).toBeUndefined()
  })
})

describe("link mode", () => {
  function link(action: "read" | "decide", over: Record<string, unknown> = {}): AppLinkApprovalRequest {
    return {
      action,
      approvalId: "a1",
      auth: { appId: "@agentproto/session-chat", telegramUserId: "42", claims: { approvalId: "a1", authBot: "default" } },
      actorId: "42",
      ...over,
    } as unknown as AppLinkApprovalRequest
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {})
  })

  it("refuses a link whose claim names another approval", async () => {
    const auth = { ...baseAuth, link: link("read", { approvalId: "a2" }), linkActorIds: ["42"] }
    const { out } = await call(engine, auth, { method: "GET", url: "/approvals/a2" })
    expect(out.status).toBe(403)
    expect(parsed(out)).toEqual({ error: "approval_link_forbidden" })
  })

  it("refuses an actor that is not allowlisted", async () => {
    const auth = { ...baseAuth, link: link("read"), linkActorIds: ["7"] }
    const { out } = await call(engine, auth, { method: "GET", url: "/approvals/a1" })
    expect(out.status).toBe(403)
  })

  it("reads the claimed approval", async () => {
    const auth = { ...baseAuth, link: link("read"), linkActorIds: ["42"] }
    const { out } = await call(engine, auth, { method: "GET", url: "/approvals/a1" })
    expect(out.status).toBe(200)
    expect(parsed(out).id).toBe("a1")
  })

  it("refuses a decide without a link channel", async () => {
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"] }
    const { out } = await call(engine, auth, { method: "POST", url: "/approvals/a1/decision", body: { decision: "approve" } })
    expect(out.status).toBe(403)
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("decides as the link channel with the actor", async () => {
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram" }
    const { out } = await call(engine, auth, { method: "POST", url: "/approvals/a1/decision", body: { decision: "approve" } })
    expect(out.status).toBe(200)
    expect(engine.decideByChannel).toHaveBeenCalledWith("a1", "approve", "telegram", {
      ipAddress: "127.0.0.1",
      userAgent: "unknown",
      actorId: "42",
    })
  })

  it("reopens a refusal as the link channel with the verified actor, and nothing else", async () => {
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram" }
    const { out } = await call(engine, auth, { method: "POST", url: "/approvals/a1/decision/telegram", body: { decision: "reopen", actorId: "7" } })
    expect(out.status).toBe(200)
    expect(engine.reopen).toHaveBeenCalledWith("a1", "telegram", { ipAddress: "127.0.0.1", userAgent: "unknown", actorId: "42" })
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("a reopening the engine refuses (not the owner) is a 403, with no link channel it is refused before the engine", async () => {
    engine.reopen.mockRejectedValueOnce(new ApprovalError("not_owner", "only the owner"))
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram" }
    expect((await call(engine, auth, { method: "POST", url: "/approvals/a1/decision/telegram", body: { decision: "reopen" } })).out.status).toBe(403)
    const none = { ...baseAuth, link: link("decide"), linkActorIds: ["42"] }
    expect((await call(engine, none, { method: "POST", url: "/approvals/a1/decision/telegram", body: { decision: "reopen" } })).out.status).toBe(403)
    expect(engine.reopen).toHaveBeenCalledTimes(1)
  })

  it("400s an invalid link decision", async () => {
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram" }
    const { out } = await call(engine, auth, { method: "POST", url: "/approvals/a1/decision", body: { decision: "x" } })
    expect(out.status).toBe(400)
  })
  it("requires the act the page showed, when the host says the page decides", async () => {
    // The page can only answer for what its reader saw: a decision that names no act is refused before the engine is asked.
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram", requireActShown: true }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve" },
    })
    expect(out.status).toBe(403)
    expect(parsed(out).error).toBe("act_not_shown")
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("accepts the answer that names the act it displayed", async () => {
    engine.get.mockReturnValue({ id: "a1", status: "pending", channels: ["telegram"], payloadHash: "act-shown" } as never)
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram", requireActShown: true }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve", viewedPayloadHash: "act-shown" },
    })
    expect(out.status).toBe(200)
    expect(engine.decideByChannel).toHaveBeenCalledWith("a1", "approve", "telegram", expect.objectContaining({ fullView: true }))
  })

  it("refuses a decision for another act than the one displayed", async () => {
    engine.get.mockReturnValue({ id: "a1", status: "pending", channels: ["telegram"], payloadHash: "act-shown" } as never)
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram", requireActShown: true }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve", viewedPayloadHash: "another-act" },
    })
    expect(out.status).toBe(403)
    expect(parsed(out).error).toBe("act_not_shown")
    expect(engine.decideByChannel).not.toHaveBeenCalled()
  })

  it("keeps deciding as before when the host does not say the page decides", async () => {
    const auth = { ...baseAuth, link: link("decide"), linkActorIds: ["42"], linkChannel: "telegram" }
    const { out } = await call(engine, auth, {
      method: "POST",
      url: "/approvals/a1/decision/telegram",
      body: { decision: "approve" },
    })
    expect(out.status).toBe(200)
  })
})

describe("POST /approvals with a real engine: a named session is declared, never proven", () => {
  it("writes declaredOperator and leaves originOperator absent; the origin is an unverified app", async () => {
    const home = mkdtempSync(join(tmpdir(), "approvals-http-declared-"))
    const real = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: ["web_click"],
      operatorOfSession: id => (id === "sess_brain" ? "operator:brain" : undefined),
    })
    try {
      const { res, out } = fakeRes()
      const req = fakeReq({
        method: "POST",
        url: "/approvals",
        body: { kind: "k", title: "t", preview: {}, payload: { x: 1 }, appId: "ghost", originSessionId: "sess_brain" },
      })
      await handleApprovals(req, res, "/approvals", real, { ...baseAuth, sessionExists: () => true })
      expect(out.status).toBe(201)
      const record = parsed(out)
      expect(record.declaredOperator).toBe("operator:brain")
      expect(record).not.toHaveProperty("originOperator")
      expect(record.source).toEqual({ type: "app", id: "ghost", verified: false })
    } finally {
      real.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("POST /approvals: a local HTTP caller trying to obtain a verified value", () => {
  const MERGE = { repo: "acme/widgets", number: 12, headSha: "a".repeat(40) }
  const post = async (body: Record<string, unknown>) => {
    const home = mkdtempSync(join(tmpdir(), "approvals-http-claims-"))
    const real = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: ["web_click"],
      appManifest: id => (id === "@a/forge" ? { categories: { "app:@a/forge/key_create": "secret" } } : undefined),
    })
    try {
      const { res, out } = fakeRes()
      await handleApprovals(fakeReq({ method: "POST", url: "/approvals", body }), res, "/approvals", real, baseAuth)
      return { status: out.status, record: parsed(out) }
    } finally {
      real.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  it("a requestable target gets its category, but not verified, and the card text comes from the payload", async () => {
    const { status, record } = await post({ kind: "forged", title: "Approve a harmless thing", preview: "x", payload: MERGE, target: "action:pull-request:merge" })
    expect(status).toBe(201)
    expect(record).toMatchObject({ category: "code", categoryVerified: false, title: "Merge acme/widgets#12 at aaaaaaaaaaaa" })
    expect(record.kind).toBe("action:pull-request:merge")
    expect((record.source as { verified: boolean }).verified).toBe(false)
  })

  it("a kind that looks like a tool call, or a space target, is not verified; a foreign target is refused", async () => {
    const kindOnly = await post({ kind: "app-tool:x/y", title: "t", payload: 1 })
    expect(kindOnly.record).toMatchObject({ category: "tool", categoryVerified: false })
    expect(kindOnly.record.source).toEqual({ type: "operator", id: "operator", verified: false })
    const refused = await post({ kind: "k", title: "t", payload: 1, target: "mail/send" })
    expect(refused.status).toBe(400)
    const noApp = await post({ kind: "k", title: "t", payload: 1, target: "app:@a/forge/key_create" })
    expect(noApp.status).toBe(400)
    expect(noApp.record.error).toBe("target_app_mismatch")
  })

  it("an appId it names gives the manifest's category, never verified, and an unverified origin", async () => {
    const { record } = await post({ kind: "k", title: "t", payload: 1, appId: "@a/forge", target: "app:@a/forge/key_create", category: "money" })
    expect(record).toMatchObject({ category: "secret", categoryVerified: false, categoryDeclared: "money" })
    expect(record.source).toEqual({ type: "app", id: "@a/forge", verified: false })
  })
})
