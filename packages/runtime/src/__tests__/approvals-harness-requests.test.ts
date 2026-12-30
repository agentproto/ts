/**
 * The request a held harness prompt opens when a rule says `ask`: real sessions registry holding its prompts, real
 * approvals engine and journal, real call gate. The prompt and its request are two doors to ONE answer; the approval
 * is used up only once the answer really reached the harness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { createHarnessRequests, type HarnessRequests, type HarnessRequestsEngine } from "../approvals/harness-requests/requests.js"
import { installHarnessRequests } from "../approvals/harness-requests/installed.js"
import { watchResolutions } from "../approvals/harness-requests/wire.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { parkHeld } from "./helpers/held-permission.js"
import { createReachRouter } from "../reach/index.js"
import { gateHarnessPrompt } from "../approvals/call-gate/harness.js"
import { noteDelegatedAnswer } from "../approvals/delegated.js"
import type { AgentSessionLike } from "../sessions/sessions.js"

const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const ASK_WRITE = sealed({ defaults: { rules: { "harness:claude/Write": "ask" } } })

let tmp: string
let workspace: string
let home: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let registry: SessionsRegistry
let requests: HarnessRequests
let rules: RulesInput
let engineFor: () => HarnessRequestsEngine
let gate: ReturnType<typeof createCallGate>

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error(`never became true: ${what}`)
}
const ficheOf = (): ReturnType<ApprovalsEngine["list"]>[number] | undefined => engine.list().find(r => r.target === "harness:claude/Write")
const park = (over: Record<string, unknown> = {}) => parkHeld(registry, { cwd: workspace, harness: "claude", toolName: "Write", rawInput: { path: "a.txt", content: "A" }, ...over })
const audit = (): Array<Record<string, any>> => {
  const path = join(home, "audit", "audit-log.jsonl")
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []
}

function install(): void {
  gate = createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
  })
  installCallGate(gate)
  requests = createHarnessRequests({ engine: engineFor() })
  installHarnessRequests(requests)
  watchResolutions(bus, requests)
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "harness-requests-"))
  workspace = join(tmp, "ws")
  home = join(tmp, "approvals")
  mkdirSync(workspace, { recursive: true })
  bus = createSessionEventBus()
  rules = ASK_WRITE
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  engineFor = () => engine as unknown as HarnessRequestsEngine
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
  install()
})
afterEach(() => {
  installCallGate(undefined)
  installHarnessRequests(undefined)
  registry.shutdown()
  engine.dispose()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("a held prompt under an `ask`", () => {
  it("opens a request for the same call, frozen and masked, while the prompt stays held and answerable", async () => {
    const held = await park({ rawInput: { path: "a.txt", content: "A", api_key: "sk-secret-123" } })
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    expect(fiche).toMatchObject({ status: "pending", target: "harness:claude/Write", control: "harness", source: { type: "harness", id: "claude", verified: true } })
    expect(JSON.stringify(fiche.preview)).not.toContain("sk-secret-123")
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    expect(requests.linkedApprovalIds({ kind: "harness-permission", id: held.pending.id })).toEqual([fiche.id])
    expect(requests.linkedApprovalIds({ kind: "workflow-approval", id: held.pending.id })).toEqual([])
  })

  it("the owner says yes on the request: the harness gets the plain allow-once option, then the approval is used up", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(held.outcome).resolves.toEqual({ decision: "approve", optionId: "allow_once" })
    await until(() => engine.get(fiche.id)?.status === "consumed", "the approval used")
    expect(engine.get(fiche.id)).toMatchObject({ applied: "transmitted" })
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("the owner says no on the request: the harness gets the refusal and nothing is consumed", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await engine.decideByChannel(fiche.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    await expect(held.outcome).resolves.toEqual({ decision: "deny", optionId: "reject_once" })
    expect(engine.get(fiche.id)?.status).toBe("denied")
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrowError(
      expect.objectContaining({ code: "approval_denied" }),
    )
    expect(registry.listPendingPermissions()).toHaveLength(0)
    await until(() => audit().some(l => l["action"] === "approval.denied"), "the audit line of the refusal")
  })

  it("the prompt is answered first (permission:<id>): the request closes, nothing is consumed", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await registry.respondPermission(held.pending.id, { decision: "deny" })
    await until(() => engine.get(fiche.id)?.status === "cancelled", "the request closed")
    expect(engine.get(fiche.id)).toMatchObject({ status: "cancelled", cancelReason: "answered_elsewhere" })
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrowError(
      expect.objectContaining({ code: "approval_cancelled" }),
    )
    // The status is written first and the audit line after it, by design: wait for the line itself.
    await until(() => audit().some(l => l["action"] === "approval.cancelled" && l["payload"]?.reason === "answered_elsewhere"), "the audit line of the withdrawal")
  })

  it("a delegated answer withdraws the request with its own reason and audit line", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await registry.respondPermission(held.pending.id, { decision: "approve" })
    await engine.recordDelegatedAnswer({ delegateSessionId: "sess_boss", subject: { kind: "harness-permission", id: held.pending.id }, outcome: "approve", approvalIds: requests.linkedApprovalIds({ kind: "harness-permission", id: held.pending.id }) })
    expect(engine.get(fiche.id)).toMatchObject({ status: "cancelled", cancelReason: "delegated", delegatedAnswer: true })
    await until(() => audit().some(l => l["action"] === "approval.cancelled" && l["payload"]?.reason === "delegated"), "the audit line of the delegated withdrawal")
  })

  it("two answers at once: the harness is answered exactly once, and the approval that lost is never usable", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    const door = registry.respondPermission(held.pending.id, { decision: "approve" })
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(door).resolves.toMatchObject({ ok: true })
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
    await until(() => engine.get(fiche.id)?.applied === "not_applied", "the lost approval marked")
    expect(engine.get(fiche.id)).toMatchObject({ status: "approved", applied: "not_applied", appliedReason: "answered_elsewhere" })
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrowError(
      expect.objectContaining({ code: "approval_not_approved" }),
    )
  })

  it("the session ends while the request waits: the request is withdrawn, a late yes finds nothing to answer", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    registry.kill(held.sessionId)
    await expect(held.outcome).resolves.toMatchObject({ decision: "cancelled" })
    await until(() => engine.get(fiche.id)?.status === "cancelled", "the request withdrawn")
    expect(engine.get(fiche.id)?.cancelReason).toBe("session_gone")
    await expect(engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)).rejects.toBeDefined()
  })

  it("an approval that lapsed before it could be sent is not sent and is marked not applied", async () => {
    const real = engine as unknown as HarnessRequestsEngine
    engineFor = () => ({ ...real, request: (i, r) => real.request(i, r), wait: (id, ms) => real.wait(id, ms), consume: (id, r, p) => real.consume(id, r, p), get: id => { const r = real.get(id); return r && r.status === "approved" ? { ...r, expiresAt: new Date(Date.now() - 1000).toISOString() } : r }, list: f => real.list(f), cancel: (id, r, o) => real.cancel(id, r, o), recordApplied: (id, a, why) => real.recordApplied(id, a, why) })
    install()
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => engine.get(fiche.id)?.applied === "not_applied", "marked")
    expect(engine.get(fiche.id)?.appliedReason).toBe("expired")
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
  })

  it.each([
    ["only an always option", [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" }]],
    ["an option of unclear meaning", [{ optionId: "proceed", name: "Proceed" }, { optionId: "no", name: "No", kind: "reject_once" }]],
  ])("%s offered: the approval is never sent as an agreement, the prompt stays held", async (_name, options) => {
    const held = await park({ options })
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => engine.get(fiche.id)?.applied === "not_applied", "marked")
    expect(engine.get(fiche.id)?.appliedReason).toBe("no_allow_option")
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    await registry.respondPermission(held.pending.id, { decision: "deny" })
  })

  it("a daemon that restarts: a request left pending is closed, an approval never sent is marked not applied, nothing is answered later", async () => {
    // What the process that stopped left in the table: the harness question it described no longer exists.
    const open = (content: string) => engine.request({ kind: "tool:harness:claude/Write", target: "harness:claude/Write", title: "Approve Write", preview: {}, payload: { content }, facts: { attested: true, source: { type: "harness", id: "claude", verified: true }, control: "harness" } }, { sessionId: "sess_gone" })
    const left = open("A")
    const decided = open("B")
    await engine.decideByChannel(decided.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const other = engine.request({ kind: "tool:app:crm/send", target: "app:crm/send", title: "x", preview: {}, payload: {} }, { sessionId: "sess_other" })
    const fresh = createHarnessRequests({ engine: engine as unknown as HarnessRequestsEngine })
    expect(await fresh.sweepLeftovers()).toBe(2)
    expect(engine.get(left.id)).toMatchObject({ status: "cancelled", cancelReason: "restart" })
    expect(engine.get(decided.id)).toMatchObject({ status: "approved", applied: "not_applied", appliedReason: "restart" })
    expect(() => engine.consume(decided.id, { sessionId: "sess_gone" }, { content: "B" })).toThrowError(
      expect.objectContaining({ code: "approval_not_approved" }),
    )
    expect(engine.get(other.id)?.status).toBe("pending")
    expect(await fresh.sweepLeftovers()).toBe(0)
  })
})

describe("no request is opened", () => {
  const noFiche = async (): Promise<void> => {
    await new Promise(r => setTimeout(r, 120))
    expect(engine.list().filter(r => r.target?.startsWith("harness:"))).toHaveLength(0)
  }

  it("without a rules block, the prompt keeps its wait and nothing changes", async () => {
    rules = none
    const held = await park()
    await noFiche()
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    await registry.respondPermission(held.pending.id, { decision: "approve" })
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
  })

  it("a rule that allows answers the prompt itself; a rule that denies refuses it", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Write": "allow", "harness:claude/Bash": "deny" } } })
    const allowed = await park()
    await expect(allowed.outcome).resolves.toMatchObject({ decision: "approve", optionId: "allow_once" })
    const denied = await park({ toolName: "Bash", rawInput: { command: "rm -rf x" } })
    await expect(denied.outcome).resolves.toMatchObject({ decision: "deny" })
    await noFiche()
  })

  it("a question with fields is never turned into a request", async () => {
    const held = await park({ promptExtra: { request: "question", question: { prompt: "Which?", fields: [{ id: "f", label: "F", input: "single", choices: [{ id: "a", label: "A" }] }] } } })
    await noFiche()
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    await registry.respondPermission(held.pending.id, { decision: "deny" })
  })

  it("a session that does not hold its permission requests parks nothing, so no request exists", async () => {
    const answered: string[] = []
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, harness: "claude", adapterSlug: "claude-code", agentSession: {
      sessionId: "acp-free", pid: 1,
      async *send() { yield { kind: "agent-prompt", toolCallId: "free-1", toolName: "Write", text: "?", options: [{ optionId: "allow_once", name: "A", kind: "allow_once" }], rawInput: { path: "a" } }; yield { kind: "turn-end", reason: "completed" } },
      respondPermission(id) { answered.push(id); return true }, async cancel() {}, async close() {},
    } })
    void registry.sendPrompt(desc.id, "go").catch(() => {})
    await new Promise(r => setTimeout(r, 150))
    await noFiche()
    expect(registry.listPendingPermissions({ sessionId: desc.id })).toHaveLength(0)
    expect(answered).toEqual([])
  })
})

describe("the wait is as long as the harness prompt's own", () => {
  afterEach(() => { vi.useRealTimers() })

  it("an answer after more than ten minutes still reaches the harness; the wait keeps no timer that holds the process", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    // The request names no lifetime of its own: it lives as long as any request does on this engine.
    expect(Date.parse(fiche.expiresAt!) - Date.parse(fiche.requestedAt)).toBeGreaterThan(24 * 3600_000)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(engine.get(fiche.id)?.status).toBe("pending")
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    await engine.decideByChannel(fiche.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await vi.advanceTimersByTimeAsync(50)
    vi.useRealTimers()
    await expect(held.outcome).resolves.toEqual({ decision: "approve", optionId: "allow_once" })
    expect(engine.get(fiche.id)).toMatchObject({ status: "consumed", applied: "transmitted" })
  })

  it("if the request lapses anyway, the prompt stays answerable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true })
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await vi.advanceTimersByTimeAsync(8 * 24 * 3600_000)
    expect(engine.get(fiche.id)?.status).toBe("expired")
    vi.useRealTimers()
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })).toHaveLength(1)
    await registry.respondPermission(held.pending.id, { decision: "approve" })
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
  })
})

/** Identical prompts differ by the id their driver gave them, carried in `_meta`: the daemon knows each by an id of its own. */
const driverIdOf = (p: { _meta?: unknown }) => (p._meta as { driverId?: string } | undefined)?.driverId
const heldByDriver = (filter: { sessionId: string }) => registry.listPendingPermissions(filter).map(driverIdOf)
const idOf = (driverId: string): string => registry.listPendingPermissions().find(p => driverIdOf(p) === driverId)!.id

