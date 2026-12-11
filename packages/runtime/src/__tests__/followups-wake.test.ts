/**
 * Waking an agent by IDENTITY (`followups/agent-host.ts`), and the approval
 * amendment that lets a later session of the same agent consume (draft spec
 * `follow-up/v1`, host surface).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus, type SessionEventBus } from "../session-event-bus.js"
import type { SessionDescriptor } from "../sessions.js"
import {
  createAgentWakeHost,
  createFollowupLedger,
  createFollowupScheduler,
  wireApprovalProjection,
  type AgentWakeRegistry,
  type ApprovalProjection,
  type FollowupLauncher,
  type FollowupLedger,
  type FollowupScheduler,
} from "../followups/index.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const T0 = Date.parse("2026-12-11T10:00:00Z")
const HOUR = 3_600_000

let approvalsHome: string
let followupsHome: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let ledger: FollowupLedger
let projection: ApprovalProjection
let scheduler: FollowupScheduler
let labels: Map<string, string>
let sessions: Map<string, SessionDescriptor>
let sent: { to: string; text: string }[]
let launches: { alias: string; toolName: string; args: Record<string, unknown> }[]

const descriptor = (id: string, label: string, extra: Partial<SessionDescriptor> = {}): SessionDescriptor =>
  ({ id, label, status: "running", startedAt: new Date(T0).toISOString(), ...extra }) as unknown as SessionDescriptor

const registry: AgentWakeRegistry = {
  get: id => sessions.get(id),
  list: () => [...sessions.values()],
  sendMessage: async msg => {
    const m = msg as unknown as { to: string; text: string }
    sent.push({ to: m.to, text: m.text })
  },
}

/** The simulated launcher: starts "a fresh session" carrying the label. */
const launcher: FollowupLauncher = { type: "mcp_imported_call", alias: "runner", toolName: "start_agent", args: { mode: "followup" } }

function boot(opts: { launcher?: FollowupLauncher; retries?: number } = {}) {
  labels = new Map([["sess_1", "Ops"]])
  ledger = createFollowupLedger({
    homeDir: followupsHome,
    verifyEvidence: e => e.kind === "pr" && e.ref === "https://example.test/pr/1",
  })
  projection = wireApprovalProjection({
    ledger,
    approvals: engine,
    sessionEvents: bus,
    agentIdOfSession: id => labels.get(id),
  })
  projection.reconcile()
  scheduler = createFollowupScheduler({
    ledger,
    host: createAgentWakeHost({
      registry,
      ...(opts.launcher ? { launcher: opts.launcher } : {}),
      callImportedTool: async (alias, toolName, args) => {
        launches.push({ alias, toolName, args })
        const label = String(args.label)
        const id = `sess_launched_${launches.length}`
        sessions.set(id, descriptor(id, label))
        labels.set(id, label)
      },
    }),
    touchSubject: s => {
      if (s.kind === "approval") projection.sync(s.ref)
    },
    launchGapMs: 0,
    jitterMs: 0,
    retryDelayMs: 1000,
    ...(opts.retries ? { maxDeliveryAttempts: opts.retries } : {}),
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  approvalsHome = mkdtempSync(join(tmpdir(), "fu-wake-appr-"))
  followupsHome = mkdtempSync(join(tmpdir(), "fu-wake-ledger-"))
  bus = createSessionEventBus()
  sessions = new Map()
  sent = []
  launches = []
  labels = new Map()
  engine = createApprovalsEngine({
    homeDir: approvalsHome,
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL],
    // the daemon's own attestation: read from its registry, never from a caller
    agentIdOfSession: id => labels.get(id),
  })
})

afterEach(() => {
  scheduler?.stop()
  projection?.dispose()
  engine.dispose()
  vi.useRealTimers()
  rmSync(approvalsHome, { recursive: true, force: true })
  rmSync(followupsHome, { recursive: true, force: true })
})

const ask = (requester: { sessionId: string }, extra: Record<string, unknown> = {}) =>
  engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: 1 }, ...extra }, requester)

