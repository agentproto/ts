/**
 * One call, one request: the operation, the repeat, a refused content, the
 * exception, the voluntary and personal request. Every state is read back from
 * disk by a second engine, as after a restart.
 */

import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalRequestInput, type ApprovalsEngine, type ApprovalsEngineOptions } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import { newOperationId } from "../approvals/request-intake/operation-id.js"
import type { RequestIntake } from "../approvals/request-intake/admit.js"
import type { ApprovalRequester } from "../approvals/types.js"

const audit = vi.hoisted(() => ({ fail: false }))
vi.mock("@agentproto/governance-engine", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/governance-engine")>()
  return {
    ...real,
    recordAuditEvent: async (...args: Parameters<typeof real.recordAuditEvent>) => {
      if (audit.fail) throw new Error("audit down")
      return real.recordAuditEvent(...args)
    },
  }
})

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const OWNER = { ...EVIDENCE, actorId: "owner" }
/** The host's proof: only this actor on a human channel is the owner. */
const isOwner = (_channel: string, actorId: string | undefined): boolean => actorId === "owner"
const TARGET = "action:demo:send"
const OPERATORS: Record<string, string> = {
  sess_a: "operator:writer",
  sess_a2: "operator:writer",
  sess_b: "operator:editor",
}

let home: string
const engines: ApprovalsEngine[] = []

function boot(extra: Partial<ApprovalsEngineOptions> = {}): ApprovalsEngine {
  const engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner },
    operatorOfSession: id => OPERATORS[id],
    // A label is what a session is called; it must never make two sessions one.
    agentIdOfSession: () => "shared-label",
    ...extra,
  })
  engines.push(engine)
  return engine
}

beforeEach(() => {
  audit.fail = false
  home = mkdtempSync(join(tmpdir(), "approvals-one-"))
})
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose()
  rmSync(home, { recursive: true, force: true })
})

const session = (sessionId: string): ApprovalRequester => ({ sessionId })

function input(over: Partial<ApprovalRequestInput> = {}, intake: Partial<RequestIntake> = {}): ApprovalRequestInput {
  return {
    kind: "send",
    target: TARGET,
    title: "send",
    preview: {},
    payload: { to: "x" },
    intake: { operationId: newOperationId(), reuse: true, enforceRefusal: true, ...intake },
    ...over,
  }
}

const approve = (e: ApprovalsEngine, id: string) => e.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
const deny = (e: ApprovalsEngine, id: string) => e.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)

