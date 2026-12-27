import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createSessionFollowStore,
  DEFAULT_FOLLOW_BATCH_MS,
  DEFAULT_FOLLOW_TTL_MS,
  FOLLOW_EVENTS,
} from "../session-follow-store.js"

describe("session-follow-store", () => {
  let dir: string
  let file: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "follow-store-"))
    file = join(dir, "follows.json")
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("resolves the documented defaults", () => {
    const store = createSessionFollowStore({ persist: false })
    const { follow, created } = store.upsert({ follower: "chief", selector: { all: true } })
    expect(created).toBe(true)
    expect(follow.id).toMatch(/^fol_/)
    expect(follow.events).toEqual(FOLLOW_EVENTS.filter(e => e !== "task-burst"))
    expect(follow.batchMs).toBe(DEFAULT_FOLLOW_BATCH_MS)
    expect(follow.batchMs).toBe(15_000)
    expect(follow.skipEmptyTurns).toBe(true)
    expect(follow.excludeFollowerChildren).toBe(true)
    expect(follow.urgency).toBe("next-turn")
    expect(follow.selector.rootOnly).toBe(true) // all => rootOnly
    expect(Number.isNaN(Date.parse(follow.createdAt))).toBe(false)
  })

  it("scopes a key to its follower: two followers reusing a key do not overwrite each other", () => {
    const store = createSessionFollowStore({ persist: false })
    const a = store.upsert({ follower: "A", key: "task-test", selector: { sessionIds: ["x"] } })
    const b = store.upsert({ follower: "B", key: "task-test", selector: { sessionIds: ["y"] } })
    expect(a.created).toBe(true)
    expect(b.created).toBe(true)
    expect(b.follow.id).not.toBe(a.follow.id)
    expect(store.list()).toHaveLength(2)
    // Same follower + same key still upserts in place.
    const a2 = store.upsert({ follower: "A", key: "task-test", selector: { sessionIds: ["z"] } })
    expect(a2.created).toBe(false)
    expect(a2.follow.id).toBe(a.follow.id)
    expect(store.list()).toHaveLength(2)
    expect(store.find("task-test", "B")?.id).toBe(b.follow.id)
    // Removing by key with a follower only touches that follower's follow.
    expect(store.remove("task-test", "A")?.id).toBe(a.follow.id)
    expect(store.list().map(f => f.follower)).toEqual(["B"])
  })

  it("gives a follow an expiresAt backstop, and an explicit value wins", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z")
    const store = createSessionFollowStore({ persist: false, nowMs: () => now })
    const automatic = store.upsert({ follower: "c", selector: { all: true } }).follow
    expect(automatic.expiresAt).toBe(new Date(now + DEFAULT_FOLLOW_TTL_MS).toISOString())
    const explicit = store.upsert({
      follower: "c",
      selector: { all: true },
      expiresAt: "2027-01-01T00:00:00.000Z",
    }).follow
    expect(explicit.expiresAt).toBe("2027-01-01T00:00:00.000Z")
  })

  it("falls back to the default TTL when expiresAt is unparseable", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z")
    const store = createSessionFollowStore({ persist: false, nowMs: () => now })
    const follow = store.upsert({
      follower: "c",
      selector: { all: true },
      expiresAt: "not-a-date",
    }).follow
    expect(follow.expiresAt).toBe(
      new Date(now + DEFAULT_FOLLOW_TTL_MS).toISOString(),
    )
  })

  it("keeps an existing expiry when an upsert by key omits it", () => {
    const store = createSessionFollowStore({ persist: false })
    const a = store.upsert({ key: "k", follower: "c", selector: { all: true } }).follow
    const b = store.upsert({ key: "k", follower: "c", selector: { all: true }, batchMs: 100 }).follow
    expect(b.expiresAt).toBe(a.expiresAt)
  })

  it("rootOnly defaults to false without `all`, and an explicit value wins", () => {
    const store = createSessionFollowStore({ persist: false })
    expect(store.upsert({ follower: "c", selector: { cwdPrefix: "/x" } }).follow.selector.rootOnly).toBe(false)
    expect(store.upsert({ follower: "c", selector: { all: true, rootOnly: false } }).follow.selector.rootOnly).toBe(false)
  })

  it("upsert by key keeps id + createdAt and replaces the rest", () => {
    let t = 1_000
    const store = createSessionFollowStore({ persist: false, nowMs: () => (t += 1000) })
    const a = store.upsert({ key: "k", follower: "c", selector: { all: true }, batchMs: 100 })
    const b = store.upsert({ key: "k", follower: "c", selector: { sessionIds: ["x"] }, batchMs: 200 })
    expect(a.created).toBe(true)
    expect(b.created).toBe(false)
    expect(b.follow.id).toBe(a.follow.id)
    expect(b.follow.createdAt).toBe(a.follow.createdAt)
    expect(b.follow.batchMs).toBe(200)
    expect(b.follow.selector.sessionIds).toEqual(["x"])
    expect(store.list()).toHaveLength(1)
  })

  it("upsert by key can change urgency", () => {
    const store = createSessionFollowStore({ persist: false })
    const a = store.upsert({ key: "k", follower: "c", selector: { all: true } })
    expect(a.follow.urgency).toBe("next-turn")
    const b = store.upsert({ key: "k", follower: "c", selector: { all: true }, urgency: "fyi" })
    expect(b.created).toBe(false)
    expect(b.follow.urgency).toBe("fyi")
    expect(store.find("k")?.urgency).toBe("fyi")
    expect(store.upsert({ key: "k", follower: "c", selector: { all: true }, urgency: "next-turn" }).follow.urgency).toBe(
      "next-turn",
    )
  })

  it("persists urgency fyi across reload; old records without urgency load as next-turn", () => {
    const store = createSessionFollowStore({ filePath: file })
    const f = store.upsert({ key: "k", follower: "c", selector: { all: true }, urgency: "fyi" }).follow
    store.flushSync()
    expect(createSessionFollowStore({ filePath: file }).find("k")?.urgency).toBe("fyi")

    const { urgency: _omit, ...legacy } = f
    writeFileSync(file, JSON.stringify({ [f.id]: legacy }))
    expect(createSessionFollowStore({ filePath: file }).find("k")?.urgency).toBe("next-turn")
  })

  it("without a key, a different selector creates a new follow", () => {
    const store = createSessionFollowStore({ persist: false })
    store.upsert({ follower: "c", selector: { all: true } })
    store.upsert({ follower: "c", selector: { cwdPrefix: "/w" } })
    expect(store.list()).toHaveLength(2)
  })

  it("finds / removes by id or key; list filters by follower", () => {
    const store = createSessionFollowStore({ persist: false })
    const a = store.upsert({ key: "ka", follower: "c1", selector: { all: true } }).follow
    const b = store.upsert({ follower: "c2", selector: { all: true } }).follow
    expect(store.find("ka")?.id).toBe(a.id)
    expect(store.find(a.id)?.id).toBe(a.id)
    expect(store.list({ follower: "c2" }).map(f => f.id)).toEqual([b.id])
    expect(store.remove("ka")?.id).toBe(a.id)
    expect(store.remove("ka")).toBeUndefined()
    expect(store.remove(b.id)?.id).toBe(b.id)
    expect(store.list()).toEqual([])
  })

  it("dedupes ids/labels and drops empty exclude", () => {
    const store = createSessionFollowStore({ persist: false })
    const f = store.upsert({
      follower: "c",
      selector: { sessionIds: ["a", "a", "b"] },
      exclude: { sessionIds: ["x", "x"], labels: [] },
    }).follow
    expect(f.selector.sessionIds).toEqual(["a", "b"])
    expect(f.exclude).toEqual({ sessionIds: ["x"] })
    expect(store.upsert({ follower: "c", selector: { all: true }, exclude: {} }).follow.exclude).toBeUndefined()
  })

  it("setFollower re-points a follow", () => {
    const store = createSessionFollowStore({ persist: false })
    const f = store.upsert({ follower: "old", selector: { all: true } }).follow
    expect(store.setFollower(f.id, "new")?.follower).toBe("new")
    expect(store.get(f.id)?.follower).toBe("new")
    expect(store.setFollower("nope", "x")).toBeUndefined()
  })

  it("stores silentTurns markers and updates them on upsert", () => {
    const store = createSessionFollowStore({ persist: false })
    const first = store.upsert({
      follower: "chief",
      key: "k",
      selector: { all: true },
      silentTurns: { texts: ["RIEN"] },
    }).follow
    expect(first.silentTurns).toEqual({ texts: ["RIEN"] })
    const second = store.upsert({
      follower: "chief",
      key: "k",
      selector: { all: true },
      silentTurns: { texts: ["OK"], tools: ["skip_turn"] },
    }).follow
    expect(second.id).toBe(first.id)
    expect(second.silentTurns).toEqual({ texts: ["OK"], tools: ["skip_turn"] })
  })

  it("persists and reloads (round trip, mode 0600)", () => {
    const store = createSessionFollowStore({ filePath: file })
    const f = store.upsert({
      key: "k",
      follower: "chief",
      selector: { all: true, cwdPrefix: "/w" },
      exclude: { labels: ["judge"] },
      events: ["exited", "crashed"],
      batchMs: 0,
      skipEmptyTurns: false,
      silentTurns: { texts: ["RIEN"], tools: ["skip_turn"] },
    }).follow
    store.flushSync()
    expect(statSync(file).mode & 0o777).toBe(0o600)

    const reloaded = createSessionFollowStore({ filePath: file })
    expect(reloaded.list()).toEqual([f])
    expect(reloaded.find("k")).toEqual(f)

    reloaded.remove("k")
    reloaded.flushSync()
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({})
  })

  it("a follow whose follower is gone is still stored (no registry coupling)", () => {
    const store = createSessionFollowStore({ filePath: file })
    store.upsert({ follower: "dead-session", selector: { all: true } })
    store.flushSync()
    expect(createSessionFollowStore({ filePath: file }).list()[0]?.follower).toBe("dead-session")
  })

  it("a corrupt file starts empty instead of throwing", () => {
    writeFileSync(file, "{not json")
    expect(createSessionFollowStore({ filePath: file }).list()).toEqual([])
  })

  it("does not create a second follow for an identical selector of the same follower", () => {
    const store = createSessionFollowStore({ persist: false })
    const first = store.upsert({ follower: "chief", key: "child-a", selector: { sessionIds: ["a", "b"] } })
    const again = store.upsert({ follower: "chief", selector: { sessionIds: ["b", "a"] }, batchMs: 5_000 })
    expect(again.created).toBe(false)
    expect(again.follow.id).toBe(first.follow.id)
    expect(again.follow.key).toBe("child-a")
    expect(store.upsert({ follower: "chief", key: "x", selector: { sessionIds: ["a", "b"] } }).follow.key).toBe("child-a")
    expect(again.follow.batchMs).toBe(5_000)
    expect(store.list()).toHaveLength(1)
    // another follower, or another selector, is a distinct follow
    expect(store.upsert({ follower: "other", selector: { sessionIds: ["a", "b"] } }).created).toBe(true)
    expect(store.upsert({ follower: "chief", selector: { sessionIds: ["a"] } }).created).toBe(true)
    expect(store.upsert({ follower: "z", selector: { all: true, cwdPrefix: "/w" } }).created).toBe(true)
    expect(store.upsert({ follower: "z", selector: { cwdPrefix: "/w", all: true } }).created).toBe(false)
  })

  describe("one-shot follows", () => {
    it("never merges with a standing follow of the same selector, in either order", () => {
      const store = createSessionFollowStore({ persist: false })
      const standing = store.upsert({ follower: "c", selector: { sessionIds: ["w"] } })
      const once = store.upsert({ follower: "c", selector: { sessionIds: ["w"] }, once: true, key: "k1" })
      expect(once.created).toBe(true)
      expect(once.follow.id).not.toBe(standing.follow.id)
      expect(store.get(standing.follow.id)?.once).toBeUndefined()
      const again = store.upsert({ follower: "c", selector: { sessionIds: ["w"] } })
      expect(again.follow.id).toBe(standing.follow.id)
      expect(store.list()).toHaveLength(2)
    })

    it("is matched by its own key only: a standing follow with the same key is not replaced", () => {
      const store = createSessionFollowStore({ persist: false })
      const standing = store.upsert({ follower: "c", selector: { sessionIds: ["a"] }, key: "same" })
      const once = store.upsert({ follower: "c", selector: { sessionIds: ["b"] }, key: "same", once: true })
      expect(once.created).toBe(true)
      expect(store.get(standing.follow.id)?.selector.sessionIds).toEqual(["a"])
      const replaced = store.upsert({ follower: "c", selector: { sessionIds: ["b"] }, key: "same", once: true })
      expect(replaced.created).toBe(false)
      expect(replaced.follow.id).toBe(once.follow.id)
    })

    it("consumeOnce removes synchronously, only once, only a one-shot, and stays quiet to removal listeners", () => {
      const store = createSessionFollowStore({ persist: false })
      const removed: string[] = []
      store.onRemoved(f => removed.push(f.id))
      const standing = store.upsert({ follower: "c", selector: { all: true } }).follow
      const once = store.upsert({ follower: "c", selector: { sessionIds: ["w"] }, once: true }).follow
      expect(store.consumeOnce(standing.id)).toBeUndefined()
      expect(store.consumeOnce(once.id)?.id).toBe(once.id)
      expect(store.consumeOnce(once.id)).toBeUndefined()
      expect(removed).toEqual([])
      store.remove(standing.id)
      expect(removed).toEqual([standing.id])
    })

    it("persists, and an old record without the field loads as a standing follow", () => {
      const first = createSessionFollowStore({ filePath: file })
      const once = first.upsert({ follower: "c", selector: { sessionIds: ["w"] }, once: true }).follow
      const standing = first.upsert({ follower: "c", selector: { all: true } }).follow
      first.flushSync()
      const second = createSessionFollowStore({ filePath: file })
      expect(second.get(once.id)?.once).toBe(true)
      expect(second.get(standing.id)?.once).toBeUndefined()
    })
  })
})
