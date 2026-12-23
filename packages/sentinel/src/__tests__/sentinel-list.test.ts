/**
 * `sentinel_list` / `GET /sentinels` filters: AND semantics, expired records
 * left out and counted, newest first with a limit, feeds only without a filter.
 */

import { describe, expect, it } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { createSentinelStore, type SentinelStatus, type SentinelStore } from "../sentinel-store.js"
import { parseListQuery, selectSentinels } from "../sentinel-list.js"
import { registerSentinelTools, sentinelListBody } from "../sentinel-tools.js"
import { singleMatch } from "../sentinel-providers/types.js"

let clock = Date.parse("2026-12-01T00:00:00Z")

function add(store: SentinelStore, subject: string, sessionId: string, status: SentinelStatus = "active") {
  clock += 1000
  const s = store.create({
    provider: "local-gh",
    handle: { provider: "local-gh" },
    spec: {
      match: singleMatch(subject),
      until: { kind: "never" },
      target: { kind: "session", sessionId, urgency: "next-turn" },
      provider: "local-gh",
    },
  })
  if (status !== "active") store.update(s.id, { status })
  return s.id
}

function seeded() {
  const store = createSentinelStore({ persist: false, nowMs: () => clock })
  const ids = {
    a1: add(store, "github:o/r#1", "sess_a"),
    a2: add(store, "github:o/r#2", "sess_a", "expired"),
    b1: add(store, "github:o/r#1", "sess_b"),
    b2: add(store, "github:o/other#9", "sess_b", "paused"),
    b3: add(store, "session:sess_x", "sess_b", "expired"),
    c1: add(store, "github:o/r#3", "sess_c", "orphaned"),
  }
  return { store, ids }
}

const idsOf = (xs: Array<{ id: string }>) => xs.map(x => x.id)

describe("selectSentinels", () => {
  it("leaves expired records out by default and counts them", () => {
    const { store, ids } = seeded()
    const r = selectSentinels(store.list(), {})
    expect(idsOf(r.sentinels)).toEqual([ids.c1, ids.b2, ids.b1, ids.a1])
    expect(r.total).toBe(4)
    expect(r.endedOmitted).toBe(2)
    expect(r.truncated).toBeUndefined()
  })

  it("includeEnded, or a status naming expired, brings them back", () => {
    const { store, ids } = seeded()
    expect(selectSentinels(store.list(), { includeEnded: true }).total).toBe(6)
    const r = selectSentinels(store.list(), { status: ["expired"] })
    expect(idsOf(r.sentinels)).toEqual([ids.b3, ids.a2])
    expect(r.endedOmitted).toBe(0)
  })

  it("combines filters with AND", () => {
    const { store, ids } = seeded()
    expect(idsOf(selectSentinels(store.list(), { sessionId: "sess_b" }).sentinels)).toEqual([ids.b2, ids.b1])
    expect(idsOf(selectSentinels(store.list(), { sessionId: "sess_b", status: ["paused", "orphaned"] }).sentinels)).toEqual([ids.b2])
    expect(idsOf(selectSentinels(store.list(), { sessionId: "sess_a", subject: "github:o/r#1" }).sentinels)).toEqual([ids.a1])
    expect(selectSentinels(store.list(), { sessionId: "sess_a", subject: "github:o/r#3" }).total).toBe(0)
  })

  it("matches a subject exactly, by trailing * prefix, or by PR URL", () => {
    const { store, ids } = seeded()
    expect(selectSentinels(store.list(), { subject: "github:o/r#1" }).total).toBe(2)
    expect(idsOf(selectSentinels(store.list(), { subject: "github:o/r*" }).sentinels)).toEqual([ids.c1, ids.b1, ids.a1])
    expect(selectSentinels(store.list(), { subject: "github:o/r" }).total).toBe(0)
    expect(selectSentinels(store.list(), { subject: "https://github.com/o/r/pull/1" }).total).toBe(2)
  })

  it("an ended record that matches the other filters is counted as omitted, so an empty list is explained", () => {
    const { store } = seeded()
    const r = selectSentinels(store.list(), { subject: "session:sess_x" })
    expect(r.sentinels).toEqual([])
    expect(r.total).toBe(0)
    expect(r.endedOmitted).toBe(1)
  })

  it("cuts at the limit, newest first, and says so; 0 means no cut", () => {
    const store = createSentinelStore({ persist: false, nowMs: () => clock })
    const made = Array.from({ length: 60 }, (_, i) => add(store, `github:o/r#${i}`, "sess_a"))
    const r = selectSentinels(store.list(), {})
    expect(r.sentinels).toHaveLength(50)
    expect(r.sentinels[0]!.id).toBe(made[59])
    expect(r.total).toBe(60)
    expect(r.truncated).toBe(true)
    expect(selectSentinels(store.list(), { limit: 5 }).sentinels).toHaveLength(5)
    const all = selectSentinels(store.list(), { limit: 0 })
    expect(all.sentinels).toHaveLength(60)
    expect(all.truncated).toBeUndefined()
  })
})

