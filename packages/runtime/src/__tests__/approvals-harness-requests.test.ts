/**
 * The request a held harness prompt opens when a rule says `ask`: real sessions registry holding its prompts, real
 * approvals engine and journal, real call gate. The prompt and its request are two doors to ONE answer; the approval
 * is used up only once the answer really reached the harness.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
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
  const gate = createCallGate({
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
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrow(/not approved/)
    expect(registry.listPendingPermissions()).toHaveLength(0)
    expect(audit().some(l => l["action"] === "approval.denied")).toBe(true)
  })

  it("the prompt is answered first (permission:<id>): the request closes, nothing is consumed", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await registry.respondPermission(held.pending.id, { decision: "deny" })
    await until(() => engine.get(fiche.id)?.status === "cancelled", "the request closed")
    expect(engine.get(fiche.id)).toMatchObject({ status: "cancelled", cancelReason: "answered_elsewhere" })
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrow(/not approved/)
    expect(audit().some(l => l["action"] === "approval.cancelled" && l["payload"]?.reason === "answered_elsewhere")).toBe(true)
  })

  it("a delegated answer withdraws the request with its own reason and audit line", async () => {
    const held = await park()
    await until(() => ficheOf() !== undefined, "the request")
    const fiche = ficheOf()!
    await registry.respondPermission(held.pending.id, { decision: "approve" })
    await engine.recordDelegatedAnswer({ delegateSessionId: "sess_boss", subject: { kind: "harness-permission", id: held.pending.id }, outcome: "approve", approvalIds: requests.linkedApprovalIds({ kind: "harness-permission", id: held.pending.id }) })
    expect(engine.get(fiche.id)).toMatchObject({ status: "cancelled", cancelReason: "delegated", delegatedAnswer: true })
    expect(audit().some(l => l["action"] === "approval.cancelled" && l["payload"]?.reason === "delegated")).toBe(true)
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
    expect(() => engine.consume(fiche.id, { sessionId: held.sessionId }, {})).toThrow(/not approved/)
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
    expect(() => engine.consume(decided.id, { sessionId: "sess_gone" }, { content: "B" })).toThrow(/not approved/)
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