describe("wake by identity", () => {
  it("a yes opens a commitment; the session is retired; at the due a fresh session of the same label is launched with the notice in its prompt, and closes it with verified evidence", async () => {
    boot({ launcher })
    sessions.set("sess_1", descriptor("sess_1", "Ops"))
    labels.set("sess_1", "Ops")
    await scheduler.start()

    const apr = ask({ sessionId: "sess_1" })
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await vi.advanceTimersByTimeAsync(10)

    // the answer reached the live session of the agent, IN the prompt
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe("sess_1")
    expect(sent[0]!.text).toContain("approved")
    expect(sent[0]!.text).toContain("Send the invoice")
    expect(launches).toHaveLength(0)

    // the yes opened a commitment for the agent: act on it within 24 h
    const commitment = ledger.list({ kind: "commitment", owner: "ops" })[0]!
    expect(commitment.openedBy).toBe("host")
    expect(Date.parse((commitment.due as { at: string }).at) - T0).toBe(24 * HOUR)

    // the guard closes the session (retired): it is no obstacle
    sessions.set("sess_1", descriptor("sess_1", "Ops", { status: "killed", retiredAt: new Date(T0).toISOString(), endedReason: "idle-reaped" } as Partial<SessionDescriptor>))

    await vi.advanceTimersByTimeAsync(24 * HOUR + 1000)

    expect(launches).toHaveLength(1)
    expect(launches[0]!.alias).toBe("runner")
    expect(launches[0]!.toolName).toBe("start_agent")
    expect(launches[0]!.args.mode).toBe("followup")
    expect(launches[0]!.args.label).toBe("ops")
    const prompt = String(launches[0]!.args.prompt)
    expect(prompt).toContain("Act on the yes to: Send the invoice")
    expect(prompt).toContain(commitment.id)
    expect(sent).toHaveLength(1) // the retired session was not prompted again

    // the fresh session closes the commitment with evidence the host verifies
    const closed = ledger.close(
      commitment.id,
      { outcome: "kept", evidence: [{ kind: "pr", ref: "https://example.test/pr/1" }] },
      { kind: "agent", id: "ops", sessionId: "sess_launched_1" },
    )
    expect(closed.state).toBe("closed")
    expect(closed.outcome).toBe("kept")
    expect(closed.evidence?.[0]?.verified).toBe(true)
  })

  it("a refusal and an unanswered expiry reach the owner in the prompt; silence is never an approval", async () => {
    boot({ launcher })
    sessions.set("sess_1", descriptor("sess_1", "Ops"))
    labels.set("sess_1", "Ops")
    await scheduler.start()

    const no = ask({ sessionId: "sess_1" }, { title: "Refused thing" })
    await engine.decideByChannel(no.id, "deny", WEB_CLICK_CHANNEL, evidence)
    ask({ sessionId: "sess_1" }, { title: "Silent thing", expiresAt: new Date(T0 + 60_000).toISOString() })
    await vi.advanceTimersByTimeAsync(120_000)

    const text = sent.map(s => s.text).join("\n")
    expect(text).toContain("Refused thing")
    expect(text).toContain('"answer":"declined"')
    expect(text).toContain("Silent thing")
    expect(text).toContain("sans réponse")
    expect(text).toContain("NOT an approval")
    // no yes, so no commitment
    expect(ledger.list({ kind: "commitment" })).toEqual([])
  })

  it("everything due for one agent in one turn is ONE launch", async () => {
    boot({ launcher })
    await scheduler.start()
    ledger.open({ kind: "commitment", title: "first thing", due: { in: "PT1H" } }, { kind: "agent", id: "ops" })
    ledger.open({ kind: "commitment", title: "second thing", due: { in: "PT1H" } }, { kind: "agent", id: "ops" })
    await vi.advanceTimersByTimeAsync(HOUR + 1000)
    expect(launches).toHaveLength(1)
    const prompt = String(launches[0]!.args.prompt)
    expect(prompt).toContain("first thing")
    expect(prompt).toContain("second thing")
  })

  it("the command launcher gets the label and the prompt as JSON on stdin", async () => {
    const calls: { command: string; args: string[]; input: string; env: Record<string, string> }[] = []
    labels = new Map()
    ledger = createFollowupLedger({ homeDir: followupsHome })
    scheduler = createFollowupScheduler({
      ledger,
      host: createAgentWakeHost({
        registry,
        launcher: { type: "command", command: "start-agent", args: ["--followup"] },
        runCommand: async (command, args, input, env) => void calls.push({ command, args, input, env }),
      }),
      launchGapMs: 0,
      jitterMs: 0,
    })
    ledger.open({ kind: "commitment", title: "ping", due: { in: "PT1M" } }, { kind: "agent", id: "ops" })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe("start-agent")
    expect(calls[0]!.env.AGENTPROTO_FOLLOWUP_LABEL).toBe("ops")
    const body = JSON.parse(calls[0]!.input) as { label: string; prompt: string }
    expect(body.label).toBe("ops")
    expect(body.prompt).toContain("ping")
  })

  it("no live session and no launcher: never silent, it stays queued then shows as undelivered", async () => {
    boot({ retries: 2 })
    const f = ledger.open({ kind: "commitment", title: "nobody home", due: { in: "PT1M" } }, { kind: "agent", id: "ops" })
    await scheduler.start()
    vi.setSystemTime(T0 + 120_000)
    await scheduler.tick()
    expect(ledger.get(f.id)?.firedAt).toBeUndefined() // still queued
    expect(ledger.get(f.id)?.history.some(h => h.event === "delivery-failed")).toBe(true)
    vi.setSystemTime(T0 + 130_000)
    await scheduler.tick()
    const after = ledger.get(f.id)!
    expect(after.flags).toContain("undelivered")
    expect(after.history.at(-1)?.note).toContain("NOT delivered")
    expect(launches).toHaveLength(0)
  })
})

