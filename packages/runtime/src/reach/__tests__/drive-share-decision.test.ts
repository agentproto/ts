import { describe, it, expect, vi } from "vitest"
import { createApprovalTelegramBridge } from "@agentproto/reach-telegram"
import { createApprovalsEngine } from "../../approvals/engine.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { ownerProofFromHumans } from "../../approvals/owner-proof.js"
import { applyReachAnswer } from "../answer.js"
import { newOperationId } from "../../approvals/request-intake/index.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const OWNER = "owner-1"
const CHANNEL = "telegram"

function mkEngine() {
  const dir = mkdtempSync(join(tmpdir(), "appr-drive-"))
  const sessionEvents = createSessionEventBus()
  const engine = createApprovalsEngine({
    homeDir: dir,
    sessionEvents,
    channels: [CHANNEL],
    owner: ownerProofFromHumans([OWNER], CHANNEL),
  })
  return { engine, dir, sessionEvents }
}

function makeRecord(engine: ReturnType<typeof mkEngine>["engine"]) {
  return engine.request({
    kind: "mcp-input-required",
    target: "mcp:drive/share_file",
    title: "Approve Google Drive share",
    preview: {
      act: "Google Drive share request\nTarget (file or folder id): file-9\nPerson: person@example.com\nRole: writer\nExpiration: 2027-01-02T00:00:00Z",
      serviceText: "Confirm sharing on example.com",
    },
    payload: { relay: "drive-share", argsHash: "abc" },
    channels: [CHANNEL],
    intake: { personal: true, operationId: newOperationId() },
  }, { sessionId: "sess_caller" })
}

describe("drive share decision (Telegram)", () => {
  it("accepts_only_the_declared_owner_on_telegram", async () => {
    const { engine, dir } = mkEngine()
    const record = makeRecord(engine)

    // non-owner on telegram cannot decide
    const nonOwner = await applyReachAnswer(
      { approvals: { engine } },
      { channel: CHANNEL },
      { dedupeKey: `approval:${record.id}`, option: "approve", actor: { kind: "chat-member", id: "someone-else", verifiedBy: "telegram" } },
    )
    expect(nonOwner.ok).toBe(false)
    expect(engine.get(record.id)?.status).toBe("pending")

    // an HTTP token surface / agent / delegate cannot decide a personal telegram-only card
    for (const surface of [{ channel: "http" }, { channel: "agent" }, { channel: "delegate" }]) {
      const res = await applyReachAnswer(
        { approvals: { engine } },
        surface as any,
        { dedupeKey: `approval:${record.id}`, option: "approve", actor: { kind: "chat-member", id: OWNER, verifiedBy: "telegram" } },
      )
      expect(res.ok).toBe(false)
      expect(engine.get(record.id)?.status).toBe("pending")
    }

    // declared owner on telegram decides via reach/answer.ts
    const ok = await applyReachAnswer(
      { approvals: { engine } },
      { channel: CHANNEL },
      { dedupeKey: `approval:${record.id}`, option: "approve", actor: { kind: "chat-member", id: OWNER, verifiedBy: "telegram" } },
    )
    expect(ok.ok).toBe(true)
    expect(engine.get(record.id)?.status).toBe("approved")

    rmSync(dir, { recursive: true, force: true })
  })

  it("service_text_is_sent_inside_a_pre_entity_without_links", async () => {
    const { engine, dir, sessionEvents } = mkEngine()
    const record = makeRecord(engine)
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = vi.fn(async (url: string, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") })
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) } as any
    })
    const bridge = createApprovalTelegramBridge({
      engine,
      events: sessionEvents,
      telegramCreds: { read: async () => ({ token: "tok" }) } as any,
      alias: "default",
      chatId: "100",
      allowedUserIds: [OWNER],
      ownerUserIds: [OWNER],
      fetchImpl: fetchImpl as any,
    })
    await bridge.announce(record.id)
    const send = calls.find(c => c.url.includes("sendMessage"))
    expect(send).toBeTruthy()
    const body = send!.body
    expect(body.parse_mode).toBeUndefined()
    expect(body.link_preview_options).toEqual({ is_disabled: true })
    const pre = (body.entities as any[]).find((e: any) => e.type === "pre")
    expect(pre).toBeTruthy()
    const text: string = body.text
    expect(text.slice(pre.offset, pre.offset + pre.length)).toBe("Confirm sharing on example.com")
    // Closing the card edits the message: the service text stays in its pre entity, with no preview.
    await bridge.supersede(record.id)
    const edit = calls.find(c => c.url.includes("editMessageText"))!.body
    expect(edit.parse_mode).toBeUndefined()
    expect(edit.entities).toEqual([{ type: "pre", offset: pre.offset, length: pre.length }])
    expect(edit.link_preview_options).toEqual({ is_disabled: true })
    rmSync(dir, { recursive: true, force: true })
  })

  it("renders_full_act_and_separate_service_text_on_telegram", async () => {
    const { engine, dir, sessionEvents } = mkEngine()
    const record = makeRecord(engine)
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = vi.fn(async (url: string, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") })
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) } as any
    })
    const bridge = createApprovalTelegramBridge({
      engine,
      events: sessionEvents,
      telegramCreds: { read: async () => ({ token: "tok" }) } as any,
      alias: "default",
      chatId: "100",
      allowedUserIds: [OWNER],
      ownerUserIds: [OWNER],
      fetchImpl: fetchImpl as any,
    })
    await bridge.announce(record.id)
    const send = calls.find(c => c.url.includes("sendMessage"))
    expect(send).toBeTruthy()
    const text: string = send!.body.text
    expect(text).toContain("Google Drive share request")
    expect(text).toContain("Target (file or folder id): file-9")
    expect(text).toContain("Person: person@example.com")
    expect(text).toContain("Role: writer")
    expect(text).toContain("Expiration: 2027-01-02T00:00:00Z")
    expect(text).toContain("Service question:")
    expect(text).toContain("Confirm sharing on example.com")
    // service text is separate from act (after label)
    const idx = text.indexOf("Service question:")
    expect(idx).toBeGreaterThan(text.indexOf("Expiration:"))
    rmSync(dir, { recursive: true, force: true })
  })
})
