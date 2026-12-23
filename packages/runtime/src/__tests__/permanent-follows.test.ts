import "../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSentinelStore } from "@agentproto/sentinel"

import { sweepWiringLifecycle, wireRetirementCleanup } from "../automation/retirement-cleanup.js"
import { createSessionFollowStore } from "../orchestration/session-follow-store.js"
import { upsertSessionFollow } from "../orchestration/session-follow-tools.js"
import { wireSessionFollow, type SessionFollowHandle } from "../orchestration/session-follow.js"
import type { SessionMessage } from "../messaging/session-message.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { SessionDescriptor } from "../sessions/sessions.js"

const NOW = "2026-10-05T00:00:00.000Z"

function emitBurst(bus: ReturnType<typeof createSessionEventBus>): void {
  bus.emit({
    type: "task:burst",
    boardId: "ws:x",
    reason: "board-rate",
    count: 25,
    windowMs: 300_000,
    creators: ["sess_a"],
    sampleTitles: ["a", "b"],
    ts: NOW,
  })
}

describe("permanent flag on session_follow", () => {
  const deps = (permanentAllowed?: boolean) => ({
    store: createSessionFollowStore({ persist: false }),
    hasSession: () => true,
    ...(permanentAllowed !== undefined ? { permanentAllowed } : {}),
  })
  const body = { follower: "chief", selector: { all: true }, permanent: true }

  it("is refused for an ordinary session, and stores nothing", () => {
    const d = deps()
    const r = upsertSessionFollow(d, body)
    expect(r).toMatchObject({ ok: false, status: 400, error: "permanent_refused" })
    expect(d.store.list()).toEqual([])
    expect(upsertSessionFollow(deps(false), body)).toMatchObject({ ok: false, error: "permanent_refused" })
  })

  it("is accepted for the operator / a delegate, and never expires", () => {
    const d = deps(true)
    const r = upsertSessionFollow(d, body)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.follow.permanent).toBe(true)
    expect(r.follow.expiresAt).toBeUndefined()
    // An explicit expiresAt is ignored too.
    const r2 = upsertSessionFollow(d, { ...body, key: "k", selector: { cwdPrefix: "/x" }, expiresAt: "2000-01-01T00:00:00Z" })
    expect(r2.ok && r2.follow.expiresAt).toBeFalsy()
  })

  it("a non-permanent follow is unchanged: no flag, default 7-day expiry", () => {
    const r = upsertSessionFollow(deps(), { follower: "chief", selector: { all: true } })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.follow.permanent).toBeUndefined()
    expect(Date.parse(r.follow.expiresAt!)).toBeGreaterThan(Date.now())
  })

  it("a caller who may not set permanent cannot rewrite an existing permanent follow", () => {
    const d = deps(true)
    upsertSessionFollow(d, { ...body, key: "k" })
    const plain = { follower: "chief", key: "k", selector: { cwdPrefix: "/other" } }
    expect(upsertSessionFollow({ ...d, permanentAllowed: false }, plain)).toMatchObject({ ok: false, error: "permanent_refused" })
    // Same selector, no key: still the same follow.
    expect(upsertSessionFollow({ ...d, permanentAllowed: false }, { follower: "chief", selector: { all: true } })).toMatchObject({ ok: false, error: "permanent_refused" })
    expect(d.store.list()[0]!.selector).toEqual({ all: true, rootOnly: true })
  })

  it("an upsert with an explicit expiresAt leaves a permanent follow without one", () => {
    const d = deps(true)
    upsertSessionFollow(d, { ...body, key: "k" })
    const r = upsertSessionFollow(d, { follower: "chief", key: "k", selector: { all: true }, expiresAt: "2099-01-01T00:00:00Z" })
    expect(r.ok && r.follow.permanent).toBe(true)
    expect(r.ok && "expiresAt" in r.follow).toBe(false)
  })

  it("stays permanent across an upsert that omits the flag", () => {
    const d = deps(true)
    upsertSessionFollow(d, { ...body, key: "k" })
    const again = upsertSessionFollow(d, { follower: "chief", key: "k", selector: { all: true } })
    expect(again.ok && again.follow.permanent).toBe(true)
    expect(again.ok && again.follow.expiresAt).toBeUndefined()
  })
})

