/**
 * The parked follow journal is bounded: old digests of a follower that is
 * over are dropped, anything somebody could still come back for is kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type SessionDescriptor } from "../../sessions/sessions.js"
import { createSessionFollowStore } from "../session-follow-store.js"
import { wireSessionFollow, type SessionFollowRegistry } from "../session-follow.js"

const NOW = Date.parse("2026-06-30T12:00:00.000Z")
const daysAgo = (days: number): string => new Date(NOW - days * 24 * 60 * 60_000).toISOString()

type Row = Partial<SessionDescriptor>
const stopped = (days: number, extra: Row = {}): Row => ({
  status: "killed",
  endedReason: "operator-stopped",
  endedAt: daysAgo(days),
  ...extra,
})

describe("parked follow journal retention", () => {
  let tmp: string
  let parkedPath: string
  let rows: Map<string, SessionDescriptor>
  let logs: string[]
  let handle: ReturnType<typeof wireSessionFollow> | undefined
  const sendMessage = vi.fn<SessionFollowRegistry["sendMessage"]>(async () => ({}))

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "parked-journal-"))
    parkedPath = join(tmp, "parked.jsonl")
    rows = new Map()
    logs = []
    sendMessage.mockReset().mockResolvedValue({})
  })
  afterEach(() => {
    handle?.dispose()
    handle = undefined
    rmSync(tmp, { recursive: true, force: true })
  })

  const row = (id: string, desc: Row): void => void rows.set(id, { id, cwd: "/work", ...desc } as SessionDescriptor)
  const line = (follower: string, days: number | undefined, text = "digest"): string =>
    JSON.stringify({ follower, text, urgency: "next-turn", ...(days === undefined ? {} : { ts: daysAgo(days) }) })
  const write = (...lines: string[]): void => writeFileSync(parkedPath, lines.join("\n") + "\n")
  const journal = (): string[] => readFileSync(parkedPath, "utf8").split("\n").filter(Boolean)
  const wire = (registry?: SessionFollowRegistry) =>
    (handle = wireSessionFollow({
      registry: registry ?? { get: id => rows.get(id), peek: id => rows.get(id), sendMessage },
      sessionEvents: createSessionEventBus(),
      store: createSessionFollowStore({ persist: false }),
      parkedPath,
      now: () => NOW,
      log: text => void logs.push(text),
    }))

  it("drops old lines of a missing or long-ended follower and logs one line with the count", async () => {
    row("over", stopped(60))
    row("old", stopped(60, { continuedTo: "next" }))
    row("next", stopped(45))
    const keep = line("over", 29)
    write(line("over", 40, "a"), line("over", 41, "b"), keep, line("gone", 31), line("old", 50))
    expect(await wire().replayParked()).toBe(0)
    expect(journal()).toEqual([keep])
    expect(logs.filter(l => l.includes("dropped"))).toEqual([expect.stringContaining("dropped 4 parked digest(s)")])
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each<[string, Row, Row?]>([
    ["crashed: it can still be resumed", { status: "error", endedReason: "crashed", endedAt: daysAgo(60) }],
    ["idle-reaped: it can still be resumed", { status: "killed", endedReason: "idle-reaped", endedAt: daysAgo(60) }],
    ["stopped recently: a human may bring it back", stopped(3)],
    ["ended long ago but archived recently", stopped(60, { archived: true, archivedAt: daysAgo(3) })],
    ["retired with no recorded end", { status: "killed", endedReason: "operator-stopped" }],
    ["superseded by a dead successor that can be resumed", stopped(60, { continuedTo: "next" }), { status: "killed", endedReason: "idle-reaped", endedAt: daysAgo(45) }],
    ["superseded by a successor stopped recently", stopped(60, { continuedTo: "next" }), stopped(3)],
  ])("keeps old lines of a follower %s", async (_name, follower, next) => {
    row("chief", follower)
    if (next) row("next", next)
    write(line("chief", 50))
    const before = statSync(parkedPath).ino
    await wire().replayParked()
    expect(journal()).toEqual([line("chief", 50)])
    // Nothing to drop: the file is not rewritten.
    expect(statSync(parkedPath).ino).toBe(before)
  })

  it("keeps a line with no readable timestamp and a line it cannot parse", async () => {
    const lines = [line("gone", undefined), JSON.stringify({ follower: "gone", text: "x", ts: "soon" }), "{broken"]
    write(...lines, line("gone", 31))
    await wire().replayParked()
    expect(journal()).toEqual(lines)
  })

  it("delivers an old line, instead of dropping it, when the follower is back or has a live successor", async () => {
    row("back", { status: "running" })
    row("old", stopped(60, { continuedTo: "live" }))
    row("live", { status: "running" })
    write(line("back", 50), line("old", 50))
    expect(await wire().replayParked()).toBe(2)
    expect(sendMessage.mock.calls.map(([msg]) => msg.to)).toEqual(["back", "live"])
    expect(journal()).toEqual([])
  })

  it("preserves what happens during a replay: a digest parked, a follower revived", async () => {
    row("over", stopped(60))
    row("revived", stopped(60))
    row("back", { status: "running" })
    const parkedMeanwhile = line("over", 0, "new")
    write(line("over", 40), line("revived", 40), line("back", 1))
    sendMessage.mockImplementation(async () => {
      appendFileSync(parkedPath, parkedMeanwhile + "\n")
      row("revived", { status: "running" })
      return {}
    })
    expect(await wire().replayParked()).toBe(1)
    expect(journal()).toEqual([line("revived", 40), parkedMeanwhile])
  })

  it("against a real registry: only the lines of the row stopped recently stay", async () => {
    const persistPath = join(tmp, "sessions.json")
    const base = {
      kind: "agent-cli", workspaceSlug: "default", command: "fake", pid: null, startedAt: daysAgo(90),
      busy: false, adapterSlug: "fake", adapterSessionId: "acp", cwd: tmp,
    }
    writeFileSync(persistPath, JSON.stringify({
      sessions: [
        { ...base, id: "sess_old", ...stopped(60) },
        { ...base, id: "sess_recent", ...stopped(5) },
      ],
    }))
    const registry = createSessionsRegistry({ persist: true, persistPath, transcriptDir: join(tmp, "transcripts") })
    try {
      write(line("sess_old", 40), line("sess_recent", 40), line("sess_gone", 40))
      await wire(registry).replayParked()
      expect(journal()).toEqual([line("sess_recent", 40)])
    } finally {
      registry.shutdown()
    }
  })
})
