import { describe, expect, it } from "vitest"

import { attestedIdentityOf } from "../attested-identity.js"
import { resolveOperatorBinding } from "../operator.js"
import { stampOperator } from "../operator-stamp.js"
import type { SessionDescriptor } from "../descriptor.js"

const OP = "operator:brain"
const registry: Record<string, { kind: string; operator?: string; operatorProved?: boolean }> = {
  proved: { kind: "agent", operator: OP, operatorProved: true },
  unproved: { kind: "agent", operator: OP, operatorProved: false },
  legacy: { kind: "agent", operator: OP },
}
const operatorOf = (id: string) => registry[id]?.operator
const provedOf = (id: string) => registry[id]?.operatorProved === true

type Caller = { name: string; callerSessionId?: string; operatorProof?: boolean; callerVerified?: boolean }
const callers: Caller[] = [
  { name: "the operator proof, no session", operatorProof: true },
  { name: "no proof at all (anonymous, paired, invalid, claim, scope-less)" },
  { name: "a verified session whose operator is proved", callerSessionId: "proved", callerVerified: true },
  { name: "a verified session whose operator is not proved", callerSessionId: "unproved", callerVerified: true },
  { name: "a verified session that predates the proof", callerSessionId: "legacy", callerVerified: true },
  { name: "a session only declared by the request", callerSessionId: "proved", callerVerified: false },
  { name: "a declared session id, even beside the operator proof (the proof counts only with no session)", callerSessionId: "proved", operatorProof: true },
]

describe("an operator named at launch is proved only by the launch", () => {
  // [caller, names the same operator, names another, names none]
  const expected: Array<[string, boolean | "refused", boolean | "refused", undefined]> = [
    [callers[0]!.name, true, true, undefined],
    [callers[1]!.name, false, false, undefined],
    [callers[2]!.name, true, "refused", undefined],
    [callers[3]!.name, false, "refused", undefined],
    [callers[4]!.name, false, "refused", undefined],
    [callers[5]!.name, false, "refused", undefined],
    [callers[6]!.name, false, "refused", undefined],
  ]
  it.each(callers.map((c, i) => [c.name, c, expected[i]!] as const))("%s", (_n, c, [, same, other, none]) => {
    const args = { callerSessionId: c.callerSessionId, operatorProof: c.operatorProof, callerVerified: c.callerVerified, operatorOf, proved: provedOf }
    const flag = (r: ReturnType<typeof resolveOperatorBinding>) => (r.ok ? r.operatorProved === true : "refused")
    expect(flag(resolveOperatorBinding({ ...args, operator: OP }))).toBe(same)
    expect(flag(resolveOperatorBinding({ ...args, operator: "operator:finance" }))).toBe(other)
    const nothing = resolveOperatorBinding(args)
    expect(nothing).toEqual({ ok: true })
    expect(none).toBeUndefined()
  })
})

describe("what a row says about its operator", () => {
  it("only a boolean true is a proof: absent, false and anything else are not", () => {
    for (const operatorProved of [undefined, false, "true", 1, null, {}]) {
      expect(attestedIdentityOf("s", { kind: "agent", operator: OP, operatorProved })).toMatchObject({ identified: true, proved: false })
    }
    expect(attestedIdentityOf("s", { kind: "agent", operator: OP, operatorProved: true })).toMatchObject({ identified: true, proved: true })
  })
})

describe("stampOperator", () => {
  const row = (): SessionDescriptor => ({ operator: OP, operatorDigest: "d", operatorProved: true }) as SessionDescriptor

  it("writes the flag with the value it is tied to", () => {
    const d = {} as SessionDescriptor
    stampOperator(d, OP, "d", true)
    expect(d).toMatchObject({ operator: OP, operatorDigest: "d", operatorProved: true })
    stampOperator(d, OP, "d", false)
    expect(d.operatorProved).toBe(false)
  })

  it("changing the operator without passing the flag resets it, clearing it removes everything", () => {
    const changed = row()
    stampOperator(changed, "operator:other", "d")
    expect(changed.operator).toBe("operator:other")
    expect(changed.operatorProved).toBeUndefined()
    const cleared = row()
    stampOperator(cleared, undefined)
    expect(cleared).toEqual({})
  })

  it("a restart that copies a row that predates the proof makes it neither true nor false", () => {
    const prev = { operator: OP } as SessionDescriptor
    const next = {} as SessionDescriptor
    stampOperator(next, prev.operator, prev.operatorDigest, prev.operatorProved)
    expect("operatorProved" in next).toBe(false)
    expect(attestedIdentityOf("s", { ...next, kind: "agent" })).toMatchObject({ proved: false })
  })

  it("a copy of an unproved row stays unproved, a copy of a proved one stays proved", () => {
    for (const flag of [true, false]) {
      const prev = { operator: OP, operatorProved: flag } as SessionDescriptor
      const next = {} as SessionDescriptor
      stampOperator(next, prev.operator, prev.operatorDigest, prev.operatorProved)
      expect(next.operatorProved).toBe(flag)
    }
  })
})