describe("task-burst follow event", () => {
  let tmp: string
  let handle: SessionFollowHandle | undefined
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "burst-follow-"))
  })
  afterEach(() => {
    handle?.dispose()
    rmSync(tmp, { recursive: true, force: true })
  })

  function setup(follows: Array<Parameters<ReturnType<typeof createSessionFollowStore>["upsert"]>[0]>, descs: Array<Partial<SessionDescriptor> & { id: string }> = []) {
    const bus = createSessionEventBus()
    const sessions = new Map(descs.map(d => [d.id, d]))
    const sent: SessionMessage[] = []
    const registry = {
      get: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      peek: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      sendMessage: vi.fn(async (msg: SessionMessage) => (sent.push(msg), {})),
    }
    const store = createSessionFollowStore({ persist: false })
    for (const f of follows) store.upsert({ batchMs: 0, ...f })
    const parkedPath = join(tmp, "parked.jsonl")
    handle = wireSessionFollow({
      registry,
      sessionEvents: bus,
      store,
      readLastOutput: () => undefined,
      parkedPath,
      prSentPath: join(tmp, "pr-sent.jsonl"),
      ledgerPath: join(tmp, "ledger.jsonl"),
      log: () => {},
    })
    return { bus, sent, store, parkedPath }
  }
  const alive = (id: string): Partial<SessionDescriptor> & { id: string } => ({ id, status: "running", cwd: "/w" })

  it("reaches a follow that asks for it and has no board selector", async () => {
    const { bus, sent } = setup([{ follower: "chief", selector: { all: true }, events: ["task-burst"] }], [alive("chief")])
    emitBurst(bus)
    await handle!.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain("task-burst")
    expect(sent[0]!.text).toContain("board-rate on ws:x")
  })

  it("skips board-selector follows and follows on the default event list", async () => {
    const { bus, sent, store } = setup(
      [
        { follower: "chief", selector: { boardId: "ws:x" }, events: ["task-burst", "task-changed"] },
        { follower: "chief", selector: { cwdPrefix: "/w" } },
      ],
      [alive("chief")],
    )
    expect(store.list().every(f => f.events.includes("task-burst") === (f.selector.boardId !== undefined))).toBe(true)
    emitBurst(bus)
    await handle!.flush()
    expect(sent).toHaveLength(0)
  })

  it("a permanent follow on explicit sessionIds survives all of them exiting; a plain one is closed", async () => {
    const { bus, store } = setup(
      [
        { follower: "chief", selector: { sessionIds: ["w1"] }, permanent: true },
        { follower: "chief", selector: { sessionIds: ["w2"] }, key: "plain" },
      ],
      [alive("chief"), { id: "w1", status: "exited" }, { id: "w2", status: "exited" }],
    )
    expect(store.list().find(f => f.selector.sessionIds?.[0] === "w1")!.untilExit).toBe(false)
    for (const sessionId of ["w1", "w2"]) bus.emit({ type: "session:exited", sessionId, status: "exited", ts: NOW } as never)
    await handle!.flush()
    expect(store.list().map(f => f.selector.sessionIds?.[0])).toEqual(["w1"])
  })

  it("a permanent follow whose follower is retired keeps the digest parked, not dropped", async () => {
    const { bus, sent, parkedPath, store } = setup(
      [{ follower: "gone", selector: { all: true }, events: ["task-burst"], permanent: true }],
      [{ id: "gone", status: "exited", archived: true }],
    )
    emitBurst(bus)
    await handle!.flush()
    expect(sent).toHaveLength(0)
    const line = JSON.parse(readFileSync(parkedPath, "utf8").trim())
    expect(line).toMatchObject({ follower: "gone", permanent: true })
    expect(store.list()).toHaveLength(1)
  })

  it("a digest of an ordinary follow is not marked permanent because a sibling follow is", async () => {
    const { bus, parkedPath } = setup(
      [
        { follower: "gone", selector: { all: true }, events: ["turn-end"], permanent: true },
        { follower: "gone", selector: { cwdPrefix: "/w" }, events: ["task-burst"] },
      ],
      [{ id: "gone", status: "exited", archived: true }],
    )
    emitBurst(bus)
    await handle!.flush()
    const line = JSON.parse(readFileSync(parkedPath, "utf8").trim())
    expect(line.follower).toBe("gone")
    expect(line.permanent).toBeUndefined()
  })

  it("a permanent follow whose follower was forgotten parks too; a plain one drops", async () => {
    const perm = setup([{ follower: "forgotten", selector: { all: true }, events: ["task-burst"], permanent: true }])
    emitBurst(perm.bus)
    await handle!.flush()
    expect(readFileSync(perm.parkedPath, "utf8")).toContain("forgotten")
    handle!.dispose()
    const plain = setup([{ follower: "forgotten2", selector: { all: true }, events: ["task-burst"] }])
    emitBurst(plain.bus)
    await handle!.flush()
    expect(readFileSync(plain.parkedPath, "utf8")).not.toContain("forgotten2")
  })
})

