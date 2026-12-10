import { describe, expect, it } from "vitest"
import { ADMIN_PLANE_METHODS, AGENT_PLANE_METHODS, assertBrokerShape, BrokerError, type Broker } from "../index.js"

describe("Broker contract", () => {
  it("planes are disjoint and cover the 13 draft operations", () => {
    const all = [...AGENT_PLANE_METHODS, ...ADMIN_PLANE_METHODS]
    expect(new Set(all).size).toBe(all.length)
    expect(AGENT_PLANE_METHODS).toEqual(["requestAccess", "requestStatus"])
    for (const m of ["openSession", "revokeSession", "listSecrets", "status", "auditTail", "sealKey", "importSealed", "listRequests", "decide"]) {
      expect(ADMIN_PLANE_METHODS).toContain(m)
    }
  })
  it("assertBrokerShape rejects an incomplete implementation and never lists `unlock`", () => {
    expect(() => assertBrokerShape({ status: async () => ({}) } as never)).toThrow(BrokerError)
    expect([...ADMIN_PLANE_METHODS, ...AGENT_PLANE_METHODS]).not.toContain("unlock")
  })
  it("a complete in-memory object satisfies the shape", () => {
    const f = async () => undefined as never
    const b: Broker = Object.fromEntries([...ADMIN_PLANE_METHODS, ...AGENT_PLANE_METHODS].map((m) => [m, f])) as never
    expect(() => assertBrokerShape(b)).not.toThrow()
  })
  it("BrokerError carries a stable code", () => {
    const e = new BrokerError("locked", "vault locked", 423)
    expect(e.code).toBe("locked")
    expect(e.status).toBe(423)
  })
})
