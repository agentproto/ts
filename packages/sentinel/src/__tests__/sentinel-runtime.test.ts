/**
 * Unit tests for SentinelRuntime (AIP-60 step 2).
 *
 * The runtime's `registry` dependency is structural (`{sendMessage}`), same
 * as `supervisor-notify.ts`'s `SupervisorNotifyRegistry` — these tests stub
 * it directly rather than standing up a full `SessionsRegistry`, since
 * nothing here depends on genuine descriptor/busy-flag shape (unlike
 * `supervisor-notify.test.ts`, which needs `markCrashed`).
 */

import { registerGithubDeliveryModule } from "@agentproto/delivery-github"
import { afterAll, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSentinelStore, type Sentinel, type SentinelStore } from "../sentinel-store.js"
import {
  createSentinelRuntime as createSentinelRuntimeBase,
  type SentinelRuntimeOptions,
  type SentinelRuntimeRegistry,
} from "../sentinel-runtime.js"
import {
  createFakeSentinelProvider,
  makeFakeEvent,
  type FakeSentinelProvider,
} from "../sentinel-providers/fake.js"
import { singleMatch, type SentinelMatchClause, type SentinelProviderHandle } from "../sentinel-providers/types.js"
import type { SendMessageResult } from "../local-types.js"
import { SessionNotAliveError } from "./test-support.js"
import type { SessionMessage } from "../local-types.js"
import { registerSentinelClassifier, registerSentinelRepeatKey } from "../sentinel-triage.js"
import { registerSentinelCoalesceRule } from "../sentinel-coalesce.js"

registerGithubDeliveryModule({
  registerClassifier: registerSentinelClassifier,
  registerCoalesceRule: registerSentinelCoalesceRule,
  registerRepeatKey: registerSentinelRepeatKey,
})

// ── Test doubles ─────────────────────────────────────────────────────

interface StubRegistry extends SentinelRuntimeRegistry {
  calls: Array<{ msg: SessionMessage; opts?: { source?: string; origin?: string } }>
}

function stubRegistry(
  impl: (msg: SessionMessage, calls: StubRegistry["calls"]) => Promise<SendMessageResult>,
): StubRegistry {
  const calls: StubRegistry["calls"] = []
  return {
    calls,
    async sendMessage(msg, opts) {
      calls.push({ msg, opts })
      return impl(msg, calls)
    },
  }
}

const okResult = (): SendMessageResult => ({
  messageId: "msg_test",
  delivered: { via: "turn" },
  queued: false,
  urgencyApplied: "next-turn",
})

function newSentinel(
  store: SentinelStore,
  overrides?: {
    sessionId?: string
    urgency?: "fyi" | "next-turn" | "steer" | "interrupt"
    subject?: string
    match?: SentinelMatchClause[]
    until?: Sentinel["spec"]["until"]
    provider?: string
  },
): Sentinel {
  const subject = overrides?.subject ?? "fake:widget-1"
  const match = overrides?.match ?? singleMatch(subject)
  return store.create({
    provider: overrides?.provider ?? "fake",
    handle: { provider: overrides?.provider ?? "fake", remoteId: match[0]?.subject ?? subject, cursor: "0" },
    spec: {
      match,
      until: overrides?.until ?? { kind: "never" },
      target: {
        kind: "session",
        sessionId: overrides?.sessionId ?? "sess_1",
        urgency: overrides?.urgency ?? "next-turn",
      },
    },
  })
}

function resolverFor(provider: SentinelProviderHandle) {
  return async (slug: string): Promise<SentinelProviderHandle | null> =>
    slug === provider.slug ? provider : null
}

// Every runtime in this file writes an observation ledger. Keep that off the
// operator's real home directory; individual tests that inspect the ledger
// pass their own `ledgerPath`.
const defaultTriageDir = mkdtempSync(join(tmpdir(), "sentinel-triage-default-"))
const defaultLedgerPath = join(defaultTriageDir, "delivery-ledger.jsonl")
afterAll(() => rmSync(defaultTriageDir, { recursive: true, force: true }))

function createSentinelRuntime(opts: SentinelRuntimeOptions) {
  return createSentinelRuntimeBase({ ...opts, ledgerPath: opts.ledgerPath ?? defaultLedgerPath })
}

/** Deliver one event through a runtime and return the single ledger line plus
 *  the registry calls, so a test can assert the shadow grant never changes
 *  what was delivered. */
async function captureSentinelLedger(
  provider: FakeSentinelProvider,
  event: ReturnType<typeof makeFakeEvent>,
): Promise<{ line: Record<string, unknown>; calls: StubRegistry["calls"] }> {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-grant-"))
  try {
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    const store = createSentinelStore({ persist: false })
    newSentinel(store, { subject: event.subject })
    provider.emit(event)
    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
      ledgerPath,
    })
    await runtime.pollOnce()
    const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
    expect(lines).toHaveLength(1)
    return { line: JSON.parse(lines[0]!) as Record<string, unknown>, calls: registry.calls }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── Tests ────────────────────────────────────────────────────────────

