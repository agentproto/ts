import { describe, expect, it } from "vitest"
import {
  UNKNOWN_PAIRING_AFTER,
  nextHandshakeTimeoutStreak,
  shouldSuggestUnknownPairing,
} from "../lib/pair"
import { statusText } from "../lib/status-text"

const timeout = { state: "offline" as const, error: { code: "handshake_timeout" } }

describe("consecutive handshake timeouts", () => {
  it("counts three timeouts, ignoring the connecting step between attempts", () => {
    let streak = 0
    for (let i = 1; i <= UNKNOWN_PAIRING_AFTER; i++) {
      streak = nextHandshakeTimeoutStreak(streak, { state: "connecting" })
      expect(shouldSuggestUnknownPairing(streak, "handshake_timeout")).toBe(false)
      streak = nextHandshakeTimeoutStreak(streak, timeout)
      expect(streak).toBe(i)
    }
    expect(shouldSuggestUnknownPairing(streak, "handshake_timeout")).toBe(true)
  })

  it("does not suggest an unknown pairing before the threshold", () => {
    expect(UNKNOWN_PAIRING_AFTER).toBe(3)
    expect(shouldSuggestUnknownPairing(2, "handshake_timeout")).toBe(false)
  })

  it("resets on a successful connection", () => {
    const streak = nextHandshakeTimeoutStreak(2, timeout)
    expect(streak).toBe(3)
    expect(nextHandshakeTimeoutStreak(streak, { state: "open" })).toBe(0)
  })

  it("a dial failure breaks the timeout streak", () => {
    const streak = nextHandshakeTimeoutStreak(2, timeout)
    expect(streak).toBe(3)
    expect(nextHandshakeTimeoutStreak(streak, { state: "offline", error: { code: "offline" } })).toBe(0)
    expect(shouldSuggestUnknownPairing(0, "handshake_timeout")).toBe(false)
  })

  it("only suggests for the handshake timeout error", () => {
    expect(shouldSuggestUnknownPairing(3, "offline")).toBe(false)
    expect(shouldSuggestUnknownPairing(3, undefined)).toBe(false)
  })
})

describe("offline status copy", () => {
  it("plainly names the unknown-pairing possibility and offers the three actions in English", () => {
    const offline = statusText("en").offline
    expect(offline.unknownPairing).toContain("computer may be off")
    expect(offline.unknownPairing).toContain("may no longer know this pairing")
    expect(offline.retryNow).toBe("Retry now")
    expect(offline.pairAgain).toBe("Pair again")
    expect(offline.forgetComputer).toBe("Forget this computer")
    expect(offline.forgetConfirm("my computer")).toContain("my computer")
    expect(offline.forgetConfirmButton).toBe("Forget this computer")
    expect(offline.cancel).toBe("Cancel")
  })

  it("has the same hint and actions in French", () => {
    const offline = statusText("fr").offline
    expect(offline.unknownPairing).toContain("ordinateur")
    expect(offline.unknownPairing).toContain("appairage")
    expect(offline.retryNow).toBe("Réessayer maintenant")
    expect(offline.pairAgain).toBe("Relier à nouveau")
    expect(offline.forgetComputer).toBe("Oublier cet ordinateur")
    expect(offline.forgetConfirm("mon ordinateur")).toContain("mon ordinateur")
    expect(offline.cancel).toBe("Annuler")
  })
})
