/**
 * The sequence of responders on one request: doubt, silence, the end of a power, a late answer, the
 * owner answering meanwhile, joint groups, and a restart in the middle of a step. States are read back
 * from disk by a second engine, as after a restart. Operators, targets and responders are made up.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Grant } from "@agentproto/policy"

import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalRequestInput, type ApprovalsEngine, type ApprovalsEngineOptions } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { evaluateDelegationHolders } from "../approvals/delegation.js"
import { announceTargets } from "../approvals/responders/steps.js"
import type { ApprovalRecord, ApprovalRequester, ResponderStepRecord } from "../approvals/types.js"

const sign = vi.hoisted(() => ({ fail: false }))
vi.mock("@agentproto/governance-engine", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/governance-engine")>()
  return {
    ...real,
    signArtifact: async (...args: Parameters<typeof real.signArtifact>) => {
      if (sign.fail) throw new Error("signing down")
      return real.signArtifact(...args)
    },
  }
})

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const OWNER = { ...EVIDENCE, actorId: "owner" }
const isOwner = (_c: string, actorId: string | undefined): boolean => actorId === "owner"
const TARGET = "action:demo:send"
const BASE_SESSIONS: Record<string, { operator: string; parent?: string }> = {
  sess_req: { operator: "operator:writer", parent: "sess_boss" },
  sess_req2: { operator: "operator:writer" },
  sess_boss: { operator: "operator:lead" },
  sess_ed: { operator: "operator:editor" },
  sess_ld: { operator: "operator:lead" },
  sess_x: { operator: "operator:other" },
}
let SESSIONS: Record<string, { operator: string; parent?: string }> = structuredClone(BASE_SESSIONS)
const caller = (name: string) => ({ operator: SESSIONS[name]!.operator, sessionId: name })

/** The delegations in force: operator → when it ends (undefined = no end in the test). */
let grants: Map<string, number | undefined>
let home: string
let events: SessionEventBus
const engines: ApprovalsEngine[] = []

function boot(extra: Partial<ApprovalsEngineOptions> = {}): ApprovalsEngine {
  const engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: events,
    channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner },
    operatorOfSession: id => SESSIONS[id]?.operator,
    resolveOrigin: id => (SESSIONS[id]?.parent ? { parentSessionId: SESSIONS[id]!.parent! } : undefined),
    // Like the real evaluation: a grant past its end date is not found.
    resolveDelegation: operator => {
      const until = grants.get(operator)
      return grants.has(operator) && (until === undefined || until > Date.now()) ? { id: `g_${operator}`, ...(until !== undefined ? { until } : {}) } : undefined
    },
    delegationHolders: async () => [...grants].map(([operator, until]) => ({ operator, ...(until !== undefined ? { until } : {}) })),
    ...extra,
  })
  engines.push(engine)
  return engine
}

beforeEach(() => {
  sign.fail = false
  SESSIONS = structuredClone(BASE_SESSIONS)
  grants = new Map([["operator:editor", undefined], ["operator:lead", undefined]])
  events = createSessionEventBus()
  home = mkdtempSync(join(tmpdir(), "approvals-resp-"))
})
afterEach(() => {
  vi.useRealTimers()
  for (const e of engines.splice(0)) e.dispose()
  rmSync(home, { recursive: true, force: true })
})

const requester = (sessionId = "sess_req"): ApprovalRequester => ({ sessionId })
const open = (e: ApprovalsEngine, responders?: ResponderStepRecord[], over: Partial<ApprovalRequestInput> = {}, who = "sess_req"): ApprovalRecord =>
  e.request({ kind: "send", target: TARGET, title: "send", preview: {}, payload: { to: "x" }, ...(responders ? { facts: { responders } } : {}), ...over }, requester(who))
const ownerApprove = (e: ApprovalsEngine, id: string) => e.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, OWNER)
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await new Promise(r => setImmediate(r))
}

