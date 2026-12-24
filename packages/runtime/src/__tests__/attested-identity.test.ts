/**
 * The attested identity of a caller: the launch operator the daemon recorded,
 * or "not identified". The same delegated call, made as an identified agent, as
 * an anonymous one, after a relabel, from a shared Desktop name and from a child
 * the agent launched, never gets more than the identified agent's own right.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { agentIdentityOf } from "../agent-identity.js"
import { createApprovalsEngine, type ApprovalsEngine, type DelegationGrant } from "../approvals/engine.js"
import { delegateCallerOfSession } from "../approvals/delegate-tool.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { ApprovalDelegateError } from "../approvals/types.js"
import { isRequesterOperator, recordIdentityOf } from "../approvals/record-identity.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { demandeurOfRecord, demandeurOfRequester, isSameDemandeur } from "../approvals/request-intake/demandeur.js"
import { attestedIdentityOf, attestedOperatorOf, namedOperatorOf, recognisedOperatorOf } from "../sessions/attested-identity.js"
import { resolveOperatorBinding } from "../sessions/operator.js"

const BRAIN = "operator:brain"
const TARGET = "app:crm/send"

interface Row {
  kind?: string
  operator?: string
  operatorProved?: boolean | string | number | null
  label?: string
  operatorLabel?: string
  parentSessionId?: string
}

/** The sessions registry, reduced to what an identity can read. */
const registry: Record<string, Row> = {}

const callerFor = (id: string) => ({ sessionId: id, ...delegateCallerOfSession(id, registry[id]) })

describe("attestedIdentityOf", () => {
  it("names the launch operator of a session, canonically", () => {
    expect(attestedIdentityOf("s1", { kind: "agent", operator: "ws://operators/brain" })).toEqual({
      identified: true,
      operator: BRAIN,
      proved: false,
    })
    expect(attestedIdentityOf("s1", { kind: "agent", operator: "ws://operators/brain", operatorProved: true })).toEqual({
      identified: true,
      operator: BRAIN,
      proved: true,
    })
    expect(attestedOperatorOf("s1", { kind: "agent", operator: "operator:brain@acme/main", operatorProved: true })).toBe(
      "operator:brain@acme/main",
    )
    for (const operatorProved of [false, undefined, "true", 1, null]) {
      expect(attestedOperatorOf("s1", { kind: "agent", operator: BRAIN, operatorProved })).toBeUndefined()
    }
  })

  it("is not identified without a registry row, without an operator or with a malformed one", () => {
    expect(attestedIdentityOf("s1", undefined)).toEqual({ identified: false, reason: "unknown_session" })
    expect(attestedIdentityOf("s1", { kind: "agent" })).toEqual({ identified: false, reason: "no_operator" })
    expect(attestedIdentityOf("s1", { kind: "agent", operator: "brain" })).toEqual({ identified: false, reason: "no_operator" })
  })

  it("is not identified for the shared Desktop name or a row the daemon did not launch", () => {
    expect(attestedIdentityOf("claude-desktop", { kind: "external", operator: BRAIN })).toEqual({
      identified: false,
      reason: "shared_identity",
    })
    expect(attestedIdentityOf("claude-desktop", { kind: "agent", operator: BRAIN })).toEqual({
      identified: false,
      reason: "shared_identity",
    })
    expect(attestedIdentityOf("cc:abc", { kind: "external", operator: BRAIN })).toEqual({ identified: false, reason: "external" })
  })

  it("never reads a label", () => {
    const row = { kind: "agent", label: "brain", operatorLabel: "brain" } as Row
    expect(attestedOperatorOf("s1", row)).toBeUndefined()
  })
})

describe("an agent identity needs a daemon-launched row", () => {
  it("a label on an external row names no agent", () => {
    expect(agentIdentityOf({ kind: "external", operatorLabel: "Brain" } as never)).toBeUndefined()
    expect(agentIdentityOf({ kind: "agent", operatorLabel: "Brain" } as never)).toBe("brain")
  })
})

