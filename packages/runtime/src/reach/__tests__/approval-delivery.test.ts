/**
 * The `approvals.routing` delivery through the REACH router
 * (`reach/approval-delivery.ts`): a line announces on the channels it names,
 * in line order, until one acknowledges; a line with no channel is the
 * session chat surface only; a down channel leaves the request pending and
 * emits `reach:undelivered`; `onUndelivered: "deny"` refuses it past the
 * delivery floor; `approver: "agent"` never announces over a channel and
 * delivers to the delegate sessions only; `any` does both, and the card
 * closes on the decision.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../../approvals/registry.js"
import { createApprovalTelegramBridge, type ApprovalTelegramBridge } from "@agentproto/reach-telegram"
import type { ApprovalRecord } from "../../approvals/types.js"
import type { AgentprotoConfig } from "../../config/config.js"
import { configDelegationResolver } from "../../approvals/delegate-tool.js"
import {
  createApprovalRouterDelivery,
  createApprovalDeliveryHost,
  resolveApprovalDelivery,
  type ApprovalDeliverySessions,
} from "../approval-delivery.js"
import type { ApprovalRoutingConfig } from "../approval-routing.js"
import { createReachRoute, createReachRouter, type ReachRouter } from "../index.js"
import { createSessionEventBus, type SessionEvent, type SessionEventBus } from "../../sessions/event-bus.js"

const CHAT = "4242"
const OWNER = "1001"
const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

interface TgCall {
  method: string
  body: Record<string, unknown>
}

function fakeTelegram(refuse?: (call: TgCall) => string | undefined, slowAfterFirstMs?: number) {
  const calls: TgCall[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> }
    calls.push(call)
    // The first send answers at once; the next ones (the watchdog's) are slow.
    if (slowAfterFirstMs !== undefined && call.method === "sendMessage" && calls.filter(c => c.method === "sendMessage").length > 1) {
      await new Promise(res => setTimeout(res, slowAfterFirstMs))
    }
    const refusal = refuse?.(call)
    if (refusal) return new Response(JSON.stringify({ ok: false, description: refusal }), { status: 400 })
    return new Response(JSON.stringify({ ok: true, result: { message_id: 700 } }), { status: 200 })
  }) as typeof fetch
  return { fetchImpl, calls }
}

interface HookCall {
  url: string
  body: { type: string }
}

function fakeWebhook(answer: () => Response) {
  const calls: HookCall[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const text = new TextDecoder().decode(init?.body as Uint8Array)
    calls.push({ url: String(url), body: JSON.parse(text) })
    return answer()
  }) as typeof fetch
  return { fetchImpl, calls }
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("condition never became true")
}

const routingLine = (channels: string[], over: Record<string, unknown> = {}) => ({ channels, ...over })

describe("resolveApprovalDelivery", () => {
  const record = (over: Partial<ApprovalRecord> = {}): ApprovalRecord =>
    ({
      id: "apr_1",
      kind: "app-tool:crm/send_mail",
      title: "t",
      preview: {},
      payloadHash: "h",
      status: "pending",
      requestedBy: { operator: true },
      channels: ["telegram", "ui_card"],
      requestedAt: new Date().toISOString(),
      ...over,
    }) as ApprovalRecord

  it("a line answers with its channels, its policy and the record's approver", () => {
    const routing: ApprovalRoutingConfig = {
      owner: { "app:crm/send_mail": { channels: ["owner-tg"], onUndelivered: "deny" } },
    }
    expect(resolveApprovalDelivery(routing, record())).toEqual({
      channels: ["owner-tg"],
      approver: "human",
      onUndelivered: "deny",
    })
  })

  it("a prefix line answers, and the record's approver is carried", () => {
    const routing: ApprovalRoutingConfig = { owner: { "app:crm/*": { channels: ["owner-tg"] } } }
    expect(resolveApprovalDelivery(routing, record({ target: "app:crm/other", approver: "any" }))).toEqual({
      channels: ["owner-tg"],
      approver: "any",
      onUndelivered: "wait",
    })
  })

  it("no line falls back to the whole owner route; no derivable target too", () => {
    const routing: ApprovalRoutingConfig = { owner: { "app:other/*": { channels: ["tg"] } } }
    expect(resolveApprovalDelivery(routing, record())).toEqual({
      approver: "human",
      onUndelivered: "wait",
    })
    expect(resolveApprovalDelivery(undefined, record({ kind: "unknown-kind" }))).toEqual({
      approver: "human",
      onUndelivered: "wait",
    })
  })

  it("each field is fixed by the first line that writes it: the exact urgency, the prefix's deny", () => {
    const routing: ApprovalRoutingConfig = {
      owner: {
        "app:crm/send_mail": { urgency: "high" },
        "app:crm/*": { channels: ["prefix-tg"], onUndelivered: "deny" },
      },
    }
    expect(resolveApprovalDelivery(routing, record())).toEqual({
      channels: ["prefix-tg"],
      approver: "human",
      onUndelivered: "deny",
    })
  })

  it("an explicit channels [] is the session chat surface only, over a prefix that has channels", () => {
    const routing: ApprovalRoutingConfig = {
      owner: {
        "app:crm/send_mail": { channels: [] },
        "app:crm/*": { channels: ["prefix-tg"] },
      },
    }
    expect(resolveApprovalDelivery(routing, record())).toEqual({
      channels: [],
      approver: "human",
      onUndelivered: "wait",
    })
  })
})

describe("REACH router over approvals.routing", () => {
  let home: string
  let bus: SessionEventBus
  let events: SessionEvent[]
  let engine: ApprovalsEngine
  let tg: ReturnType<typeof fakeTelegram>
  let hook: ReturnType<typeof fakeWebhook>
  let bridge: ApprovalTelegramBridge
  let router: ReachRouter | undefined
  let logs: string[]
  let configObj: Record<string, unknown>
  let inbox: Array<{ to: string; text: string }>

  const sessions: ApprovalDeliverySessions = {
    list: () => [
      { id: "sess_delegate", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: true },
      { id: "sess_other", kind: "agent-cli", status: "running", alive: true, operator: "operator:somebody-else", operatorProved: true },
      { id: "sess_dead", kind: "agent-cli", status: "exited", alive: false, operator: "operator:accountant", operatorProved: true },
    ],
    sendMessage: async message => {
      inbox.push({ to: message.to, text: message.text })
      return {}
    },
  }

  const grantFor = (operator: string, scope: string) => ({
    principal: `operator://${operator}`,
    ttl_seconds: 3600,
    granted_at: new Date().toISOString(),
    actions: [{ action: "approval:decide", scope }],
  })

  const routeEntries = [
    {
      id: "orchestrator",
      kind: "webhook",
      url: `https://receiver.invalid/api/reach`,
      secret: "whsec_" + Buffer.alloc(32, 3).toString("base64"),
    },
    { id: "tg", kind: "telegram" },
  ]

  function startReach(opts: { tgRefuse?: (c: TgCall) => string | undefined; missingAfterMs?: number; tgSlowAfterFirstMs?: number } = {}) {
    tg = fakeTelegram(opts.tgRefuse, opts.tgSlowAfterFirstMs)
    hook = fakeWebhook(() => new Response(JSON.stringify({ status: "delivered" }), { status: 200 }))
    bridge = createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [OWNER],
      fetchImpl: tg.fetchImpl,
      announceOnRequested: false,
    })
    bridge.start()
    const { adapters } = createReachRoute(routeEntries, {
      telegramBridge: bridge,
      telegramAlias: "default",
      fetchImpl: hook.fetchImpl,
    })
    const delivery = createApprovalRouterDelivery({
      engine,
      sessions,
      route: routeEntries,
      loadConfig: async () => configObj as unknown as AgentprotoConfig,
      onError: err => logs.push(`reach: ${String(err)}`),
    })
    router = createReachRouter({
      events: bus,
      engine,
      route: adapters,
      log: line => logs.push(line),
      ...delivery,
      ...(opts.missingAfterMs !== undefined ? { missingAfterMs: opts.missingAfterMs, watchdogIntervalMs: 10 } : {}),
    })
    router.start()
    return router
  }

  const request = (approver?: "agent" | "any"): ApprovalRecord =>
    engine.request(
      {
        kind: "app-tool:crm/send_mail",
        target: "app:crm/send_mail",
        title: "Send the quote",
        preview: { summary: "Send the filled quote" },
        payload: { requestId: "req_1" },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        ...(approver !== undefined ? { approver } : {}),
      },
      { sessionId: "sess_emploi" },
    )

  const receipts = (id: string) => engine.listReachReceipts(id)

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approval-delivery-"))
    bus = createSessionEventBus()
    events = []
    logs = []
    inbox = []
    bus.onAny(e => events.push(e))
    engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: bus,
      channels: [UI_CARD_CHANNEL, "telegram"],
      resolveDelegation: configDelegationResolver(() => Promise.resolve(configObj as unknown as AgentprotoConfig)),
    })
    configObj = {}
    router = undefined
  })

  afterEach(() => {
    router?.stop()
    bridge?.stop()
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it("a first step with no power moves on during the routing of the opening: the owner is announced once, the move is not lost", async () => {
    const r = startReach()
    const record = engine.request(
      {
        kind: "app-tool:crm/send_mail",
        target: "app:crm/send_mail",
        title: "Send the quote",
        preview: {},
        payload: { requestId: "req_2" },
        facts: { responders: [{ who: "operator://accountant" }, { who: "owner" }] },
      },
      { sessionId: "sess_emploi" },
    )
    expect(r).toBe(router)
    await until(() => engine.get(record.id)?.pendingResponder === "owner")
    await until(() => receipts(record.id).some(x => x.adapterId !== "delegate" && x.status === "delivered"))
    await new Promise(res => setTimeout(res, 50))
    const owner = receipts(record.id).filter(x => x.adapterId !== "delegate" && x.status === "delivered")
    expect(owner).toHaveLength(1)
    expect(hook.calls.length + tg.calls.filter(c => c.method === "sendMessage").length).toBe(1)
  })

  it("a step the route loop handles itself is attempted once: a failed send gives one attempt and one reach:undelivered", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } } } }
    startReach({ tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined) })
    // The first step has no power: the request moves to the owner while the opening is being routed, and the owner's send fails.
    const record = engine.request(
      {
        kind: "app-tool:crm/send_mail",
        target: "app:crm/send_mail",
        title: "Send the quote",
        preview: {},
        payload: { requestId: "req_5" },
        facts: { responders: [{ who: "operator://x" }, { who: "owner" }] },
      },
      { sessionId: "sess_emploi" },
    )
    await until(() => events.some(e => e.type === "reach:undelivered"))
    await new Promise(res => setTimeout(res, 150))
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(1)
    expect(events.filter(e => e.type === "reach:undelivered")).toHaveLength(1)
    expect(receipts(record.id).filter(x => x.adapterId === "tg")).toHaveLength(1)
  })

  /** An owner step with a short delay then a named operator, the owner not reached: the watchdog's slow send is running when the step changes. */
  const slowWatchdog = (line: Record<string, unknown>) => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": line } }, grants: [grantFor("accountant", "app:crm/send_mail")] } }
    const r = startReach({ tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined), missingAfterMs: 20, tgSlowAfterFirstMs: 250 })
    const record = engine.request(
      {
        kind: "app-tool:crm/send_mail",
        target: "app:crm/send_mail",
        title: "Send the quote",
        preview: {},
        payload: { requestId: "req_3" },
        facts: { responders: [{ who: "owner", timeoutMs: 120 }, { who: "operator://accountant" }] },
      },
      { sessionId: "sess_emploi" },
    )
    return { r, record }
  }

  it("a step that changes during the watchdog's send is still announced to the next responder", async () => {
    const { record } = slowWatchdog(routingLine(["tg"]))
    await until(() => engine.get(record.id)?.pendingResponder === "operator://accountant")
    await until(() => inbox.some(m => m.to === "sess_delegate"))
    expect(inbox.filter(m => m.to === "sess_delegate")).toHaveLength(1)
  })

  it("a step that changes during a re-presentation is announced to the next responder once it ends", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } }, grants: [grantFor("accountant", "app:crm/send_mail")] } }
    const r = startReach({ tgSlowAfterFirstMs: 250 })
    const record = engine.request(
      {
        kind: "app-tool:crm/send_mail",
        target: "app:crm/send_mail",
        title: "Send the quote",
        preview: {},
        payload: { requestId: "req_4" },
        facts: { responders: [{ who: "owner", timeoutMs: 120 }, { who: "operator://accountant" }] },
      },
      { sessionId: "sess_emploi" },
    )
    await until(() => tg.calls.filter(c => c.method === "sendMessage").length === 1)
    // The reminder's send is slow: the owner's delay lapses while it runs.
    const reminder = r.represent(record.id, { ordinal: 2, reminder: "r" })
    await until(() => engine.get(record.id)?.pendingResponder === "operator://accountant")
    await reminder
    await until(() => inbox.some(m => m.to === "sess_delegate"))
    expect(inbox.filter(m => m.to === "sess_delegate")).toHaveLength(1)
  })

  it("onUndelivered deny does not refuse a request that moved to another responder during the watchdog's send", async () => {
    const { record } = slowWatchdog({ channels: ["tg"], onUndelivered: "deny" })
    await until(() => engine.get(record.id)?.pendingResponder === "operator://accountant")
    await until(() => events.some(e => e.type === "reach:undelivered" && e.trigger === "watchdog"))
    await new Promise(res => setTimeout(res, 100))
    expect(engine.get(record.id)?.status).toBe("pending")
  })

  it("an approval whose line names a channel is announced there, and nowhere else", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } } } }
    const r = startReach()
    const record = request()
    await r.route(record.id)
    expect(hook.calls).toHaveLength(0)
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(1)
    expect(receipts(record.id)).toEqual([expect.objectContaining({ adapterId: "tg", status: "delivered", trigger: "route" })])
    expect(events.some(e => e.type === "reach:undelivered")).toBe(false)
  })

  it("a line with no channel is the session chat surface only: nothing is sent, no undelivered, still pending", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine([]) } } } }
    const r = startReach()
    const record = request()
    await r.route(record.id)

    expect(hook.calls).toHaveLength(0)
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(0)
    expect(receipts(record.id)).toEqual([])
    expect(events.some(e => e.type === "reach:undelivered")).toBe(false)
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("an approval with no line falls back to the whole owner route", async () => {
    configObj = { approvals: { routing: { owner: { "app:other/*": routingLine(["tg"]) } } } }
    const r = startReach()
    const record = request()
    await r.route(record.id)

    expect(hook.calls).toHaveLength(1)
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(0)
  })

  it("a down channel leaves the request pending and emits reach:undelivered", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } } } }
    const r = startReach({ tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined) })
    const record = request()
    await r.route(record.id)

    expect(events.find(e => e.type === "reach:undelivered")).toMatchObject({
      approvalId: record.id,
      trigger: "route",
      attempts: [{ adapterId: "tg", status: "failed", reason: "telegram-send-failed" }],
    })
    expect(logs).toContain(`reach: undelivered ${record.id}`)
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("onUndelivered deny refuses the approval once no channel acknowledged past the floor", async () => {
    configObj = {
      approvals: { routing: { owner: { "app:crm/send_mail": { channels: ["tg"], onUndelivered: "deny" } } } },
    }
    const r = startReach({
      tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined),
      missingAfterMs: 30,
    })
    const record = request()
    await r.route(record.id)
    expect(engine.get(record.id)!.status).toBe("pending")

    await until(() => engine.get(record.id)!.status === "denied")
    const final = engine.get(record.id)!
    expect(final.decision).toMatchObject({ decision: "denied", channel: "undelivered" })
    // The decided event comes after the audit event, like every decide path.
    await until(() => events.some(e => e.type === "approval:decided"))
    expect(events.some(e => e.type === "approval:decided")).toBe(true)
  })

  it("onUndelivered wait (the default) keeps it pending past the floor", async () => {
    configObj = { approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } } } }
    const r = startReach({
      tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined),
      missingAfterMs: 30,
    })
    const record = request()
    await r.route(record.id)
    await until(() => events.some(e => e.type === "reach:undelivered" && e.trigger === "watchdog"))
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("approver any with a delegate already reached is not denied by the deny line: the first decision wins", async () => {
    configObj = {
      approvals: {
        routing: { owner: { "app:crm/send_mail": { channels: ["tg"], onUndelivered: "deny" } } },
        grants: [grantFor("accountant", "app:crm/send_mail")],
      },
    }
    const r = startReach({
      tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined),
      missingAfterMs: 30,
    })
    const record = request("any")
    await r.route(record.id)
    expect(inbox.map(m => m.to)).toEqual(["sess_delegate"])

    await until(() => events.some(e => e.type === "reach:undelivered" && e.trigger === "watchdog"))
    // A delegate received the ask: either may answer, so the deny waits.
    expect(engine.get(record.id)!.status).toBe("pending")

    // The delegate still decides, and its decision wins.
    const decided = await engine.decideByDelegate(record.id, { operator: "operator:accountant" }, "approve")
    expect(decided.status).toBe("approved")
  })

  it("approver agent sends nothing over a channel and delivers to the qualifying delegate session only", async () => {
    configObj = {
      approvals: {
        routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } },
        grants: [grantFor("accountant", "app:crm/send_mail")],
      },
    }
    const r = startReach()
    const record = request("agent")
    await r.route(record.id)

    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(0)
    expect(hook.calls).toHaveLength(0)
    expect(inbox.map(m => m.to)).toEqual(["sess_delegate"])
    expect(inbox[0]!.text).toContain(record.id)
    expect(receipts(record.id)).toEqual([
      expect.objectContaining({ adapterId: "delegate", kind: "delegate", status: "delivered", trigger: "route" }),
    ])
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("approver agent with no reachable delegate sends nothing and stays pending", async () => {
    configObj = {
      approvals: { routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } } },
    }
    const r = startReach()
    const record = request("agent")
    await r.route(record.id)

    expect(tg.calls).toHaveLength(0)
    expect(hook.calls).toHaveLength(0)
    expect(inbox).toEqual([])
    expect(receipts(record.id)).toEqual([expect.objectContaining({ adapterId: "delegate", status: "undelivered", reason: "no-delegate" })])
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("approver any announces to the humans and delivers to the delegates, and the card closes on the decision", async () => {
    configObj = {
      approvals: {
        routing: { owner: { "app:crm/send_mail": routingLine(["tg"]) } },
        grants: [grantFor("accountant", "app:crm/send_mail")],
      },
    }
    const r = startReach()
    const record = request("any")
    await r.route(record.id)

    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(1)
    expect(inbox.map(m => m.to)).toEqual(["sess_delegate"])

    // The first decision wins and the Telegram card is closed on it.
    await engine.decideByChannel(record.id, "approve", "telegram", { ipAddress: "t", userAgent: "t" })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    expect(engine.get(record.id)!.decision?.decision).toBe("approved")
  })

  it("a delegate message and the deny policy never make the delivery more permissive", async () => {
    configObj = {
      approvals: {
        routing: { owner: { "app:crm/send_mail": { channels: ["tg"], onUndelivered: "deny" } } },
        grants: [grantFor("accountant", "app:other/*")],
      },
    }
    const r = startReach({
      tgRefuse: c => (c.method === "sendMessage" ? "Bad Request: chat not found" : undefined),
      missingAfterMs: 30,
    })
    const record = request("agent")
    await r.route(record.id)

    // No channel send ever, and the deny policy is channel-scoped: an agent
    // approval waits for a delegate, then expires.
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(0)
    expect(inbox).toEqual([])
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(engine.get(record.id)!.status).toBe("pending")
  })
})