describe("doubt and silence move on, a no does not", () => {
  it("a delegate in doubt passes the same request to the owner: pending, not cancelled", async () => {
    const e = boot()
    const seen: string[] = []
    events.on("approval:responder", ev => seen.push(ev.approvalId))
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    expect(r).toMatchObject({ pendingResponder: "operator://editor", approver: "agent", approverOperator: "operator:editor" })
    const after = await e.decideByDelegate(r.id, caller("sess_ed"), "decline", "not sure")
    expect(after).toMatchObject({ status: "pending", pendingResponder: "owner", approver: "human" })
    expect(after.approverOperator).toBeUndefined()
    expect(seen).toEqual([r.id])
    // The step is on disk.
    e.dispose()
    expect(boot().get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner", responderStep: { index: 1 } })
  })

  it("a no from the delegate stops the request", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    expect((await e.decideByDelegate(r.id, caller("sess_ed"), "deny")).status).toBe("denied")
  })

  it("silence: the step lapses at its due date and a restart keeps it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const first = boot()
    const r = open(first, [{ who: "operator://editor", timeoutMs: 1000 }, { who: "owner" }])
    expect(r.responderStep?.dueAt).toBeDefined()
    await vi.advanceTimersByTimeAsync(400)
    first.dispose()
    // The daemon restarts in the middle of the step: the due date is read from disk and armed again.
    const second = boot()
    expect(second.get(r.id)).toMatchObject({ pendingResponder: "operator://editor" })
    await vi.advanceTimersByTimeAsync(700)
    expect(second.get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner", approver: "human" })
  })

  it("a due date that passed while the daemon was down moves on at boot, it never approves", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const first = boot()
    const r = open(first, [{ who: "operator://editor", timeoutMs: 1000 }])
    first.dispose()
    vi.setSystemTime(Date.now() + 5000)
    const second = boot()
    await vi.advanceTimersByTimeAsync(1)
    expect(second.get(r.id)).toMatchObject({ status: "pending", responderStep: { index: 1 } })
    expect(second.get(r.id)?.pendingResponder).toBeUndefined()
    expect(second.get(r.id)?.approver).toBe("human")
  })

  it("no responder left: the owner still answers until expiry", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://writer" }])
    expect(r).toMatchObject({ status: "pending", responderStep: { index: 1 } })
    expect((await ownerApprove(e, r.id)).status).toBe("approved")
  })
})

describe("the power of a delegate", () => {
  it("a named operator whose delegation ends during the step: the request moves on at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    grants.set("operator:editor", Date.now() + 500)
    const e = boot()
    const r = open(e, [{ who: "operator://editor", timeoutMs: 3_600_000 }, { who: "owner" }])
    await vi.advanceTimersByTimeAsync(1)
    expect(e.get(r.id)?.pendingResponder).toBe("operator://editor")
    await vi.advanceTimersByTimeAsync(600)
    expect(e.get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner" })
  })

  it("arriving on a named operator with no valid power skips it immediately", async () => {
    grants.delete("operator:editor")
    const e = boot()
    const r = open(e, [{ who: "operator://editor", timeoutMs: 3_600_000 }, { who: "owner" }])
    await flush()
    expect(e.get(r.id)).toMatchObject({ pendingResponder: "owner" })
  })

  it("a late answer after the power ended is not_delegated and the same request moves on", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    grants.delete("operator:editor")
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner" })
  })

  it("a power read at the answer: the end date is checked in the synchronous step, not at the resolution", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    let now = Date.now()
    grants.set("operator:editor", now + 100)
    const e = boot({
      resolveDelegation: async operator => {
        const until = grants.get(operator)
        // The clock moves past the end date while the delegation is being resolved.
        vi.setSystemTime(now + 200)
        return { id: "g", ...(until !== undefined ? { until } : {}) }
      },
    })
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    now = Date.now()
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)?.status).toBe("pending")
  })

  it("a delegate step with no delegation left moves on without waiting for its delay", async () => {
    grants.clear()
    const e = boot()
    const r = open(e, [{ who: "delegate", timeoutMs: 3_600_000 }, { who: "owner" }])
    await flush()
    expect(e.get(r.id)).toMatchObject({ pendingResponder: "owner" })
  })

  it("a caller whose delegation ended while another stays valid is refused and the step stays", async () => {
    grants.delete("operator:other")
    const e = boot()
    const r = open(e, [{ who: "delegate" }, { who: "owner" }])
    await expect(e.decideByDelegate(r.id, caller("sess_x"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)).toMatchObject({ pendingResponder: "delegate", responderStep: { index: 0 } })
    expect((await e.decideByDelegate(r.id, caller("sess_ed"), "approve")).status).toBe("approved")
  })

  it("the delegation must cover the target and every subject", async () => {
    const e = boot({ resolveDelegation: (_op, target) => (target === TARGET ? { id: "g" } : undefined) })
    const r = open(e, [{ who: "delegate" }, { who: "owner" }], { facts: { responders: [{ who: "delegate" }, { who: "owner" }] }, intake: { operationId: "op_1", subjects: ["action:demo:other"] } as never })
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
  })

  it("evaluateDelegationHolders lists who holds a valid delegation over every target", () => {
    const now = Date.parse("2026-12-23T12:00:00Z")
    const grant = (p: string, scope: string, ttl: number): Grant => ({ principal: p, actions: [{ action: "approval:decide", scope }], ttl_seconds: ttl, granted_at: "2026-12-23T11:00:00Z" })
    const out = evaluateDelegationHolders([grant("operator://a", "action:demo:*", 7200), grant("operator://b", "action:demo:send", 60)], ["action:demo:send", "action:demo:x"], now)
    expect(out.map(o => o.operator)).toEqual(["operator:a"])
    expect(out[0]?.until).toBe(Date.parse("2026-12-23T13:00:00Z"))
  })
})

