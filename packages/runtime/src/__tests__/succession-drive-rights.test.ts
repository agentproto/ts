/**
 * A declared, authorized succession carries drive rights; label equality never
 * does. Covers the owner gate's successor rule, retire-with-successor
 * declaring the lineage, `succeeds` after an operator retire, and a restarted
 * child re-parenting onto the live successor of its dead parent.
 */

import { describe, it, expect } from "vitest"
import { checkSessionOwnerGate, checkOperatorLabelStamp } from "../sessions/owner.js"
import { checkSuccessorDeclaration } from "../orchestration/lineage-handover.js"
import { retireSession } from "../automation/session-retirement.js"
import { healRestartParent } from "../lifecycle/restart-parent.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

function fake(): AgentSessionLike {
  return { sessionId: "s", async *send() {}, async cancel() {}, async close() {} }
}
function spawn(reg: SessionsRegistry, label: string, parentSessionId?: string) {
  return reg.spawnAgent({
    workspaceSlug: "w",
    cwd: "/tmp",
    agentSession: fake(),
    adapterSlug: "mock",
    label,
    ...(parentSessionId ? { parentSessionId } : {}),
  })
}

describe("owner gate: declared successor of a dead ancestor", () => {
  const parents: Record<string, string | undefined> = { child: "A", grand: "child" }
  const succ: Record<string, string | undefined> = { A: "B", B: "C" }
  const live = new Set<string>(["B", "C", "grand"])
  const base = {
    tool: "agent_prompt",
    parentOf: (id: string) => parents[id],
    succeededByOf: (id: string) => succ[id],
    isLiveOf: (id: string) => live.has(id),
  }

  it("admits the successor (and its successor) once the replaced parent is dead", () => {
    expect(checkSessionOwnerGate({ ...base, callerSessionId: "B", target: { id: "child", parentSessionId: "A" } }).ok).toBe(true)
    expect(checkSessionOwnerGate({ ...base, callerSessionId: "C", target: { id: "child", parentSessionId: "A" } }).ok).toBe(true)
    // via an ancestor deeper in the chain
    expect(checkSessionOwnerGate({ ...base, callerSessionId: "B", target: { id: "grand", parentSessionId: "child" } }).ok).toBe(true)
  })

  it("refuses when the replaced ancestor is still live (never two owners)", () => {
    const l = new Set(live).add("A")
    expect(
      checkSessionOwnerGate({ ...base, isLiveOf: id => l.has(id), callerSessionId: "B", target: { id: "child", parentSessionId: "A" } }).ok,
    ).toBe(false)
  })

  it("refuses an undeclared session, even with an equal label, and without the resolvers", () => {
    expect(checkSessionOwnerGate({ ...base, callerSessionId: "X", target: { id: "child", parentSessionId: "A" } }).ok).toBe(false)
    const { succeededByOf: _s, isLiveOf: _l, ...legacy } = base
    expect(checkSessionOwnerGate({ ...legacy, callerSessionId: "B", target: { id: "child", parentSessionId: "A" } }).ok).toBe(false)
  })

  it("is cycle-guarded", () => {
    const cyc: Record<string, string> = { A: "B", B: "A" }
    expect(
      checkSessionOwnerGate({ ...base, succeededByOf: id => cyc[id], callerSessionId: "Z", target: { id: "child", parentSessionId: "A" } }).ok,
    ).toBe(false)
  })

  it("label stamp follows the same ownership", () => {
    expect(
      checkOperatorLabelStamp({
        callerSessionId: "B",
        target: { id: "child", parentSessionId: "A" },
        parentOf: base.parentOf,
        succeededByOf: base.succeededByOf,
        isLiveOf: base.isLiveOf,
      }).ok,
    ).toBe(true)
  })
})