describe("a repeat of a call finds its request", () => {
  it("20 simultaneous repeats open one request, carrying an operationId", async () => {
    const e = boot()
    const out = await Promise.all(Array.from({ length: 20 }, async () => e.openRequest(input(), session("sess_a"))))
    expect(new Set(out.map(o => o.record.id)).size).toBe(1)
    expect(out.filter(o => !o.reused)).toHaveLength(1)
    expect(e.list()).toHaveLength(1)
    expect(e.list()[0]?.operationId).toMatch(/^op_/)
  })

  it("without an intake the request opens as it always did, every time", () => {
    const e = boot()
    const { intake: _none, ...plain } = input()
    e.request(plain, session("sess_a"))
    e.request(plain, session("sess_a"))
    expect(e.list()).toHaveLength(2)
    expect(e.list()[0]?.operationId).toBeUndefined()
  })

  it("a restart between the yes and the consumption keeps one approval, used once", async () => {
    const first = boot()
    const { record } = first.openRequest(input(), session("sess_a"))
    await approve(first, record.id)
    first.dispose()
    const second = boot()
    const again = second.openRequest(input(), session("sess_a"))
    expect(again.reused).toBe(true)
    expect(again.record.id).toBe(record.id)
    expect(again.record.status).toBe("approved")
    expect(second.consume(record.id, session("sess_a"), { to: "x" }).status).toBe("consumed")
    second.dispose()
    const third = boot()
    expect(() => third.consume(record.id, session("sess_a"), { to: "x" })).toThrowError(/already consumed/)
    expect(third.openRequest(input(), session("sess_a")).reused).toBe(false)
  })

  it("a different content opens a new request", () => {
    const e = boot()
    e.openRequest(input(), session("sess_a"))
    const other = e.openRequest(input({ payload: { to: "y" } }), session("sess_a"))
    expect(other.reused).toBe(false)
    expect(e.list()).toHaveLength(2)
  })

  it("the same attested operator is the same requester; a shared label or another operator is not", () => {
    const e = boot()
    const first = e.openRequest(input(), session("sess_a"))
    expect(e.openRequest(input(), session("sess_a2")).record.id).toBe(first.record.id)
    expect(e.openRequest(input(), session("sess_b")).reused).toBe(false)
    // No attested operator, same label: nobody.
    expect(e.openRequest(input(), session("sess_unknown")).reused).toBe(false)
    expect(e.openRequest(input(), session("sess_unknown")).reused).toBe(true)
    expect(e.openRequest(input(), session("sess_unknown2")).reused).toBe(false)
  })

  it("the local operator principal never finds a request", () => {
    const e = boot()
    e.openRequest(input(), { operator: true })
    expect(e.openRequest(input(), { operator: true }).reused).toBe(false)
  })

  it("two Desktop conversations with the same content get their own request", () => {
    const e = boot()
    const a = e.openRequest(input(), session("claude-desktop"))
    const b = e.openRequest(input(), session("claude-desktop"))
    expect(b.reused).toBe(false)
    expect(b.record.id).not.toBe(a.record.id)
  })

  it("an ordinary request never finds a voluntary or personal one, a voluntary one only its own kind", () => {
    const e = boot()
    const voluntary = e.openRequest(input({ facts: { voluntary: true } }), session("sess_a"))
    const ordinary = e.openRequest(input(), session("sess_a"))
    expect(ordinary.record.id).not.toBe(voluntary.record.id)
    expect(e.openRequest(input({ facts: { voluntary: true } }), session("sess_a")).record.id).toBe(voluntary.record.id)
    const personal = e.openRequest(input({ facts: { voluntary: true } }, { personal: true }), session("sess_a"))
    expect(personal.record.id).not.toBe(voluntary.record.id)
    expect(personal.record.personal).toBe(true)
  })

  it("a voluntary request does not pick up the approval of an ordinary one", async () => {
    const e = boot()
    const ordinary = e.openRequest(input(), session("sess_a"))
    await approve(e, ordinary.record.id)
    const voluntary = e.openRequest(input({ facts: { voluntary: true } }), session("sess_a"))
    expect(voluntary.reused).toBe(false)
  })
})

describe("subjects", () => {
  it("are written at the opening and never taken twice; a new subject asks again", async () => {
    const e = boot()
    const first = e.openRequest(input({}, { subjects: ["action:demo:read", TARGET, "action:demo:read"] }), session("sess_a"))
    expect(first.record.subjects).toEqual(["action:demo:read"])
    expect(e.openRequest(input({}, { subjects: ["action:demo:read"] }), session("sess_a")).reused).toBe(true)
    expect(e.openRequest(input({}, { subjects: ["action:demo:read", "action:demo:write"] }), session("sess_a")).reused).toBe(false)
    await approve(e, first.record.id)
    expect(() =>
      e.consume(first.record.id, session("sess_a"), { to: "x" }, { target: TARGET, subjects: ["action:demo:read", "action:demo:write"] }),
    ).toThrowError(/does not cover every subject/)
    expect(() => e.consume(first.record.id, session("sess_a"), { to: "x" }, { target: "action:demo:other" })).toThrowError(/another target/)
    expect(e.consume(first.record.id, session("sess_a"), { to: "x" }, { target: TARGET, subjects: ["action:demo:read"] }).status).toBe("consumed")
  })
})

