/**
 * The follow-up TEST channel (`followups/test-channel.ts`): an agent opens a
 * test card delivered to its own session and answers it itself, to prove
 * "later", "drop it" and "yes then act within the delay" without a human, and
 * without anything leaving the daemon. It must never be a way to decide a real
 * approval.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { agentIdentityOf } from "../agent-identity.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import {
  TEST_CHANNEL,
  createAgentWakeHost,
  createFollowupLedger,
  createFollowupScheduler,
  createRepresentation,
  createTestChannel,
  registerFollowupTools,
  resolveRepresentConfig,
  wireApprovalProjection,
  type AgentWakeRegistry,
  type ApprovalProjection,
  type FollowupLedger,
  type FollowupScheduler,
  type Representation,
  type TestChannel,
} from "../followups/index.js"

const T0 = Date.parse("2026-12-11T10:00:00Z")
const MIN = 60_000
const HOUR = 3_600_000
const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }

let approvalsHome: string
let followupsHome: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let ledger: FollowupLedger
let projection: ApprovalProjection
let scheduler: FollowupScheduler
let rep: Representation
let channel: TestChannel
let sessions: Map<string, SessionDescriptor>
let delivered: { to: string; text: string; provenance: string }[]
let presentedOutside: string[]

const agent = (id: string, operatorLabel?: string): void => {
  sessions.set(id, {
    id,
    status: "running",
    startedAt: new Date(T0).toISOString(),
    ...(operatorLabel ? { operatorLabel, label: operatorLabel } : {}),
  } as unknown as SessionDescriptor)
}

const registry: AgentWakeRegistry = {
  get: id => sessions.get(id),
  list: () => [...sessions.values()],
  sendMessage: async msg => {
    const m = msg as unknown as { to: string; text: string }
    delivered.push({ to: m.to, text: m.text, provenance: "wake" })
  },
}

function boot(): void {
  ledger = createFollowupLedger({ homeDir: followupsHome })
  projection = wireApprovalProjection({
    ledger,
    approvals: engine,
    sessionEvents: bus,
    agentIdOfSession: id => agentIdentityOf(sessions.get(id)),
  })
  projection.reconcile()
  const config = resolveRepresentConfig({
    steps: ["P1D", "P1D"],
    maxPerDay: 3,
    quietHours: null,
    snoozes: [
      { id: "tomorrow", in: "P1D", label: "Later: tomorrow" },
      { id: "3d", in: "P3D", label: "Later: in 3 days" },
    ],
    maxSnoozes: 2,
    dropLabel: "Drop it",
  })!.config
  rep = createRepresentation({
    ledger,
    config,
    approvals: {
      get: id => engine.get(id),
      cancel: (id, reason) => engine.cancel(id, { operator: true }, { operatorOverride: true, reason }),
    },
    presenter: {
      present: async req => {
        const record = engine.get(req.approvalId)
        if (record && channel.handles(record)) return channel.present(req)
        presentedOutside.push(req.approvalId)
        return "sent"
      },
    },
  })
  rep.start()
  channel = createTestChannel({
    approvals: engine,
    ledger,
    cardTtlMs: 10 * 24 * HOUR,
    agentIdOfSession: id => agentIdentityOf(sessions.get(id)),
    optionsFor: waitId => rep.optionsFor(waitId),
    sendToSession: async (to, text, provenance) => {
      if (!sessions.has(to)) return false
      delivered.push({ to, text, provenance })
      return true
    },
    judges: () => ({
      approvals: { engine },
      waits: {
        snooze: (approvalId, snoozeId) => {
          const w = ledger.findApprovalWait(approvalId)
          return w ? rep.snooze(w.id, snoozeId) : ({ ok: false, reason: "not_found" } as const)
        },
        drop: async approvalId => {
          const w = ledger.findApprovalWait(approvalId)
          return w ? rep.drop(w.id) : ({ ok: false, reason: "not_found" } as const)
        },
      },
    }),
  })
  scheduler = createFollowupScheduler({
    ledger,
    host: createAgentWakeHost({ registry, launchSettleMs: 0 }),
    touchSubject: s => {
      if (s.kind === "approval") projection.sync(s.ref)
    },
    launchGapMs: 0,
    jitterMs: 0,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  approvalsHome = mkdtempSync(join(tmpdir(), "fu-tc-appr-"))
  followupsHome = mkdtempSync(join(tmpdir(), "fu-tc-ledger-"))
  bus = createSessionEventBus()
  sessions = new Map()
  delivered = []
  presentedOutside = []
  engine = createApprovalsEngine({
    homeDir: approvalsHome,
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL, TEST_CHANNEL],
    explicitOnlyChannels: [TEST_CHANNEL],
    agentIdOfSession: id => agentIdentityOf(sessions.get(id)),
  })
  boot()
})

afterEach(() => {
  scheduler.stop()
  rep.stop()
  projection.dispose()
  engine.dispose()
  vi.useRealTimers()
  rmSync(approvalsHome, { recursive: true, force: true })
  rmSync(followupsHome, { recursive: true, force: true })
})

describe("isolation: a test card is not a way to decide anything real", () => {
  it("`test` is never part of a request that names no channel; a card declares it alone, and is not announced", async () => {
    agent("sess_1", "ops")
    const real = engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: 1 } }, { sessionId: "sess_1" })
    expect(real.channels).toEqual([WEB_CLICK_CHANNEL])

    const card = await channel.open({ sessionId: "sess_1" }, { title: "later proof" })
    const record = engine.get(card.approvalId)!
    expect(record.channels).toEqual([TEST_CHANNEL])
    expect(record.reach).toBe(false)
    expect(record.title).toBe("[TEST] later proof")
  })

  it("refuses to answer a real approval, even naming the test channel's answers", async () => {
    agent("sess_1", "ops")
    const real = engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: 1 } }, { sessionId: "sess_1" })
    await expect(channel.answer({ sessionId: "sess_1" }, real.id, "approve")).rejects.toMatchObject({ code: "not_test_card" })
    expect(engine.get(real.id)!.status).toBe("pending")
    // and the engine itself refuses the channel on a real request
    await expect(engine.decideByChannel(real.id, "approve", TEST_CHANNEL, evidence)).rejects.toThrow()
  })

  it("only the session that opened a card may answer it; the operator may", async () => {
    agent("sess_1", "ops")
    agent("sess_2", "other")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "mine" })
    await expect(channel.answer({ sessionId: "sess_2" }, card.approvalId, "approve")).rejects.toMatchObject({ code: "not_your_card" })
    expect(engine.get(card.approvalId)!.status).toBe("pending")
    const { result } = await channel.answer({}, card.approvalId, "deny")
    expect(result).toMatchObject({ ok: true, applied: "approval", status: "denied" })
  })

  it("a session with an identity cannot name another owner", async () => {
    agent("sess_1", "ops")
    await expect(channel.open({ sessionId: "sess_1" }, { title: "x", owner: "someone-else" })).rejects.toMatchObject({ code: "owner_not_allowed" })
  })
})

describe("the card goes to the session, never out", () => {
  it("delivers the first card as a message to the opening session, with the buttons it can answer", async () => {
    agent("sess_1", "ops")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "later proof" })
    expect(card.delivered).toBe(true)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.to).toBe("sess_1")
    expect(delivered[0]!.text).toContain("[TEST CARD #1]")
    expect(delivered[0]!.text).toContain(card.approvalId)
    expect(delivered[0]!.text).toContain("snooze:tomorrow")
    expect(delivered[0]!.text).toContain("drop")
    expect(presentedOutside).toEqual([])
  })

  it("is re-presented by the clock to the same session after the step, as ordinal 2", async () => {
    agent("sess_1", "ops")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "again" })
    await vi.advanceTimersByTimeAsync(24 * HOUR + MIN)
    const cards = delivered.filter(d => d.to === "sess_1")
    expect(cards.map(c => c.text.split("\n")[0])).toEqual(["[TEST CARD #1] [TEST] again", "[TEST CARD #2] [TEST] again"])
    expect(ledger.findApprovalWait(card.approvalId)!.represent?.ordinal).toBe(2)
    expect(presentedOutside).toEqual([])
  })
})

describe("the three proofs", () => {
  it("later: snooze re-dates the next presentation, counted, bounded by maxSnoozes", async () => {
    agent("sess_1", "ops")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "later" })
    const { result, card: view } = await channel.answer({ sessionId: "sess_1" }, card.approvalId, "snooze:3d")
    expect(result).toMatchObject({ ok: true, applied: "snooze" })
    expect(Date.parse(view.snoozedUntil!) - T0).toBe(3 * 24 * HOUR)
    expect(view.snoozes).toBe(1)
    expect(engine.get(card.approvalId)!.status).toBe("pending")

    // nothing re-presented before the snooze date
    delivered.length = 0
    await vi.advanceTimersByTimeAsync(2 * 24 * HOUR)
    expect(delivered).toEqual([])
    await vi.advanceTimersByTimeAsync(24 * HOUR + MIN)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.text).toContain("[TEST CARD #2]")

    await channel.answer({ sessionId: "sess_1" }, card.approvalId, "snooze:tomorrow")
    const last = await channel.answer({ sessionId: "sess_1" }, card.approvalId, "snooze:tomorrow")
    expect(last.result).toMatchObject({ ok: false, reason: "snooze_limit" })
  })

  it("drop it: closes the wait `dropped` and cancels the approval, never denies it", async () => {
    agent("sess_1", "ops")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "drop" })
    const { result, card: view } = await channel.answer({ sessionId: "sess_1" }, card.approvalId, "drop")
    expect(result).toMatchObject({ ok: true, applied: "drop" })
    expect(view.approval).toBe("cancelled")
    expect(view.waitState).toBe("closed")
    expect(ledger.findApprovalWait(card.approvalId)!.outcome).toBe("dropped")
  })

  it("yes: opens the act-on-yes commitment for the owner, due after the test delay, then the agent is woken and acts", async () => {
    agent("sess_1", "ops")
    const card = await channel.open({ sessionId: "sess_1" }, { title: "yes" })
    delivered.length = 0
    const { result, card: view } = await channel.answer({ sessionId: "sess_1" }, card.approvalId, "approve")
    expect(result).toMatchObject({ ok: true, applied: "approval", status: "approved" })
    expect(view.waitState).toBe("closed")
    expect(view.owner).toBe("ops")
    expect(view.commitments).toHaveLength(1)
    const commitment = view.commitments[0]!
    expect(Date.parse(commitment.dueAt!) - T0).toBe(2 * MIN) // the test delay, not 24 h
    expect(commitment.state).toBe("open")

    // the answer reached the live session, then the commitment comes due
    await vi.advanceTimersByTimeAsync(2 * MIN + 1000)
    const notices = delivered.filter(d => d.provenance === "wake").map(d => d.text)
    expect(notices.some(t => t.includes("Act on the yes to: [TEST] yes"))).toBe(true)

    // the agent acts and closes it with evidence
    const closed = ledger.close(
      commitment.id,
      { outcome: "kept", evidence: [{ kind: "note", ref: "acted" }] },
      { kind: "agent", id: "ops", sessionId: "sess_1" },
    )
    expect(closed.state).toBe("closed")
    expect(channel.status({ sessionId: "sess_1" }, card.approvalId).commitments[0]!.state).toBe("closed")
  })

  it("a caller without identity may name the owner, and the yes then opens the commitment for it", async () => {
    agent("sess_9") // no operator label: no identity
    const card = await channel.open({ sessionId: "sess_9" }, { title: "named", owner: "standing-agent-test" })
    expect(card.owner).toBe("standing-agent-test")
    const { card: view } = await channel.answer({ sessionId: "sess_9" }, card.approvalId, "approve")
    expect(view.commitments).toHaveLength(1)
  })
})

describe("the tool", () => {
  async function connect(sessionId: string | undefined, enabled = true) {
    const server = new McpServer({ name: "t", version: "0" })
    registerFollowupTools(server, {
      ledger,
      ...(sessionId ? { callerSessionId: sessionId } : {}),
      resolveAgentId: id => agentIdentityOf(sessions.get(id)),
      ...(enabled ? { testChannel: () => channel } : {}),
    })
    const client = new Client({ name: "c", version: "0" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const out = await client.callTool({ name: "followup_test_channel", arguments: args })
      return JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
    }
  }

  it("opens, answers and reads a card end to end", async () => {
    agent("sess_1", "ops")
    const call = await connect("sess_1")
    const opened = await call({ action: "open", title: "tool proof" })
    expect(opened.delivered).toBe(true)
    const id = opened.approvalId as string
    const answered = await call({ action: "answer", approvalId: id, option: "snooze:tomorrow" })
    expect((answered.result as { applied: string }).applied).toBe("snooze")
    const status = await call({ action: "status", approvalId: id })
    expect(status.snoozes).toBe(1)
  })

  it("says it is not enabled when the daemon has no test channel", async () => {
    agent("sess_1", "ops")
    const call = await connect("sess_1", false)
    expect(await call({ action: "open", title: "x" })).toMatchObject({ error: "test_channel_disabled" })
  })

  it("refuses an answer to a real approval", async () => {
    agent("sess_1", "ops")
    const real = engine.request({ kind: "send", title: "Send", preview: {}, payload: {} }, { sessionId: "sess_1" })
    const call = await connect("sess_1")
    expect(await call({ action: "answer", approvalId: real.id, option: "approve" })).toMatchObject({ error: "not_test_card" })
    expect(engine.get(real.id)!.status).toBe("pending")
  })
})