describe("retire with a successor declares the succession", () => {
  it("sets succeededBy/succeeds, moves live AND dead-resumable children, not archived ones", () => {
    const reg = createSessionsRegistry({ persist: false })
    const a = spawn(reg, "brain")
    const liveKid = spawn(reg, "live", a.id)
    const deadKid = spawn(reg, "dead", a.id)
    const archivedKid = spawn(reg, "arch", a.id)
    reg.kill(deadKid.id, undefined, "daemon-restart")
    reg.kill(archivedKid.id, undefined, "operator-stopped")
    reg.archiveSession(archivedKid.id)
    const b = spawn(reg, "brain")

    const r = retireSession(reg, a.id, { successor: b.id })
    expect(r.ok).toBe(true)
    expect(reg.get(a.id)?.continuedTo).toBe(b.id)
    expect(reg.get(a.id)?.succeededBy).toBe(b.id)
    expect(reg.get(b.id)?.succeeds).toBe(a.id)
    expect(reg.get(liveKid.id)?.parentSessionId).toBe(b.id)
    expect(reg.get(deadKid.id)?.parentSessionId).toBe(b.id)
    expect(reg.get(archivedKid.id)?.parentSessionId).toBe(a.id)
  })

  it("retire without a successor changes no lineage", () => {
    const reg = createSessionsRegistry({ persist: false })
    const a = spawn(reg, "brain")
    const kid = spawn(reg, "kid", a.id)
    retireSession(reg, a.id)
    expect(reg.get(a.id)?.succeededBy).toBeUndefined()
    expect(reg.get(kid.id)?.parentSessionId).toBe(a.id)
  })
})

describe("checkSuccessorDeclaration: continuedTo", () => {
  it("admits the session the operator retired the root in favor of, nobody else", () => {
    const reg = createSessionsRegistry({ persist: false })
    const a = spawn(reg, "brain")
    const b = spawn(reg, "brain")
    const other = spawn(reg, "brain")
    reg.kill(a.id, undefined, "daemon-restart")
    reg.markRetired(a.id, { cause: "killed", continuedTo: b.id })
    const from = reg.get(a.id)!
    expect(checkSuccessorDeclaration({ callerSessionId: b.id, from }).ok).toBe(true)
    expect(checkSuccessorDeclaration({ callerSessionId: other.id, from }).ok).toBe(false)
  })
})

describe("healRestartParent", () => {
  it("re-parents onto the live declared successor of a dead parent, via succeededBy only", () => {
    const reg = createSessionsRegistry({ persist: false })
    const gp = spawn(reg, "gp")
    const a = spawn(reg, "a", gp.id)
    const kid = spawn(reg, "kid", a.id)
    reg.kill(a.id, undefined, "daemon-restart")
    // No declared successor: the live grandparent must NOT be picked.
    expect(healRestartParent(reg, reg.get(kid.id)!).parentSessionId).toBe(a.id)
    const b = spawn(reg, "b")
    reg.setLineageSuccessor(a.id, b.id)
    expect(healRestartParent(reg, reg.get(kid.id)!).parentSessionId).toBe(b.id)
  })

  it("keeps a live parent", () => {
    const reg = createSessionsRegistry({ persist: false })
    const a = spawn(reg, "a")
    const kid = spawn(reg, "kid", a.id)
    expect(healRestartParent(reg, reg.get(kid.id)!).parentSessionId).toBe(a.id)
  })
})

describe("exclusive operatorLabel", () => {
  it("findLiveLabelHolder finds a live holder, skips the declared predecessor and dead rows", async () => {
    const { findLiveLabelHolder } = await import("../orchestration/lineage-handover.js")
    const reg = createSessionsRegistry({ persist: false })
    const a = spawn(reg, "a")
    reg.setOperatorLabel(a.id, "X")
    expect(findLiveLabelHolder(reg, "X")?.id).toBe(a.id)
    expect(findLiveLabelHolder(reg, "X", a.id)).toBeUndefined()
    expect(findLiveLabelHolder(reg, "Y")).toBeUndefined()
    reg.kill(a.id, undefined, "daemon-restart")
    expect(findLiveLabelHolder(reg, "X")).toBeUndefined()
  })

  it("the structured handoff prompt warns against re-running one-shot side effects", async () => {
    const { renderCheckpointPrompt } = await import("../lifecycle/context-checkpoint.js")
    const text = renderCheckpointPrompt({
      checkpointId: "c",
      sourceSessionId: "s",
      contextPct: 50,
      originalTranscriptPath: "/t",
      sections: { nextStep: "do it" },
      recentDigest: "d",
    } as never)
    expect(text).toContain("must not be re-executed without first confirming")
  })
})
