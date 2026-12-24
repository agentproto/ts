/**
 * Waking an agent by IDENTITY (`followups/agent-host.ts`), and the approval
 * amendment that lets a later session of the same agent consume (draft spec
 * `follow-up/v1`, host surface).
 *
 * The identity is the operator-assigned label of a ROOT session, never the
 * mutable `label`: a session that merely renamed itself to another agent's
 * label can neither consume its approvals, nor receive its notices, nor touch
 * its follow-ups.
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
import { resolveWakeTarget } from "../approvals/wake.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import {
  createAgentWakeHost,
  createFollowupLedger,
  createFollowupScheduler,
  registerFollowupTools,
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
let sessions: Map<string, SessionDescriptor>
let sent: { to: string; text: string }[]
let launches: { alias: string; toolName: string; args: Record<string, unknown> }[]

/** A session. `operatorLabel` is what makes it an agent identity. */
const descriptor = (id: string, fields: { label?: string; operatorLabel?: string } & Partial<SessionDescriptor> = {}): SessionDescriptor =>
  ({ id, status: "running", startedAt: new Date(T0).toISOString(), ...fields }) as unknown as SessionDescriptor
const agent = (id: string, operatorLabel: string): SessionDescriptor => {
  const d = descriptor(id, { operatorLabel, label: operatorLabel })
  sessions.set(id, d)
  return d
}
const retire = (id: string): void => {
  sessions.set(id, { ...sessions.get(id)!, status: "killed", retiredAt: new Date(T0).toISOString(), endedReason: "idle-reaped" } as unknown as SessionDescriptor)
}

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

/** What the simulated launcher stamps on the session it starts. */
type LaunchedAs = "operator-label" | "label-only"

