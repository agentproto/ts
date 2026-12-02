import { describe, expect, it } from "vitest"
import { resolveSemanticTurnEnd } from "../semantic-turn-end-config.js"
import { VoiceConfigError } from "../config-error.js"

describe("resolveSemanticTurnEnd", () => {
  it("returns null when absent", () => {
    expect(resolveSemanticTurnEnd(undefined)).toBeNull()
    expect(resolveSemanticTurnEnd(null)).toBeNull()
  })

  it("returns null in silence mode", () => {
    expect(resolveSemanticTurnEnd({ mode: "silence" })).toBeNull()
  })

  it("resolves semantic defaults and the fallback language", () => {
    const r = resolveSemanticTurnEnd({ mode: "semantic" }, { lang: "fr" })!
    expect(r.lang).toBe("fr")
    expect(r.vadSilenceMs).toBe(600)
    expect(r.estimator).toEqual({})
    expect(r.hold).toEqual({})
  })

  it("passes tuning overrides through", () => {
    const r = resolveSemanticTurnEnd(
      { mode: "semantic", vadMs: 700, lang: "en", openMs: 3000, shortWords: 10 },
      { where: "engines.x.turnEnd" },
    )!
    expect(r.vadSilenceMs).toBe(700)
    expect(r.lang).toBe("en")
    expect(r.estimator).toEqual({ openMs: 3000, shortWords: 10 })
  })

  it("resolves the reply-hold overrides", () => {
    const r = resolveSemanticTurnEnd({
      mode: "semantic",
      transcriptTimeoutMs: 2500,
      maxHoldMs: 5000,
    })!
    expect(r.hold).toEqual({ transcriptTimeoutMs: 2500, maxHoldMs: 5000 })
  })

  it("rejects an unknown key", () => {
    expect(() => resolveSemanticTurnEnd({ mode: "semantic", nope: 1 })).toThrow(VoiceConfigError)
  })

  it("rejects a bad mode", () => {
    expect(() => resolveSemanticTurnEnd({ mode: "auto" as never })).toThrow(VoiceConfigError)
  })

  it("rejects a bad vadMs", () => {
    expect(() => resolveSemanticTurnEnd({ mode: "semantic", vadMs: 50 })).toThrow(VoiceConfigError)
  })
})
