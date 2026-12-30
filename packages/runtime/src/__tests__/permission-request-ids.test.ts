/**
 * One answer is for one request. Two drivers may use the same request id; the daemon gives each request its own: whichever
 * way the answer comes in (the tool, the Telegram button, the approval card), it reaches the request it was given for,
 * and a card or a button that outlived its request answers nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { createPermissionTelegramBridge } from "@agentproto/reach-telegram"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { createHarnessRequests, type HarnessRequests, type HarnessRequestsEngine } from "../approvals/harness-requests/requests.js"
import { installHarnessRequests } from "../approvals/harness-requests/installed.js"
import { watchResolutions } from "../approvals/harness-requests/wire.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { createEventRing } from "../event-ring.js"
import { registerOrchestrationTools } from "../orchestration/orchestration-tools.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { takeDriverRequestId, withDaemonRequestId } from "../sessions/request-ids.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { parkHeld } from "./helpers/held-permission.js"

const ID = "perm_1"
const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
const CHAT = "4242"
const USER = "1001"
const APPROVED = { decision: "approve", optionId: "allow_once" }

let tmp: string
let bus: SessionEventBus
let registry: SessionsRegistry

/** The other session's request is untouched: still held, still answerable. */
const stillHeld = async (held: { sessionId: string; outcome: Promise<unknown> }): Promise<void> => {
  await settle()
  expect(registry.listPendingPermissions().map(p => p.sessionId)).toEqual([held.sessionId])
  await expect(Promise.race([held.outcome, Promise.resolve("held")])).resolves.toBe("held")
}
const settle = () => new Promise(r => setTimeout(r, 40))
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error(`never became true: ${what}`)
}
const park = (path: string) =>
  parkHeld(registry, { cwd: tmp, harness: "claude", toolName: "Write", rawInput: { path }, requestId: ID, label: path })

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "request-ids-"))
  mkdirSync(join(tmp, "s"))
  bus = createSessionEventBus()
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
})
afterEach(() => {
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("the tool", () => {
  it("a yes reaches the request it names; the other session's stays held", async () => {
    const first = await park("first")
    const second = await park("second")
    const server = new McpServer({ name: "ids", version: "0.0.0" })
    registerOrchestrationTools(server, { registry, sessionEvents: bus, eventRing: createEventRing() })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "ids-client", version: "0.0.0" })
    await client.connect(ct)

    await client.callTool({ name: "permissions_respond", arguments: { id: ID, decision: "approve" } })
    expect(registry.listPendingPermissions()).toHaveLength(2) // the driver's id names nothing here
    await client.callTool({ name: "permissions_respond", arguments: { id: first.pending.id, decision: "approve" } })
    await expect(first.outcome).resolves.toEqual(APPROVED)
    await stillHeld(second)
    await client.close()
  })
})

describe("the Telegram button", () => {
  const calls: Array<{ method: string; body: Record<string, any> }> = []
  const bridge = () =>
    createPermissionTelegramBridge({
      events: bus,
      registry,
      telegramCreds: { read: async () => ({ token: "T" }) },
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [USER],
      tools: ["Write"],
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) })
        return new Response(JSON.stringify({ ok: true, result: { message_id: 500 } }), { status: 200, headers: { "content-type": "application/json" } })
      }) as typeof fetch,
    })
  const allowButton = (): string => calls.find(c => c.method === "sendMessage")!.body.reply_markup.inline_keyboard.flat()[0].callback_data
  const tap = (data: string) => ({ update_id: 9, callback_query: { id: "cb", from: { id: Number(USER) }, message: { message_id: 500, chat: { id: Number(CHAT) } }, data } })
  beforeEach(() => { calls.length = 0 })

  it("a tap reaches the request the message shows, never another session's", async () => {
    const b = bridge()
    b.start()
    const first = await park("first")
    await until(() => calls.length > 0, "the message")
    const second = await park("second")
    await b.handleUpdate(tap(allowButton()))
    await expect(first.outcome).resolves.toEqual(APPROVED)
    await stillHeld(second)
    b.stop()
  })

  it("a button sent before a restart answers nothing, even when the id is held again", async () => {
    const before = bridge()
    before.start()
    await park("before")
    await until(() => calls.length > 0, "the message")
    const old = allowButton()
    before.stop()
    registry.shutdown()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })

    const after = bridge()
    after.start()
    const now = await park("after")
    await after.handleUpdate(tap(old))
    await settle()
    expect(registry.listPendingPermissions().map(p => p.sessionId)).toEqual([now.sessionId])
    after.stop()
  })
})