describe("the same delegated call never gets more than the identified agent's right", () => {
  let home: string
  let engine: ApprovalsEngine

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "attested-identity-"))
    for (const k of Object.keys(registry)) delete registry[k]
    Object.assign(registry, {
      sess_req: { kind: "agent", operator: "operator:builder", operatorProved: true },
      sess_brain: { kind: "agent", operator: BRAIN, operatorProved: true },
    } satisfies Record<string, Row>)
    engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      operatorOfSession: id => recognisedOperatorOf(id, registry[id]),
      provedOperatorOfSession: id => attestedOperatorOf(id, registry[id]),
      namedOperatorOfSession: id => namedOperatorOf(id, registry[id]),
      resolveDelegation: (operator, target): DelegationGrant | undefined =>
        operator === BRAIN && target === TARGET ? { id: "grants[0]" } : undefined,
    })
  })

  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })

  const open = () =>
    engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: Math.random() }, approver: "agent" },
      { sessionId: "sess_req" },
    )

  it("a delegate cannot approve the request of a session launched without proof under its own operator", async () => {
    registry.sess_noproof = { kind: "agent", operator: BRAIN, operatorProved: false }
    const record = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: Math.random() }, approver: "agent" },
      { sessionId: "sess_noproof" },
    )
    await refused(record.id, callerFor("sess_brain"))
  })

  it("nor a row that predates the proof", async () => {
    registry.sess_old = { kind: "agent", operator: BRAIN }
    const record = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: Math.random() }, approver: "agent" },
      { sessionId: "sess_old" },
    )
    await refused(record.id, callerFor("sess_brain"))
  })

  it("a request a session opened before the proof existed stays usable by that session and by its relaunch, never by a launch that said it was not proved", () => {
    registry.sess_old = { kind: "agent", operator: BRAIN }
    registry.sess_old_restart = { kind: "agent", operator: BRAIN }
    registry.sess_noproof = { kind: "agent", operator: BRAIN, operatorProved: false }
    const first = engine.request({ kind: "send", target: TARGET, title: "t", preview: {}, payload: { same: true }, approver: "agent" }, { sessionId: "sess_old" })
    const asker = (id: string) => demandeurOfRequester({ sessionId: id }, sid => recognisedOperatorOf(sid, registry[sid]))
    const opener = demandeurOfRecord(engine.get(first.id)!)
    expect(isSameDemandeur(opener, asker("sess_old"))).toBe(true)
    expect(isSameDemandeur(opener, asker("sess_old_restart"))).toBe(true)
    expect(isSameDemandeur(opener, asker("sess_noproof"))).toBe(false)
  })

  it("approval_consume: a request approved before the proof is consumed once by the session's relaunch, and refused to a launch that was not proved", async () => {
    registry.sess_old = { kind: "agent", operator: BRAIN }
    registry.sess_old_restart = { kind: "agent", operator: BRAIN }
    registry.sess_noproof = { kind: "agent", operator: BRAIN, operatorProved: false }
    const payload = { n: 1 }
    const opened = engine.openRequest(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload, intake: { operationId: "op_legacy" } },
      { sessionId: "sess_old" },
    ).record
    await engine.decideByChannel(opened.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" })
    expect(() => engine.consume(opened.id, { sessionId: "sess_noproof" }, payload)).toThrowError(expect.objectContaining({ code: "not_requester" }))
    expect(engine.consume(opened.id, { sessionId: "sess_old_restart" }, payload).status).toBe("consumed")
    expect(() => engine.consume(opened.id, { sessionId: "sess_old_restart" }, payload)).toThrowError(expect.objectContaining({ code: "approval_already_consumed" }))
  })

  const refused = async (id: string, caller: ReturnType<typeof callerFor>) => {
    const err = await engine.decideByDelegate(id, caller, "approve").catch(e => e)
    expect(err).toBeInstanceOf(ApprovalDelegateError)
    expect((err as ApprovalDelegateError).code).toBe("not_delegated")
    expect(engine.get(id)?.status).toBe("pending")
  }

  it("the identified agent decides; every other shape of the same call is refused", async () => {
    // Anonymous: a session launched without an operator.
    registry.sess_anon = { kind: "agent" }
    // Relabelled: the label it picked for itself, and a label stamped by a tool, say "brain".
    registry.sess_relabelled = { kind: "agent", label: "brain", operatorLabel: "brain" }
    // The shared Desktop name, and a declared Desktop conversation.
    registry["claude-desktop"] = { kind: "external", operator: BRAIN }
    registry["cc:abc"] = { kind: "external", operator: BRAIN }
    // A child the identified agent launched without naming an operator: nothing is inherited.
    const child = resolveOperatorBinding({
      callerSessionId: "sess_brain",
      operatorOf: id => attestedOperatorOf(id, registry[id]),
    })
    expect(child).toEqual({ ok: true })
    registry.sess_child = { kind: "agent", parentSessionId: "sess_brain" }

    for (const id of ["sess_anon", "sess_relabelled", "claude-desktop", "cc:abc", "sess_child", "sess_unknown"]) {
      const record = open()
      await refused(record.id, callerFor(id))
    }

    const record = open()
    const decided = await engine.decideByDelegate(record.id, callerFor("sess_brain"), "approve")
    expect(decided.status).toBe("approved")
    expect(decided.decision?.by).toBe(`delegated:${BRAIN}`)
  })

  it("the identity is copied on the request by the daemon, and only from the registry", () => {
    const record = open()
    expect(record.originOperator).toBe("operator:builder")
    // A request that names a session the registry does not identify carries none.
    registry.sess_anon = { kind: "agent", label: "builder", operatorLabel: "builder" }
    const anon = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: 1 } },
      { sessionId: "sess_anon" },
    )
    expect(anon.originOperator).toBeUndefined()
    const desktop = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: 2 } },
      { sessionId: "claude-desktop" },
    )
    expect(desktop.originOperator).toBeUndefined()
  })

  it("a session only named by a producer gives a declared operator, never the proven one", async () => {
    registry.sess_anon = { kind: "agent" }
    const named = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: 3 }, approver: "agent", originSessionId: "sess_brain" },
      { operator: true },
    )
    expect(named.originOperator).toBeUndefined()
    expect(named.declaredOperator).toBe(BRAIN)
    expect(recordIdentityOf(named)).toEqual({ declared: BRAIN })
    for (const id of ["sess_invented", "sess_anon"]) {
      const r = engine.request(
        { kind: "send", title: "t", preview: {}, payload: { n: id }, originSessionId: id },
        { operator: true },
      )
      expect(r.originOperator).toBeUndefined()
      expect(r.declaredOperator).toBeUndefined()
    }
    // A declared identity is not a right, and the guard against answering for oneself still holds.
    await refused(named.id, callerFor("sess_brain"))
  })

  it("an older record: a session-less requester's originOperator is read as declared", () => {
    const old = { requestedBy: { operator: true as const }, originOperator: BRAIN }
    expect(recordIdentityOf(old)).toEqual({ declared: BRAIN })
    expect(isRequesterOperator(old, BRAIN)).toBe(true)
    const own = { requestedBy: { sessionId: "sess_brain" }, originOperator: BRAIN }
    expect(recordIdentityOf(own)).toEqual({ proven: BRAIN })
    expect(isRequesterOperator(own, "operator:other")).toBe(false)
    expect(isRequesterOperator({ requestedBy: { operator: true } }, BRAIN)).toBe(false)
  })

  it("the agent that opened the request, or a session of its operator, cannot decide it", async () => {
    registry.sess_brain_two = { kind: "agent", operator: BRAIN }
    const record = engine.request(
      { kind: "send", target: TARGET, title: "t", preview: {}, payload: { n: 6 }, approver: "agent" },
      { sessionId: "sess_brain" },
    )
    await refused(record.id, callerFor("sess_brain"))
    await refused(record.id, callerFor("sess_brain_two"))
  })
})