describe("a no binds the content", () => {
  it("holds under a new operationId and after a restart, and names the refused request", async () => {
    const first = boot()
    const { record } = first.openRequest(input(), session("sess_a"))
    await deny(first, record.id)
    first.dispose()
    const second = boot()
    let failure: unknown
    try {
      second.openRequest(input(), session("sess_a"))
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "refused_content", detail: { refusedRequestId: record.id } })
    // Another content is not touched, nor another requester.
    expect(second.openRequest(input({ payload: { to: "y" } }), session("sess_a")).reused).toBe(false)
    expect(second.openRequest(input(), session("sess_b")).reused).toBe(false)
  })

  it("an expiry or a cancellation is not a no", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await e.cancel(record.id, session("sess_a"))
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
    const expiring = e.openRequest(input({ payload: { to: "z" }, expiresAt: new Date(Date.now() - 1000).toISOString() }), session("sess_a"))
    expect(e.get(expiring.record.id)?.status).toBe("expired")
    expect(e.openRequest(input({ payload: { to: "z" } }), session("sess_a")).reused).toBe(false)
  })

  it("is not enforced when the call does not ask for it", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await deny(e, record.id)
    expect(() => e.openRequest(input({}, { enforceRefusal: false }), session("sess_a"))).not.toThrow()
  })

  it("binds every Desktop conversation, and none can reopen another's refusal", async () => {
    const e = boot()
    const a = e.openRequest(input(), session("claude-desktop"))
    await deny(e, a.record.id)
    expect(() => e.openRequest(input(), session("claude-desktop"))).toThrowError(/refused/)
    expect(() =>
      e.openRequest(input({}, { reopens: { requestId: a.record.id, reason: "new facts" } }), session("claude-desktop")),
    ).toThrowError(/reopens must name a refusal/)
  })

  it("is lifted by the owner, the record keeping its decision", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await deny(e, record.id)
    const reopened = await e.reopen(record.id, WEB_CLICK_CHANNEL, OWNER)
    expect(reopened.reopened?.channel).toBe(WEB_CLICK_CHANNEL)
    expect(reopened.decision?.decision).toBe("denied")
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
    const restarted = boot()
    expect(restarted.get(record.id)?.reopened).toBeDefined()
    expect(restarted.findRefusal({ demandeur: { sessionId: "sess_a", shared: false, operatorPrincipal: false }, target: TARGET, payloadHash: record.payloadHash })).toBeUndefined()
  })

  it("is lifted by a new reason that goes to whoever said no, and a yes is consumed by the call", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await deny(e, record.id)
    expect(() => e.openRequest(input({ payload: { to: "other" } }, { reopens: { requestId: record.id, reason: "r" } }), session("sess_a"))).toThrowError(/reopens must name/)
    expect(() => e.openRequest(input({}, { reopens: { requestId: record.id, reason: "r" } }), session("sess_b"))).toThrowError(/reopens must name/)
    expect(() => e.openRequest(input({}, { reopens: { requestId: record.id, reason: "  " } }), session("sess_a"))).toThrowError(/reopens needs a new reason/)
    const again = e.openRequest(input({}, { reopens: { requestId: record.id, reason: "the list changed" } }), session("sess_a"))
    expect(again.record).toMatchObject({ reopens: record.id, reopenReason: "the list changed", channels: [WEB_CLICK_CHANNEL] })
    // Until the yes, the refusal stands for any other call.
    expect(() => e.openRequest(input(), session("sess_a"))).toThrowError(/refused/)
    await approve(e, again.record.id)
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
    expect(e.consume(again.record.id, session("sess_a"), { to: "x" }).status).toBe("consumed")
  })
})

describe("exception", () => {
  it("exception: none refuses to open", () => {
    const e = boot()
    expect(() => e.openRequest(input({}, { exception: { rule: "agent:send", closed: true } }), session("sess_a"))).toThrowError(/no exception/)
    expect(e.list()).toHaveLength(0)
  })

  it("a yes is one use, for that agent, target and content", async () => {
    const e = boot()
    const { record } = e.openRequest(input({}, { exception: { rule: "agent:send" } }), session("sess_a"))
    expect(record).toMatchObject({ reason: "exception", policyRuleId: "agent:send" })
    await approve(e, record.id)
    expect(() => e.consume(record.id, session("sess_b"), { to: "x" })).toThrowError(/not requested by this caller/)
    expect(() => e.consume(record.id, session("sess_a"), { to: "changed" })).toThrowError(/does not match/)
    expect(() => e.consume(record.id, session("sess_a"), { to: "x" }, { target: "action:demo:other" })).toThrowError(/another target/)
    expect(e.consume(record.id, session("sess_a"), { to: "x" }, { target: TARGET }).status).toBe("consumed")
    expect(() => e.consume(record.id, session("sess_a"), { to: "x" }, { target: TARGET })).toThrowError(/already consumed/)
  })
})

