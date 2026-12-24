/**
 * A call made for a session that is gone: its approvals are looked for, and used, in that session's name,
 * never the operator's. Made-up target, session ids and an in-memory approval list.
 */
import { describe, expect, it } from "vitest"
import { createCallGate, type LoadedRules } from "../call-gate/gate.js"
import { parseRulesBlock } from "../rules/parse.js"
import type { GateCall } from "../call-gate/types.js"
import type { ApprovalForCallQuery } from "../request-intake/lookup.js"

const TARGET = "agentproto/demo_send"
const call = (extra: Partial<GateCall>): GateCall => ({ site: "daemon", target: TARGET, payload: { to: "x" }, declaredDefault: "auto", ...extra }) as GateCall

function setup(grantedTo: { sessionId: string } | { operator: true }) {
  const queries: ApprovalForCallQuery[] = []
  const input = { sealed: parseRulesBlock({ defaults: { rules: { [TARGET]: "ask" } } }), unsealed: { state: "absent" as const } }
  const gate = createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: q => {
      queries.push(q)
      const mine = "operator" in grantedTo ? q.demandeur.operatorPrincipal : q.demandeur.sessionId === grantedTo.sessionId
      return mine ? ({ record: { id: "appr_1" }, class: "approved" } as never) : undefined
    },
  })
  return { gate, queries }
}

describe("a call made for a session that is gone", () => {
  it("an approval given to the operator for the same content is not found: the question is asked", async () => {
    const { gate } = setup({ operator: true })
    expect((await gate.check(call({ unidentified: "sess_gone" }))).kind).toBe("ask")
  })
  it("an approval given in the name of that session is found", async () => {
    const { gate, queries } = setup({ sessionId: "sess_gone" })
    expect(await gate.check(call({ unidentified: "sess_gone" }))).toMatchObject({ kind: "approved", id: "appr_1" })
    expect(queries.every(q => q.demandeur.sessionId === "sess_gone" && !q.demandeur.operatorPrincipal)).toBe(true)
  })
  it("control: a call with no session and nobody gone is still the operator's", async () => {
    const { gate } = setup({ operator: true })
    expect((await gate.check(call({}))).kind).toBe("approved")
  })
})