describe("createApprovalDeliveryHost: delegate delivery", () => {
  it("reads the live grants per call, so a revoked one stops the next delivery", async () => {
    const inbox: Array<{ to: string }> = []
    const sessions: ApprovalDeliverySessions = {
      list: () => [
        { id: "sess_d", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: true },
        { id: "sess_origin", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: true },
        { id: "sess_other", kind: "agent-cli", status: "running", alive: true, operator: "operator:other", operatorProved: true },
      ],
      sendMessage: async message => {
        inbox.push({ to: message.to })
        return {}
      },
    }
    let grants: unknown[] = [
      { principal: "operator://accountant", ttl_seconds: 3600, granted_at: new Date().toISOString(), actions: [{ action: "approval:decide", scope: "app:crm/*" }] },
    ]
    const configObj = { approvals: { grants } } as unknown as AgentprotoConfig
    const host = createApprovalDeliveryHost({
      sessions,
      resolveDelegation: configDelegationResolver(() => Promise.resolve(configObj)),
    })
    const record = {
      id: "apr_1",
      kind: "app-tool:crm/send_mail",
      title: "t",
      preview: {},
      payloadHash: "h",
      status: "pending",
      requestedBy: { operator: true },
      channels: [],
      requestedAt: new Date().toISOString(),
      approver: "agent",
      target: "app:crm/send_mail",
    } as ApprovalRecord
    record.approverOperator = "operator:accountant"
    record.originSessionId = "sess_origin"
    expect(await host.deliverToDelegates(record)).toEqual(["sess_d"])
    grants = []
    ;(configObj.approvals as { grants: unknown[] }).grants = grants
    expect(await host.deliverToDelegates(record)).toEqual([])
    expect(inbox.map(m => m.to)).toEqual(["sess_d"])
  })

  it("never delivers a request to its origin session nor to a session of its origin operator", async () => {
    const sent: string[] = []
    const sessions: ApprovalDeliverySessions = {
      list: () => [
        { id: "sess_origin", kind: "agent-cli", status: "running", alive: true, operator: "operator:brain", operatorProved: true },
        { id: "sess_relay", kind: "agent-cli", status: "running", alive: true, operator: "operator:brain", operatorProved: true },
        { id: "sess_other", kind: "agent-cli", status: "running", alive: true, operator: "operator:peer", operatorProved: true },
      ],
      sendMessage: async message => {
        sent.push(message.to)
        return {}
      },
    }
    const host = createApprovalDeliveryHost({ sessions, resolveDelegation: async () => ({ id: "grants[0]" }) })
    const record = {
      id: "apr_1",
      kind: "action:pull-request:merge",
      title: "t",
      preview: {},
      payloadHash: "h",
      status: "pending",
      requestedBy: { sessionId: "sess_origin" },
      channels: [],
      requestedAt: new Date().toISOString(),
      approver: "agent",
      target: "action:pull-request:merge",
      originSessionId: "sess_origin",
      originOperator: "operator:brain",
    } as ApprovalRecord
    expect(await host.deliverToDelegates(record)).toEqual(["sess_other"])
    expect(sent).toEqual(["sess_other"])
  })

  it("a delegate whose operator was not proved, or whose row predates the proof, is not told; a proved one beside it is, and the request stays open", async () => {
    const sent: string[] = []
    const sessions: ApprovalDeliverySessions = {
      list: () => [
        { id: "sess_unproved", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: false },
        { id: "sess_legacy", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant" },
        { id: "sess_proved", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: true },
      ],
      sendMessage: async message => {
        sent.push(message.to)
        return {}
      },
    }
    const host = createApprovalDeliveryHost({ sessions, resolveDelegation: async () => ({ id: "grants[0]" }) })
    const record = {
      id: "apr_1", kind: "app-tool:crm/send_mail", title: "t", preview: {}, payloadHash: "h", status: "pending",
      requestedBy: { operator: true }, channels: [], requestedAt: new Date().toISOString(), approver: "agent", target: "app:crm/send_mail",
    } as ApprovalRecord
    expect(await host.deliverToDelegates(record)).toEqual(["sess_proved"])
    expect(sent).toEqual(["sess_proved"])
    expect(record.status).toBe("pending")
    // With only unproved delegates alive, nobody is told and nothing is decided.
    sent.length = 0
    const only: ApprovalDeliverySessions = { ...sessions, list: () => sessions.list().filter(s => s.id !== "sess_proved") }
    expect(await createApprovalDeliveryHost({ sessions: only, resolveDelegation: async () => ({ id: "grants[0]" }) }).deliverToDelegates(record)).toEqual([])
    expect(sent).toEqual([])
    expect(record.status).toBe("pending")
  })

  it("a request whose approver is human is never delivered to a delegate", async () => {
    const sessions: ApprovalDeliverySessions = {
      list: () => [{ id: "sess_d", kind: "agent-cli", status: "running", alive: true, operator: "operator:accountant", operatorProved: true }],
      sendMessage: async () => {
        throw new Error("must not be called")
      },
    }
    const host = createApprovalDeliveryHost({ sessions, resolveDelegation: async () => ({ id: "grants[0]" }) })
    const record = {
      id: "apr_1",
      kind: "app-tool:crm/send_mail",
      title: "t",
      preview: {},
      payloadHash: "h",
      status: "pending",
      requestedBy: { operator: true },
      channels: [],
      requestedAt: new Date().toISOString(),
      target: "app:crm/send_mail",
    } as ApprovalRecord
    expect(await host.deliverToDelegates(record)).toEqual([])
  })
})

describe("createApprovalDeliveryHost: only the current responder is announced", () => {
  const live = (id: string, operator: string) => ({ id, kind: "agent-cli", status: "running", alive: true, operator, operatorProved: true })
  const sent: string[] = []
  const host = () =>
    createApprovalDeliveryHost({
      sessions: {
        list: () => [live("sess_a", "operator:editor"), live("sess_b", "operator:lead"), live("sess_c", "operator:other")],
        sendMessage: async message => {
          sent.push(message.to)
          return {}
        },
      },
      resolveDelegation: async () => ({ id: "g" }),
    })
  const record = (over: Partial<ApprovalRecord>): ApprovalRecord =>
    ({ id: "apr_1", kind: "action:demo:send", title: "t", preview: {}, payloadHash: "h", status: "pending", requestedBy: { operator: true }, channels: [], requestedAt: new Date().toISOString(), target: "action:demo:send", subjects: ["action:demo:other"], ...over }) as ApprovalRecord

  it("a named operator step reaches that operator only", async () => {
    sent.length = 0
    expect(await host().deliverToDelegates(record({ approver: "agent", pendingResponder: "operator://editor", approverOperator: "operator:editor" }))).toEqual(["sess_a"])
  })

  it("a group step reaches the members that have not consented, never the owner step or a member who did", async () => {
    sent.length = 0
    expect(await host().deliverToDelegates(record({ approver: "human", pendingResponders: ["owner", "operator://lead"] }))).toEqual(["sess_b"])
  })

  it("a step of the owner reaches no session", async () => {
    sent.length = 0
    expect(await host().deliverToDelegates(record({ approver: "human", pendingResponder: "owner" }))).toEqual([])
  })

  it("a delegate step reaches every delegate whose delegation covers the target and each subject", async () => {
    sent.length = 0
    const covers = createApprovalDeliveryHost({
      sessions: { list: () => [live("sess_a", "operator:editor"), live("sess_c", "operator:other")], sendMessage: async m => (sent.push(m.to), {}) },
      resolveDelegation: async (operator, target) => (operator === "operator:editor" || target === "action:demo:send" ? { id: "g" } : undefined),
    })
    expect(await covers.deliverToDelegates(record({ approver: "agent", pendingResponder: "delegate" }))).toEqual(["sess_a"])
  })
})
