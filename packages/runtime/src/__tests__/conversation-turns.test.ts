/**
 * The conversation of a LABEL: every session that carried it, live, ended or
 * cold, read from the daemon's own events.jsonl as plain turns, paged and
 * resumable with an opaque cursor. The old lineage walk
 * (`transcript_read({ sessionId })`) cannot answer any of this: it needs a
 * link between the sessions and has no time filter, role filter or cursor.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { resetColdSessionCache } from "../sessions/cold-list.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { registerSessionTools } from "../session-tools.js"
import { handleConversationTurns } from "../http/conversation-turns-route.js"
import {
  conversationRows,
  parseTimeBound,
  readConversationPage,
  type ConversationSource,
} from "../transcripts/conversation-turns.js"

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "conversation-turns-"))
  resetColdSessionCache()
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

type Rec = Record<string, unknown>

/** Write one session's events.jsonl; seq is assigned in order from 1. */
function writeSession(
  id: string,
  records: Array<{ kind: string; ts?: string; [k: string]: unknown }>,
  meta: { label?: string; harness?: string; startedAt: string; alive?: boolean; mtime?: Date },
): ConversationSource {
  const dir = join(tmp, id)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "events.jsonl")
  const lines = records.map((r, i) => JSON.stringify({ seq: i + 1, ts: meta.startedAt, sessionId: id, ...r }))
  writeFileSync(path, lines.join("\n") + "\n")
  if (meta.mtime) utimesSync(path, meta.mtime, meta.mtime)
  return {
    id,
    ...(meta.label ? { label: meta.label } : {}),
    ...(meta.harness ? { harness: meta.harness } : {}),
    startedAt: meta.startedAt,
    alive: meta.alive ?? false,
    path,
  }
}

const prompt = (text: string, ts: string, extra: Rec = {}) => ({ kind: "user-prompt", text, ts, ...extra })
const delta = (text: string, ts: string) => ({ kind: "text-delta", text, ts })
const call = (ts: string) => ({ kind: "tool-call", toolCallId: "t", toolName: "x", arguments: {}, ts })
const result = (ts: string) => ({ kind: "tool-result", toolCallId: "t", result: "out", ts })
const end = (ts: string) => ({ kind: "turn-end", reason: "end_turn", ts })

const D = (iso: string) => Date.parse(iso)

