/**
 * The daemon's wiring of the Telegram bridges, which live in
 * `@agentproto/reach-telegram` since the extraction: the host passes its real
 * engine, event bus, credential store and page-URL builder through the
 * adapter's seams, and the compile-time check plus this end-to-end pair is
 * what proves the seams still match the host. The suites that moved with the
 * code live in the adapter package; these are the host-side contracts.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { createApprovalTelegramBridge } from "@agentproto/reach-telegram"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { buildApprovalUrl } from "../mcp-modern/human-gate.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"

const CHAT = "4242"
const JEREMY = "1001"

function fakeTelegram(): { fetchImpl: typeof fetch; calls: Array<{ method: string; body: Record<string, unknown> }> } {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = []
  let nextMessageId = 700
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop()!
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    calls.push({ method, body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextMessageId++ } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("condition never became true")
}

describe("the Telegram bridges' wiring in index.ts", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8")

  it("logs the approval bridge's errors with the [approval-telegram-bridge] prefix", () => {
    const start = source.indexOf("createApprovalTelegramBridge({")
    expect(start).toBeGreaterThan(-1)
    const call = source.slice(start, source.indexOf("approvalTelegram?.start()", start))
    expect(call).toMatch(/onError:/)
    expect(call).toContain("[approval-telegram-bridge]")
  })

  it("passes the owner list from the same approvals.humanTelegramIds as the page route", () => {
    const start = source.indexOf("createApprovalTelegramBridge({")
    const call = source.slice(start, source.indexOf("approvalTelegram?.start()", start))
    expect(call).toMatch(/ownerUserIds:/)
    expect(call).toContain("ownerUserIds: approvalsHumanTelegramIds")
    // The page route receives that very variable, not a second reading of the config.
    expect(source).toMatch(/^\s+approvalsHumanTelegramIds,$/m)
  })

  it("hands the bridge one value per card, read from the page's settings at that moment", () => {
    const start = source.indexOf("createApprovalTelegramBridge({")
    const call = source.slice(start, source.indexOf("approvalTelegram?.start()", start))
    expect(call).toContain("pageUrl:")
    // The rule (which app's page, its address, whether it decides) lives in one module, and it is asked per card: the bridge is
    // not handed the settings the daemon saw at boot, which would keep naming a page the door has since stopped accepting.
    expect(call).toContain("currentCardPage(approvalId)")
    expect(call).toContain("withLegacyRefusal(")
    expect(call).not.toContain("cardPageUrl(daemonConfig.approvals")
    // And nothing here judges the page from a second, frozen reading: that boolean used to travel beside the address.
    expect(call).not.toMatch(/pageDecides:/)
  })

  it("reads both page settings through one reader, installed once for the whole daemon", () => {
    // One read, so the app a link must come from and the address a card carries cannot be judged on two different states.
    expect(source).toContain("installApprovalPageSettings(async () =>")
    expect(source).not.toContain("installApprovalPageApp(")
    expect(source).not.toContain("installApprovalPageDecides(")
  })


})

describe("the real engine behind the adapter's seams", () => {
  let home: string
  let bus: SessionEventBus
  let engine: ApprovalsEngine
  let tg: ReturnType<typeof fakeTelegram>

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approval-tg-wiring-"))
    bus = createSessionEventBus()
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"] })
    tg = fakeTelegram()
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  const makeBridge = () =>
    createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [JEREMY],
      pageUrl: (approvalId: string) => buildApprovalUrl("https://example.org/approvals", approvalId),
      fetchImpl: tg.fetchImpl,
    })

  const tap = (data: string, userId = JEREMY) => ({
    update_id: 9,
    callback_query: {
      id: "cb-1",
      from: { id: Number(userId) },
      message: { message_id: 700, chat: { id: Number(CHAT) } },
      data,
    },
  })

  it("a tap on a card decides through the declared channel, signs, and pins state the generic way", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = engine.request(
      { kind: "k", title: "t", preview: { summary: "s" }, payload: { a: 1 } },
      { sessionId: "sess_abc" },
    )
    await until(() => tg.calls.length > 0)
    // The generic adapter state, not a vendor-named file.
    const stateFile = join(home, record.id, "adapter-state.json")
    await until(() => existsSync(stateFile))
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({
      telegram: { messageId: 700 },
    })

    const button = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data?: string }>> })
      .inline_keyboard.flat()[0]!
    expect(await bridge.handleUpdate(tap(button.callback_data!))).toEqual({ handled: true })

    const decided = engine.get(record.id)!
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe("telegram")
    expect(decided.decision?.actorId).toBe(JEREMY)
    // The AIP-7 signature landed on the pinned payload.
    expect(decided.decision?.signaturePath).toBeTruthy()
    // Deciding closed the card and dropped its state.
    await until(() => !existsSync(stateFile))
    bridge.stop()
  })

  it("without the adapter channel enabled, the bridge has nothing to announce", async () => {
    const plain = createApprovalsEngine({ homeDir: home, sessionEvents: bus })
    const bridge = createApprovalTelegramBridge({
      events: bus,
      engine: plain,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [JEREMY],
      fetchImpl: tg.fetchImpl,
    })
    bridge.start()
    const record = plain.request(
      { kind: "k", title: "t", preview: { summary: "s" }, payload: { a: 1 } },
      { sessionId: "sess_abc" },
    )
    await new Promise(r => setTimeout(r, 30))
    expect(await bridge.announce(record.id)).toEqual({ posted: false, reason: "channel-not-listed" })
    expect(tg.calls).toHaveLength(0)
    expect(plain.enabledChannels).not.toContain("telegram")
    bridge.stop()
    plain.dispose()
  })
})