function boot(opts: { launcher?: FollowupLauncher; retries?: number; launchedAs?: LaunchedAs; launcherAnswers?: unknown } = {}) {
  ledger = createFollowupLedger({
    homeDir: followupsHome,
    verifyEvidence: e => e.kind === "pr" && e.ref === "https://example.test/pr/1",
  })
  projection = wireApprovalProjection({
    ledger,
    approvals: engine,
    sessionEvents: bus,
    agentIdOfSession: id => agentIdentityOf(sessions.get(id)),
  })
  projection.reconcile()
  scheduler = createFollowupScheduler({
    ledger,
    host: createAgentWakeHost({
      registry,
      ...(opts.launcher ? { launcher: opts.launcher } : {}),
      launchSettleMs: 0,
      callImportedTool: async (alias, toolName, args) => {
        launches.push({ alias, toolName, args })
        if (opts.launcherAnswers !== undefined) return opts.launcherAnswers
        const label = String(args.label)
        const id = `sess_launched_${launches.length}`
        sessions.set(id, opts.launchedAs === "label-only" ? descriptor(id, { label }) : descriptor(id, { label, operatorLabel: label }))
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
  engine = createApprovalsEngine({
    homeDir: approvalsHome,
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL],
    // the daemon's own attestation: read from its registry, never from a caller
    agentIdOfSession: id => agentIdentityOf(sessions.get(id)),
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
  it("a yes opens a commitment; the session is retired; at the due a fresh session of the same identity is launched and receives the notice, then closes it with verified evidence", async () => {
    boot({ launcher })
    agent("sess_1", "Ops")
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
    retire("sess_1")
    await vi.advanceTimersByTimeAsync(24 * HOUR + 1000)

    expect(launches).toHaveLength(1)
    expect(launches[0]!.alias).toBe("runner")
    expect(launches[0]!.toolName).toBe("start_agent")
    expect(launches[0]!.args.mode).toBe("followup")
    expect(launches[0]!.args.label).toBe("ops")
    // the launch prompt is neutral; the notice goes to the verified session
    expect(String(launches[0]!.args.prompt)).not.toContain("Send the invoice")
    expect(sent).toHaveLength(2)
    expect(sent[1]!.to).toBe("sess_launched_1")
    expect(sent[1]!.text).toContain("Act on the yes to: Send the invoice")
    expect(sent[1]!.text).toContain(commitment.id)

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
    agent("sess_1", "Ops")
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
    expect(ledger.list({ kind: "commitment" })).toEqual([]) // no yes, no commitment
  })

  it("everything due for one agent in one turn is ONE launch and ONE notice", async () => {
    boot({ launcher })
    await scheduler.start()
    ledger.open({ kind: "commitment", title: "first thing", due: { in: "PT1H" } }, { kind: "agent", id: "ops" })
    ledger.open({ kind: "commitment", title: "second thing", due: { in: "PT1H" } }, { kind: "agent", id: "ops" })
    await vi.advanceTimersByTimeAsync(HOUR + 1000)
    expect(launches).toHaveLength(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain("first thing")
    expect(sent[0]!.text).toContain("second thing")
  })

  it("the command launcher gets the label and a neutral wake-up prompt as JSON on stdin", async () => {
    const calls: { command: string; args: string[]; input: string; env: Record<string, string> }[] = []
    ledger = createFollowupLedger({ homeDir: followupsHome })
    scheduler = createFollowupScheduler({
      ledger,
      host: createAgentWakeHost({
        registry,
        launcher: { type: "command", command: "start-agent", args: ["--followup"] },
        launchSettleMs: 0,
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
    expect(body.prompt).not.toContain("ping")
    expect(sent).toHaveLength(0) // no session carries the identity: nothing delivered
    // the retry (+120 s) re-checks the registry but never starts a second session
    expect(calls).toHaveLength(1)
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

describe("a launcher that refuses the identity", () => {
  it("keeps the launcher's own words, flags the follow-up orphaned and does not retry", async () => {
    boot({
      launcher,
      retries: 5,
      launcherAnswers: { isError: true, content: [{ type: "text", text: "wake_agent: no standing agent carries the label 'ad-hoc-1'" }] },
    })
    const f = ledger.open({ kind: "commitment", title: "ad hoc owner", due: { in: "PT1M" } }, { kind: "agent", id: "ad-hoc-1" })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    // one call to the launcher, not five
    expect(launches).toHaveLength(1)
    const after = ledger.get(f.id)!
    expect(after.flags).toEqual(expect.arrayContaining(["undelivered", "orphaned"]))
    const failures = after.history.filter(h => h.event === "delivery-failed")
    expect(failures).toHaveLength(1)
    expect(failures[0]!.note).toContain('the launcher refused the identity "ad-hoc-1"')
    expect(failures[0]!.note).toContain("no standing agent carries the label")
  })
})

describe("identity is the operator-assigned label, not the mutable label", () => {
  it("a launched session that only carries a label (no operatorLabel) never receives the notice: not delivered", async () => {
    boot({ launcher, retries: 1, launchedAs: "label-only" })
    const f = ledger.open({ kind: "commitment", title: "secret thing", due: { in: "PT1M" } }, { kind: "agent", id: "ops" })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(launches).toHaveLength(1)
    expect(sent).toHaveLength(0)
    const after = ledger.get(f.id)!
    expect(after.flags).toContain("undelivered")
    expect(after.history.map(h => h.event)).toContain("delivery-failed")
  })

  it("a session that renamed itself to another agent's label gets no wake; neither does a child carrying the name", async () => {
    boot({ retries: 1 })
    // the real agent is dead; an impostor took its label, and a child carries the operator label
    agent("sess_real", "Ops")
    retire("sess_real")
    sessions.set("sess_impostor", descriptor("sess_impostor", { label: "Ops" }))
    sessions.set("sess_child", descriptor("sess_child", { label: "x", operatorLabel: "Ops", parentSessionId: "sess_impostor" }))
    ledger.open({ kind: "commitment", title: "for the real one", due: { in: "PT1M" } }, { kind: "agent", id: "ops" })
    await scheduler.start()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(sent).toEqual([])
  })

  it("two sessions with the same simple label are not the same agent", async () => {
    boot({ retries: 1 })
    sessions.set("sess_a", descriptor("sess_a", { label: "worker" }))
    sessions.set("sess_b", descriptor("sess_b", { label: "worker" }))
    expect(agentIdentityOf(sessions.get("sess_a"))).toBeUndefined()
    expect(agentIdentityOf(sessions.get("sess_b"))).toBeUndefined()
    // an approval requested by one is a wait with NO owner: nobody is woken for it
    const apr = ask({ sessionId: "sess_a" })
    expect(ledger.findApprovalWait(apr.id)?.owner).toBeUndefined()
    // while two operator-labelled agents stay distinct
    agent("sess_w1", "Alpha")
    agent("sess_w2", "Beta")
    expect(agentIdentityOf(sessions.get("sess_w1"))).not.toBe(agentIdentityOf(sessions.get("sess_w2")))
  })

  it("the approval wake never resolves by agent label, so a renamed session cannot receive it", () => {
    agent("sess_real", "Ops")
    sessions.set("sess_impostor", descriptor("sess_impostor", { label: "Ops", startedAt: new Date(T0 + HOUR).toISOString() }))
    expect(resolveWakeTarget(registry, { agent: "ops" })).toBeUndefined()
    expect(resolveWakeTarget(registry, { sessionId: "sess_real" })?.id).toBe("sess_real")
    retire("sess_real")
    expect(resolveWakeTarget(registry, { sessionId: "sess_real" })).toBeUndefined()
  })

  it("an impostor cannot open, read or close the real agent's follow-ups", async () => {
    agent("sess_real", "Ops")
    sessions.set("sess_impostor", descriptor("sess_impostor", { label: "Ops" }))
    const shared = createFollowupLedger({ homeDir: followupsHome })
    const connect = async (callerSessionId: string): Promise<Client> => {
      const server = new McpServer({ name: "t", version: "0.0.0" })
      registerFollowupTools(server, { ledger: shared, callerSessionId, resolveAgentId: id => agentIdentityOf(sessions.get(id)) })
      const [ct, st] = InMemoryTransport.createLinkedPair()
      await server.connect(st)
      const c = new Client({ name: "t", version: "0.0.0" })
      await c.connect(ct)
      return c
    }
    const call = async (c: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await c.callTool({ name, arguments: args })
      const text = (res as { content?: Array<{ type: string; text?: string }> }).content?.find(x => x.type === "text")?.text ?? "{}"
      return JSON.parse(text) as Record<string, unknown>
    }
    const real = await connect("sess_real")
    const impostor = await connect("sess_impostor")
    try {
      const f = await call(real, "followup_open", { kind: "commitment", title: "mine", dueIn: "PT2H" })
      expect(f.owner).toBe("ops")
      expect((await call(impostor, "followup_open", { kind: "commitment", title: "x", dueIn: "PT2H" })).error).toBe("no_agent_identity")
      expect((await call(impostor, "followup_get", { id: f.id })).error).toBeDefined()
      expect((await call(impostor, "followup_close", { id: f.id, outcome: "released", reason: "x" })).error).toBeDefined()
      expect(shared.get(f.id as string)?.state).toBe("open")
    } finally {
      await real.close()
      await impostor.close()
    }
  })
})

describe("approval consumable by a later session of the same agent", () => {
  const pay = { n: 1 }

  it("session A asks, A dies, session B of the same agent consumes; another agent and an impostor are refused", async () => {
    agent("sess_a", "Ops")
    agent("sess_b", "ops")
    agent("sess_other", "Writer")
    sessions.set("sess_impostor", descriptor("sess_impostor", { label: "Ops" })) // renamed itself, no operatorLabel
    sessions.set("sess_child", descriptor("sess_child", { label: "c", operatorLabel: "Ops", parentSessionId: "sess_other" }))
    const apr = ask({ sessionId: "sess_a" }, { consumableByAgent: true })
    expect(apr.consumableByAgent).toBe(true)
    expect(apr.requestedBy).toEqual({ sessionId: "sess_a", agentId: "ops" })
    await engine.decideByChannel(apr.id, "approve", WEB_CLICK_CHANNEL, evidence)
    retire("sess_a") // session A is gone

    for (const who of ["sess_other", "sess_unknown", "sess_impostor", "sess_child"]) {
      expect(() => engine.consume(apr.id, { sessionId: who }, pay)).toThrowError(expect.objectContaining({ code: "not_requester" }))
    }

    const done = engine.consume(apr.id, { sessionId: "sess_b" }, pay)
    expect(done.status).toBe("consumed")
    expect(done.consumedBy).toEqual({ sessionId: "sess_b", viaAgent: true })
    expect(() => engine.consume(apr.id, { sessionId: "sess_b" }, pay)).toThrowError(expect.objectContaining({ code: "approval_already_consumed" }))
  })

  it("without the opt-in only the requesting session consumes, and the payload is still checked", async () => {
    agent("sess_a", "Ops")
    agent("sess_b", "Ops")
    const plain = ask({ sessionId: "sess_a" })
    await engine.decideByChannel(plain.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(() => engine.consume(plain.id, { sessionId: "sess_b" }, pay)).toThrowError(expect.objectContaining({ code: "not_requester" }))

    const opt = ask({ sessionId: "sess_a" }, { consumableByAgent: true })
    await engine.decideByChannel(opt.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(() => engine.consume(opt.id, { sessionId: "sess_b" }, { n: 2 })).toThrowError(expect.objectContaining({ code: "payload_mismatch" }))
    expect(engine.consume(opt.id, { sessionId: "sess_a" }, pay).consumedBy).toEqual({ sessionId: "sess_a", viaAgent: false })
  })

  it("is refused when the requester has no operator-assigned label (a plain label does not count)", () => {
    sessions.set("sess_labelled", descriptor("sess_labelled", { label: "Ops" }))
    for (const who of ["sess_labelled", "sess_unknown"]) {
      expect(() => ask({ sessionId: who }, { consumableByAgent: true })).toThrowError(expect.objectContaining({ code: "no_agent_identity" }))
    }
    expect(() => engine.request({ kind: "send", title: "t", preview: {}, payload: pay, consumableByAgent: true }, { operator: true })).toThrowError(
      expect.objectContaining({ code: "no_agent_identity" }),
    )
  })
})
