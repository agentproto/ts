/**
 * `reach_send` (reach/tell.ts, reach/tools.ts): a session tells the owner
 * something through the route. Fake adapters and a fake Telegram fetch only.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { ReachAdapter, ReachMessage, ReachReceipt } from "@agentproto/reach"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resolveReachTellDir } from "../reach/index.js"

import { createApprovalTelegramBridge } from "@agentproto/reach-telegram"
import { createApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { createTelegramReachAdapter, createReachTeller, registerReachTools, REACH_TELL_DAILY_LIMIT } from "../reach/index.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reach-send-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function fakeAdapter(id: string, status: "delivered" | "failed" = "delivered") {
  const sent: ReachMessage[] = []
  const adapter: ReachAdapter = {
    id,
    kind: "webhook",
    capabilities: { maxChars: 1000, actions: 0, files: false, link: true, defers: false, retracts: false, identity: false },
    async send(message) {
      sent.push(message)
      const at = new Date().toISOString()
      return (status === "delivered" ? { status, adapterId: id, at } : { status, reason: "boom", adapterId: id, at }) as ReachReceipt
    },
  }
  return { adapter, sent }
}

async function connect(route: ReachAdapter[], callerSessionId?: string, shared?: ReturnType<typeof createReachTeller>) {
  const teller = shared ?? createReachTeller({ route: () => route, dir, log: () => {} })
  const server = new McpServer({ name: "t", version: "0" })
  registerReachTools(server, { teller, ...(callerSessionId ? { callerSessionId } : {}), callerLabel: () => "Scout" })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const client = new Client({ name: "c", version: "0" })
  await client.connect(ct)
  const call = async (args: Record<string, unknown>) => {
    const res = (await client.callTool({ name: "reach_send", arguments: args })) as { content: { text: string }[] }
    return JSON.parse(res.content[0]!.text) as Record<string, unknown>
  }
  return { call, teller }
}

const tells = () => readFileSync(join(dir, "tells.jsonl"), "utf8").trim().split("\n")

describe("reach_send", () => {
  it("delivers through the first adapter, keeps a receipt without the summary", async () => {
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    const out = await call({ summary: "SECRET-SUMMARY", links: [{ url: "https://x.test/SECRET-LINK" }], dedupeKey: "k" })
    expect(out).toMatchObject({ status: "delivered", adapterId: "a", attempts: [{ adapterId: "a", status: "delivered" }] })
    expect(a.sent).toHaveLength(1)
    expect(a.sent[0]).toMatchObject({
      intent: "tell",
      to: "owner",
      dedupeKey: "tell:s1:k",
      source: { kind: "session", sessionId: "s1", label: "Scout" },
    })
    expect(a.sent[0]!.ask).toBeUndefined()
    const lines = tells()
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain("SECRET")
    expect(JSON.parse(lines[0]!)).toMatchObject({ key: "tell:s1:k", sessionId: "s1", adapterId: "a", kind: "webhook", status: "delivered" })
  })

  it("host call has source kind host", async () => {
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter])
    await call({ summary: "hi", dedupeKey: "k" })
    expect(a.sent[0]!.source).toEqual({ kind: "host" })
    expect(a.sent[0]!.dedupeKey).toBe("tell:host:k")
  })

  it("via tries the named adapter first", async () => {
    const a = fakeAdapter("a")
    const b = fakeAdapter("b")
    const { call } = await connect([a.adapter, b.adapter], "s1")
    const out = await call({ summary: "hi", dedupeKey: "k", via: "b" })
    expect(out.adapterId).toBe("b")
    expect(a.sent).toHaveLength(0)
    expect(b.sent).toHaveLength(1)
  })

  it("dedupes per session, not across sessions", async () => {
    const a = fakeAdapter("a")
    const teller = createReachTeller({ route: () => [a.adapter], dir, log: () => {} })
    const s1 = await connect([a.adapter], "s1", teller)
    const s2 = await connect([a.adapter], "s2", teller)
    expect((await s1.call({ summary: "hi", dedupeKey: "k" })).status).toBe("delivered")
    expect((await s1.call({ summary: "hi", dedupeKey: "k" })).status).toBe("deduped")
    expect((await s2.call({ summary: "hi", dedupeKey: "k" })).status).toBe("delivered")
    expect(a.sent).toHaveLength(2)
  })

  it("dedupes from tells.jsonl after a restart", async () => {
    const a = fakeAdapter("a")
    const one = await connect([a.adapter], "s1")
    await one.call({ summary: "hi", dedupeKey: "k" })
    const two = await connect([a.adapter], "s1")
    expect((await two.call({ summary: "hi", dedupeKey: "k" })).status).toBe("deduped")
    expect(a.sent).toHaveLength(1)
  })

  it("the teller still refuses urgency now (defense in depth) and sends nothing", async () => {
    const a = fakeAdapter("a")
    const teller = createReachTeller({ route: () => [a.adapter], dir, log: () => {} })
    expect(await teller.send({ summary: "hi", dedupeKey: "k", urgency: "now", source: { sessionId: "s1" } })).toMatchObject({
      error: "urgency_now_refused",
    })
    expect(a.sent).toHaveLength(0)
  })

  it("rate limits the 21st acknowledged tell of a session", async () => {
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    for (let i = 0; i < REACH_TELL_DAILY_LIMIT; i++) {
      expect((await call({ summary: "hi", dedupeKey: `k${i}` })).status).toBe("delivered")
    }
    expect(await call({ summary: "hi", dedupeKey: "over" })).toMatchObject({ error: "reach_rate_limited" })
    expect(a.sent).toHaveLength(REACH_TELL_DAILY_LIMIT)
    const other = await connect([a.adapter], "s2")
    expect((await other.call({ summary: "hi", dedupeKey: "k0" })).status).toBe("delivered")
  })

  it("a line older than 24 h neither dedupes nor counts toward the rate limit", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    const stale = (key: string) =>
      JSON.stringify({ key, sessionId: "s1", adapterId: "a", kind: "webhook", status: "delivered", at: old })
    const lines = [stale("tell:s1:k"), ...Array.from({ length: REACH_TELL_DAILY_LIMIT }, (_, i) => stale(`tell:s1:o${i}`))]
    writeFileSync(join(dir, "tells.jsonl"), lines.join("\n") + "\n")
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    expect((await call({ summary: "hi", dedupeKey: "k" })).status).toBe("delivered")
    expect(a.sent).toHaveLength(1)
  })

  it("rejects non-https links", async () => {
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    const res = await call({ summary: "hi", dedupeKey: "k", links: [{ url: "http://x.test" }] }).catch(() => ({ error: "rejected" }))
    expect(res.error).toBeDefined()
    expect(a.sent).toHaveLength(0)
  })

  it("no route: undelivered(no-route)", async () => {
    const { call } = await connect([], "s1")
    expect(await call({ summary: "hi", dedupeKey: "k" })).toMatchObject({ status: "undelivered", reason: "no-route" })
  })
})

describe("the floor learns tell", () => {
  function floor() {
    const calls: { method: string; body: Record<string, unknown> }[] = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) })
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 })
    }) as typeof fetch
    const bus = createSessionEventBus()
    const engine = createApprovalsEngine({ homeDir: dir, sessionEvents: bus, channels: [UI_CARD_CHANNEL] })
    const bridge = createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: { read: async () => ({ token: "T" }), write: async () => {}, exists: async () => true } as never,
      alias: "default",
      chatId: "4242",
      allowedUserIds: ["1001"],
      fetchImpl,
    })
    return { bridge, calls, engine }
  }

  it("posts the tell as escaped plain text to the cards' chat after a failure", async () => {
    const { bridge, calls, engine } = floor()
    const bad = fakeAdapter("a", "failed")
    const tg = createTelegramReachAdapter({ id: "floor", bridge, bridgeAlias: "default" })
    const { call } = await connect([bad.adapter, tg], "s1")
    const out = await call({ summary: "<b>hot</b> & done", links: [{ url: "https://x.test/p", label: "PR" }], dedupeKey: "k" })
    engine.dispose()
    expect(out).toMatchObject({ status: "delivered", adapterId: "floor" })
    expect(out.attempts).toHaveLength(2)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("sendMessage")
    expect(calls[0]!.body).toMatchObject({
      chat_id: "4242",
      parse_mode: "HTML",
      text: "&lt;b&gt;hot&lt;/b&gt; &amp; done\nPR: https://x.test/p",
    })
  })

  it("a bridge without tell answers undelivered, never an approval", async () => {
    const tg = createTelegramReachAdapter({ id: "floor", bridge: { announce: async () => ({ posted: true }) } })
    const { call } = await connect([tg], "s1")
    expect(await call({ summary: "hi", dedupeKey: "k" })).toMatchObject({
      status: "undelivered",
      attempts: [{ adapterId: "floor", status: "undelivered", reason: "tell-not-supported" }],
    })
  })
})

describe("reach_send hardening", () => {
  it("caps calls that reached the route, not only acknowledged ones", async () => {
    const bad = fakeAdapter("a", "failed")
    const { call } = await connect([bad.adapter], "s1")
    for (let i = 0; i < REACH_TELL_DAILY_LIMIT; i++) await call({ summary: "hi", dedupeKey: `k${i}` })
    expect(await call({ summary: "hi", dedupeKey: "over" })).toMatchObject({ error: "reach_rate_limited" })
    expect(bad.sent).toHaveLength(REACH_TELL_DAILY_LIMIT)
  })

  it("rewrites tells.jsonl with only in-window lines on first load", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    const stale = JSON.stringify({ key: "tell:s1:o", sessionId: "s1", adapterId: "a", kind: "webhook", status: "delivered", at: old })
    writeFileSync(join(dir, "tells.jsonl"), stale + "\n")
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    await call({ summary: "hi", dedupeKey: "k" })
    const lines = tells()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("tell:s1:k")
  })

  it("25 concurrent tells from one session: exactly 20 reach the route", async () => {
    const a = fakeAdapter("a")
    const { call } = await connect([a.adapter], "s1")
    await Promise.all(Array.from({ length: 25 }, (_, i) => call({ summary: "hi", dedupeKey: `k${i}` })))
    expect(a.sent).toHaveLength(REACH_TELL_DAILY_LIMIT)
  })

  it("an unknown via is invalid_input and sends nothing", async () => {
    const a = fakeAdapter("a")
    const b = fakeAdapter("b")
    const { call } = await connect([a.adapter, b.adapter], "s1")
    expect(await call({ summary: "hi", dedupeKey: "k", via: "nope" })).toEqual({
      error: "invalid_input",
      message: "via: no route entry nope; known: a, b",
    })
    expect(a.sent).toHaveLength(0)
    expect(b.sent).toHaveLength(0)
  })

  it("the tool schema offers no now urgency", async () => {
    const server = new McpServer({ name: "t", version: "0" })
    registerReachTools(server, {})
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(ct)
    const tool = (await client.listTools()).tools.find(t => t.name === "reach_send")!
    const urgency = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).urgency!
    expect(urgency.enum).toEqual(["normal", "digest"])
  })

  it("a 501 char link url, or rendered text over 4000, is invalid_input", async () => {
    const a = fakeAdapter("a")
    const teller = createReachTeller({ route: () => [a.adapter], dir, log: () => {} })
    const long = "https://x.test/" + "a".repeat(486)
    expect(long).toHaveLength(501)
    expect(await teller.send({ summary: "hi", dedupeKey: "k", links: [{ url: long }], source: { sessionId: "s1" } })).toMatchObject({
      error: "invalid_input",
    })
    const label = "l".repeat(1200)
    const links = [1, 2, 3].map(i => ({ url: `https://x.test/${"a".repeat(480)}${i}`, label }))
    const res = await teller.send({ summary: "s".repeat(1000), dedupeKey: "k2", links, source: { sessionId: "s1" } })
    expect(res).toMatchObject({ error: "invalid_input" })
    expect(a.sent).toHaveLength(0)
  })

  it("AGENTPROTO_HOME is honoured for the tells directory", () => {
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = dir
    try {
      expect(resolveReachTellDir()).toBe(join(dir, "reach"))
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
    }
  })
})