describe("SentinelRuntime", () => {
  it("delivers a fake event as a system notice with the right urgency + correlationId", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store, { sessionId: "sess_1", urgency: "steer" })
    provider.emit(
      makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1", summary: "Widget created" }),
    )

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce()

    expect(registry.calls).toHaveLength(1)
    const { msg, opts } = registry.calls[0]!
    expect(msg.to).toBe("sess_1")
    expect(msg.from).toEqual({ relation: "system" })
    expect(msg.kind).toBe("notice")
    expect(msg.urgency).toBe("steer")
    expect(msg.correlationId).toBe("sentinel:fake:widget-1")
    expect(msg.text).toBe("[fake] Widget created")
    expect(opts).toEqual({ source: "sentinel", origin: sentinel.id })

    const updated = store.get(sentinel.id)
    expect(updated?.eventCount).toBe(1)
    expect(updated?.lastEventTs).toBeDefined()
    expect(updated?.handle.cursor).toBe("1")
  })

  it("offers each new event once to the host observer, even one no clause matches, and survives its throw", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    newSentinel(store, { match: singleMatch("fake:widget-1", ["fake.widget.created"]) })
    provider.emit(makeFakeEvent({ id: "evt_filtered", type: "fake.widget.closed", subject: "fake:widget-1" }))
    provider.emit(makeFakeEvent({ id: "evt_matched", type: "fake.widget.created", subject: "fake:widget-1" }))
    const registry = stubRegistry(async () => okResult())
    const offered: string[] = []
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
      log: () => {},
      onEvent: event => {
        offered.push(event.id)
        throw new Error("observer broke")
      },
    })

    await runtime.pollOnce()
    await runtime.pollOnce()

    expect(offered).toEqual(["evt_filtered", "evt_matched"])
    expect(registry.calls).toHaveLength(1)
  })

  it("writes exactly one observation ledger line and delivers the same sendMessage call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-triage-runtime-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_1" })
      const event = makeFakeEvent({
        id: "evt_1",
        type: "fake.widget.created",
        subject: "fake:widget-1",
        summary: "SECRET_SUMMARY_TEXT",
        data: { secret: "SECRET_DATA_VALUE" },
      })
      provider.emit(event)

      const registry = stubRegistry(async () => okResult())
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => true,
        restartSession: async id => id,
        ledgerPath,
      })

      await runtime.pollOnce()

      // The delivery itself is byte-for-byte what it was before triage: a
      // system notice with the same correlation id, text and envelope, and
      // the same sendMessage options.
      expect(registry.calls).toHaveLength(1)
      expect(registry.calls[0]).toEqual({
        msg: {
          id: expect.any(String),
          ts: expect.any(String),
          to: "sess_1",
          from: { relation: "system" },
          kind: "notice",
          urgency: "next-turn",
          correlationId: "sentinel:fake:widget-1",
          text: "[fake] SECRET_SUMMARY_TEXT",
          data: event,
        },
        opts: { source: "sentinel", origin: sentinel.id },
      })

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toEqual({
        ts: expect.any(String),
        producer: "sentinel",
        applied: false,
        level: 2,
        cap: 3,
        rule: "default",
        target: { kind: "session", id: "sess_1" },
        subscriptionId: sentinel.id,
        eventId: "evt_1",
        type: "fake.widget.created",
        subject: "fake:widget-1",
        eventTs: expect.any(String),
        grant: "allow",
        outcome: "delivered",
        messageId: expect.any(String),
      })
      expect(lines[0]).not.toContain("SECRET_SUMMARY_TEXT")
      expect(lines[0]).not.toContain("SECRET_DATA_VALUE")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("records a shadow grant on the ledger line without changing delivery", async () => {
    const allow = await captureSentinelLedger(
      createFakeSentinelProvider({ subjects: ["github"] }),
      makeFakeEvent({ id: "evt_allow", type: "fake.widget.created", subject: "github:acme/widgets#42" }),
    )
    expect(allow.line.grant).toBe("allow")
    expect(allow.calls).toHaveLength(1)

    const deny = await captureSentinelLedger(
      createFakeSentinelProvider({ subjects: ["github"] }),
      makeFakeEvent({ id: "evt_deny", type: "fake.widget.created", subject: "slack:incidents" }),
    )
    expect(deny.line.grant).toBe("deny")
    expect(deny.calls).toHaveLength(1)

    const unknown = await captureSentinelLedger(
      createFakeSentinelProvider({ subjects: [] }),
      makeFakeEvent({ id: "evt_unknown", type: "fake.widget.created", subject: "slack:incidents" }),
    )
    expect(unknown.line.grant).toBe("unknown")
    expect(unknown.calls).toHaveLength(1)
  })

  it("still delivers and records an error grant when the decision throws", async () => {
    const provider = createFakeSentinelProvider()
    Object.defineProperty(provider, "capabilities", {
      configurable: true,
      get() {
        throw new Error("capabilities unavailable")
      },
    })
    const result = await captureSentinelLedger(
      provider,
      makeFakeEvent({ id: "evt_error", type: "fake.widget.created", subject: "fake:widget-1" }),
    )
    expect(result.line.grant).toBe("error")
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]!.msg.text).toBe("[fake] fake.widget.created on fake:widget-1")
  })

  it("writes the line only after sendMessage resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-ledger-order-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      newSentinel(store, { sessionId: "sess_1" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

      let resolveSend!: (result: SendMessageResult) => void
      const gate = new Promise<SendMessageResult>(resolve => {
        resolveSend = resolve
      })
      const registry = stubRegistry(async () => gate)
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => true,
        restartSession: async id => id,
        ledgerPath,
      })

      const poll = runtime.pollOnce()
      await vi.waitFor(() => expect(registry.calls).toHaveLength(1))
      expect(existsSync(ledgerPath)).toBe(false)

      resolveSend(okResult())
      await poll

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({
        producer: "sentinel",
        eventId: "evt_1",
        messageId: expect.any(String),
        outcome: "delivered",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("ledger line carries the event timestamp, still never summary or data, and a failure has no repeat key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-triage-runtime-key-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const subject = "github:acme/widgets#42"
      const sentinel = newSentinel(store, { subject, match: singleMatch(subject, ["github.*"]) })
      const eventTs = "2026-10-01T00:00:00.000Z"
      const event = makeFakeEvent({
        id: "evt_1",
        type: "github.check_suite.completed",
        subject,
        time: eventTs,
        summary: "SECRET_SUMMARY_TEXT",
        data: { headSha: "sha1", conclusion: "failure", secret: "SECRET_DATA_VALUE" },
      })
      provider.emit(event)

      const registry = stubRegistry(async () => okResult())
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => true,
        restartSession: async id => id,
        ledgerPath,
      })

      await runtime.pollOnce()

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      const line = JSON.parse(lines[0]!)
      expect(line.eventTs).toBe(eventTs)
      expect(line.repeatKey).toBeUndefined()
      expect(line.rule).toBe("failure")
      expect(line).not.toHaveProperty("summary")
      expect(line).not.toHaveProperty("data")
      expect(lines[0]).not.toContain("SECRET_SUMMARY_TEXT")
      expect(lines[0]).not.toContain("SECRET_DATA_VALUE")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("on sendMessage failure the event is retried without treating it as a repeat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-triage-retry-"))
    const ledgerPath = join(dir, "delivery-ledger.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_1", subject: "fake:widget-42" })
      const event = makeFakeEvent({
        id: "evt_1",
        type: "fake.widget.created",
        subject: "fake:widget-42",
      })
      provider.emit(event)

      let attempt = 0
      const registry = stubRegistry(async () => {
        attempt++
        if (attempt === 1) throw new Error("transient")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => true,
        restartSession: async id => id,
        ledgerPath,
      })

      await runtime.pollOnce()
      expect(registry.calls).toHaveLength(1)
      expect(store.isSeen(sentinel.id, "evt_1")).toBe(false)

      await runtime.pollOnce()
      expect(registry.calls).toHaveLength(2)
      expect(store.isSeen(sentinel.id, "evt_1")).toBe(true)

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(2)
      const first = JSON.parse(lines[0]!)
      const second = JSON.parse(lines[1]!)
      expect(first.rule).toBe("default")
      expect(first.outcome).toBe("dropped")
      expect(second.rule).toBe("default")
      expect(second.outcome).toBe("delivered")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("dedups: an event id already in the persisted `seen` window is never re-delivered", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store)
    const event = makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" })
    provider.emit(event)

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(1)

    // Simulate a provider redelivery despite the daemon's own cursor having
    // advanced (e.g. an at-least-once provider replaying from an older ack
    // point after a crash) — reset the STORED cursor back to 0 so the fake
    // provider serves the same event again.
    const current = store.get(sentinel.id)!
    store.update(sentinel.id, { handle: { ...current.handle, cursor: "0" } })

    await runtime.pollOnce()
    // Still only ONE delivery — the persisted `seen` window caught the
    // redelivery even though the provider served it again.
    expect(registry.calls).toHaveLength(1)
  })

  it("a delivery that throws is NOT marked seen — the next tick redelivers it exactly once", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store)
    const event = makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" })
    provider.emit(event)

    let attempt = 0
    const registry = stubRegistry(async () => {
      attempt++
      if (attempt === 1) throw new Error("transient failure")
      return okResult()
    })
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    // First tick: sendMessage throws an unexpected error. The batch halts
    // without acking/advancing the cursor, and the event must NOT be marked
    // seen — otherwise the redelivery below would be silently swallowed by
    // dedup instead of landing.
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(1)
    expect(store.get(sentinel.id)?.eventCount).toBe(0)
    expect(store.isSeen(sentinel.id, "evt_1")).toBe(false)

    // Second tick: the provider still serves the same event (cursor never
    // advanced) — it must be redelivered, exactly once, not skipped.
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(2)
    expect(store.get(sentinel.id)?.eventCount).toBe(1)
    expect(store.isSeen(sentinel.id, "evt_1")).toBe(true)

    // A third tick has nothing new to redeliver — the event is now seen.
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(2)
  })

  it("dedup survives a store reload (daemon restart)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-store-restart-"))
    const filePath = join(dir, "sentinels.json")
    try {
      const store1 = createSentinelStore({ filePath, persist: true, debounceMs: 0 })
      const sentinel = newSentinel(store1)
      expect(store1.markSeen(sentinel.id, "evt_1")).toBe(true)
      store1.flushSync()

      const store2 = createSentinelStore({ filePath, persist: true })
      expect(store2.get(sentinel.id)?.seen).toContain("evt_1")
      expect(store2.markSeen(sentinel.id, "evt_1")).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("until:count expires the sentinel and cancels the provider watch", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store, { until: { kind: "count", n: 2 } })
    provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.a", subject: "fake:widget-1" }))
    provider.emit(makeFakeEvent({ id: "evt_2", type: "fake.b", subject: "fake:widget-1" }))

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce()

    expect(registry.calls).toHaveLength(2)
    expect(store.get(sentinel.id)?.status).toBe("expired")
    expect(provider.canceled.has("fake:widget-1")).toBe(true)

    // A third event arrives after expiry — the sentinel is no longer
    // pollable, so it's never even fetched.
    provider.emit(makeFakeEvent({ id: "evt_3", type: "fake.c", subject: "fake:widget-1" }))
    await runtime.pollOnce()
    expect(registry.calls).toHaveLength(2)
  })

  it("until:subject_terminal with multiple match clauses expires only once ALL clause subjects have seen a terminal event", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = store.create({
      provider: provider.slug,
      handle: { provider: provider.slug, remoteId: "fake:widget-1", cursor: "0" },
      spec: {
        match: [{ subject: "fake:widget-1" }, { subject: "fake:widget-2" }],
        until: { kind: "subject_terminal" },
        target: { kind: "session", sessionId: "sess_1", urgency: "next-turn" },
      },
    })
    provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.done", subject: "fake:widget-1", terminal: true }))

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.pollOnce()
    // Only ONE of the two clause subjects has terminated so far — still
    // active, progress recorded on the record.
    expect(store.get(sentinel.id)?.status).toBe("active")
    expect(store.get(sentinel.id)?.terminalSubjects).toEqual(["fake:widget-1"])
    expect(provider.canceled.size).toBe(0)

    provider.emit(makeFakeEvent({ id: "evt_2", type: "fake.done", subject: "fake:widget-2", terminal: true }))
    await runtime.pollOnce()
    // Now BOTH clause subjects have terminated — expires and cancels.
    expect(store.get(sentinel.id)?.status).toBe("expired")
    expect([...(store.get(sentinel.id)?.terminalSubjects ?? [])].sort()).toEqual([
      "fake:widget-1",
      "fake:widget-2",
    ])
    expect(provider.canceled.has("fake:widget-1")).toBe(true)
    expect(registry.calls).toHaveLength(2)
  })

  it("re-attaches every pollable sentinel to its provider on start()", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    // Simulate a sentinel restored from a prior daemon run.
    const restored = store.create({
      provider: provider.slug,
      handle: { provider: provider.slug, remoteId: "fake:widget-9", cursor: "5" },
      spec: {
        match: singleMatch("fake:widget-9"),
        until: { kind: "never" },
        target: { kind: "session", sessionId: "sess_9", urgency: "fyi" },
      },
    })

    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => true,
      restartSession: async id => id,
      activeIntervalMs: 15_000,
    })

    await runtime.start()
    try {
      expect(provider.attachCalls).toEqual([{ mode: "poll", intervalMs: 15_000 }])
      expect(store.get(restored.id)?.handle.remoteId).toBe("fake:widget-9")
    } finally {
      runtime.stop()
    }
  })

  it("marks an unknown provider slug as error on re-attach without throwing", async () => {
    const store = createSentinelStore({ persist: false })
    store.create({
      provider: "does-not-exist",
      handle: { provider: "does-not-exist", cursor: "0" },
      spec: {
        match: singleMatch("fake:widget-9"),
        until: { kind: "never" },
        target: { kind: "session", sessionId: "sess_9", urgency: "fyi" },
      },
    })
    const registry = stubRegistry(async () => okResult())
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: async () => null,
      isSessionAlive: () => true,
      restartSession: async id => id,
    })

    await runtime.start()
    runtime.stop()

    const sentinels = store.list()
    expect(sentinels).toHaveLength(1)
    expect(sentinels[0]!.status).toBe("error")
    expect(sentinels[0]!.lastError).toContain("does-not-exist")
  })

  it("parks the event and marks the sentinel orphaned when the target session is dead and unresumable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-parked-"))
    const parkedPath = join(dir, "sentinels-parked.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_dead" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

      const registry = stubRegistry(async msg => {
        throw new SessionNotAliveError(msg.to, "error", "sendMessage")
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => false,
        restartSession: async () => {
          throw new Error("cannot resume: adapter gone")
        },
        parkedPath,
      })

      await runtime.pollOnce()

      const updated = store.get(sentinel.id)
      expect(updated?.status).toBe("orphaned")
      // The batch still fully processed (parking isn't a hard failure) —
      // the cursor and event bookkeeping both advanced.
      expect(updated?.handle.cursor).toBe("1")
      expect(updated?.eventCount).toBe(1)

      const parked = readFileSync(parkedPath, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)
      expect(parked).toHaveLength(1)
      expect(parked[0]!.sentinelId).toBe(sentinel.id)
      expect((parked[0]!.event as { id: string }).id).toBe("evt_1")
      expect(parked[0]!.reason).toContain("cannot resume")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("parks and orphans (no retry loop) when the target session row no longer exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-parked-"))
    const parkedPath = join(dir, "sentinels-parked.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_gone" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

      const registry = stubRegistry(async msg => {
        throw new Error(`sendMessage: no session "${msg.to}"`)
      })
      const restartSession = vi.fn(async (): Promise<string> => {
        throw new Error("should not be called")
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => false,
        restartSession,
        sessionInfo: () => undefined,
        parkedPath,
      })

      await runtime.pollOnce()

      const updated = store.get(sentinel.id)
      expect(updated?.status).toBe("orphaned")
      expect(updated?.handle.cursor).toBe("1")
      expect(restartSession).not.toHaveBeenCalled()
      const parked = readFileSync(parkedPath, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)
      expect(parked).toHaveLength(1)
      expect(parked[0]!.reason).toContain("no longer exists")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("resumes a dead session via restartSession and delivers to the resumed session id", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store, { sessionId: "sess_dead" })
    provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

    const registry = stubRegistry(async msg => {
      if (msg.to === "sess_dead") {
        throw new SessionNotAliveError(msg.to, "error", "sendMessage")
      }
      return okResult()
    })
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => false,
      restartSession: async () => "sess_resumed",
    })

    await runtime.pollOnce()

    expect(registry.calls).toHaveLength(2)
    expect(registry.calls[0]!.msg.to).toBe("sess_dead")
    expect(registry.calls[1]!.msg.to).toBe("sess_resumed")

    const updated = store.get(sentinel.id)
    expect(updated?.status).toBe("active")
    expect(updated?.spec.target).toEqual({ kind: "session", sessionId: "sess_resumed", urgency: "next-turn" })
  })

  it("in-place resume (restartSession returns the SAME id) → delivers to that id and does NOT re-target the sentinel", async () => {
    // PR C: the dead-session restart now revives the row IN PLACE, so the
    // sentinel's re-target must no-op — every following event keeps landing
    // on the same session instead of extending a continuedFrom chain.
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store, { sessionId: "sess_dead" })
    provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

    let attempts = 0
    const registry = stubRegistry(async msg => {
      // The first delivery hits the dead row; the post-restart redelivery to
      // the SAME id lands on the revived session and succeeds.
      if (msg.to === "sess_dead" && attempts++ === 0) {
        throw new SessionNotAliveError(msg.to, "error", "sendMessage")
      }
      return okResult()
    })
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => false,
      restartSession: async id => id,
    })

    await runtime.pollOnce()

    expect(registry.calls).toHaveLength(2)
    expect(registry.calls[0]!.msg.to).toBe("sess_dead")
    // Delivered to the SAME id — no re-target, no new conversation.
    expect(registry.calls[1]!.msg.to).toBe("sess_dead")

    const updated = store.get(sentinel.id)
    expect(updated?.status).toBe("active")
    expect(updated?.spec.target).toEqual({ kind: "session", sessionId: "sess_dead", urgency: "next-turn" })
  })

  describe("closed subjects (merged/closed PR)", () => {
    const readParked = (path: string): Array<Record<string, unknown>> =>
      readFileSync(path, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)

    it("parks post-merge non-terminal noise instead of waking or reviving the session", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinel-closed-"))
      const parkedPath = join(dir, "sentinels-parked.jsonl")
      try {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        const subject = "fake:pr-1558"
        const sentinel = newSentinel(store, { sessionId: "sess_dead", subject, match: singleMatch(subject, ["*"]) })
        provider.emit(makeFakeEvent({ id: "evt_merged", type: "fake.pull_request.closed", subject, terminal: true }))
        provider.emit(makeFakeEvent({ id: "evt_suite", type: "fake.check_suite.completed", subject }))

        let restarts = 0
        const registry = stubRegistry(async () => okResult())
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: () => false,
          restartSession: async () => {
            restarts++
            return "sess_revived"
          },
          parkedPath,
        })

        await runtime.pollOnce()

        // Only the terminal (merge) notice was delivered; the check_suite
        // failure after the merge was parked and never woke anything.
        expect(registry.calls.map(c => (c.msg.data as { id: string }).id)).toEqual(["evt_merged"])
        expect(restarts).toBe(0)
        expect(store.get(sentinel.id)?.closedSubjects).toEqual([subject])
        const parked = readParked(parkedPath)
        expect(parked).toHaveLength(1)
        expect((parked[0]!.event as { id: string }).id).toBe("evt_suite")
        expect(parked[0]!.reason).toContain("already closed")
        // Marked seen so it is never reconsidered.
        expect(store.isSeen(sentinel.id, "evt_suite")).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("a reopen lifts the closed mark so later events deliver again", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinel-closed-"))
      try {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        const subject = "fake:pr-7"
        const sentinel = newSentinel(store, { subject, match: singleMatch(subject, ["*"]) })
        provider.emit(makeFakeEvent({ id: "e1", type: "fake.pull_request.closed", subject, terminal: true }))
        provider.emit(makeFakeEvent({ id: "e2", type: "fake.pull_request.reopened", subject }))
        provider.emit(makeFakeEvent({ id: "e3", type: "fake.check_suite.completed", subject }))

        const registry = stubRegistry(async () => okResult())
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: () => true,
          restartSession: async id => id,
          parkedPath: join(dir, "parked.jsonl"),
        })
        await runtime.pollOnce()

        expect(registry.calls.map(c => (c.msg.data as { id: string }).id)).toEqual(["e1", "e2", "e3"])
        expect(store.get(sentinel.id)?.closedSubjects).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe("sessions closed with a deliberate outcome", () => {
    for (const endedReason of ["operator-completed", "steward-completed", "steward-abandoned", "operator-stopped"]) {
      it(`never resumes a session ended "${endedReason}" - the notice goes to its live parent at its own level`, async () => {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        newSentinel(store, { sessionId: "sess_done" })
        provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

        let restarts = 0
        const registry = stubRegistry(async msg => {
          if (msg.to === "sess_done") throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
          return okResult()
        })
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: id => id === "sess_parent",
          restartSession: async () => {
            restarts++
            return "sess_revived"
          },
          sessionInfo: id => (id === "sess_done" ? { endedReason, parentSessionId: "sess_parent" } : undefined),
        })

        await runtime.pollOnce()

        expect(restarts).toBe(0)
        expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_done", "sess_parent"])
        const forwarded = registry.calls[1]!.msg
        expect(forwarded.urgency).toBe("next-turn")
        expect(forwarded.text).toContain("sess_done")
        expect(store.list()[0]!.spec.target).toMatchObject({ sessionId: "sess_parent" })
        expect(store.list()[0]!.status).toBe("active")
      })
    }

    it("drops the child's sentinel instead of duplicating a watch the parent already owns", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinel-dedupe-"))
      try {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        const childSentinel = newSentinel(store, { sessionId: "sess_done" })
        const parentSentinel = newSentinel(store, { sessionId: "sess_parent" })
        provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
        const registry = stubRegistry(async msg => {
          if (msg.to === "sess_done") throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
          return okResult()
        })
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: id => id === "sess_parent",
          restartSession: async () => {
            throw new Error("cannot resume")
          },
          sessionInfo: id =>
            id === "sess_done" ? { endedReason: "operator-completed", parentSessionId: "sess_parent" } : undefined,
          cancelTombstonePath: join(dir, "tombstones.json"),
        })

        await runtime.pollOnce()

        // The parent's own sentinel delivers the event; the child's sentinel
        // must not forward a second copy and must not survive as a duplicate.
        expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_done", "sess_parent"])
        expect(store.get(childSentinel.id)).toBeUndefined()
        expect(store.get(parentSentinel.id)).toBeDefined()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("does not re-target to a parent that is itself retired", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinel-retired-parent-"))
      const parkedPath = join(dir, "sentinels-parked.jsonl")
      try {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        const sentinel = newSentinel(store, { sessionId: "sess_done" })
        provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
        const registry = stubRegistry(async msg => {
          if (msg.to === "sess_done") throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
          return okResult()
        })
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: id => id === "sess_parent",
          restartSession: async () => "sess_revived",
          sessionInfo: id =>
            id === "sess_done"
              ? { endedReason: "operator-completed", parentSessionId: "sess_parent" }
              : { endedReason: "operator-completed" },
          parkedPath,
        })

        await runtime.pollOnce()

        expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_done"])
        expect(store.get(sentinel.id)?.status).toBe("orphaned")
        expect(readFileSync(parkedPath, "utf8")).toContain("no live parent")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("a dead, unresumable target hands the watch to its live parent instead of parking", async () => {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      newSentinel(store, { sessionId: "sess_dead" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
      const registry = stubRegistry(async msg => {
        if (msg.to === "sess_dead") throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: id => id === "sess_parent",
        restartSession: async () => {
          throw new Error("cannot resume")
        },
        sessionInfo: id => (id === "sess_dead" ? { parentSessionId: "sess_parent" } : undefined),
      })

      await runtime.pollOnce()

      expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_dead", "sess_parent"])
      expect(store.list()[0]!.spec.target).toMatchObject({ sessionId: "sess_parent" })
      expect(store.list()[0]!.status).toBe("active")
    })

    it("with no live parent, parks the notice (inbox journal) and still does not resume", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sentinel-closed-"))
      const parkedPath = join(dir, "sentinels-parked.jsonl")
      try {
        const store = createSentinelStore({ persist: false })
        const provider = createFakeSentinelProvider()
        const sentinel = newSentinel(store, { sessionId: "sess_done" })
        provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))

        let restarts = 0
        const registry = stubRegistry(async msg => {
          throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
        })
        const runtime = createSentinelRuntime({
          store,
          registry,
          resolveProvider: resolverFor(provider),
          isSessionAlive: () => false,
          restartSession: async () => {
            restarts++
            return "sess_revived"
          },
          sessionInfo: () => ({ endedReason: "operator-completed" }),
          parkedPath,
        })

        await runtime.pollOnce()

        expect(restarts).toBe(0)
        expect(registry.calls).toHaveLength(1)
        expect(store.get(sentinel.id)?.status).toBe("orphaned")
        const parked = readFileSync(parkedPath, "utf8").trim().split("\n").map(l => JSON.parse(l) as Record<string, unknown>)
        expect(parked).toHaveLength(1)
        expect(parked[0]!.reason).toContain("operator-completed")
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    for (const [name, info] of [
      ["archived", { endedReason: "crashed", archived: true }],
      ["killed after it already ended (retiredAt)", { endedReason: "idle-reaped", retiredAt: "2026-10-05T00:00:00.000Z" }],
    ] as const) {
      it(`never resumes a session that is retired by being ${name}; parks + orphans`, async () => {
        const dir = mkdtempSync(join(tmpdir(), "sentinel-retired-"))
        try {
          const store = createSentinelStore({ persist: false })
          const provider = createFakeSentinelProvider()
          const sentinel = newSentinel(store, { sessionId: "sess_retired" })
          provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
          const restart = vi.fn(async () => "sess_revived")
          const registry = stubRegistry(async msg => {
            throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
          })
          const runtime = createSentinelRuntime({
            store,
            registry,
            resolveProvider: resolverFor(provider),
            isSessionAlive: () => false,
            restartSession: restart,
            sessionInfo: () => info,
            parkedPath: join(dir, "parked.jsonl"),
          })
          await runtime.pollOnce()
          expect(restart).not.toHaveBeenCalled()
          expect(registry.calls).toHaveLength(1)
          expect(store.get(sentinel.id)?.status).toBe("orphaned")
          expect(readFileSync(join(dir, "parked.jsonl"), "utf8")).toContain("retired")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
    }

    it("a superseded target's notice goes to its live successor and the sentinel is re-targeted there", async () => {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_old" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
      const restart = vi.fn(async () => "sess_revived")
      const registry = stubRegistry(async msg => {
        if (msg.to === "sess_old") throw new SessionNotAliveError(msg.to, "killed", "sendMessage")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: id => id === "sess_new",
        restartSession: restart,
        sessionInfo: id =>
          id === "sess_old"
            ? { endedReason: "restarted", continuedTo: "sess_new", successorId: "sess_new" }
            : undefined,
      })
      await runtime.pollOnce()
      expect(restart).not.toHaveBeenCalled()
      expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_old", "sess_new"])
      const target = store.get(sentinel.id)?.spec.target
      expect(target?.kind === "session" && target.sessionId).toBe("sess_new")
    })

    it("a pid-less superseded target (isSessionAlive reads true) still goes to its successor instead of parking", async () => {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      const sentinel = newSentinel(store, { sessionId: "sess_old" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
      const restart = vi.fn(async (id: string) => id)
      const registry = stubRegistry(async msg => {
        if (msg.to === "sess_old") throw new SessionNotAliveError(msg.to, "killed", "sendMessage")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => true,
        restartSession: restart,
        sessionInfo: id =>
          id === "sess_old"
            ? { endedReason: "restarted", continuedTo: "sess_new", successorId: "sess_new" }
            : undefined,
      })
      await runtime.pollOnce()
      expect(restart).not.toHaveBeenCalled()
      expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_old", "sess_new"])
      const target = store.get(sentinel.id)?.spec.target
      expect(target?.kind === "session" && target.sessionId).toBe("sess_new")
      expect(store.get(sentinel.id)?.status).not.toBe("orphaned")
    })

    it("a superseded target whose successor is dead revives the SUCCESSOR (not the retired row) unless it is retired too", async () => {
      const make = async (succInfo: { endedReason?: string }) => {
        const dir = mkdtempSync(join(tmpdir(), "sentinel-succ-"))
        try {
          const store = createSentinelStore({ persist: false })
          const provider = createFakeSentinelProvider()
          const sentinel = newSentinel(store, { sessionId: "sess_old" })
          provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
          const restart = vi.fn(async (id: string) => id)
          const registry = stubRegistry(async msg => {
            if (msg.to === "sess_old") throw new SessionNotAliveError(msg.to, "killed", "sendMessage")
            return okResult()
          })
          const runtime = createSentinelRuntime({
            store,
            registry,
            resolveProvider: resolverFor(provider),
            isSessionAlive: () => false,
            restartSession: restart,
            sessionInfo: id =>
              id === "sess_old"
                ? { endedReason: "restarted", continuedTo: "sess_new", successorId: "sess_new" }
                : id === "sess_new"
                  ? succInfo
                  : undefined,
            parkedPath: join(dir, "parked.jsonl"),
          })
          await runtime.pollOnce()
          return { restart, registry, store, sentinel }
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }

      const revivable = await make({ endedReason: "idle-reaped" })
      expect(revivable.restart.mock.calls.map(c => c[0])).toEqual(["sess_new"])
      expect(revivable.registry.calls.map(c => c.msg.to)).toEqual(["sess_old", "sess_new"])

      const retired = await make({ endedReason: "operator-stopped" })
      expect(retired.restart).not.toHaveBeenCalled()
      expect(retired.registry.calls.map(c => c.msg.to)).toEqual(["sess_old"])
      expect(retired.store.get(retired.sentinel.id)?.status).toBe("orphaned")
    })

    it("still resumes a session that died for a non-deliberate reason (crashed)", async () => {
      const store = createSentinelStore({ persist: false })
      const provider = createFakeSentinelProvider()
      newSentinel(store, { sessionId: "sess_crashed" })
      provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
      const registry = stubRegistry(async msg => {
        if (msg.to === "sess_crashed") throw new SessionNotAliveError(msg.to, "error", "sendMessage")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(provider),
        isSessionAlive: () => false,
        restartSession: async () => "sess_resumed",
        sessionInfo: () => ({ endedReason: "crashed" }),
      })
      await runtime.pollOnce()
      expect(registry.calls.map(c => c.msg.to)).toEqual(["sess_crashed", "sess_resumed"])
    })
  })
})

describe("SentinelRuntime parked-event replay", () => {
  const parkedLines = (path: string): unknown[] => {
    try {
      return readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as unknown)
    } catch {
      return []
    }
  }

  const setup = (reachable: Set<string>) => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-replay-"))
    const parkedPath = join(dir, "sentinels-parked.jsonl")
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider()
    const sentinel = newSentinel(store, { sessionId: "sess_dead" })
    provider.emit(makeFakeEvent({ id: "evt_1", type: "fake.widget.created", subject: "fake:widget-1" }))
    const registry = stubRegistry(async msg => {
      if (!reachable.has(msg.to)) throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
      return okResult()
    })
    const runtime = createSentinelRuntime({
      store,
      registry,
      resolveProvider: resolverFor(provider),
      isSessionAlive: () => false,
      restartSession: async () => {
        throw new Error("cannot resume")
      },
      sessionInfo: () => ({}),
      parkedPath,
    })
    return { dir, parkedPath, store, sentinel, registry, runtime }
  }

  it("redelivers a parked event once when the sentinel is retargeted to a live session", async () => {
    const reachable = new Set<string>()
    const { dir, parkedPath, store, sentinel, registry, runtime } = setup(reachable)
    try {
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)
      expect(store.get(sentinel.id)?.status).toBe("orphaned")

      reachable.add("sess_new")
      store.update(sentinel.id, {
        spec: { ...sentinel.spec, target: { kind: "session", sessionId: "sess_new", urgency: "next-turn" } },
      })
      await runtime.pollOnce()
      await runtime.pollOnce()

      expect(registry.calls.filter(c => c.msg.to === "sess_new")).toHaveLength(1)
      expect((registry.calls.find(c => c.msg.to === "sess_new")!.msg.data as { id: string }).id).toBe("evt_1")
      expect(parkedLines(parkedPath)).toHaveLength(0)
      expect(store.get(sentinel.id)?.status).toBe("active")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("retries a parked event on the next tick after a transient send failure", async () => {
    const reachable = new Set<string>()
    const { dir, parkedPath, store, sentinel, registry, runtime } = setup(reachable)
    try {
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)

      reachable.add("sess_new")
      store.update(sentinel.id, {
        spec: { ...sentinel.spec, target: { kind: "session", sessionId: "sess_new", urgency: "next-turn" } },
      })

      const send = registry.sendMessage.bind(registry)
      let failNext = true
      registry.sendMessage = async (msg, opts) => {
        if (failNext && msg.to === "sess_new") {
          failNext = false
          throw new Error("transient registry failure")
        }
        return send(msg, opts)
      }

      // The failed attempt must not record the target as replayed.
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)
      expect(registry.calls.filter(c => c.msg.to === "sess_new")).toHaveLength(0)

      await runtime.pollOnce()
      expect(registry.calls.filter(c => c.msg.to === "sess_new")).toHaveLength(1)
      expect(parkedLines(parkedPath)).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not replay again for an unchanged target after a successful replay", async () => {
    const reachable = new Set<string>()
    const { dir, parkedPath, store, sentinel, registry, runtime } = setup(reachable)
    try {
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)
      const parkedLine = readFileSync(parkedPath, "utf8")

      reachable.add("sess_new")
      store.update(sentinel.id, {
        spec: { ...sentinel.spec, target: { kind: "session", sessionId: "sess_new", urgency: "next-turn" } },
      })
      await runtime.pollOnce()
      expect(registry.calls.filter(c => c.msg.to === "sess_new")).toHaveLength(1)
      expect(parkedLines(parkedPath)).toHaveLength(0)

      // Simulate the line surviving compaction (or another writer appending
      // it): an unchanged target must not trigger a second delivery.
      writeFileSync(parkedPath, parkedLine)
      await runtime.pollOnce()
      expect(registry.calls.filter(c => c.msg.to === "sess_new")).toHaveLength(1)
      expect(parkedLines(parkedPath)).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stops retrying a target that stays dead: one attempt, then silence until it comes back", async () => {
    const reachable = new Set<string>()
    const { dir, parkedPath, registry, runtime } = setup(reachable)
    try {
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)
      const attempts = () => registry.calls.filter(c => c.msg.to === "sess_dead").length
      await runtime.pollOnce() // first replay attempt fails
      const afterFirst = attempts()
      await runtime.pollOnce()
      await runtime.pollOnce()
      expect(attempts()).toBe(afterFirst)
      expect(parkedLines(parkedPath)).toHaveLength(1)

      reachable.add("sess_dead")
      expect(await runtime.replayParked("sess_dead")).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("replayParked(sessionId) redelivers for a session that registers, and only once", async () => {
    const reachable = new Set<string>()
    const { dir, parkedPath, registry, runtime } = setup(reachable)
    try {
      await runtime.pollOnce()
      expect(parkedLines(parkedPath)).toHaveLength(1)

      expect(await runtime.replayParked("sess_other")).toBe(0)
      expect(await runtime.replayParked("sess_dead")).toBe(0) // still unreachable: stays parked
      expect(parkedLines(parkedPath)).toHaveLength(1)

      const before = registry.calls.length
      reachable.add("sess_dead")
      expect(await runtime.replayParked("sess_dead")).toBe(1)
      expect(await runtime.replayParked("sess_dead")).toBe(0)
      expect(registry.calls.length - before).toBe(1)
      expect(parkedLines(parkedPath)).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("never replays an event parked because its subject was already closed", async () => {
    const reachable = new Set<string>(["sess_1"])
    const dir = mkdtempSync(join(tmpdir(), "sentinel-replay-"))
    const parkedPath = join(dir, "sentinels-parked.jsonl")
    try {
      const store = createSentinelStore({ persist: false })
      const sentinel = newSentinel(store, { sessionId: "sess_1" })
      writeFileSync(
        parkedPath,
        JSON.stringify({
          sentinelId: sentinel.id,
          event: makeFakeEvent({ id: "evt_late", type: "fake.widget.created", subject: "fake:widget-1" }),
          reason: "subject fake:widget-1 already closed",
          replay: false,
        }) + "\n",
      )
      const registry = stubRegistry(async msg => {
        if (!reachable.has(msg.to)) throw new SessionNotAliveError(msg.to, "exited", "sendMessage")
        return okResult()
      })
      const runtime = createSentinelRuntime({
        store,
        registry,
        resolveProvider: resolverFor(createFakeSentinelProvider()),
        isSessionAlive: () => true,
        restartSession: async id => id,
        parkedPath,
      })
      expect(await runtime.replayParked("sess_1")).toBe(0)
      expect(registry.calls).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
