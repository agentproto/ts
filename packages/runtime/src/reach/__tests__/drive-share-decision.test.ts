import { describe, it, expect, vi } from "vitest"
import { createApprovalTelegramBridge } from "@agentproto/reach-telegram"

function makeEngine(record: any) {
  const adapterStates = new Map<string, unknown>()
  return {
    get: (id: string) => (id === record.id ? record : undefined),
    list: () => [record],
    decideByChannel: vi.fn(async () => ({ ...record, status: "approved" })),
    putAdapterState: (_id: string, _adapter: string, state: unknown) => { adapterStates.set(_id, state) },
    getAdapterState: () => undefined,
    removeAdapterState: () => {},
    listAdapterStates: () => [],
  } as any
}

describe("drive share decision (Telegram)", () => {
  it("accepts_only_the_declared_owner_on_telegram", async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = vi.fn(async (url: string, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") })
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) } as any
    })
    const record = {
      id: "apr_1",
      kind: "mcp-input-required",
      status: "pending",
      title: "Approve Google Drive share",
      preview: { act: "Google Drive share request\nTarget (file or folder id): file-1\nPerson: a@example.com\nRole: reader\nExpiration: no expiration", serviceText: "A service asked to confirm" },
      channels: ["telegram"],
      requestedAt: new Date().toISOString(),
    }
    const engine = makeEngine(record)
    const bridge = createApprovalTelegramBridge({
      engine,
      telegramCreds: { read: async () => ({ token: "tok" }) } as any,
      alias: "default",
      chatId: "100",
      allowedUserIds: ["42"],
      ownerUserIds: ["42"],
      fetchImpl: fetchImpl as any,
    })
    await bridge.announce(record.id)
    expect(calls.length).toBeGreaterThan(0)
    // A decision from a different user must not be accepted.
    const handled = await bridge.handleUpdate({ callback_query: { id: "cb1", from: { id: 999 }, data: `approval:${record.id}:approve`, message: { message_id: 1, chat: { id: 100 } } } })
    // not the declared owner -> not handled as an approved action
    expect(engine.decideByChannel).not.toHaveBeenCalled()
    // either not handled or handled as rejected; the key assertion is no decision
    expect(handled.handled).toBe(false)
  })

  it("service_text_is_sent_inside_a_pre_entity_without_links", async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = vi.fn(async (url: string, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") })
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) } as any
    })
    const record = {
      id: "apr_2",
      kind: "mcp-input-required",
      status: "pending",
      title: "Approve Google Drive share",
      preview: { act: "Google Drive share request\nTarget (file or folder id): file-1\nPerson: a@example.com\nRole: reader\nExpiration: no expiration", serviceText: "Confirm sharing on example.com" },
      channels: ["telegram"],
      requestedAt: new Date().toISOString(),
    }
    const bridge = createApprovalTelegramBridge({
      engine: makeEngine(record),
      telegramCreds: { read: async () => ({ token: "tok" }) } as any,
      alias: "default",
      chatId: "100",
      allowedUserIds: ["42"],
      ownerUserIds: ["42"],
      fetchImpl: fetchImpl as any,
    })
    await bridge.announce(record.id)
    const send = calls.find(c => c.url.includes("sendMessage"))
    expect(send).toBeTruthy()
    const body = send!.body
    expect(body.parse_mode).toBeUndefined()
    expect(body.link_preview_options).toEqual({ is_disabled: true })
    expect(Array.isArray(body.entities)).toBe(true)
    const pre = body.entities.find((e: any) => e.type === "pre")
    expect(pre).toBeTruthy()
    const text: string = body.text
    expect(text.slice(pre.offset, pre.offset + pre.length)).toBe("Confirm sharing on example.com")
  })

  it("renders_full_act_and_separate_service_text_on_telegram", async () => {
    const calls: Array<{ url: string; body: any }> = []
    const fetchImpl = vi.fn(async (url: string, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init?.body ?? "{}") })
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) } as any
    })
    const record = {
      id: "apr_3",
      kind: "mcp-input-required",
      status: "pending",
      title: "Approve Google Drive share",
      preview: { act: "Google Drive share request\nTarget (file or folder id): file-9\nPerson: person@example.com\nRole: writer\nExpiration: 2027-01-02T00:00:00Z", serviceText: "Service message" },
      channels: ["telegram"],
      requestedAt: new Date().toISOString(),
    }
    const bridge = createApprovalTelegramBridge({
      engine: makeEngine(record),
      telegramCreds: { read: async () => ({ token: "tok" }) } as any,
      alias: "default",
      chatId: "100",
      allowedUserIds: ["42"],
      ownerUserIds: ["42"],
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
    expect(text).toContain("Service message")
  })
})