/** One session whose agent asks twice at once for the same tool with the same input (two sub-agents). */
function twins(count = 2) {
  const responded: Array<{ id: string; optionId?: string }> = []
  const waiting = new Set<() => void>()
  const options = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }]
  const session: AgentSessionLike = {
    sessionId: "acp-twins", pid: 1,
    async *send() {
      for (const id of Array.from({ length: count }, (_, k) => `twin-${k + 1}`)) yield { kind: "agent-prompt", toolCallId: id, toolName: "Write", text: "?", options, rawInput: { path: "a.txt", content: "A" }, _meta: { driverId: id } }
      await new Promise<void>(r => waiting.add(r))
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(id, resolution) { responded.push({ id, ...("optionId" in resolution ? { optionId: resolution.optionId } : {}) }); return true },
    async cancel() {}, async close() { for (const r of waiting) r() },
  }
  return { session, responded }
}

describe("two identical prompts at once", () => {
  const start = async () => {
    const t = twins()
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, harness: "claude", adapterSlug: "claude-code", agentSession: t.session, permissionHold: true })
    void registry.sendPrompt(desc.id, "go").catch(() => {})
    await until(() => registry.listPendingPermissions({ sessionId: desc.id }).length === 2, "both prompts held")
    await until(() => engine.list().filter(r => r.target === "harness:claude/Write").length >= 1, "the first request")
    return { ...t, sessionId: desc.id }
  }
  const fiches = () => engine.list().filter(r => r.target === "harness:claude/Write")
  const pendingFiche = () => fiches().find(r => r.status === "pending")

  it("yes then yes: each call gets its own request and its own yes; one yes never answers both", async () => {
    const t = await start()
    expect(fiches()).toHaveLength(1)
    const first = pendingFiche()!
    await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 1, "the first answer")
    expect(t.responded).toEqual([{ id: "twin-1", optionId: "allow_once" }])
    await until(() => pendingFiche() !== undefined && pendingFiche()!.id !== first.id, "the second request")
    expect(heldByDriver({ sessionId: t.sessionId })).toEqual(["twin-2"])
    await engine.decideByChannel(pendingFiche()!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "the second answer")
    expect(t.responded[1]).toEqual({ id: "twin-2", optionId: "allow_once" })
    await until(() => fiches().every(r => r.status === "consumed"), "both approvals used")
  })

  it("yes then no: the second call is refused, not approved by the first yes", async () => {
    const t = await start()
    const first = pendingFiche()!
    await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => pendingFiche() !== undefined && pendingFiche()!.id !== first.id, "the second request")
    await engine.decideByChannel(pendingFiche()!.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "both answered")
    expect(t.responded).toEqual([{ id: "twin-1", optionId: "allow_once" }, { id: "twin-2", optionId: "reject_once" }])
  })

  it("the second prompt answered directly while it waits: it never gets a request, the first still works", async () => {
    const t = await start()
    const first = pendingFiche()!
    await registry.respondPermission(idOf("twin-2"), { decision: "deny" })
    await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "both answered")
    expect(t.responded.map(r => r.id).sort()).toEqual(["twin-1", "twin-2"])
    await new Promise(r => setTimeout(r, 100))
    expect(fiches()).toHaveLength(1)
  })

  it("the first request closed without a yes (answered at the prompt): the second prompt gets its own", async () => {
    const t = await start()
    const first = pendingFiche()!
    await registry.respondPermission(idOf("twin-1"), { decision: "deny" })
    await until(() => pendingFiche() !== undefined && pendingFiche()!.id !== first.id, "the second request")
    expect(engine.get(first.id)?.status).toBe("cancelled")
    expect(heldByDriver({ sessionId: t.sessionId })).toEqual(["twin-2"])
  })
})