describe("readConversationPage", () => {
  it("reads one label across sessions that no lineage link joins, any harness", async () => {
    const a = writeSession("sess-a", [prompt("one", "2026-12-01T10:00:00Z"), delta("answer one\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", harness: "claude-code", startedAt: "2026-12-01T10:00:00Z" })
    const b = writeSession("sess-b", [prompt("two", "2026-12-02T10:00:00Z"), delta("answer two\n", "2026-12-02T10:00:01Z"), end("2026-12-02T10:00:02Z")], { label: "L", harness: "codex", startedAt: "2026-12-02T10:00:00Z" })
    const c = writeSession("sess-c", [prompt("three", "2026-12-03T10:00:00Z"), delta("answer three\n", "2026-12-03T10:00:01Z"), end("2026-12-03T10:00:02Z")], { label: "L", harness: "opencode", startedAt: "2026-12-03T10:00:00Z" })
    const other = writeSession("sess-x", [prompt("not mine", "2026-12-02T11:00:00Z")], { label: "OTHER", harness: "codex", startedAt: "2026-12-02T11:00:00Z" })

    const page = await readConversationPage({ sources: [c, other, a, b].filter(s => s.label === "L") })
    expect(page.turns.map(t => [t.sessionId, t.role, t.text, t.harness, t.label])).toEqual([
      ["sess-a", "user", "one", "claude-code", "L"],
      ["sess-a", "assistant", "answer one", "claude-code", "L"],
      ["sess-b", "user", "two", "codex", "L"],
      ["sess-b", "assistant", "answer two", "codex", "L"],
      ["sess-c", "user", "three", "opencode", "L"],
      ["sess-c", "assistant", "answer three", "opencode", "L"],
    ])
    expect(page.turns.every(t => t.open === undefined)).toBe(true)
    expect(page.hasMore).toBe(false)
  })

  it("keeps long user text untruncated and exposes the prompt source", async () => {
    const long = "x".repeat(60_000)
    const s = writeSession("s", [prompt(long, "2026-12-01T10:00:00Z", { source: "agent:sess-parent" }), prompt("human", "2026-12-01T10:01:00Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns[0]!.text).toBe(long)
    expect(page.turns[0]!.source).toBe("agent:sess-parent")
    expect(page.turns[1]!.source).toBeUndefined()
  })

  it("returns only the final answer of a turn, not intermediate text", async () => {
    const s = writeSession(
      "s",
      [
        prompt("go", "2026-12-01T10:00:00Z"),
        delta("let me look\n", "2026-12-01T10:00:01Z"),
        call("2026-12-01T10:00:02Z"),
        result("2026-12-01T10:00:03Z"),
        delta("now checking\n", "2026-12-01T10:00:04Z"),
        call("2026-12-01T10:00:05Z"),
        result("2026-12-01T10:00:06Z"),
        { kind: "thought", text: "hmm\n", ts: "2026-12-01T10:00:06Z" },
        delta("the ", "2026-12-01T10:00:07Z"),
        delta("final answer\n", "2026-12-01T10:00:08Z"),
        end("2026-12-01T10:00:09Z"),
        { kind: "notice", text: "daemon notice", ts: "2026-12-01T10:00:10Z" },
        { kind: "system-prompt", text: "sys", ts: "2026-12-01T10:00:10Z" },
      ],
      { label: "L", startedAt: "2026-12-01T10:00:00Z" },
    )
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns.map(t => [t.role, t.text])).toEqual([
      ["user", "go"],
      ["assistant", "the final answer"],
    ])
  })

  it("applies the window edges (inclusive) and skips files that cannot hold anything in it", async () => {
    const old = writeSession("old", [prompt("ancient", "2026-11-01T10:00:00Z")], { label: "L", startedAt: "2026-11-01T10:00:00Z", mtime: new Date("2026-11-01T10:00:01Z") })
    const s = writeSession(
      "s",
      [
        prompt("before", "2026-12-01T09:59:59Z"),
        prompt("at-since", "2026-12-01T10:00:00Z"),
        prompt("inside", "2026-12-01T11:00:00Z"),
        prompt("at-until", "2026-12-01T12:00:00Z"),
        prompt("after", "2026-12-01T12:00:01Z"),
      ],
      { label: "L", startedAt: "2026-12-01T09:00:00Z" },
    )
    const late = writeSession("late", [prompt("later", "2026-12-05T10:00:00Z")], { label: "L", startedAt: "2026-12-05T10:00:00Z" })
    // A file that must never be opened for this window: not even valid.
    mkdirSync(join(tmp, "old"), { recursive: true })
    writeFileSync(old.path, "NOT JSON AT ALL\n")
    utimesSync(old.path, new Date("2026-11-01T10:00:01Z"), new Date("2026-11-01T10:00:01Z"))
    const page = await readConversationPage({
      sources: [old, s, late],
      sinceMs: D("2026-12-01T10:00:00Z"),
      untilMs: D("2026-12-01T12:00:00Z"),
    })
    expect(page.turns.map(t => t.text)).toEqual(["at-since", "inside", "at-until"])
  })

  it("filters by role", async () => {
    const s = writeSession("s", [prompt("q", "2026-12-01T10:00:00Z"), delta("a\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    expect((await readConversationPage({ sources: [s], roles: ["assistant"] })).turns.map(t => t.role)).toEqual(["assistant"])
    expect((await readConversationPage({ sources: [s], roles: ["user"] })).turns.map(t => t.role)).toEqual(["user"])
  })

  it("pages with an opaque cursor and never repeats or skips a turn", async () => {
    const recs = []
    for (let i = 0; i < 5; i++) recs.push(prompt(`q${i}`, `2026-12-01T10:0${i}:00Z`), delta(`a${i}\n`, `2026-12-01T10:0${i}:01Z`), end(`2026-12-01T10:0${i}:02Z`))
    const s = writeSession("s", recs, { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    const seen: string[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 20; guard++) {
      const page = await readConversationPage({ sources: [s], limit: 3, ...(cursor ? { cursor } : {}) })
      seen.push(...page.turns.map(t => `${t.role}:${t.text}`))
      cursor = page.nextCursor
      if (!page.hasMore) break
    }
    expect(seen).toEqual(["user:q0", "assistant:a0", "user:q1", "assistant:a1", "user:q2", "assistant:a2", "user:q3", "assistant:a3", "user:q4", "assistant:a4"])
  })

  it("returns an open turn marked open, then the finished turn with the same identity, never skipping it", async () => {
    const live = writeSession("s", [prompt("q", "2026-12-01T10:00:00Z"), delta("partial ", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const first = await readConversationPage({ sources: [live] })
    expect(first.turns.map(t => [t.role, t.text, t.open])).toEqual([
      ["user", "q", undefined],
      ["assistant", "partial", true],
    ])
    const openTurn = first.turns[1]!

    appendFileSync(live.path, [delta("answer\n", "2026-12-01T10:00:02Z"), end("2026-12-01T10:00:03Z")].map((r, i) => JSON.stringify({ seq: 3 + i, ...r })).join("\n") + "\n")
    const second = await readConversationPage({ sources: [live], cursor: first.nextCursor! })
    expect(second.turns).toHaveLength(1)
    const done = second.turns[0]!
    expect(done.text).toBe("partial answer")
    expect(done.open).toBeUndefined()
    // Same message identity as the open version: a consumer upserts, never duplicates.
    expect([done.sessionId, done.seq]).toEqual([openTurn.sessionId, openTurn.seq])
    // And no collision with the user turn.
    expect(done.seq).not.toBe(first.turns[0]!.seq)

    const third = await readConversationPage({ sources: [live], cursor: second.nextCursor! })
    expect(third.turns).toEqual([])
  })

  it("does not read past an open turn into a later session", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("running\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("later", "2026-12-01T11:00:00Z")], { label: "L", startedAt: "2026-12-01T11:00:00Z" })
    const page = await readConversationPage({ sources: [a, b] })
    expect(page.turns.map(t => t.text)).toEqual(["q", "running"])
  })

  it("picks up a session that takes the label over between two reads", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("a\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    const first = await readConversationPage({ sources: [a] })
    expect(first.turns).toHaveLength(2)
    const b = writeSession("b", [prompt("new owner", "2026-12-02T10:00:00Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const second = await readConversationPage({ sources: [a, b], cursor: first.nextCursor! })
    expect(second.turns.map(t => [t.sessionId, t.text])).toEqual([["b", "new owner"]])
  })

  it("ends a turn of a dead session that never got a turn-end", async () => {
    const s = writeSession("s", [prompt("q", "2026-12-01T10:00:00Z"), delta("last words\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: false })
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns[1]).toMatchObject({ role: "assistant", text: "last words" })
    expect(page.turns[1]!.open).toBeUndefined()
  })
})

describe("parseTimeBound", () => {
  it("takes an ISO date or an age, nothing else", () => {
    const now = D("2026-12-10T00:00:00Z")
    expect(parseTimeBound("72h", now)).toBe(D("2026-12-07T00:00:00Z"))
    expect(parseTimeBound("2026-12-01T00:00:00Z", now)).toBe(D("2026-12-01T00:00:00Z"))
    expect(parseTimeBound("yesterday", now)).toBeUndefined()
    expect(parseTimeBound("12", now)).toBeUndefined()
  })
})

describe("GET /transcripts/turns and transcript_read({ label })", () => {
  let reg: SessionsRegistry
  const harness = () => ({
    sessionId: "acp",
    async *send(): AsyncIterable<never> {},
    async cancel() {},
    async close() {},
  })
  beforeEach(() => {
    reg = createSessionsRegistry({ persist: false, transcriptDir: tmp })
  })
  afterEach(() => reg.shutdown())

  const route = (q: Record<string, string>) => handleConversationTurns(reg, new URLSearchParams(q))

  it("serves cold sessions that are not in the registry", async () => {
    writeSession("cold-1", [prompt("from a cold one", "2026-12-01T10:00:00Z")], { label: "L", harness: "codex", startedAt: "2026-12-01T10:00:00Z" })
    writeFileSync(join(tmp, "cold-1", "index.json"), JSON.stringify({ id: "cold-1", kind: "agent-cli", status: "exited", alive: false, startedAt: "2026-12-01T10:00:00Z", label: "L", adapter: "codex" }))
    const out = await route({ label: "L" })
    expect(out.status).toBe(200)
    const body = out.body as { turns: Array<{ text: string; harness: string }>; sessions: string[] }
    expect(body.sessions).toEqual(["cold-1"])
    expect(body.turns.map(t => [t.text, t.harness])).toEqual([["from a cold one", "codex"]])
  })

  it("answers 400 for bad parameters", async () => {
    const bad: Array<Record<string, string>> = [
      {},
      { label: "L", sessionId: "s" },
      { label: "L", since: "last week" },
      { label: "L", until: "nope" },
      { label: "L", roles: "robot" },
      { label: "L", limit: "0" },
      { label: "L", limit: "9999" },
      { label: "L", cursor: "%%%" },
      { label: "L", since: "2026-12-02T00:00:00Z", until: "2026-12-01T00:00:00Z" },
    ]
    for (const q of bad) {
      expect((await route(q)).status, JSON.stringify(q)).toBe(400)
    }
  })

  it("reads a label over live registry rows through the MCP tool, with bounded excerpts and a resumable cursor", async () => {
    const a = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: harness() as never, adapterSlug: "fake", label: "agent-x" }).id
    const b = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: harness() as never, adapterSlug: "other", label: "agent-x" }).id
    for (const [id, text] of [[a, "x".repeat(900)], [b, "y".repeat(900)]] as const) {
      appendFileSync(join(tmp, id, "events.jsonl"), JSON.stringify({ seq: 1, ts: new Date().toISOString(), kind: "user-prompt", text }) + "\n")
    }
    const callTool = async (args: Record<string, unknown>, callerScope?: unknown) => {
      const server = new McpServer({ name: "t", version: "0" })
      registerSessionTools(server, { registry: reg, workspace: tmp, ...(callerScope ? { callerScope: callerScope as never } : {}) })
      const [c, s] = InMemoryTransport.createLinkedPair()
      await server.connect(s)
      const client = new Client({ name: "t-client", version: "0" })
      await client.connect(c)
      try {
        return JSON.parse(((await client.callTool({ name: "transcript_read", arguments: args })) as any).content[0].text)
      } finally {
        await client.close()
      }
    }
    expect(conversationRows(reg).filter(r => r.label === "agent-x")).toHaveLength(2)
    const body = await callTool({ label: "agent-x", fromTime: "1h", excerptChars: 200, maxRecords: 1 })
    expect(body.turns).toHaveLength(1)
    expect(body.turns[0].text.length).toBeLessThanOrEqual(201)
    expect(body.turns[0].textLength).toBe(900)
    expect(body.turns[0].truncated).toBe(true)
    expect(body.hasMore).toBe(true)
    const next = await callTool({ label: "agent-x", cursor: body.nextCursor })
    expect(next.turns).toHaveLength(1)
    expect(next.turns[0].textLength).toBe(900)
    expect(next.turns[0].sessionId).not.toBe(body.turns[0].sessionId)
    expect(next.hasMore).toBe(false)
    // A caller scoped to an unrelated subtree sees none of it.
    const scoped = await callTool({ label: "agent-x" }, { token: "t", tools: new Set(["transcript_read"]), ownerSessionId: "unrelated", depth: 1, maxDepth: 3, maxChildren: 8, role: "executor" })
    expect(scoped.turns).toEqual([])
    expect(scoped.sessions).toEqual([])
  })
})