describe("who answers", () => {
  it("the requester, and a session of the same identity, are skipped and never answer", async () => {
    grants.set("operator:writer", undefined)
    const e = boot()
    const r = open(e, [{ who: "operator://writer" }, { who: "delegate" }])
    expect(r).toMatchObject({ pendingResponder: "delegate" })
    await expect(e.decideByDelegate(r.id, caller("sess_req2"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    await expect(e.decideByDelegate(r.id, caller("sess_req"), "decline")).rejects.toMatchObject({ code: "not_delegated" })
  })

  it("a step belongs to its responder: another operator is not_delegated", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    await expect(e.decideByDelegate(r.id, caller("sess_ld"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)?.status).toBe("pending")
  })

  it("the owner answering during a delegate's step wins, and the late delegate is refused", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    expect((await ownerApprove(e, r.id)).status).toBe("approved")
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "deny")).rejects.toMatchObject({ code: "not_pending" })
  })

  it("an agent never answers an owner step", async () => {
    const e = boot()
    const r = open(e, [{ who: "owner" }])
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
  })

  it("a personal request keeps [owner] whatever is given, and a delegate cannot decline it either", async () => {
    const e = boot()
    const r = open(e, [{ who: "delegate" }], { intake: { operationId: "op_p", personal: true } as never })
    expect(r.responders).toEqual([{ who: "owner" }])
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "decline")).rejects.toMatchObject({ code: "personal_only" })
  })

  it("a declared operator or a label never makes a responder: an unattested session answers nothing", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    await expect(e.decideByDelegate(r.id, { sessionId: "sess_unknown" }, "approve")).rejects.toMatchObject({ code: "not_delegated" })
    await expect(e.decideByDelegate(r.id, { operator: "operator:editor" }, "approve")).rejects.toMatchObject({ code: "not_delegated" })
  })

  it("a supervisor entry reads the attested operator of the parent session only", async () => {
    const e = boot()
    const r = open(e, [{ who: "supervisor" }, { who: "owner" }])
    expect(r).toMatchObject({ pendingResponder: "supervisor", approverOperator: "operator:lead" })
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect((await e.decideByDelegate(r.id, caller("sess_ld"), "approve")).status).toBe("approved")
    // No parent: nobody is the supervisor, the entry is skipped.
    const orphan = open(e, [{ who: "supervisor" }, { who: "owner" }], {}, "sess_req2")
    expect(orphan.pendingResponder).toBe("owner")
  })

  it("a parent whose operator was not proved gives the supervisor step no one: it is skipped, the request goes on to the next responder", async () => {
    const e = boot({ provedOperatorOfSession: id => (id === "sess_boss" ? undefined : SESSIONS[id]?.operator) })
    const r = open(e, [{ who: "supervisor" }, { who: "owner" }])
    expect(r.pendingResponder).toBe("owner")
    expect(r.status).toBe("pending")
    await expect(e.decideByDelegate(r.id, caller("sess_ld"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)?.status).toBe("pending")
  })
})

