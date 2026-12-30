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
  sourcesForSession,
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

  it("applies the window edges (inclusive)", async () => {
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
    const page = await readConversationPage({
      sources: [old, s, late],
      sinceMs: D("2026-12-01T10:00:00Z"),
      untilMs: D("2026-12-01T12:00:00Z"),
    })
    expect(page.turns.map(t => t.text)).toEqual(["at-since", "inside", "at-until"])
  })

  it("does not open a file last touched before the window, unless its session is live", async () => {
    // The window starts after every file of this test was written. The record
    // claims to be inside it, so it comes back if and only if the file is read.
    const since = Date.now() + 3_600_000
    const inside = new Date(since + 60_000).toISOString()
    const meta = { label: "L", startedAt: "2026-12-01T10:00:00Z" }
    const cold = writeSession("cold", [prompt("cold", inside)], meta)
    const live = writeSession("live", [prompt("live", inside)], { ...meta, alive: true })
    const page = await readConversationPage({ sources: [cold, live], sinceMs: since })
    expect(page.turns.map(t => t.text)).toEqual(["live"])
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

  it("an open turn does not hide a later session (it comes last, marked open)", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("running\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("later", "2026-12-01T11:00:00Z")], { label: "L", startedAt: "2026-12-01T11:00:00Z" })
    const page = await readConversationPage({ sources: [a, b] })
    expect(page.turns.map(t => t.text)).toEqual(["q", "later", "running"])
    expect(page.turns.map(t => t.open)).toEqual([undefined, undefined, true])
    expect(page.waitingForOpenTurn).toBe(true)
  })

  it("picks up a session that takes the label over between two reads", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("a\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    const first = await readConversationPage({ sources: [a] })
    expect(first.turns).toHaveLength(2)
    const b = writeSession("b", [prompt("new owner", "2026-12-02T10:00:00Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const second = await readConversationPage({ sources: [a, b], cursor: first.nextCursor! })
    expect(second.turns.map(t => [t.sessionId, t.text])).toEqual([["b", "new owner"]])
  })

  it("a prompt recorded mid-turn is its own user turn and does not end the turn: one final answer", async () => {
    const s = writeSession(
      "s",
      [
        prompt("go", "2026-12-01T10:00:00Z"),
        delta("working on it\n", "2026-12-01T10:00:01Z"),
        call("2026-12-01T10:00:02Z"),
        result("2026-12-01T10:00:03Z"),
        prompt("also do this (steered)", "2026-12-01T10:00:04Z", { source: "agent:boss" }),
        delta("the real ", "2026-12-01T10:00:05Z"),
        delta("answer\n", "2026-12-01T10:00:06Z"),
        end("2026-12-01T10:00:07Z"),
      ],
      { label: "L", startedAt: "2026-12-01T10:00:00Z" },
    )
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns.map(t => [t.role, t.text])).toEqual([
      ["user", "go"],
      ["user", "also do this (steered)"],
      ["assistant", "the real answer"],
    ])
    expect(page.turns[1]!.source).toBe("agent:boss")
    expect(page.turns[2]!.final).toBeUndefined()
  })

  it("a page or cursor falling between a mid-turn prompt and the end of the turn skips and repeats nothing", async () => {
    const recs = [
      prompt("go", "2026-12-01T10:00:00Z"),
      delta("a\n", "2026-12-01T10:00:01Z"),
      prompt("steer", "2026-12-01T10:00:02Z"),
      delta("b\n", "2026-12-01T10:00:03Z"),
      end("2026-12-01T10:00:04Z"),
      prompt("next", "2026-12-01T10:01:00Z"),
      delta("c\n", "2026-12-01T10:01:01Z"),
      end("2026-12-01T10:01:02Z"),
    ]
    const s = writeSession("s", recs, { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    for (const limit of [1, 2, 3]) {
      const seen: string[] = []
      let cursor: string | undefined
      for (let guard = 0; guard < 20; guard++) {
        const page = await readConversationPage({ sources: [s], limit, ...(cursor ? { cursor } : {}) })
        seen.push(...page.turns.map(t => `${t.role}:${t.seq}:${t.text}`))
        cursor = page.nextCursor
        if (!page.hasMore) break
      }
      expect(seen, `limit ${limit}`).toEqual(["user:1:go", "user:3:steer", "assistant:2:a\nb", "user:6:next", "assistant:7:c"])
    }
  })

  it("an open turn that already has a mid-turn prompt: the prompt is returned once, the answer keeps its identity", async () => {
    const s = writeSession(
      "s",
      [prompt("go", "2026-12-01T10:00:00Z"), delta("a\n", "2026-12-01T10:00:01Z"), prompt("steer", "2026-12-01T10:00:02Z"), delta("b", "2026-12-01T10:00:03Z")],
      { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true },
    )
    const first = await readConversationPage({ sources: [s] })
    expect(first.turns.map(t => [t.role, t.seq, t.open])).toEqual([["user", 1, undefined], ["user", 3, undefined], ["assistant", 2, true]])
    appendFileSync(s.path, [{ kind: "text-delta", text: "c\n", ts: "2026-12-01T10:00:04Z" }, end("2026-12-01T10:00:05Z")].map((r, i) => JSON.stringify({ seq: 5 + i, ...r })).join("\n") + "\n")
    const second = await readConversationPage({ sources: [{ ...s }], cursor: first.nextCursor! })
    expect(second.turns.map(t => [t.role, t.seq, t.text, t.open])).toEqual([["assistant", 2, "a\nbc", undefined]])
  })

  it("closes a turn on the crash-resume notice, since a crash writes no turn-end", async () => {
    const s = writeSession(
      "s",
      [
        prompt("go", "2026-12-01T10:00:00Z"),
        delta("cut off here\n", "2026-12-01T10:00:01Z"),
        { kind: "notice", text: "── resumed after daemon restart; previous turn was interrupted and was NOT re-run ──", ts: "2026-12-01T10:05:00Z" },
        prompt("again", "2026-12-01T10:06:00Z"),
        delta("fine\n", "2026-12-01T10:06:01Z"),
        end("2026-12-01T10:06:02Z"),
      ],
      { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true },
    )
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns.map(t => [t.role, t.text])).toEqual([
      ["user", "go"],
      ["assistant", "cut off here"],
      ["user", "again"],
      ["assistant", "fine"],
    ])
    expect(page.turns.every(t => t.open === undefined)).toBe(true)
  })

  it("flags text from before the last tool activity as not final", async () => {
    const s = writeSession(
      "s",
      [prompt("go", "2026-12-01T10:00:00Z"), delta("let me check\n", "2026-12-01T10:00:01Z"), call("2026-12-01T10:00:02Z"), result("2026-12-01T10:00:03Z"), end("2026-12-01T10:00:04Z")],
      { label: "L", startedAt: "2026-12-01T10:00:00Z" },
    )
    const page = await readConversationPage({ sources: [s] })
    expect(page.turns[1]).toMatchObject({ role: "assistant", text: "let me check", final: false })
  })

  it("finds a later message in an older live session after the cursor moved to a newer one", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("a1\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("newer", "2026-12-02T10:00:00Z"), delta("b1\n", "2026-12-02T10:00:01Z"), end("2026-12-02T10:00:02Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z", alive: true })
    const first = await readConversationPage({ sources: [a, b] })
    expect(first.turns.map(t => t.text)).toEqual(["q", "a1", "newer", "b1"])
    appendFileSync(a.path, [prompt("late", "2026-12-03T10:00:00Z"), delta("late answer\n", "2026-12-03T10:00:01Z"), end("2026-12-03T10:00:02Z")].map((r, i) => JSON.stringify({ seq: 4 + i, ...r })).join("\n") + "\n")
    const second = await readConversationPage({ sources: [a, b], cursor: first.nextCursor! })
    expect(second.turns.map(t => [t.sessionId, t.text])).toEqual([["a", "late"], ["a", "late answer"]])
    const third = await readConversationPage({ sources: [a, b], cursor: second.nextCursor! })
    expect(third.turns).toEqual([])
  })

  it("a page that stops on a running turn says waitingForOpenTurn, not hasMore, so a hasMore loop ends", async () => {
    const live = writeSession("s", [prompt("q", "2026-12-01T10:00:00Z"), delta("so far\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    let cursor: string | undefined
    let pages = 0
    let last
    do {
      last = await readConversationPage({ sources: [live], ...(cursor ? { cursor } : {}) })
      cursor = last.nextCursor
      pages++
    } while (last.hasMore && pages < 10)
    expect(pages).toBe(1)
    expect(last.hasMore).toBe(false)
    expect(last.waitingForOpenTurn).toBe(true)
    appendFileSync(live.path, JSON.stringify({ seq: 3, ts: "2026-12-01T10:00:02Z", kind: "turn-end" }) + "\n")
    const later = await readConversationPage({ sources: [live], cursor: cursor! })
    expect(later.turns.map(t => [t.role, t.text, t.open])).toEqual([["assistant", "so far", undefined]])
    expect(later.waitingForOpenTurn).toBeUndefined()
  })

  it("a running turn the roles filter excludes does not block the read, later sessions included", async () => {
    const a = writeSession(
      "a",
      [prompt("q", "2026-12-01T10:00:00Z"), delta("working\n", "2026-12-01T10:00:01Z"), prompt("steer", "2026-12-01T10:00:02Z")],
      { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true },
    )
    const b = writeSession("b", [prompt("next session", "2026-12-02T10:00:00Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const page = await readConversationPage({ sources: [a, b], roles: ["user"] })
    expect(page.turns.map(t => t.text)).toEqual(["q", "steer", "next session"])
    expect(page.waitingForOpenTurn).toBeUndefined()
    // Nothing comes back twice on the next read.
    appendFileSync(a.path, JSON.stringify({ seq: 4, ts: "2026-12-03T10:00:00Z", kind: "user-prompt", text: "later" }) + "\n")
    const next = await readConversationPage({ sources: [a, b], roles: ["user"], cursor: page.nextCursor! })
    expect(next.turns.map(t => t.text)).toEqual(["later"])
    // A cursor belongs to the roles it was obtained with.
    await expect(readConversationPage({ sources: [a, b], cursor: page.nextCursor! })).rejects.toThrow(/roles/)
  })

  it("an open turn outside the window does not block either", async () => {
    const a = writeSession("a", [prompt("old", "2026-11-01T10:00:00Z"), delta("old work\n", "2026-11-01T10:00:01Z")], { label: "L", startedAt: "2026-11-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("recent", "2026-12-02T10:00:00Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const page = await readConversationPage({ sources: [a, b], sinceMs: D("2026-12-01T00:00:00Z") })
    expect(page.turns.map(t => t.text)).toEqual(["recent"])
  })

  it("keeps a lineage ancestor whose descriptor is gone but whose events.jsonl is on disk", async () => {
    writeSession("gone", [prompt("from the ancestor", "2026-11-30T10:00:00Z")], { startedAt: "2026-11-30T10:00:00Z" })
    const child = writeSession("child", [prompt("from the child", "2026-12-01T10:00:00Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z" })
    const sources = sourcesForSession(
      [{ id: "child", label: "L", startedAt: child.startedAt, alive: false, resumedFrom: "gone" }],
      "child",
      tmp,
    )
    expect(sources.map(x => x.id).sort()).toEqual(["child", "gone"])
    const page = await readConversationPage({ sources })
    expect(page.turns.map(t => t.text)).toEqual(["from the ancestor", "from the child"])
  })

  it("case 1: an open turn in an older live session behind the frontier does not hide newer turns", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("a1\n", "2026-12-01T10:00:01Z"), end("2026-12-01T10:00:02Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("q2", "2026-12-02T10:00:00Z"), delta("b1\n", "2026-12-02T10:00:01Z"), end("2026-12-02T10:00:02Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z", alive: true })
    const first = await readConversationPage({ sources: [a, b] })
    appendFileSync(a.path, [prompt("again", "2026-12-03T10:00:00Z"), delta("running\n", "2026-12-03T10:00:01Z")].map((r, i) => JSON.stringify({ seq: 4 + i, ...r })).join("\n") + "\n")
    appendFileSync(b.path, [prompt("b new", "2026-12-03T11:00:00Z"), delta("b answer\n", "2026-12-03T11:00:01Z"), end("2026-12-03T11:00:02Z")].map((r, i) => JSON.stringify({ seq: 4 + i, ...r })).join("\n") + "\n")
    const second = await readConversationPage({ sources: [a, b], cursor: first.nextCursor! })
    expect(second.turns.map(t => [t.sessionId, t.text, t.open])).toEqual([
      ["a", "again", undefined],
      ["b", "b new", undefined],
      ["b", "b answer", undefined],
      ["a", "running", true],
    ])
    expect(second.waitingForOpenTurn).toBe(true)
    appendFileSync(a.path, JSON.stringify({ seq: 6, ts: "2026-12-03T12:00:00Z", kind: "turn-end" }) + "\n")
    const third = await readConversationPage({ sources: [a, b], cursor: second.nextCursor! })
    expect(third.turns.map(t => [t.sessionId, t.text, t.open])).toEqual([["a", "running", undefined]])
    expect(third.turns[0]!.seq).toBe(second.turns[3]!.seq)
    expect(third.waitingForOpenTurn).toBeUndefined()
  })

  it("case 2: with no cursor, an open turn in the first session does not hide the next sessions", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("working\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const b = writeSession("b", [prompt("q2", "2026-12-02T10:00:00Z"), delta("b1\n", "2026-12-02T10:00:01Z"), end("2026-12-02T10:00:02Z")], { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const page = await readConversationPage({ sources: [a, b] })
    expect(page.turns.map(t => [t.sessionId, t.text, t.open])).toEqual([
      ["a", "q", undefined],
      ["b", "q2", undefined],
      ["b", "b1", undefined],
      ["a", "working", true],
    ])
    // The final cursor leaves the open turn to be read again, and b is not repeated.
    appendFileSync(a.path, [delta("done\n", "2026-12-01T10:00:02Z"), end("2026-12-01T10:00:03Z")].map((r, i) => JSON.stringify({ seq: 3 + i, ...r })).join("\n") + "\n")
    const next = await readConversationPage({ sources: [a, b], cursor: page.nextCursor! })
    expect(next.turns.map(t => [t.sessionId, t.text])).toEqual([["a", "working\ndone"]])
  })

  it("a hasMore loop with limit 1 terminates, every closed turn exactly once, whatever sits in an older open session", async () => {
    const a = writeSession("a", [prompt("q", "2026-12-01T10:00:00Z"), delta("running\n", "2026-12-01T10:00:01Z")], { label: "L", startedAt: "2026-12-01T10:00:00Z", alive: true })
    const recs = []
    for (let i = 0; i < 3; i++) recs.push(prompt(`n${i}`, `2026-12-02T10:0${i}:00Z`), delta(`r${i}\n`, `2026-12-02T10:0${i}:01Z`), end(`2026-12-02T10:0${i}:02Z`))
    const b = writeSession("b", recs, { label: "L", startedAt: "2026-12-02T10:00:00Z" })
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    let page
    do {
      page = await readConversationPage({ sources: [a, b], limit: 1, ...(cursor ? { cursor } : {}) })
      seen.push(...page.turns.map(t => `${t.sessionId}:${t.text}${t.open ? "*" : ""}`))
      cursor = page.nextCursor
      pages++
    } while (page.hasMore && pages < 30)
    expect(pages).toBeLessThan(30)
    expect(seen.filter(x => !x.endsWith("*"))).toEqual(["a:q", "b:n0", "b:r0", "b:n1", "b:r1", "b:n2", "b:r2"])
    expect(page.waitingForOpenTurn).toBe(true)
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
    expect(parseTimeBound("9".repeat(400) + "h", now)).toBeUndefined()
    expect(parseTimeBound("9".repeat(40) + "d", now)).toBeUndefined()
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

  it("misses no turn of a session copied or restored with an old file date", async () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
    const old = new Date("2020-01-01T00:00:00Z")
    for (const id of ["restored", "plain"]) {
      writeSession(id, [prompt(`${id} before`, at(300)), prompt(`${id} inside`, at(10))], { label: "L", startedAt: at(301), ...(id === "restored" ? { mtime: old } : {}) })
      writeFileSync(join(tmp, id, "index.json"), JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: at(301), label: "L" }))
    }
    utimesSync(join(tmp, "restored", "index.json"), old, old)
    const texts = async (q: Record<string, string>) =>
      ((await route({ label: "L", ...q })).body as { turns: Array<{ text: string }> }).turns.map(t => t.text).sort()
    expect(await texts({ since: "1h" })).toEqual(["plain inside", "restored inside"])
    expect(await texts({ since: "6h" })).toEqual(["plain before", "plain inside", "restored before", "restored inside"])
  })

  it("keeps the whole lineage of a session when a window is given", async () => {
    const at = new Date().toISOString()
    for (const [id, from] of [["g1", undefined], ["g2", "g1"], ["g3", "g2"]] as const) {
      writeSession(id, [prompt(id, at)], { startedAt: at })
      // `g2` holds the link to `g1`; its transcript is gone.
      if (id === "g2") rmSync(join(tmp, id, "events.jsonl"))
      writeFileSync(join(tmp, id, "index.json"), JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: at, ...(from ? { resumedFrom: from } : {}) }))
    }
    const windowed = (await route({ sessionId: "g3", since: "1h" })).body as { sessions: string[] }
    const full = (await route({ sessionId: "g3" })).body as { sessions: string[] }
    expect(windowed.sessions).toEqual(full.sessions)
  })

  it("lists sessions in the order turns are emitted (start, id), route and tool alike", async () => {
    for (const [id, at] of [["z-first", "2026-12-01T10:00:00Z"], ["a-third", "2026-12-03T10:00:00Z"], ["m-second", "2026-12-02T10:00:00Z"]] as const) {
      writeSession(id, [prompt(id, at)], { label: "L", startedAt: at })
      writeFileSync(join(tmp, id, "index.json"), JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: at, label: "L" }))
    }
    const body = (await route({ label: "L" })).body as { sessions: string[]; turns: Array<{ sessionId: string }> }
    expect(body.sessions).toEqual(["z-first", "m-second", "a-third"])
    expect(body.turns.map(t => t.sessionId)).toEqual(body.sessions)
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
      { label: "L", query: "x" },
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
    expect((await conversationRows(reg, { label: "agent-x" })).filter(r => r.label === "agent-x")).toHaveLength(2)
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
    // A caller scoped to an unrelated subtree gets an explicit error, not an empty list.
    const scope = (ownerSessionId: string) => ({ token: "t", tools: new Set(["transcript_read"]), ownerSessionId, depth: 1, maxDepth: 3, maxChildren: 8, role: "executor" })
    const scoped = await callTool({ label: "agent-x" }, scope("unrelated"))
    expect(scoped.error).toBe("orchestrator_session_out_of_scope")
    expect(scoped.outOfScopeSessions).toBe(2)
    expect(scoped.turns).toBeUndefined()
    // A scope that sees only part of the label says how many sessions were left out.
    const owner = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: harness() as never, adapterSlug: "fake" }).id
    const child = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: harness() as never, adapterSlug: "fake", parentSessionId: owner, label: "agent-x" }).id
    appendFileSync(join(tmp, child, "events.jsonl"), JSON.stringify({ seq: 1, ts: new Date().toISOString(), kind: "user-prompt", text: "mine" }) + "\n")
    const partial = await callTool({ label: "agent-x" }, scope(owner))
    expect(partial.sessions).toEqual([child])
    expect(partial.outOfScopeSessions).toBe(2)
    expect(partial.turns.map((t: any) => t.text)).toEqual(["mine"])
    // The MCP tool refuses what the HTTP route refuses, with a clear message.
    for (const args of [
      { label: "agent-x", sessionId: owner },
      { label: "agent-x", query: "x" },
      { label: "agent-x", since: 3 },
      { label: "agent-x", fromTime: "2026-12-02T00:00:00Z", untilTime: "2026-12-01T00:00:00Z" },
    ]) {
      const refused = await callTool(args)
      expect(refused.error, JSON.stringify(args)).toMatch(/not both|not supported|use `fromTime`|reversed/)
    }
  })
})