describe("one card for one question (the real router)", () => {
  let sent: Array<{ dedupeKey: string }>
  let router: ReturnType<typeof createReachRouter>
  const adapter = {
    id: "fake", kind: "webhook",
    capabilities: { maxChars: 100000, actions: 4, files: false, link: false, defers: false, retracts: false, identity: false },
    send: async (m: { dedupeKey: string }) => { sent.push(m); return { status: "delivered", adapterId: "fake", at: new Date().toISOString() } },
  }
  const cards = (): string[] => sent.map(m => m.dedupeKey.split(":")[0]!).sort()
  beforeEach(() => {
    sent = []
    router = createReachRouter({
      events: bus, engine, route: [adapter as never], log: () => {},
      permissions: { listPendingPermissions: () => registry.listPendingPermissions(), tools: ["Write"] },
    })
    router.start()
  })
  afterEach(() => router.stop())

  it("a listed tool under an `ask`: the request announces itself, the prompt does not", async () => {
    await park()
    await until(() => sent.length >= 1, "an announcement")
    await new Promise(r => setTimeout(r, 150))
    expect(cards()).toEqual(["approval"])
  })

  it("a listed tool with no rule: the prompt is announced, once", async () => {
    rules = none
    await park()
    await until(() => sent.length >= 1, "an announcement")
    await new Promise(r => setTimeout(r, 150))
    expect(cards()).toEqual(["permission"])
  })

  it("a request that cannot be opened: the prompt is announced as before, once", async () => {
    const real = engine as unknown as HarnessRequestsEngine
    engineFor = () => ({ ...real, request: () => { throw new Error("no room") }, wait: (id, ms) => real.wait(id, ms), consume: (id, r, p) => real.consume(id, r, p), get: id => real.get(id), list: f => real.list(f), cancel: (id, r, o) => real.cancel(id, r, o), recordApplied: (id, a, why) => real.recordApplied(id, a, why) })
    install()
    await park()
    await until(() => sent.length >= 1, "an announcement")
    await new Promise(r => setTimeout(r, 150))
    expect(cards()).toEqual(["permission"])
  })
})

