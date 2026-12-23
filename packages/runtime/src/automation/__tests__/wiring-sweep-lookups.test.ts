/**
 * `registry.get(id)` rebuilds a cross-session `waitingOn` index on every call.
 * The wiring sweep runs every minute and looks a session up for each follow,
 * each sentinel and each parked digest, so those lookups must not trigger a
 * rebuild. `peek(id)` is the lookup they use: same row resolution as `get`,
 * no read-time projection.
 */

import "../../sentinel-platform.js"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSentinelStore } from "@agentproto/sentinel"

import { createSessionFollowStore } from "../../orchestration/session-follow-store.js"
import { wireSessionFollow } from "../../orchestration/session-follow.js"
import { resetColdSessionCache } from "../../sessions/cold-list.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../../sessions/sessions.js"
import { sweepWiringLifecycle } from "../retirement-cleanup.js"

const WINDOW = 10 * 60_000
const HOUR = 60 * 60_000

describe("wiring sweep lookups", () => {
  let tmp: string
  let clock: number
  let indexBuilds: number
  let registry: SessionsRegistry
  const bus = createSessionEventBus()

  beforeEach(() => {
    resetColdSessionCache()
    tmp = mkdtempSync(join(tmpdir(), "wiring-sweep-"))
    clock = Date.now()
    indexBuilds = 0
    registry = createSessionsRegistry({
      persist: true,
      persistPath: join(tmp, "sessions.json"),
      transcriptDir: join(tmp, "transcripts"),
      externalSessionLivenessMs: WINDOW,
      externalNow: () => clock,
      waitingOnIndex: () => {
        indexBuilds++
        return new Map()
      },
    })
  })
  afterEach(() => {
    registry.shutdown()
    resetColdSessionCache()
    rmSync(tmp, { recursive: true, force: true })
  })

  const spawn = (label: string): string =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: tmp,
      adapterSlug: "fake",
      label,
      agentSession: { sessionId: `acp_${label}`, async *send() {}, async cancel() {}, async close() {} },
    }).id

  it("sweeps follows, sentinels and parked digests without building the cross-session index", async () => {
    const chief = spawn("chief")
    const retired = spawn("retired")
    const old = spawn("old")
    const next = spawn("next")
    registry.markRetired(old, { continuedTo: next, cause: "continued" })
    registry.kill(retired)
    registry.archiveSession(retired)

    const followStore = createSessionFollowStore({ persist: false })
    const kept = followStore.upsert({ follower: chief, selector: { sessionIds: [next] } }).follow
    const moved = followStore.upsert({ follower: old, selector: { all: true } }).follow
    const dropped = followStore.upsert({ follower: retired, selector: { all: true } }).follow
    const sentinelStore = createSentinelStore({ persist: false })
    const sentinel = sentinelStore.create({
      provider: "fake",
      handle: { provider: "fake", remoteId: "fake:w", cursor: "0" },
      spec: {
        match: [{ subject: "fake:w", types: ["*"] }],
        until: { kind: "never" },
        target: { kind: "session", sessionId: old, urgency: "fyi" },
      },
    } as never)
    const parkedPath = join(tmp, "parked.jsonl")
    writeFileSync(parkedPath, `${JSON.stringify({ follower: retired, text: "digest" })}\n`.repeat(20))
    const follow = wireSessionFollow({ registry, sessionEvents: bus, store: followStore, parkedPath, log: () => {} })

    indexBuilds = 0
    const result = await sweepWiringLifecycle({
      registry,
      followStore,
      sentinelStore,
      cancelSentinel: vi.fn(async (id: string) => void sentinelStore.remove(id)),
      replayFollowParked: () => follow.replayParked(),
      log: () => {},
    })
    follow.dispose()

    expect(indexBuilds).toBe(0)
    expect(result).toEqual({ followsRemoved: 1, followsRelinked: 1, sentinelsCancelled: 0, sentinelsRelinked: 1 })
    expect(followStore.get(kept.id)?.follower).toBe(chief)
    expect(followStore.get(moved.id)?.follower).toBe(next)
    expect(followStore.get(dropped.id)).toBeUndefined()
    expect(sentinelStore.get(sentinel.id)?.spec.target).toMatchObject({ sessionId: next })
    // `get` itself still stamps from a fresh index.
    registry.get(chief)
    expect(indexBuilds).toBe(1)
  })

  it("peek expires a lapsed external row, like get", () => {
    registry.touchExternal({ id: "desktop-1", host: "claude-desktop" })
    expect(registry.peek("desktop-1")?.status).toBe("running")
    clock += WINDOW + 1
    expect(registry.peek("desktop-1")?.status).toBe("exited")
  })

  it("peek refreshes a stale processAlive, in both directions", () => {
    const id = spawn("pid-backed")
    const desc = registry.peek(id)!
    // Resumed in place: the pid is fresh, the flag still describes the old process.
    desc.pid = process.pid
    desc.processAlive = false
    expect(registry.peek(id)?.processAlive).toBe(true)
    // Died without being reaped: the status alone still says running.
    desc.pid = spawnSync(process.execPath, ["-e", ""]).pid
    expect(registry.peek(id)).toMatchObject({ status: "running", processAlive: false })
    expect(indexBuilds).toBe(0)
  })

  it("peek resolves history and legacy transcript rows, and misses, exactly like get", () => {
    // 201 rows only to pass the hot budget: nothing here needs them on disk.
    const persistent = registry
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "memory") })
    for (let i = 0; i < 201; i++) registry.kill(spawn(`done-${i}`))
    const [cold] = registry.compactTerminalRows({ nowMs: Date.now() + HOUR }).demoted
    expect(registry.peek(cold!)).toMatchObject({ id: cold, cold: true })
    expect(registry.peek(cold!)).toEqual(registry.get(cold!))
    registry.shutdown()
    registry = persistent

    const legacy = "sess_legacy01"
    mkdirSync(join(tmp, "transcripts", legacy), { recursive: true })
    writeFileSync(
      join(tmp, "transcripts", legacy, "index.json"),
      JSON.stringify({
        id: legacy,
        kind: "agent-cli",
        status: "killed",
        alive: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        adapter: "fake",
        cwd: tmp,
      }),
    )
    expect(registry.peek(legacy)).toMatchObject({ id: legacy })
    expect(registry.peek(legacy)).toEqual(registry.get(legacy))
    expect(registry.peek("sess_missing")).toBeUndefined()
  })
})