describe("permanent follows vs retirement cleanup", () => {
  const spawn = (reg: ReturnType<typeof createSessionsRegistry>, label: string): string =>
    reg.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      adapterSlug: "fake",
      label,
      agentSession: { sessionId: `acp_${label}`, async *send() {}, async cancel() {}, async close() {} },
    }).id

  function setup(wire = false) {
    const reg = createSessionsRegistry({ persist: false })
    const followStore = createSessionFollowStore({ persist: false })
    const sentinelStore = createSentinelStore({ persist: false })
    const cancelSentinel = vi.fn(async (id: string) => void sentinelStore.remove(id))
    const replayFollowParked = vi.fn(async () => 0)
    const deps = { registry: reg, followStore, sentinelStore, cancelSentinel, replayFollowParked, log: () => {} }
    if (wire) wireRetirementCleanup(deps)
    return { reg, followStore, sentinelStore, cancelSentinel, replayFollowParked, deps }
  }

  it("retirement with a successor re-points a permanent follow and hands parked digests over", async () => {
    const { reg, followStore, replayFollowParked } = setup(true)
    const old = spawn(reg, "old")
    const next = spawn(reg, "next")
    const f = followStore.upsert({ follower: old, selector: { all: true }, permanent: true }).follow
    reg.markRetired(old, { continuedTo: next, cause: "continued" })
    expect(followStore.get(f.id)?.follower).toBe(next)
    await Promise.resolve()
    expect(replayFollowParked).toHaveBeenCalled()
  })

  it("a forgotten follower without a successor: permanent kept, plain follow deleted", () => {
    const { reg, followStore } = setup(true)
    const old = spawn(reg, "old")
    const perm = followStore.upsert({ follower: old, selector: { all: true }, permanent: true }).follow
    const plain = followStore.upsert({ follower: old, selector: { cwdPrefix: "/tmp" } }).follow
    reg.markRetired(old, { cause: "forgotten" })
    expect(followStore.get(perm.id)?.follower).toBe(old)
    expect(followStore.get(plain.id)).toBeUndefined()
  })

  it("sweep: archived follower without successor keeps the permanent follow, removes the plain one", async () => {
    const { reg, deps, followStore } = setup()
    const old = spawn(reg, "old")
    const perm = followStore.upsert({ follower: old, selector: { all: true }, permanent: true }).follow
    const plain = followStore.upsert({ follower: old, selector: { cwdPrefix: "/tmp" } }).follow
    reg.kill(old)
    reg.archiveSession(old)
    const result = await sweepWiringLifecycle(deps)
    expect(result.followsRemoved).toBe(1)
    expect(followStore.get(perm.id)).toBeDefined()
    expect(followStore.get(plain.id)).toBeUndefined()
  })

  it("sweep: a row gone from the registry keeps a permanent follow", async () => {
    const { deps, followStore } = setup()
    const perm = followStore.upsert({ follower: "sess_missing", selector: { all: true }, permanent: true }).follow
    await sweepWiringLifecycle(deps)
    expect(followStore.get(perm.id)).toBeDefined()
  })

  it("sweep: a successor appears later, the permanent follow is re-pointed and parked digests replayed", async () => {
    const { reg, deps, followStore, replayFollowParked } = setup()
    const old = spawn(reg, "old")
    const perm = followStore.upsert({ follower: old, selector: { all: true }, permanent: true }).follow
    reg.kill(old)
    reg.archiveSession(old)
    await sweepWiringLifecycle(deps)
    expect(followStore.get(perm.id)?.follower).toBe(old)
    const next = spawn(reg, "next")
    reg.markRetired(old, { continuedTo: next, cause: "continued" })
    replayFollowParked.mockClear()
    const result = await sweepWiringLifecycle(deps)
    expect(result.followsRelinked).toBe(1)
    expect(followStore.get(perm.id)?.follower).toBe(next)
    expect(replayFollowParked).toHaveBeenCalled()
  })

  it("sweep: permanent ignores expiresAt, a plain follow expires, a sentinel still expires", async () => {
    const { reg, deps, followStore, sentinelStore } = setup()
    const live = spawn(reg, "live")
    const permanent = followStore.upsert({ follower: live, selector: { all: true }, permanent: true }).follow
    const plain = followStore.upsert({ follower: live, selector: { cwdPrefix: "/tmp" }, expiresAt: "2000-01-01T00:00:00.000Z" }).follow
    const sentinel = sentinelStore.create({
      provider: "fake",
      handle: { provider: "fake", remoteId: "fake:w", cursor: "0" },
      spec: { match: [{ subject: "fake:w", types: ["*"] }], until: { kind: "never" }, target: { kind: "session", sessionId: live, urgency: "fyi" } },
    } as never)
    sentinelStore.update(sentinel.id, { expiresAt: "2000-01-01T00:00:00.000Z" } as never)
    const result = await sweepWiringLifecycle(deps)
    expect(followStore.get(permanent.id)).toBeDefined()
    expect(followStore.get(plain.id)).toBeUndefined()
    expect(result).toMatchObject({ followsRemoved: 1, sentinelsCancelled: 1 })
    expect(sentinelStore.get(sentinel.id)).toBeUndefined()
  })
})