describe("parseListQuery", () => {
  it("reads the filters and refuses a bad status or limit", () => {
    expect(parseListQuery(new URLSearchParams("sessionId=s&status=active,paused&subject=x*&includeEnded=true&limit=5"))).toEqual({
      query: { sessionId: "s", status: ["active", "paused"], subject: "x*", includeEnded: true, limit: 5 },
    })
    expect(parseListQuery(new URLSearchParams("status=gone"))).toMatchObject({ error: expect.stringContaining("unknown status gone") })
    expect(parseListQuery(new URLSearchParams("limit=-1"))).toHaveProperty("error")
    expect(parseListQuery(new URLSearchParams(""))).toEqual({ query: {} })
    // An empty or blank limit is absent, not 0 (which would switch the cut off).
    expect(parseListQuery(new URLSearchParams("limit="))).toEqual({ query: {} })
    expect(parseListQuery(new URLSearchParams("limit=%20"))).toEqual({ query: {} })
  })
})

describe("sentinelListBody (GET /sentinels)", () => {
  it("carries total and endedOmitted next to the views", () => {
    const { store } = seeded()
    const body = sentinelListBody(store.list(), { sessionId: "sess_a" })
    expect(body.sentinels).toHaveLength(1)
    expect(body).toMatchObject({ total: 1, endedOmitted: 1 })
  })
})

describe("sentinel_list MCP tool", () => {
  type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
  function call(store: SentinelStore) {
    let handler: Handler | undefined
    const server = { tool: (name: string, _d: string, _s: unknown, h: Handler) => void (name === "sentinel_list" && (handler = h)) } as unknown as McpServer
    registerSentinelTools(server, {
      store,
      runtime: { pollOnce: async () => {} },
      resolveProvider: async () => null,
      isSessionAlive: () => true,
      feedHealth: () => [{ feedKey: "github:o/r", state: "healthy", stateSince: "2026-12-01T00:00:00Z" } as never],
    })
    return async (input: Record<string, unknown>) => JSON.parse((await handler!(input)).content[0]!.text) as Record<string, unknown>
  }

  it("filters, reports what it left out, and returns feeds only without a filter (or on request)", async () => {
    const { store } = seeded()
    const list = call(store)
    const all = await list({})
    expect(all).toMatchObject({ ok: true, total: 4, endedOmitted: 2 })
    expect(all.feeds).toHaveLength(1)

    const mine = await list({ sessionId: "sess_b" })
    expect(mine).toMatchObject({ total: 2, endedOmitted: 1 })
    expect(mine.feeds).toBeUndefined()
    expect((await list({ sessionId: "sess_b", includeFeeds: true })).feeds).toHaveLength(1)

    const one = await list({ status: "paused" })
    expect((one.sentinels as unknown[]).length).toBe(1)
  })
})