describe("decline on an older setting", () => {
  it("`any` reads [delegate, owner]: a decline goes to the owner and the request stays pending", async () => {
    const e = boot()
    const r = open(e, undefined, { approver: "any" })
    expect(r.responders).toBeUndefined()
    const after = await e.decideByDelegate(r.id, caller("sess_ed"), "decline")
    expect(after).toMatchObject({ status: "pending", approver: "human", pendingResponder: "owner" })
  })

  it("`agent` reads [delegate]: nobody left, the owner answers until expiry", async () => {
    const e = boot()
    const r = open(e, undefined, { approver: "agent" })
    const after = await e.decideByDelegate(r.id, caller("sess_ed"), "decline")
    expect(after).toMatchObject({ status: "pending", approver: "human" })
    expect(after.channels).toEqual([WEB_CLICK_CHANNEL])
    expect((await ownerApprove(e, r.id)).status).toBe("approved")
  })

  it("a decline that is not admitted changes nothing: human-only request, requester, no delegation", async () => {
    const e = boot()
    const human = open(e)
    await expect(e.decideByDelegate(human.id, caller("sess_ed"), "decline")).rejects.toMatchObject({ code: "human_only" })
    const agent = open(e, undefined, { approver: "agent" })
    await expect(e.decideByDelegate(agent.id, caller("sess_req"), "decline")).rejects.toMatchObject({ code: "not_delegated" })
    await expect(e.decideByDelegate(agent.id, caller("sess_x"), "decline")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(agent.id)).toMatchObject({ status: "pending", approver: "agent" })
    expect(e.get(human.id)?.status).toBe("pending")
  })
})