describe("personal", () => {
  const delegation = { resolveDelegation: () => ({ id: "grant_1" }) }
  const reviewer = { operator: "operator:reviewer", sessionId: "sess_r" }

  it("a delegate cannot answer it, and its responders are the owner", async () => {
    const e = boot(delegation)
    const { record } = e.openRequest(input({ approver: "any" }, { personal: true }), session("sess_a"))
    expect(record.approver).toBeUndefined()
    await expect(e.decideByDelegate(record.id, reviewer, "approve")).rejects.toMatchObject({ code: "personal_only" })
    await expect(e.decideByDelegate(record.id, reviewer, "deny")).rejects.toMatchObject({ code: "personal_only" })
    expect((await e.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)).status).toBe("approved")
  })

  it("a host that cannot tell the owner refuses it at the opening, whatever the channel", () => {
    const e = boot({ owner: undefined })
    expect(() => e.openRequest(input({}, { personal: true }), session("sess_a"))).toThrowError(/cannot tell who the owner is/)
    expect(e.list()).toHaveLength(0)
  })

  it("only the owner decides; a daemon token or another human does not, a deny included", async () => {
    const e = boot()
    const { record } = e.openRequest(input({}, { personal: true }), session("sess_a"))
    await expect(e.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)).rejects.toMatchObject({ code: "personal_only" })
    await expect(e.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ...EVIDENCE, actorId: "colleague" })).rejects.toMatchObject({ code: "personal_only" })
    expect(e.get(record.id)?.status).toBe("pending")
    expect((await e.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)).status).toBe("approved")
  })

  it("the same call asked again without personal gets the personal request, never a second one", () => {
    const e = boot(delegation)
    const personal = e.openRequest(input({}, { personal: true }), session("sess_a"))
    for (const again of [input({ approver: "any" }), input({ facts: { voluntary: true } })]) {
      const out = e.openRequest(again, session("sess_a"))
      expect(out).toMatchObject({ reused: true, record: { id: personal.record.id, personal: true } })
    }
    expect(e.list()).toHaveLength(1)
  })

  it("the same call asked again without personal, after the owner said yes, gets that approval and opens nothing", async () => {
    const e = boot()
    const personal = e.openRequest(input({}, { personal: true }), session("sess_a"))
    await e.decideByChannel(personal.record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const again = e.openRequest(input(), session("sess_a"))
    expect(again).toMatchObject({ reused: true, record: { id: personal.record.id, status: "approved", personal: true } })
    expect(e.list()).toHaveLength(1)
  })

  it("a delegated answer leaves a personal request open and says so", async () => {
    const e = boot()
    const personal = e.openRequest(input({}, { personal: true }), session("sess_a"))
    const ordinary = e.openRequest(input({ payload: { to: "o" } }), session("sess_a"))
    const out = await e.recordDelegatedAnswer({
      subject: { kind: "harness-permission", id: "perm_1" },
      outcome: "allow",
      approvalIds: [personal.record.id, ordinary.record.id],
    })
    expect(out).toEqual({ cancelled: [ordinary.record.id], keptOpen: [personal.record.id] })
    expect(e.get(personal.record.id)?.status).toBe("pending")
    expect(e.get(ordinary.record.id)?.status).toBe("cancelled")
  })

  it("a reopening of a personal refusal stays personal", async () => {
    const e = boot()
    const first = e.openRequest(input({}, { personal: true }), session("sess_a"))
    await e.decideByChannel(first.record.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    const again = e.openRequest(input({}, { reopens: { requestId: first.record.id, reason: "new facts" } }), session("sess_a"))
    expect(again.record).toMatchObject({ personal: true, reopens: first.record.id })
    expect(again.record.approver).toBeUndefined()
  })
})