describe("a delegated answer is written before the request is closed", () => {
  it("even when the driver is slow to answer, the delegate's own closing and audit line win", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    // A driver that takes several turns of the loop to accept the answer.
    const slow = registry.listPendingPermissions({ sessionId: held.sessionId })[0]!
    expect(slow.id).toBe(held.pending.id)
    const origRespond = registry.respondPermission
    registry.respondPermission = async (id, input) => { await new Promise(r => setTimeout(r, 40)); return origRespond(id, input) }
    const result = await registry.respondPermission(held.pending.id, { decision: "approve" })
    expect(result.ok).toBe(true)
    // What the tool does right after the answer: the audit of the delegate, through the default link.
    await noteDelegatedAnswer({ approvals: engine }, { kind: "delegate", sessionId: "sess_boss" }, { kind: "harness-permission", id: held.pending.id, sessionId: held.sessionId }, "approve")
    expect(engine.get(fiche.id)).toMatchObject({ status: "cancelled", cancelReason: "delegated", delegatedAnswer: true })
  })
})

/** One session whose agent asks again and again for the same tool with the same input, one prompt at a time, on demand. */
function sequence(slowFor?: string) {
  const responded: Array<{ id: string; optionId?: string }> = []
  const queue: Array<{ id: string; options: Array<{ optionId: string; name: string; kind?: string }> }> = []
  let wake: (() => void) | undefined
  let closed = false
  const session: AgentSessionLike = {
    sessionId: "acp-seq", pid: 1,
    async *send() {
      for (;;) {
        while (queue.length > 0) {
          const next = queue.shift()!
          yield { kind: "agent-prompt", toolCallId: next.id, toolName: "Write", text: "?", options: next.options, rawInput: { path: "a.txt", content: "A" }, _meta: { driverId: next.id } }
        }
        if (closed) break
        await new Promise<void>(r => { wake = r })
      }
      yield { kind: "turn-end", reason: "completed" }
    },
    async respondPermission(id, resolution) {
      if (id === slowFor) await new Promise(r => setTimeout(r, 150))
      responded.push({ id, ...("optionId" in resolution ? { optionId: resolution.optionId } : {}) })
      return true
    },
    async cancel() {}, async close() { closed = true; wake?.() },
  }
  const ONCE = [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }]
  return { session, responded, emit: (id: string, options = ONCE) => { queue.push({ id, options }); wake?.() }, ONCE }
}