describe("a launcher gives a child only its own identity", () => {
  const operatorOf = (id: string) => attestedOperatorOf(id, registry[id])
  beforeEach(() => {
    for (const k of Object.keys(registry)) delete registry[k]
    Object.assign(registry, {
      sess_brain: { kind: "agent", operator: BRAIN, operatorProved: true },
      sess_anon: { kind: "agent" },
      "claude-desktop": { kind: "external", operator: BRAIN },
    } satisfies Record<string, Row>)
  })

  it("a session may name its own operator, in any accepted spelling", () => {
    const r = resolveOperatorBinding({ operator: "ws://operators/brain", callerSessionId: "sess_brain", operatorOf })
    expect(r).toEqual({ ok: true, operator: BRAIN })
  })

  it("a session cannot name another operator, nor can an anonymous or Desktop caller name any", () => {
    for (const callerSessionId of ["sess_brain", "sess_anon", "claude-desktop", "cc:abc", "sess_unknown"]) {
      const r = resolveOperatorBinding({ operator: "operator:finance", callerSessionId, operatorOf })
      expect(r, callerSessionId).toMatchObject({ ok: false, code: "delegation_denied" })
    }
    expect(resolveOperatorBinding({ operator: BRAIN, callerSessionId: "sess_anon", operatorOf })).toMatchObject({
      ok: false,
      code: "delegation_denied",
    })
    expect(resolveOperatorBinding({ operator: BRAIN, callerSessionId: "claude-desktop", operatorOf })).toMatchObject({
      ok: false,
      code: "delegation_denied",
    })
  })

  it("a child that names nothing starts without an identity: nothing is inherited", () => {
    expect(resolveOperatorBinding({ callerSessionId: "sess_brain", operatorOf })).toEqual({ ok: true })
  })

  it("only the host operator, with no caller session, may name any operator", () => {
    expect(resolveOperatorBinding({ operator: "operator:finance", operatorOf })).toEqual({
      ok: true,
      operator: "operator:finance",
    })
  })
})