describe("joint groups", () => {
  const group: ResponderStepRecord[] = [{ all: ["operator://editor", "operator://lead"] }, { who: "owner" }]

  it("while a group step is current: pendingResponders, no pendingResponder, approver human", () => {
    const r = open(boot(), group)
    expect(r.pendingResponders).toEqual(["operator://editor", "operator://lead"])
    expect(r.pendingResponder).toBeUndefined()
    expect(r.approver).toBe("human")
    expect(r.responders).toEqual(group)
  })

  it("approved only when every member signed: each consent signed, the decision is the last one's", async () => {
    const e = boot()
    const r = open(e, group)
    const mid = await e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    expect(mid).toMatchObject({ status: "pending", pendingResponders: ["operator://lead"] })
    expect(mid.consents).toHaveLength(1)
    expect(mid.consents?.[0]?.signaturePath).toMatch(/signatures\//)
    const done = await e.decideByDelegate(r.id, caller("sess_ld"), "approve")
    expect(done.status).toBe("approved")
    expect(done.consents).toHaveLength(2)
    expect(done.consents?.every(c => c.signaturePath !== "")).toBe(true)
    expect(done.decision).toMatchObject({ channel: "delegate", signaturePath: done.consents![1]!.signaturePath })
    // The same on disk.
    e.dispose()
    expect(boot().get(r.id)?.consents).toHaveLength(2)
  })

  it("a no from one member decides", async () => {
    const e = boot()
    const r = open(e, group)
    await e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    expect((await e.decideByDelegate(r.id, caller("sess_ld"), "deny")).status).toBe("denied")
  })

  it("one identity counts once, however it is named; the same member cannot consent twice", async () => {
    const e = boot()
    // `supervisor` is the lead too: the group has two distinct identities, not three.
    const r = open(e, [{ all: ["operator://lead", "supervisor", "operator://editor"] }, { who: "owner" }])
    expect(r.pendingResponders).toEqual(["operator://lead", "operator://editor"])
    await e.decideByDelegate(r.id, caller("sess_ld"), "approve")
    await expect(e.decideByDelegate(r.id, caller("sess_ld"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect((await e.decideByDelegate(r.id, caller("sess_ed"), "approve")).status).toBe("approved")
  })

  it("a group that cannot be complete is skipped, never granted with fewer members", () => {
    const e = boot()
    const r = open(e, [{ all: ["operator://writer", "operator://editor"] }, { who: "owner" }])
    expect(r).toMatchObject({ pendingResponder: "owner", responderStep: { index: 1 } })
    const noParent = open(e, [{ all: ["supervisor", "operator://editor"] }, { who: "owner" }], {}, "sess_req2")
    expect(noParent.pendingResponder).toBe("owner")
  })

  it("a group is never written with a delegate or a nested group", () => {
    const e = boot()
    expect(() => open(e, [{ all: ["delegate", "owner"] }])).toThrowError(/group member/)
    expect(() => open(e, [{ all: [{ all: ["owner"] } as never] }])).toThrowError()
  })

  it("a member whose power ended before the last consent: the step is not granted and passes on, consents stay recorded", async () => {
    const e = boot()
    const r = open(e, group)
    await e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    grants.delete("operator:editor")
    const after = await e.decideByDelegate(r.id, caller("sess_ld"), "approve")
    expect(after).toMatchObject({ status: "pending", pendingResponder: "owner" })
    expect(after.consents).toHaveLength(2)
    expect(e.get(r.id)?.status).toBe("pending")
  })

  it("a signature that fails counts for nothing", async () => {
    const e = boot()
    const r = open(e, group)
    sign.fail = true
    await expect(e.decideByDelegate(r.id, caller("sess_ed"), "approve")).rejects.toThrowError(/signing down/)
    sign.fail = false
    expect(e.get(r.id)?.consents ?? []).toHaveLength(0)
    expect(e.get(r.id)?.pendingResponders).toEqual(["operator://editor", "operator://lead"])
  })

  it("a member of a step that is not current is not_delegated", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { all: ["operator://lead", "owner"] }])
    await expect(e.decideByDelegate(r.id, caller("sess_ld"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)?.consents ?? []).toHaveLength(0)
  })

  it("the owner as a member brings its own consent only; the request is approved at the last one", async () => {
    const e = boot()
    const r = open(e, [{ all: ["owner", "operator://editor"] }])
    const mid = await ownerApprove(e, r.id)
    expect(mid).toMatchObject({ status: "pending", pendingResponders: ["operator://editor"] })
    expect(mid.consents?.[0]).toMatchObject({ who: "owner", channel: WEB_CLICK_CHANNEL })
    expect(mid.consents?.[0]?.signaturePath).toBeTruthy()
    const done = await e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    expect(done.status).toBe("approved")
    expect(done.consents).toHaveLength(2)
  })

  it("the owner outside the group, or a member of a later step only, settles the request alone", async () => {
    const e = boot()
    const outside = open(e, [{ all: ["operator://editor", "operator://lead"] }])
    const settled = await ownerApprove(e, outside.id)
    expect(settled.status).toBe("approved")
    expect(settled.consents?.map(c => c.who)).toEqual(["owner"])
    const later = open(e, [{ who: "operator://editor" }, { all: ["owner", "operator://lead"] }])
    expect((await ownerApprove(e, later.id)).status).toBe("approved")
  })

  it("the owner's no decides, member or not", async () => {
    const e = boot()
    const r = open(e, [{ all: ["owner", "operator://editor"] }])
    expect((await e.decideByChannel(r.id, "deny", WEB_CLICK_CHANNEL, OWNER)).status).toBe("denied")
  })

  it("the owner's no on a group step keeps the reason, masked; an approve with a reason keeps none", async () => {
    const e = boot()
    const r = open(e, [{ all: ["owner", "operator://editor"] }])
    expect(e.get(r.id)?.pendingResponders).toBeDefined()
    const denied = await e.decideByChannel(r.id, "deny", WEB_CLICK_CHANNEL, { ...OWNER, reason: "not now sk-live-0123456789abcdef" })
    expect(denied.status).toBe("denied")
    expect(denied.decision?.reason).toBe("not now [redacted]")
    expect(boot().get(r.id)?.decision?.reason).toBe("not now [redacted]")
    const other = open(e, [{ all: ["owner", "operator://editor"] }])
    await e.decideByChannel(other.id, "approve", WEB_CLICK_CHANNEL, { ...OWNER, reason: "fine" })
    expect(e.get(other.id)?.consents?.map(c => c.who)).toEqual(["owner"])
    expect(e.get(other.id)?.decision?.reason).toBeUndefined()
  })

  it("in a restart between two consents the first stays counted", async () => {
    const first = boot()
    const r = open(first, group)
    await first.decideByDelegate(r.id, caller("sess_ed"), "approve")
    first.dispose()
    const second = boot()
    expect(second.get(r.id)?.pendingResponders).toEqual(["operator://lead"])
    expect((await second.decideByDelegate(r.id, caller("sess_ld"), "approve")).status).toBe("approved")
  })

  it("two answers at once on the last step: one settles, the other is refused", async () => {
    const e = boot()
    const r = open(e, group)
    const results = await Promise.allSettled([
      e.decideByDelegate(r.id, caller("sess_ed"), "approve"),
      e.decideByDelegate(r.id, caller("sess_ld"), "approve"),
      e.decideByDelegate(r.id, caller("sess_ed"), "approve"),
    ])
    expect(e.get(r.id)?.status).toBe("approved")
    expect(e.get(r.id)?.consents).toHaveLength(2)
    expect(results.filter(x => x.status === "fulfilled").length).toBeGreaterThanOrEqual(2)
  })
})

describe("a delay that lapses while an answer is resolved", () => {
  it("is settled once: either the answer or the move, never both", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const e = boot({
      resolveDelegation: async operator => {
        await new Promise<void>(r => setTimeout(r, 500))
        return grants.has(operator) ? { id: "g" } : undefined
      },
    })
    const r = open(e, [{ who: "operator://editor", timeoutMs: 300 }, { who: "owner" }])
    const answer = e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    const settled = answer.then(
      v => v,
      err => err,
    )
    await vi.advanceTimersByTimeAsync(1000)
    const outcome = await settled
    // The step lapsed first: the answer is late and refused, the request is the owner's.
    expect(outcome).toMatchObject({ code: "not_delegated" })
    expect(e.get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner" })
  })
})

describe("a reopening given to a delegate who lost the power", () => {
  it("goes to the owner, who can answer", async () => {
    const e = boot()
    const first = e.openRequest({ kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "x" }, approver: "agent", approverOperator: "operator:editor" }, requester())
    await e.decideByDelegate(first.record.id, caller("sess_ed"), "deny")
    grants.delete("operator:editor")
    const again = e.openRequest(
      { kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "x" }, intake: { operationId: "op_r", reuse: true, enforceRefusal: true, reopens: { requestId: first.record.id, reason: "new facts" } } },
      requester(),
    )
    await flush()
    expect(again.record.reopens).toBe(first.record.id)
    expect(e.get(again.record.id)).toMatchObject({ approver: "human", pendingResponder: "owner", channels: [WEB_CLICK_CHANNEL] })
    expect((await ownerApprove(e, again.record.id)).status).toBe("approved")
  })

  it("stays with the delegate while the power holds", async () => {
    const e = boot()
    const first = e.openRequest({ kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "x" }, approver: "agent", approverOperator: "operator:editor" }, requester())
    await e.decideByDelegate(first.record.id, caller("sess_ed"), "deny")
    const again = e.openRequest(
      { kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "x" }, intake: { operationId: "op_r", reuse: true, enforceRefusal: true, reopens: { requestId: first.record.id, reason: "new facts" } } },
      requester(),
    )
    await flush()
    expect(e.get(again.record.id)).toMatchObject({ approver: "agent", approverOperator: "operator:editor" })
  })
})