describe("a yes of the harness answers its own prompt and no other call", () => {
  const fiches = () => engine.list().filter(r => r.target === "harness:claude/Write")
  const open = async (t: ReturnType<typeof sequence>) => {
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, harness: "claude", adapterSlug: "claude-code", agentSession: t.session, permissionHold: true })
    void registry.sendPrompt(desc.id, "go").catch(() => {})
    return desc.id
  }

  it("an approval that was not applied is never found by the next identical call: a new request opens, nothing is sent before the answer", async () => {
    const t = sequence()
    const sessionId = await open(t)
    t.emit("a1", [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_once" }])
    await until(() => fiches().length === 1, "the first request")
    const first = fiches()[0]!
    await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => engine.get(first.id)?.applied === "not_applied", "not applied")
    await registry.respondPermission(idOf("a1"), { decision: "deny" })
    await until(() => t.responded.length === 1, "the first prompt closed")
    t.emit("a2")
    await until(() => fiches().length === 2, "a new request")
    const second = fiches().find(r => r.id !== first.id)!
    expect(second.status).toBe("pending")
    expect(t.responded).toEqual([{ id: "a1", optionId: "no" }])
    expect(heldByDriver({ sessionId })).toEqual(["a2"])
    await engine.decideByChannel(second.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "the second answer")
    expect(t.responded[1]).toEqual({ id: "a2", optionId: "allow_once" })
  })

  it("a slow driver: a second identical prompt that arrives before the send ends has its own request and stays held", async () => {
    const t = sequence("b1")
    const sessionId = await open(t)
    t.emit("b1")
    await until(() => fiches().length === 1, "the first request")
    const first = fiches()[0]!
    await engine.decideByChannel(first.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    // The send to the driver is under way (it takes 150 ms): the same call asks again.
    await until(() => engine.get(first.id)?.applied === undefined && registry.listPendingPermissions({ sessionId }).length === 0, "the send under way")
    t.emit("b2")
    await until(() => fiches().length === 2, "the second request")
    const second = fiches().find(r => r.id !== first.id)!
    expect(second.status).toBe("pending")
    await until(() => t.responded.length === 1, "the first send ends")
    expect(t.responded).toEqual([{ id: "b1", optionId: "allow_once" }])
    expect(heldByDriver({ sessionId })).toEqual(["b2"])
    await until(() => engine.get(first.id)?.status === "consumed", "the first approval used")
    expect(engine.get(second.id)?.status).toBe("pending")
    await engine.decideByChannel(second.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "the second answer")
  })

  it("a prompt that waits behind an identical one is not lost when the first is decided meanwhile", async () => {
    const t = sequence("c1")
    const sessionId = await open(t)
    t.emit("c1")
    await until(() => fiches().length === 1, "the first request")
    t.emit("c2")
    await until(() => registry.listPendingPermissions({ sessionId }).length === 2, "both held")
    await engine.decideByChannel(fiches()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => fiches().length === 2, "the second request")
    await until(() => t.responded.length === 1, "the first send ends")
    expect(heldByDriver({ sessionId })).toEqual(["c2"])
    expect(fiches().filter(r => r.status === "pending")).toHaveLength(1)
  })

  it("an exception granted on a harness target stays usable once, and a voluntary request is found as before", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Write": { decision: "deny", exception: ["owner"] } } } })
    const io = () => { const state = { answers: [] as Array<[string, string | undefined]> }; return { state, io: { parked: () => true, park: () => {}, answer: (d: "approve" | "deny", f?: string) => { state.answers.push([d, f]) }, say: () => {} } } }
    const prompt = (id: string) => ({ sessionId: "sess_a", harness: "claude", nameProved: true, toolName: "Write", toolCallId: id, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }], command: undefined, rawInput: { path: "a.txt", content: "A" } as unknown, held: true, hookDeny: undefined as string | undefined })
    const first = io()
    await gateHarnessPrompt(gate, prompt("e1"), first.io)
    const refusalId = /"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!
    const open = gate.exception(refusalId, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    expect(engine.get(record.id)?.control).not.toBe("harness")
    const used = io()
    await gateHarnessPrompt(gate, prompt("e2"), used.io)
    expect(used.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
    const again = io()
    await gateHarnessPrompt(gate, prompt("e3"), again.io)
    expect(again.state.answers.map(a => a[0])).toEqual(["deny"])
  })
})