describe("refusals in a chain", () => {
  it("a yes on a later reopening lifts every earlier refusal of the content; a later no binds again", async () => {
    const e = boot()
    const r1 = e.openRequest(input(), session("sess_a")).record
    await deny(e, r1.id)
    const r2 = e.openRequest(input({}, { reopens: { requestId: r1.id, reason: "first reason" } }), session("sess_a")).record
    await deny(e, r2.id)
    expect(() => e.openRequest(input(), session("sess_a"))).toThrowError(/refused/)
    const r3 = e.openRequest(input({}, { reopens: { requestId: r1.id, reason: "second reason" } }), session("sess_a")).record
    await approve(e, r3.id)
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
    const restarted = boot()
    expect(restarted.findRefusal({ demandeur: { sessionId: "sess_a", operator: "operator:writer", shared: false, operatorPrincipal: false }, target: TARGET, payloadHash: r1.payloadHash })).toBeUndefined()
    // A no that comes after binds again.
    const later = restarted.openRequest(input({ payload: { to: "x" } }), session("sess_a"))
    await deny(restarted, later.record.id)
    expect(() => restarted.openRequest(input(), session("sess_a"))).toThrowError(/refused/)
  })

  it("the owner reopening the first refusal after a second one lifts both", async () => {
    const e = boot()
    const r1 = e.openRequest(input(), session("sess_a")).record
    await deny(e, r1.id)
    const r2 = e.openRequest(input({}, { reopens: { requestId: r1.id, reason: "reason" } }), session("sess_a")).record
    await deny(e, r2.id)
    await e.reopen(r1.id, WEB_CLICK_CHANNEL, OWNER)
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
  })

  it("the owner reopens a request that was given to a delegate (no human channel on it)", async () => {
    const e = boot({ resolveDelegation: () => ({ id: "grant_1" }) })
    const { record } = e.openRequest(input({ approver: "agent", approverOperator: "operator:reviewer" }), session("sess_a"))
    expect(record.channels).toEqual([])
    await e.decideByDelegate(record.id, { operator: "operator:reviewer", sessionId: "sess_r" }, "deny")
    await expect(e.reopen(record.id, WEB_CLICK_CHANNEL, EVIDENCE)).rejects.toMatchObject({ code: "not_owner" })
    expect((await e.reopen(record.id, WEB_CLICK_CHANNEL, OWNER)).reopened).toBeDefined()
    await expect(e.reopen(record.id, "unknown-channel", OWNER)).rejects.toMatchObject({ code: "not_owner" })
  })

  it("a host with no proof of the owner reopens nothing", async () => {
    const e = boot({ owner: undefined })
    const { record } = e.openRequest(input(), session("sess_a"))
    await deny(e, record.id)
    await expect(e.reopen(record.id, WEB_CLICK_CHANNEL, OWNER)).rejects.toMatchObject({ code: "not_owner" })
  })

  it("a human refusal whose channel is gone goes to the owner, not to the delegate the agent named", async () => {
    const first = boot({ channels: [WEB_CLICK_CHANNEL, "chat-x"] })
    const { record } = first.openRequest(input(), session("sess_a"))
    await first.decideByChannel(record.id, "deny", "chat-x", EVIDENCE)
    first.dispose()
    const second = boot()
    const again = second.openRequest(
      input({ approver: "agent", approverOperator: "operator:reviewer" }, { reopens: { requestId: record.id, reason: "new facts" } }),
      session("sess_a"),
    )
    expect(again.record.approver).toBeUndefined()
    expect(again.record.approverOperator).toBeUndefined()
    expect(again.record.channels).toEqual([WEB_CLICK_CHANNEL])
  })

  it("nothing is reopened when the audit line cannot be written", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await deny(e, record.id)
    audit.fail = true
    await expect(e.reopen(record.id, WEB_CLICK_CHANNEL, OWNER)).rejects.toThrowError(/audit down/)
    audit.fail = false
    expect(e.get(record.id)?.reopened).toBeUndefined()
    expect(() => e.openRequest(input(), session("sess_a"))).toThrowError(/refused/)
    expect(boot().get(record.id)?.reopened).toBeUndefined()
  })
})