describe("without responders nothing changes", () => {
  it("a request with no rule opens and is decided as before", async () => {
    const e = boot()
    const r = open(e)
    expect(r.responders).toBeUndefined()
    expect(r.pendingResponder).toBeUndefined()
    expect((await ownerApprove(e, r.id)).status).toBe("approved")
  })
})

describe("review of the sequence", () => {
  it("a human yes on a channel that does not prove the owner counts at most as the owner's consent", async () => {
    const e = boot()
    const r = open(e, [{ all: ["owner", "operator://editor"] }])
    // The daemon token alone: no verified actor, so not the owner. It must not approve the group by itself.
    const weak = await e.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    expect(weak).toMatchObject({ status: "pending", pendingResponders: ["operator://editor"] })
    expect(weak.consents?.map(c => c.who)).toEqual(["owner"])
    // A second yes from the owner does not count twice; a no always decides.
    expect((await ownerApprove(e, r.id)).consents).toHaveLength(1)
    expect((await e.decideByDelegate(r.id, caller("sess_ed"), "approve")).status).toBe("approved")
    const other = open(e, [{ all: ["owner", "operator://editor"] }])
    expect((await e.decideByChannel(other.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)).status).toBe("denied")
  })

  it("a parent that disappears between two consents does not shrink the group", async () => {
    const e = boot()
    const r = open(e, [{ all: ["supervisor", "operator://editor"] }, { who: "owner" }])
    expect(r.pendingResponders).toEqual(["operator://lead", "operator://editor"])
    delete SESSIONS.sess_boss
    const mid = await e.decideByDelegate(r.id, caller("sess_ed"), "approve")
    expect(mid).toMatchObject({ status: "pending", pendingResponders: ["operator://lead"] })
    expect((await e.decideByDelegate(r.id, caller("sess_ld"), "approve")).status).toBe("approved")
  })

  it("a parent whose operator changes keeps its frozen member: the new operator is refused, the old one answers", async () => {
    const e = boot()
    const group = open(e, [{ all: ["supervisor", "operator://editor"] }, { who: "owner" }])
    const single = open(e, [{ who: "supervisor" }, { who: "owner" }])
    SESSIONS.sess_boss = { operator: "operator:other" }
    grants.set("operator:other", undefined)
    await e.decideByDelegate(group.id, caller("sess_ed"), "approve")
    await expect(e.decideByDelegate(group.id, caller("sess_x"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    await expect(e.decideByDelegate(single.id, caller("sess_x"), "approve")).rejects.toMatchObject({ code: "not_delegated" })
    expect((await e.decideByDelegate(group.id, caller("sess_ld"), "approve")).status).toBe("approved")
    expect((await e.decideByDelegate(single.id, caller("sess_ld"), "approve")).status).toBe("approved")
  })

  it("a delay longer than a timer can hold fires at its date, not before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const day = 86_400_000
    const e = boot({ defaultTtlMs: 90 * day })
    const r = open(e, [{ who: "operator://editor", timeoutMs: 30 * day }, { who: "owner" }])
    await vi.advanceTimersByTimeAsync(26 * day)
    expect(e.get(r.id)?.pendingResponder).toBe("operator://editor")
    await vi.advanceTimersByTimeAsync(5 * day)
    expect(e.get(r.id)?.pendingResponder).toBe("owner")
  })

  it("a delegation that cannot be read is tried again, and the step with no delay is not stuck", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    let calls = 0
    const e = boot({
      resolveDelegation: () => {
        if (++calls <= 2) throw new Error("grants unreadable")
        return undefined
      },
    })
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    await vi.advanceTimersByTimeAsync(1000)
    expect(e.get(r.id)?.pendingResponder).toBe("operator://editor")
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(e.get(r.id)?.pendingResponder).toBe("owner")
  })

  it("the owner settling a simple step writes no consent: consents belong to groups", async () => {
    const e = boot()
    const r = open(e, [{ who: "operator://editor" }, { who: "owner" }])
    const done = await ownerApprove(e, r.id)
    expect(done.status).toBe("approved")
    expect(done.consents).toBeUndefined()
  })

  it("a reopening goes to who said no even when a rule gives its own sequence", async () => {
    const e = boot()
    const first = e.openRequest({ kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "y" }, approver: "agent", approverOperator: "operator:editor" }, requester())
    await e.decideByDelegate(first.record.id, caller("sess_ed"), "deny")
    const again = e.openRequest(
      { kind: "send", target: TARGET, title: "s", preview: {}, payload: { to: "y" }, facts: { responders: [{ who: "operator://lead" }, { who: "owner" }] }, intake: { operationId: "op_q", reuse: true, enforceRefusal: true, reopens: { requestId: first.record.id, reason: "new facts" } } },
      requester(),
    )
    expect(again.record.responders).toEqual([{ who: "operator:editor" }, { who: "owner" }])
    expect(again.record.pendingResponder).toBe("operator:editor")
  })

  it("a record with no approver is the owner's: nothing is announced to a delegate", () => {
    expect(announceTargets({ status: "pending" } as ApprovalRecord)).toEqual({ owner: true, operators: [], anyDelegate: false })
  })

  it("a step that changes during a slow resolution keeps its own power timer: the stale resolution arms nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    grants.set("operator:lead", Date.now() + 1500)
    grants.set("operator:editor", Date.now() + 5000)
    let calls = 0
    const e = boot({
      resolveDelegation: async operator => {
        // The very first resolution (the opening step's) is slow; every later one is immediate.
        if (++calls === 1) await new Promise<void>(res => setTimeout(res, 600))
        const until = grants.get(operator)
        return grants.has(operator) && (until === undefined || until > Date.now()) ? { id: "g", ...(until !== undefined ? { until } : {}) } : undefined
      },
    })
    const r = open(e, [{ who: "operator://editor" }, { who: "operator://lead" }, { who: "owner" }])
    await vi.advanceTimersByTimeAsync(100)
    await e.decideByDelegate(r.id, caller("sess_ed"), "decline")
    expect(e.get(r.id)?.pendingResponder).toBe("operator://lead")
    await vi.advanceTimersByTimeAsync(600)
    // The stale resolution of step 0 is over; the lead's step still has its timer and passes at the end of the lead's power.
    await vi.advanceTimersByTimeAsync(1200)
    expect(e.get(r.id)).toMatchObject({ status: "pending", pendingResponder: "owner" })
  })
})