describe("a prompt that waits behind an identical one (the real router)", () => {
  let sent: Array<{ dedupeKey: string }>
  let router: ReturnType<typeof createReachRouter>
  const adapter = {
    id: "fake", kind: "webhook",
    capabilities: { maxChars: 100000, actions: 4, files: false, link: false, defers: false, retracts: false, identity: false },
    send: async (m: { dedupeKey: string }) => { sent.push(m); return { status: "delivered", adapterId: "fake", at: new Date().toISOString() } },
  }
  const kinds = (): string[] => sent.map(m => m.dedupeKey.split(":")[0]!)
  const fiches = () => engine.list().filter(r => r.target === "harness:claude/Write")
  const settle = () => new Promise(r => setTimeout(r, 150))
  beforeEach(() => {
    sent = []
    router = createReachRouter({ events: bus, engine, route: [adapter as never], log: () => {}, permissions: { listPendingPermissions: () => registry.listPendingPermissions(), tools: ["Write"] } })
    router.start()
  })
  afterEach(() => router.stop())
  const start = async (count = 2) => {
    const t = twins(count)
    const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, harness: "claude", adapterSlug: "claude-code", agentSession: t.session, permissionHold: true })
    void registry.sendPrompt(desc.id, "go").catch(() => {})
    await until(() => registry.listPendingPermissions({ sessionId: desc.id }).length === count, "all prompts held")
    await until(() => sent.length >= 1, "the first announcement")
    await settle()
    return { ...t, sessionId: desc.id }
  }

  it("queued, then its request opens: exactly one announcement for the second, the request's", async () => {
    const t = await start()
    expect(kinds()).toEqual(["approval"])
    await engine.decideByChannel(fiches()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 1 && fiches().length === 2, "the second request")
    await settle()
    expect(kinds()).toEqual(["approval", "approval"])
  })

  it("queued, then its request cannot be opened: exactly one announcement for the second, the prompt's own", async () => {
    // The engine takes the first prompt's request and the queued prompt's reuse of it, then refuses: the second prompt's own turn meets a refusal.
    const real = engine as unknown as HarnessRequestsEngine
    let calls = 0
    engineFor = () => ({ ...real, request: (i, r) => { if (++calls > 2) throw new Error("no room"); return real.request(i, r) }, wait: (id, ms) => real.wait(id, ms), consume: (id, r, p) => real.consume(id, r, p), get: id => real.get(id), list: f => real.list(f), cancel: (id, r, o) => real.cancel(id, r, o), recordApplied: (id, a, why) => real.recordApplied(id, a, why) })
    install()
    const t = await start()
    expect(kinds()).toEqual(["approval"])
    await engine.decideByChannel(fiches()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 1, "the first answered")
    await until(() => kinds().length === 2, "the second announcement")
    await settle()
    expect(kinds()).toEqual(["approval", "permission"])
    expect(heldByDriver({ sessionId: t.sessionId })).toEqual(["twin-2"])
    expect(fiches()).toHaveLength(1)
  })

  it("queued, then the rule no longer asks but the prompt stays held: announced once, as itself", async () => {
    const t = await start()
    rules = none
    await engine.decideByChannel(fiches()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 1, "the first answered")
    await settle()
    expect(kinds()).toEqual(["approval", "permission"])
    expect(heldByDriver({ sessionId: t.sessionId })).toEqual(["twin-2"])
  })

  it("queued, then answered while it waits: never announced", async () => {
    const t = await start()
    await registry.respondPermission(idOf("twin-2"), { decision: "deny" })
    await engine.decideByChannel(fiches()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.length === 2, "both answered")
    await settle()
    expect(kinds()).toEqual(["approval"])
  })

  const pending = () => fiches().filter(r => r.status === "pending")

  it("three identical prompts, yes, yes, yes: three requests one after the other, three answers, one announcement each", async () => {
    const t = await start(3)
    expect(kinds()).toEqual(["approval"])
    for (let n = 1; n <= 3; n++) {
      await until(() => pending().length === 1 && fiches().length === n, `request ${n}`)
      await engine.decideByChannel(pending()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
      await until(() => t.responded.length === n, `answer ${n}`)
    }
    await settle()
    expect(t.responded.map(r => r.id)).toEqual(["twin-1", "twin-2", "twin-3"])
    expect(t.responded.every(r => r.optionId === "allow_once")).toBe(true)
    expect(kinds()).toEqual(["approval", "approval", "approval"])
    await until(() => fiches().every(r => r.status === "consumed"), "all approvals used")
    expect(registry.listPendingPermissions({ sessionId: t.sessionId })).toHaveLength(0)
  })

  it("the second answered directly while queued: the third still gets its request", async () => {
    const t = await start(3)
    await registry.respondPermission(idOf("twin-2"), { decision: "deny" })
    await engine.decideByChannel(pending()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => fiches().length === 2 && pending().length === 1, "the third request")
    await settle()
    expect(heldByDriver({ sessionId: t.sessionId })).toEqual(["twin-3"])
    expect(kinds()).toEqual(["approval", "approval"])
    await engine.decideByChannel(pending()[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => t.responded.some(r => r.id === "twin-3" && r.optionId === "allow_once"), "the third answer")
  })

  it("the session ends with three prompts: no request opens afterwards and nothing is left waiting", async () => {
    const t = await start(3)
    const ids = ["twin-1", "twin-2", "twin-3"].map(idOf)
    registry.kill(t.sessionId)
    await until(() => registry.listPendingPermissions({ sessionId: t.sessionId }).length === 0, "prompts cancelled")
    await settle()
    expect(fiches()).toHaveLength(1)
    expect(fiches()[0]!.status).toBe("cancelled")
    for (const id of ids) {
      expect(requests.waiting(id)).toBe(false)
      expect(requests.has(id)).toBe(false)
    }
    await expect(requests.whenQueueLeft(ids[2]!)).resolves.toBeUndefined()
    expect(kinds()).toEqual(["approval"])
  })
})
