import { describe, expect, it } from "vitest"
import { assertCommitGuard, CommitGuardError, type WalletEvent } from "../index.js"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const ev = (id: string, kind: WalletEvent["kind"], amount: number, lotId = "L", over: Partial<WalletEvent> = {}): WalletEvent => ({
  id, accountId: "acct", kind, asset: "credits", partitionId: "main", restriction: [], amount, lotId, occurredAt: NOW, ...over,
})

const codeOf = (have: WalletEvent[], events: WalletEvent[]): string | undefined => {
  try {
    assertCommitGuard(have, events, NOW)
    return undefined
  } catch (e) {
    expect(e).toBeInstanceOf(CommitGuardError)
    return (e as CommitGuardError).code
  }
}

describe("assertCommitGuard", () => {
  const minted = [ev("m", "mint", 100)]

  it("accepts a write that keeps every lot within its bounds", () => {
    expect(codeOf(minted, [ev("b", "burn", 100)])).toBeUndefined()
    expect(codeOf([], [])).toBeUndefined()
  })

  it("refuses an event id the journal has, and one the write repeats", () => {
    expect(codeOf(minted, [ev("m", "burn", 1)])).toBe("duplicate_event")
    expect(codeOf(minted, [ev("b", "burn", 1), ev("b", "burn", 1)])).toBe("duplicate_event")
  })

  it("refuses a second lot-creating event on a lot (STORE-MINT-ONCE), in the journal or in the write", () => {
    expect(codeOf(minted, [ev("m2", "mint", 5)])).toBe("lot_exists")
    expect(codeOf([], [ev("m1", "mint", 5), ev("m2", "convert_in", 5)])).toBe("lot_exists")
  })

  it("refuses a repay past zero, or on a lot that is not short", () => {
    const short = [ev("m", "mint", 0, "S", { floor: -100 }), ev("b", "burn", 50, "S")]
    expect(codeOf(short, [ev("r", "repay", 50, "S")])).toBeUndefined()
    expect(codeOf(short, [ev("r", "repay", 51, "S")])).toBe("repay")
    expect(codeOf(minted, [ev("r", "repay", 1)])).toBe("repay")
  })

  it("refuses a draw under the floor, whatever the floor", () => {
    expect(codeOf(minted, [ev("b", "burn", 101)])).toBe("overdraw")
    expect(codeOf([ev("m", "mint", 0, "S", { floor: -100 })], [ev("b", "burn", 101, "S")])).toBe("overdraw")
    expect(codeOf([ev("m", "mint", 0, "U", { floor: null })], [ev("b", "burn", 10_000, "U")])).toBeUndefined()
  })

  it("judges each event in order, not the net of the write", () => {
    const held = [...minted, ev("r", "reserve", 100, "L", { correlationId: "h" })]
    // burn then release: the net is fine, the state after the burn is not
    expect(codeOf(held, [ev("b", "burn", 100), ev("rel", "release", 100, "L", { correlationId: "h" })])).toBe("overdraw")
    expect(codeOf(held, [ev("rel", "release", 100, "L", { correlationId: "h" }), ev("b", "burn", 100)])).toBeUndefined()
  })

  it("names the event and the lot that broke the clause", () => {
    try {
      assertCommitGuard(minted, [ev("ok", "burn", 10), ev("bad", "burn", 91)], NOW)
      expect.unreachable()
    } catch (e) {
      expect(e).toMatchObject({ code: "overdraw", eventId: "bad", lotId: "L", message: "overdraw on lot L" })
    }
  })
})
