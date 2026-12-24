/** A proof signed for a paired device's channel is `paired`, never `operator`; the daemon counts it apart and a caller cannot choose the label. */
import { describe, expect, it } from "vitest"

import { callerProof, wouldBeRefused } from "../caller.js"
import { checkOperatorProof, keyOfSecret, signOperatorProof, verifyOperatorProof, type ProofBinding } from "../proof.js"
import { observeReservedAct, reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

const key = keyOfSecret("a".repeat(40))
const b: ProofBinding = { method: "POST", host: "127.0.0.1", port: 18790, target: "/permissions/p", bodySha256: "0".repeat(64) }

describe("proof origin", () => {
  it("a v1 proof is the operator's; a v2 proof is a paired device's, with its label signed", () => {
    expect(checkOperatorProof(key, signOperatorProof(key, b), b)).toEqual({ kind: "operator" })
    expect(checkOperatorProof(key, signOperatorProof(key, b, Date.now(), "paired:01234567"), b)).toEqual({ kind: "paired", origin: "paired:01234567" })
  })
  it("a valid paired proof is not the operator's: verifyOperatorProof is false, checkOperatorProof says paired", () => {
    const paired = signOperatorProof(key, b, Date.now(), "paired:01234567")
    expect(verifyOperatorProof(key, paired, b)).toBe(false)
    expect(verifyOperatorProof(key, signOperatorProof(key, b), b)).toBe(true)
    expect(checkOperatorProof(key, paired, b)).toEqual({ kind: "paired", origin: "paired:01234567" })
  })
  it("only `paired:<code>` can be signed or accepted: `local`, `foo` and anything else are invalid, and a label cannot be swapped", () => {
    for (const bad of ["local", "foo", "Paired:01234567", "paired:", "paired:UPPER", "paired:01234567890123456789"]) {
      expect(() => signOperatorProof(key, b, Date.now(), bad)).toThrow()
    }
    const paired = signOperatorProof(key, b, Date.now(), "paired:01234567")
    const [, t, , tag] = paired.split(".")
    for (const label of ["local", "foo", "paired:ffffffff"]) expect(checkOperatorProof(key, `v2.${t}.${label}.${tag}`, b)).toBeUndefined()
    expect(checkOperatorProof(key, signOperatorProof(key, b).replace(/^v1/, "v2"), b)).toBeUndefined()
    const evidence = (operatorProof: string) => ({ operatorProof, loopbackDirect: true, verifyOperatorProof: (p: string) => { const c = checkOperatorProof(key, p, b); return c === undefined ? false : c.kind === "operator" ? true : { paired: c.origin } }, verifySessionToken: () => undefined })
    expect(callerProof(evidence(`v2.${t}.local.${tag}`))).toEqual({ kind: "invalid", of: "operator-proof" })
    expect(callerProof(evidence(`v2.${t}.foo.${tag}`))).toEqual({ kind: "invalid", of: "operator-proof" })
  })
  it("callerProof gives `paired`, which is not `operator` and is not refused; the counters report it apart", () => {
    resetReservedActCounts()
    const evidence = (origin: string | true) => ({ operatorProof: "p", loopbackDirect: true, verifyOperatorProof: () => (origin === true ? true : { paired: origin }), verifySessionToken: () => undefined })
    const local = callerProof(evidence(true))
    const paired = callerProof(evidence("paired:01234567"))
    expect(local).toEqual({ kind: "operator" })
    expect(paired).toEqual({ kind: "paired", origin: "paired:01234567" })
    expect(wouldBeRefused(paired)).toBe(false)
    observeReservedAct("permission_answer", local, "POST /permissions/:id")
    observeReservedAct("permission_answer", paired, "POST /permissions/:id")
    observeReservedAct("permission_answer", paired, "POST /permissions/:id")
    const r = reservedActsReport().reservedActs.permission_answer!
    expect(r.byProof).toEqual({ operator: 1, paired: 2 })
    expect(r.pairedOrigins).toEqual({ "paired:01234567": 2 })
    expect(r.wouldBeRefused).toBe(0)
  })
})