describe("approval consumable by a later session of the same agent", () => {
  const pay = { n: 1 }

  it("session A asks, A dies, session B of the same agent consumes; another agent is refused", async () => {
    labels.set("sess_a", "Ops")
    labels.set("sess_b", "ops")
    labels.set("sess_other", "Writer")
    const apr = ask({ sessionId: "sess_a" }, { consumableByAgent: true })
    expect(apr.consumableByAgent).toBe(true)
    expect(apr.requestedBy).toEqual({ sessionId: "sess_a", agentId: "ops" })
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    labels.delete("sess_a") // session A is gone

    expect(() => engine.consume(apr.id, { sessionId: "sess_other" }, pay)).toThrowError(expect.objectContaining({ code: "not_requester" }))
    expect(() => engine.consume(apr.id, { sessionId: "sess_unknown" }, pay)).toThrowError(expect.objectContaining({ code: "not_requester" }))

    const done = engine.consume(apr.id, { sessionId: "sess_b" }, pay)
    expect(done.status).toBe("consumed")
    expect(done.consumedBy).toEqual({ sessionId: "sess_b", viaAgent: true })
    expect(() => engine.consume(apr.id, { sessionId: "sess_b" }, pay)).toThrowError(expect.objectContaining({ code: "approval_already_consumed" }))
  })

  it("without the opt-in only the requesting session consumes, and the payload is still checked", async () => {
    labels.set("sess_a", "Ops")
    labels.set("sess_b", "Ops")
    const plain = ask({ sessionId: "sess_a" })
    await engine.decideByChannel(plain.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(() => engine.consume(plain.id, { sessionId: "sess_b" }, pay)).toThrowError(expect.objectContaining({ code: "not_requester" }))

    const opt = ask({ sessionId: "sess_a" }, { consumableByAgent: true })
    await engine.decideByChannel(opt.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(() => engine.consume(opt.id, { sessionId: "sess_b" }, { n: 2 })).toThrowError(expect.objectContaining({ code: "payload_mismatch" }))
    expect(engine.consume(opt.id, { sessionId: "sess_a" }, pay).consumedBy).toEqual({ sessionId: "sess_a", viaAgent: false })
  })

  it("is refused when the requester has no attested agent identity", () => {
    expect(() => ask({ sessionId: "sess_unlabelled" }, { consumableByAgent: true })).toThrowError(
      expect.objectContaining({ code: "no_agent_identity" }),
    )
    expect(() => engine.request({ kind: "send", title: "t", preview: {}, payload: pay, consumableByAgent: true }, { operator: true })).toThrowError(
      expect.objectContaining({ code: "no_agent_identity" }),
    )
  })
})