describe("repeats at the edges", () => {
  it("a retry of the same reopening finds its request after a yes and after the consumption", async () => {
    const e = boot()
    const r1 = e.openRequest(input(), session("sess_a")).record
    await deny(e, r1.id)
    const reopening = () => input({}, { reopens: { requestId: r1.id, reason: "new facts" } })
    const r2 = e.openRequest(reopening(), session("sess_a")).record
    await approve(e, r2.id)
    expect(e.openRequest(reopening(), session("sess_a"))).toMatchObject({ reused: true, record: { id: r2.id, status: "approved" } })
    e.consume(r2.id, session("sess_a"), { to: "x" })
    // Consumed: one use is one use, and the answer says so instead of calling the reason invalid.
    let failure: unknown
    try {
      e.openRequest(reopening(), session("sess_a"))
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "approval_already_consumed", detail: { consumedRequestId: r2.id } })
  })

  it("an approval past its expiresAt is not found by a repeat nor by the call that follows", async () => {
    const e = boot()
    const { record } = e.openRequest(input({ expiresAt: new Date(Date.now() + 40).toISOString() }), session("sess_a"))
    await approve(e, record.id)
    const query = { demandeur: { sessionId: "sess_a", operator: "operator:writer", shared: false, operatorPrincipal: false }, target: TARGET, payloadHash: record.payloadHash, subjects: [] }
    expect(e.findApprovalForCall(query)).toBeDefined()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(e.findApprovalForCall(query)).toBeUndefined()
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
  })

  it("a pending request past its expiry is not found, with no read in between", () => {
    const e = boot()
    const past = () => input({ expiresAt: new Date(Date.now() - 1000).toISOString() })
    const first = e.openRequest(past(), session("sess_a"))
    const again = e.openRequest(input(), session("sess_a"))
    expect(again.reused).toBe(false)
    expect(again.record).toMatchObject({ status: "pending" })
    expect(again.record.id).not.toBe(first.record.id)
  })
})

