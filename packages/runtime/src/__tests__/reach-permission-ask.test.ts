/**
 * The unified ask: a parked tool permission rides the same REACH route and the
 * same Telegram adapter as an approval, as a `permission:<id>` ask built by
 * the host (tool, session, input). A tap is handed to the permission judge
 * through `applyReachAnswer`; an adapter the host did not declare decides
 * nothing; and everything still fails closed. Isolated: a fake Telegram, no
 * real bot.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { ReachAdapter, ReachMessage } from "@agentproto/reach"
import { createPermissionTelegramBridge, type PermissionTelegramBridge } from "@agentproto/reach-telegram"

import {
  applyReachAnswer,
  buildPermissionReachMessage,
  createReachRouter,
  createTelegramReachAdapter,
  permissionDedupeKey,
  type ReachRouter,
} from "../reach/index.js"
import { parkHeld } from "./helpers/held-permission.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"

const CHAT = "4242"
const OWNER = "1001"
const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

function fakeTelegram() {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = []
  let id = 900
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) })
    return new Response(JSON.stringify({ ok: true, result: { message_id: id++ } }), { status: 200 })
  }) as typeof fetch
  return { fetchImpl, calls }
}

function tap(data: string, userId = OWNER) {
  return {
    update_id: 1,
    callback_query: { id: "cb", from: { id: Number(userId) }, message: { message_id: 900, chat: { id: Number(CHAT) } }, data },
  }
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("condition never became true")
}

describe("permission ask over REACH", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry
  let tg: ReturnType<typeof fakeTelegram>
  let bridge: PermissionTelegramBridge
  let router: ReachRouter
  let declared: string[]

  const judges = () => ({
    permissions: {
      channels: declared,
      listPendingPermissions: () => registry.listPendingPermissions(),
      respondPermission: (id: string, input: Parameters<SessionsRegistry["respondPermission"]>[1]) =>
        registry.respondPermission(id, input),
    },
  })

  async function park(toolName = "send_message") {
    const { pending, outcome } = await parkHeld(registry, {
      cwd: tmp,
      toolName,
      text: `Allow "${toolName}"?`,
      rawInput: { alias: "agentpush", toolName, args: { to: "marie", text: "Bonjour" } },
    })
    return { pending, outcome }
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "reach-perm-ask-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    tg = fakeTelegram()
    declared = ["telegram"]
    bridge = createPermissionTelegramBridge({
      events: bus,
      registry,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [OWNER],
      fetchImpl: tg.fetchImpl,
      announceOnRequested: false,
      answer: async (permissionId, t) => {
        const result = await applyReachAnswer(
          judges(),
          { channel: "telegram" },
          { dedupeKey: permissionDedupeKey(permissionId), option: t.optionId, actor: { ...t.actor } },
        )
        return { ok: result.ok }
      },
    })
    bridge.start()
    const adapter = createTelegramReachAdapter({ id: "tg", permissionBridge: () => bridge })
    router = createReachRouter({
      events: bus,
      engine: { get: () => undefined, list: () => [], listReachReceipts: () => [], appendReachReceipt: () => {} },
      route: [adapter],
      log: () => {},
      permissions: { listPendingPermissions: () => registry.listPendingPermissions(), tools: ["send_message"] },
    })
    router.start()
  })
  afterEach(() => {
    router.stop()
    bridge.stop()
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("the host builds the ask: ref is the permission id, preview names tool, session and input", async () => {
    const { pending } = await park()
    const message = buildPermissionReachMessage(pending)!
    expect(message.intent).toBe("ask")
    expect(message.dedupeKey).toBe(permissionDedupeKey(pending.id))
    expect(message.ask).toEqual({ ref: pending.id, options: pending.options.map(o => o.optionId) })
    expect(message.summary).toContain("send_message")
    const text = JSON.stringify(message.sections)
    expect(text).toContain(pending.sessionId)
    expect(text).toContain("Bonjour")
  })

  it("a structured question is not an authorization and gets no ask", async () => {
    const { pending } = await park()
    expect(buildPermissionReachMessage({ ...pending, question: { prompt: "Which?", choices: [{ optionId: "a", label: "A" }], allowFreeText: false } })).toBeUndefined()
  })

  it("a parked permission is shown on Telegram through the REACH route, and a tap allows it via the judge", async () => {
    const { pending, outcome } = await park()
    await until(() => tg.calls.some(c => c.method === "sendMessage"))
    const sent = tg.calls.find(c => c.method === "sendMessage")!
    expect(String(sent.body.text)).toContain("send_message")
    expect(String(sent.body.text)).toContain("Bonjour")
    const data = JSON.stringify(sent.body.reply_markup)
    const callback = /perm:[0-9a-f]+:a/.exec(data)![0]
    await bridge.handleUpdate(tap(callback))
    await expect(outcome).resolves.toMatchObject({ decision: "approve", optionId: "allow_once" })
    expect(registry.listPendingPermissions().find(p => p.id === pending.id)).toBeUndefined()
  })

  it("an adapter the host did not declare cannot decide: the tap is refused, the permission stays parked", async () => {
    declared = ["signal"]
    const { pending, outcome } = await park()
    await until(() => tg.calls.some(c => c.method === "sendMessage"))
    const sent = tg.calls.find(c => c.method === "sendMessage")!
    const callback = /perm:[0-9a-f]+:a/.exec(JSON.stringify(sent.body.reply_markup))![0]
    await bridge.handleUpdate(tap(callback))
    expect(registry.listPendingPermissions().find(p => p.id === pending.id)).toBeDefined()
    // Fail closed: it still answers its own judge, and the denial is what lands.
    await registry.respondPermission(pending.id, { decision: "deny", optionId: "reject_once" })
    await expect(outcome).resolves.toMatchObject({ decision: "deny" })
  })

  it("a tap from a user who is not allowed decides nothing", async () => {
    const { pending } = await park()
    await until(() => tg.calls.some(c => c.method === "sendMessage"))
    const sent = tg.calls.find(c => c.method === "sendMessage")!
    const callback = /perm:[0-9a-f]+:a/.exec(JSON.stringify(sent.body.reply_markup))![0]
    await bridge.handleUpdate(tap(callback, "9999"))
    expect(registry.listPendingPermissions().find(p => p.id === pending.id)).toBeDefined()
  })

  it("a refused answer keeps the card: the permission is still pending, the human can retry", async () => {
    declared = ["signal"]
    const { pending } = await park()
    await until(() => tg.calls.some(c => c.method === "sendMessage"))
    const sent = tg.calls.find(c => c.method === "sendMessage")!
    const callback = /perm:[0-9a-f]+:a/.exec(JSON.stringify(sent.body.reply_markup))![0]
    await bridge.handleUpdate(tap(callback))
    expect(tg.calls.some(c => c.method === "editMessageText")).toBe(false)
    declared = ["telegram"]
    await bridge.handleUpdate(tap(callback))
    expect(registry.listPendingPermissions().find(p => p.id === pending.id)).toBeUndefined()
  })

  it("a tool outside the host's list is not announced", async () => {
    await park("other_tool")
    await new Promise(r => setTimeout(r, 40))
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(0)
  })

  it("the router hands the same ask to every adapter of the route, in order, until one acknowledges", async () => {
    const seen: ReachMessage[] = []
    const refusing: ReachAdapter = {
      id: "first",
      kind: "webhook",
      capabilities: { maxChars: 1, actions: 0, files: false, link: false, defers: false, retracts: false, identity: false },
      send: async m => {
        seen.push(m)
        return { status: "undelivered", reason: "down", adapterId: "first", at: new Date().toISOString() }
      },
    }
    const second = createTelegramReachAdapter({ id: "tg2", permissionBridge: () => bridge })
    const r2 = createReachRouter({
      events: createSessionEventBus(),
      engine: { get: () => undefined, list: () => [], listReachReceipts: () => [], appendReachReceipt: () => {} },
      route: [refusing, second],
      log: () => {},
      permissions: { listPendingPermissions: () => registry.listPendingPermissions(), tools: ["send_message"] },
    })
    const { pending } = await park()
    await r2.routePermission(pending.id)
    expect(seen[0]?.dedupeKey).toBe(permissionDedupeKey(pending.id))
    expect(tg.calls.some(c => c.method === "sendMessage")).toBe(true)
  })
})
