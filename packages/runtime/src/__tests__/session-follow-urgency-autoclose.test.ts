import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { SessionDescriptor } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import type { SessionMessage } from "../messaging/session-message.js"
import { createSessionFollowStore } from "../orchestration/session-follow-store.js"
import { wireSessionFollow, type SessionFollowHandle } from "../orchestration/session-follow.js"

const NOW = "2026-10-05T00:00:00.000Z"

describe("session-follow urgency partitioning and untilExit", () => {
  let bus: SessionEventBus
  let handle: SessionFollowHandle | undefined
  let tmp: string

  beforeEach(() => {
    bus = createSessionEventBus()
    tmp = mkdtempSync(join(tmpdir(), "session-follow-urg-"))
  })
  afterEach(() => {
    handle?.dispose()
    handle = undefined
    rmSync(tmp, { recursive: true, force: true })
  })

  function setup(descs: Array<Partial<SessionDescriptor> & { id: string }>) {
    const sessions = new Map(descs.map(d => [d.id, d]))
    const sent: SessionMessage[] = []
    const store = createSessionFollowStore({ persist: false })
    handle = wireSessionFollow({
      registry: {
        get: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
        peek: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
        sendMessage: vi.fn(async (msg: SessionMessage) => {
          sent.push(msg)
          return {}
        }),
      },
      sessionEvents: bus,
      store,
      readLastOutput: () => undefined,
      parkedPath: join(tmp, "parked.jsonl"),
      log: () => {},
      now: () => Date.parse(NOW),
    })
    return { sent, store, sessions }
  }
  const turnEnd = (sessionId: string): void =>
    bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: NOW } as never)
  const exited = (sessionId: string): void =>
    bus.emit({ type: "session:exited", sessionId, status: "exited", ts: NOW } as never)
  const run = (id: string) => ({ id, status: "running" as const, cwd: "/w" })

  it("keeps fyi events out of the next-turn digest", async () => {
    const { sent, store } = setup([run("chief"), run("a"), run("b")])
    store.upsert({ follower: "chief", selector: { all: true }, urgency: "fyi", batchMs: 600_000 })
    store.upsert({ follower: "chief", selector: { sessionIds: ["a"] }, urgency: "next-turn", batchMs: 0 })
    turnEnd("a")
    turnEnd("b")
    await handle!.flush()
    const wake = sent.filter(m => m.urgency === "next-turn")
    const fyi = sent.filter(m => m.urgency === "fyi")
    expect(wake).toHaveLength(1)
    expect(wake[0]!.text).toContain("(a)")
    expect(wake[0]!.text).not.toContain("(b)")
    expect(fyi).toHaveLength(1)
    expect(fyi[0]!.text).toContain("(b)")
  })

  it("never wakes for a follower whose only matches are fyi", async () => {
    const { sent, store } = setup([run("chief"), run("a"), run("b")])
    store.upsert({ follower: "chief", selector: { all: true }, urgency: "fyi", batchMs: 0 })
    store.upsert({ follower: "chief", selector: { sessionIds: ["a"] }, urgency: "next-turn", batchMs: 0 })
    turnEnd("b")
    await handle!.flush()
    expect(sent.map(m => m.urgency)).toEqual(["fyi"])
  })

  it("closes a sessionIds follow once all its sessions ended, after the last digest", async () => {
    const { sent, store } = setup([run("chief"), run("a"), run("b")])
    store.upsert({ follower: "chief", selector: { sessionIds: ["a", "b"] }, batchMs: 0 })
    exited("a")
    await handle!.flush()
    expect(store.list()).toHaveLength(1)
    exited("b")
    expect(store.list()).toHaveLength(1) // digest still pending
    await handle!.flush()
    expect(sent).toHaveLength(2)
    expect(store.list()).toHaveLength(0)
  })

  it("keeps the follow with untilExit:false, and leaves all-selectors alone", async () => {
    const { store } = setup([run("chief"), run("a")])
    store.upsert({ follower: "chief", selector: { sessionIds: ["a"] }, untilExit: false, batchMs: 0 })
    store.upsert({ follower: "chief", selector: { all: true }, batchMs: 0 })
    exited("a")
    await handle!.flush()
    expect(store.list()).toHaveLength(2)
  })
})