describe("the call that follows", () => {
  const who = (id: string) => ({ sessionId: id, operator: OPERATORS[id], shared: false, operatorPrincipal: false })
  const q = (id = "sess_a", subjects: string[] = []) => ({ demandeur: who(id), target: TARGET, payloadHash: "", subjects })

  it("finds the unconsumed approval of a voluntary, personal or reopening request, with its class", async () => {
    const e = boot()
    const voluntary = e.openRequest(input({ facts: { voluntary: true } }), session("sess_a")).record
    const query = { ...q(), payloadHash: voluntary.payloadHash }
    expect(e.findApprovalForCall(query)).toBeUndefined()
    await approve(e, voluntary.id)
    expect(e.findApprovalForCall(query)).toMatchObject({ class: "voluntary", record: { id: voluntary.id } })
    // The repeat lookup keeps its own rule: an ordinary request does not pick it up.
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
    e.consume(voluntary.id, session("sess_a"), { to: "x" })
    expect(e.findApprovalForCall(query)).toBeUndefined()
  })

  it("finds a personal approval and a reopening approval, boot included, and only for the same requester and subjects", async () => {
    const first = boot()
    const personal = first.openRequest(input({}, { personal: true, subjects: ["action:demo:read"] }), session("sess_a")).record
    await first.decideByChannel(personal.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    first.dispose()
    const e = boot()
    const query = { ...q("sess_a", ["action:demo:read"]), payloadHash: personal.payloadHash }
    expect(e.findApprovalForCall(query)).toMatchObject({ class: "personal" })
    expect(e.findApprovalForCall({ ...query, subjects: ["action:demo:read", "action:demo:write"] })).toBeUndefined()
    expect(e.findApprovalForCall({ ...query, demandeur: who("sess_b") })).toBeUndefined()
    expect(e.findApprovalForCall({ ...query, demandeur: { shared: true, operatorPrincipal: false } })).toBeUndefined()
    expect(e.findApprovalForCall({ ...query, target: "action:demo:other" })).toBeUndefined()
  })
})

describe("the disk is written before the caller gets the request", () => {
  const root = typeof process.getuid === "function" && process.getuid() === 0

  it.skipIf(root)("a failed write at the opening leaves nothing in memory", () => {
    const e = boot()
    chmodSync(home, 0o500)
    try {
      expect(() => e.openRequest(input(), session("sess_a"))).toThrow()
    } finally {
      chmodSync(home, 0o700)
    }
    expect(e.list()).toHaveLength(0)
    expect(e.openRequest(input(), session("sess_a")).reused).toBe(false)
  })

  it.skipIf(root)("a failed write at the consumption leaves the approval unconsumed", async () => {
    const e = boot()
    const { record } = e.openRequest(input(), session("sess_a"))
    await approve(e, record.id)
    const dir = join(home, record.id)
    chmodSync(dir, 0o500)
    try {
      expect(() => e.consume(record.id, session("sess_a"), { to: "x" })).toThrow()
    } finally {
      chmodSync(dir, 0o700)
    }
    expect(e.get(record.id)?.status).toBe("approved")
    expect(e.consume(record.id, session("sess_a"), { to: "x" }).status).toBe("consumed")
  })
})

describe("approval_request", () => {
  let client: Client

  async function connect(engine: ApprovalsEngine, callerSessionId?: string): Promise<void> {
    const server = new McpServer({ name: "one-request-test", version: "0.0.0" })
    registerApprovalTools(server, { engine, ...(callerSessionId ? { callerSessionId } : {}) })
    const [a, b] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: "t", version: "0.0.0" })
    await Promise.all([server.connect(a), client.connect(b)])
  }

  async function call(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await client.callTool({
      name: "approval_request",
      arguments: { kind: "send", title: "t", preview: {}, payload: { to: "x" }, ...args },
    })
    const content = res.content as Array<{ text: string }>
    return JSON.parse(content[0]!.text) as Record<string, unknown>
  }

  afterEach(async () => {
    await client?.close()
  })

  it("refuses what only the daemon writes, instead of dropping it", async () => {
    const e = boot()
    await connect(e, "sess_a")
    for (const field of ["operationId", "subjects", "voluntary", "policyRuleId", "policyRuleIds", "control", "reason"]) {
      const out = await call({ [field]: field === "subjects" ? ["action:demo:read"] : "x" })
      expect(out, field).toMatchObject({ code: "field_not_allowed" })
    }
    expect(await call({ personal: false })).toMatchObject({ code: "field_not_allowed" })
    expect(e.list()).toHaveLength(0)
  })

  it("writes its own operationId, and a repeat returns the same request", async () => {
    const e = boot()
    await connect(e, "sess_a")
    const first = await call({})
    const second = await call({})
    expect(first.operationId).toMatch(/^op_/)
    expect(second).toMatchObject({ id: first.id, reused: true })
    expect(e.list()).toHaveLength(1)
  })

  it("wakes by default, says what the stored request really does with the wake, also on a repeat", async () => {
    const e = boot()
    await connect(e, "sess_a")
    // Opened with no wake option: the proven session is woken.
    const first = await call({})
    expect(first).toMatchObject({ wakeSet: true })
    expect(await call({})).toMatchObject({ id: first.id, reused: true, wakeSet: true })
    // Opted out: no wake stored, and a repeat that asks for one is told the stored request does not wake it.
    const quiet = await call({ wake: false, payload: { to: "q" } })
    expect(quiet.wakeSet).toBeUndefined()
    expect(e.get(quiet.id as string)?.wake).toBeUndefined()
    const repeat = await call({ payload: { to: "q" } })
    expect(repeat).toMatchObject({ id: quiet.id, reused: true, wakeSet: false, wakeReason: "reused_request_not_waking_this_session" })
  })

  it("asks for the owner in person, and returns refused_content with the id after a no", async () => {
    const e = boot()
    await connect(e, "sess_a")
    const personal = await call({ personal: true, payload: { to: "p" } })
    expect(personal.personal).toBe(true)
    const first = await call({})
    await deny(e, first.id as string)
    expect(await call({})).toMatchObject({ code: "refused_content", refusedRequestId: first.id })
    expect(await call({ reopens: first.id })).toMatchObject({ code: "reopen_invalid" })
    const reopened = await call({ reopens: first.id, reopenReason: "the list changed" })
    expect(reopened).toMatchObject({ reopens: first.id, status: "pending" })
  })
})