describe("the approval card", () => {
  let engine: ApprovalsEngine
  let requests: HarnessRequests
  const cards = () => engine.list().filter(r => r.target === "harness:claude/Write")
  const open = (): void => {
    engine = createApprovalsEngine({
      homeDir: join(tmp, "approvals"),
      sessionEvents: bus,
      channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
      owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    })
    installCallGate(createCallGate({
      loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { "harness:claude/Write": "ask" } } }), unsealed: { state: "absent" } }, sealMissing: false }),
      chainOf: () => ({ agent: {}, launchers: [] }),
      attestedOperatorOf: () => undefined,
      findApprovalForCall: q => engine.findApprovalForCall(q),
      consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
    }))
    requests = createHarnessRequests({ engine: engine as unknown as HarnessRequestsEngine })
    installHarnessRequests(requests)
    watchResolutions(bus, requests)
  }
  beforeEach(open)
  afterEach(() => {
    installCallGate(undefined)
    installHarnessRequests(undefined)
    engine.dispose()
  })

  it("a yes on the first session's card reaches that session, never the other one", async () => {
    const first = await park("first")
    await until(() => cards().length === 1, "the first card")
    const card = cards()[0]!.id
    const second = await park("second")
    await until(() => cards().length === 2, "the second request's own card")
    await engine.decideByChannel(card, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(first.outcome).resolves.toEqual(APPROVED)
    await stillHeld(second)
  })

  it("a card left open by a restart is refused and never applied to a request that holds the same id", async () => {
    await park("before")
    await until(() => cards().length === 1, "the card")
    const old = cards()[0]!.id
    engine.dispose()
    registry.shutdown()
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    open()

    const now = await park("after")
    await until(() => cards().some(r => r.id !== old), "the new request's own card")
    await requests.sweepLeftovers()
    expect(engine.get(old)?.status).toBe("cancelled")
    await expect(engine.decideByChannel(old, "approve", WEB_CLICK_CHANNEL, OWNER)).rejects.toThrow()
    await settle()
    expect(registry.listPendingPermissions().map(p => p.sessionId)).toEqual([now.sessionId])
  })
})

describe("withDaemonRequestId", () => {
  const ask = { kind: "agent-prompt", toolCallId: ID }

  it("gives every request its own id, in one session or two, and keeps the driver's to answer it once", () => {
    const [a, b] = [{}, {}]
    const ids = [withDaemonRequestId(a, ask), withDaemonRequestId(a, ask), withDaemonRequestId(b, ask)].map(e => e.toolCallId!)
    expect(new Set(ids).size).toBe(3)
    for (const id of ids) expect(id).toMatch(/^perm_[0-9a-f-]{36}$/)
    expect(takeDriverRequestId(b, ids[1]!)).toBe(ids[1]) // another session's request is not one of its own
    expect(takeDriverRequestId(a, ids[1]!)).toBe(ID)
    expect(takeDriverRequestId(a, ids[1]!)).toBe(ids[1])
  })

  it("an answer to an earlier request never reaches the later one a driver gave the same id", () => {
    const a = {}
    const [earlier, later] = [withDaemonRequestId(a, ask).toolCallId!, withDaemonRequestId(a, ask).toolCallId!]
    expect(takeDriverRequestId(a, earlier)).toBe(earlier) // an id the driver does not know
    expect(takeDriverRequestId(a, later)).toBe(ID)
  })

  it("a driver's own report that a request was answered carries the id that request was given", () => {
    const a = {}
    const asked = withDaemonRequestId(a, ask)
    expect(withDaemonRequestId(a, { kind: "permission-resolved", toolCallId: ID }).toolCallId).toBe(asked.toolCallId)
  })

  it("leaves every other event, and a request without an id, as it is", () => {
    for (const evt of [{ kind: "tool-call", toolCallId: ID }, { kind: "agent-prompt" }, { kind: "permission-resolved", toolCallId: "unknown" }]) {
      expect(withDaemonRequestId({}, evt)).toBe(evt)
    }
  })
})
