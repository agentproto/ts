import { describe, expect, it } from "vitest"
import { createRewriteLedger } from "../rewrite-ledger.js"

const key = { turnId: "turn-1", textSha: "0123456789abcdef" }

describe("createRewriteLedger", () => {
  it("starts at zero and counts records per key up to the default max of 2", () => {
    const ledger = createRewriteLedger()
    expect(ledger.count(key)).toBe(0)
    ledger.record(key)
    expect(ledger.count(key)).toBe(1)
    ledger.record(key)
    expect(ledger.count(key)).toBe(2)
    ledger.record(key)
    expect(ledger.count(key)).toBe(2)
  })

  it("keeps turns and text hashes separate", () => {
    const ledger = createRewriteLedger()
    ledger.record(key)
    expect(ledger.count({ ...key, turnId: "turn-2" })).toBe(0)
    expect(ledger.count({ ...key, textSha: "fedcba9876543210" })).toBe(0)
    expect(ledger.count(key)).toBe(1)
  })

  it("honors a custom max", () => {
    const ledger = createRewriteLedger({ max: 5 })
    for (let i = 0; i < 7; i++) ledger.record(key)
    expect(ledger.count(key)).toBe(5)
  })
})
