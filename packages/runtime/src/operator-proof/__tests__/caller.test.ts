import { describe, expect, it } from "vitest"

import { actsAsOperatorToday, callerProof, wouldBeRefused, type CallerEvidence } from "../caller.js"

const base: CallerEvidence = {
  loopbackDirect: true,
  verifyOperatorCredential: p => p === "good-secret",
  verifySessionToken: t => (t === "tok-a" ? "sess-a" : undefined),
}

describe("callerProof", () => {
  it("anonymous with nothing, claim with a bare id", () => {
    expect(callerProof(base)).toEqual({ kind: "anonymous" })
    expect(callerProof({ ...base, claimedSessionId: "x" })).toEqual({ kind: "claim", claimedSessionId: "x" })
  })

  it("operator with the right secret on a direct loopback request", () => {
    expect(callerProof({ ...base, operatorCredential: "good-secret" })).toEqual({ kind: "operator" })
  })

  it("a wrong secret is invalid, never anonymous", () => {
    expect(callerProof({ ...base, operatorCredential: "nope" })).toEqual({ kind: "invalid", of: "operator-credential" })
  })

  it("the right secret on a forwarded request is invalid", () => {
    expect(callerProof({ ...base, loopbackDirect: false, operatorCredential: "good-secret" })).toEqual({
      kind: "invalid",
      of: "operator-credential",
    })
  })

  it("rule 1: a valid session token wins over the operator secret", () => {
    expect(callerProof({ ...base, operatorCredential: "good-secret", sessionToken: "tok-a" })).toEqual({
      kind: "session",
      sessionId: "sess-a",
    })
    expect(callerProof({ ...base, operatorCredential: "good-secret", sessionToken: "tok-a", claimedSessionId: "sess-a" }).kind).toBe("session")
  })

  it("a bad token, or a token contradicting the claim, is invalid even with the secret", () => {
    expect(callerProof({ ...base, operatorCredential: "good-secret", sessionToken: "bad" })).toEqual({ kind: "invalid", of: "session-token" })
    expect(callerProof({ ...base, sessionToken: "tok-a", claimedSessionId: "sess-b" })).toEqual({ kind: "invalid", of: "session-token" })
  })

  it("an operator secret beats a bare claim", () => {
    expect(callerProof({ ...base, operatorCredential: "good-secret", claimedSessionId: "x" })).toEqual({ kind: "operator" })
  })

  it("who acts as the operator today, and who a host that closed it would refuse", () => {
    expect(actsAsOperatorToday({ kind: "anonymous" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "operator" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "invalid", of: "operator-credential" })).toBe(true)
    expect(actsAsOperatorToday({ kind: "session", sessionId: "s" })).toBe(false)
    expect(actsAsOperatorToday({ kind: "claim", claimedSessionId: "s" })).toBe(false)
    expect(wouldBeRefused({ kind: "anonymous" })).toBe(true)
    expect(wouldBeRefused({ kind: "invalid", of: "session-token" })).toBe(true)
    expect(wouldBeRefused({ kind: "operator" })).toBe(false)
  })
})
