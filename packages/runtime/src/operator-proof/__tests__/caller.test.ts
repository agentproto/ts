import { describe, expect, it } from "vitest"

import { actsAsOperatorToday, callerProof, wouldBeRefused, type CallerEvidence } from "../caller.js"

const base: CallerEvidence = {
  loopbackDirect: true,
  verifyOperatorProof: p => p === "good-proof",
  verifySessionToken: t => (t === "tok-a" ? "sess-a" : undefined),
}

describe("callerProof", () => {
  it("anonymous with nothing, claim with a bare id", () => {
    expect(callerProof(base)).toEqual({ kind: "anonymous" })
    expect(callerProof({ ...base, claimedSessionId: "x" })).toEqual({ kind: "claim", claimedSessionId: "x" })
  })

  it("operator with a valid proof on a direct loopback request", () => {
    expect(callerProof({ ...base, operatorProof: "good-proof" })).toEqual({ kind: "operator" })
  })

  it("a wrong proof is invalid, never anonymous; so is a good one on a forwarded request", () => {
    expect(callerProof({ ...base, operatorProof: "nope" })).toEqual({ kind: "invalid", of: "operator-proof" })
    expect(callerProof({ ...base, loopbackDirect: false, operatorProof: "good-proof" })).toEqual({ kind: "invalid", of: "operator-proof" })
  })

  it("rule 1: a valid session token wins over the operator proof", () => {
    expect(callerProof({ ...base, operatorProof: "good-proof", sessionToken: "tok-a" })).toEqual({ kind: "session", sessionId: "sess-a" })
    expect(callerProof({ ...base, operatorProof: "good-proof", sessionToken: "tok-a", claimedSessionId: "sess-a" }).kind).toBe("session")
  })

  it("a bad token, or one contradicting the claim, is invalid even with a good proof", () => {
    expect(callerProof({ ...base, operatorProof: "good-proof", sessionToken: "bad" })).toEqual({ kind: "invalid", of: "session-token" })
    expect(callerProof({ ...base, sessionToken: "tok-a", claimedSessionId: "sess-b" })).toEqual({ kind: "invalid", of: "session-token" })
  })

  it("a proof beats a bare claim", () => {
    expect(callerProof({ ...base, operatorProof: "good-proof", claimedSessionId: "x" })).toEqual({ kind: "operator" })
  })

  it("AIP-46 rule 7: a claim is served as the operator today, and would be refused", () => {
    expect(actsAsOperatorToday({ kind: "claim", claimedSessionId: "s" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "anonymous" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "invalid", of: "operator-proof" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "session", sessionId: "s" })).toBe(false)
    expect(wouldBeRefused({ kind: "claim", claimedSessionId: "s" })).toBe(true)
    expect(wouldBeRefused({ kind: "anonymous" })).toBe(true)
    expect(wouldBeRefused({ kind: "invalid", of: "session-token" })).toBe(true)
    expect(wouldBeRefused({ kind: "operator" })).toBe(false)
    expect(wouldBeRefused({ kind: "scope" })).toBe(false)
    expect(actsAsOperatorToday({ kind: "scope" })).toBe(false)
    expect(wouldBeRefused({ kind: "session", sessionId: "s" })).toBe(false)
  })
})
