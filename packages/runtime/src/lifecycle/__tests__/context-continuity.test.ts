import { describe, it, expect } from "vitest"
import {
  CONTEXT_CONTINUITY_DEFAULTS,
  computeContextContinuityStatus,
  computeContextPct,
  contextContinuityNextAction,
  contextContinuityStateForPct,
  describeBandLayers,
  isContextContinuityHardStopped,
  layerContextSettings,
  resolveContextContinuityPolicy,
  validateContextContinuityPolicy,
  type ContextContinuityPolicy,
} from "../context-continuity.js"

describe("validateContextContinuityPolicy", () => {
  it("accepts the built-in defaults", () => {
    const result = validateContextContinuityPolicy(CONTEXT_CONTINUITY_DEFAULTS)
    expect(result.ok).toBe(true)
  })

  it("accepts a fully-specified valid policy", () => {
    const result = validateContextContinuityPolicy({
      mode: "auto",
      warnAtPct: 50,
      compactAtPct: 60,
      continueFreshAtPct: 70,
      hardStopAtPct: 80,
    })
    expect(result.ok).toBe(true)
  })

  it("rejects warnAtPct >= compactAtPct", () => {
    const result = validateContextContinuityPolicy({ warnAtPct: 65, compactAtPct: 65 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("warnAtPct")
  })

  it("rejects compactAtPct >= continueFreshAtPct", () => {
    const result = validateContextContinuityPolicy({ compactAtPct: 75, continueFreshAtPct: 75 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("compactAtPct")
  })

  it("rejects continueFreshAtPct >= hardStopAtPct", () => {
    const result = validateContextContinuityPolicy({ continueFreshAtPct: 90, hardStopAtPct: 90 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("continueFreshAtPct")
  })

  it("rejects percentages outside 0-100", () => {
    expect(validateContextContinuityPolicy({ warnAtPct: -1 }).ok).toBe(false)
    expect(validateContextContinuityPolicy({ warnAtPct: 101 }).ok).toBe(false)
    expect(validateContextContinuityPolicy({ warnAtPct: 55.5 }).ok).toBe(false)
  })
})

describe("resolveContextContinuityPolicy", () => {
  it("fills safe defaults when nothing is supplied", () => {
    const resolved = resolveContextContinuityPolicy(undefined, undefined, undefined, undefined)
    expect(resolved).toEqual(CONTEXT_CONTINUITY_DEFAULTS)
  })

  it("merges global → harness → session override", () => {
    const global: ContextContinuityPolicy = { mode: "manual", warnAtPct: 50 }
    const harness: ContextContinuityPolicy = { compactAtPct: 60 }
    const session: ContextContinuityPolicy = { hardStopAtPct: 85 }
    const resolved = resolveContextContinuityPolicy(global, harness, undefined, session)
    expect(resolved.mode).toBe("manual")
    expect(resolved.warnAtPct).toBe(50)
    expect(resolved.compactAtPct).toBe(60)
    expect(resolved.continueFreshAtPct).toBe(CONTEXT_CONTINUITY_DEFAULTS.continueFreshAtPct)
    expect(resolved.hardStopAtPct).toBe(85)
  })

  it("session override wins over all lower layers", () => {
    const resolved = resolveContextContinuityPolicy(
      { mode: "manual" },
      { mode: "ask" },
      { mode: "auto" },
      { mode: "manual" },
    )
    expect(resolved.mode).toBe("manual")
  })

  it("throws on invalid combined policy", () => {
    expect(() =>
      resolveContextContinuityPolicy(undefined, undefined, undefined, { warnAtPct: 90 })
    ).toThrow(/Invalid context continuity policy/)
  })

  it("merges compactHandoffTurn, defaulting to undefined (off) at every layer", () => {
    expect(
      resolveContextContinuityPolicy(undefined, undefined, undefined, undefined).compactHandoffTurn
    ).toBeUndefined()
    expect(
      resolveContextContinuityPolicy(undefined, { compactHandoffTurn: true }, undefined, undefined)
        .compactHandoffTurn
    ).toBe(true)
    // A higher layer's explicit false overrides a lower layer's true.
    expect(
      resolveContextContinuityPolicy(
        { compactHandoffTurn: true },
        undefined,
        undefined,
        { compactHandoffTurn: false },
      ).compactHandoffTurn
    ).toBe(false)
  })
})

describe("computeContextPct", () => {
  it("returns null when size is unknown", () => {
    expect(computeContextPct(undefined, 100)).toBeNull()
  })

  it("returns null when used is unknown", () => {
    expect(computeContextPct(1000, undefined)).toBeNull()
  })

  it("computes the percentage and rounds", () => {
    expect(computeContextPct(1000, 550)).toBe(55)
    expect(computeContextPct(1000, 555)).toBe(56)
  })

  // Regression: an adapter with no real context-window figure (e.g. pi's
  // historical bug, adapters/pi/src/pi-events.ts) can report the exact same
  // number for both fields. That's indistinguishable from "unknown" — never
  // a real 100% — so the rail must not act on it (sess_e9edfc55: this
  // pinned contextPct at 100% and hard-stopped a healthy session on turn 1).
  it("returns null when contextSize === contextUsed (degenerate, indistinguishable from unknown)", () => {
    expect(computeContextPct(9009, 9009)).toBeNull()
    expect(computeContextPct(1, 1)).toBeNull()
  })

  it("still computes a real percentage when used is merely close to, but not equal to, size", () => {
    expect(computeContextPct(9009, 9008)).toBe(100)
  })

  it("falls back to the catalog window when the adapter reports no usable size", () => {
    // claude-sonnet-4-6 has a 1M context window in the embedded catalog.
    expect(computeContextPct(undefined, 140_000, "claude-sonnet-4-6")).toBe(14)
    expect(computeContextPct(0, 140_000, "claude-sonnet-4-6")).toBe(14)
    expect(computeContextPct(-1, 140_000, "claude-sonnet-4-6")).toBe(14)
  })

  it("keeps the percentage unknown when size is missing and model is unknown to the catalog", () => {
    expect(computeContextPct(undefined, 140_000, "totally-unknown-model")).toBeNull()
    expect(computeContextPct(0, 140_000, "totally-unknown-model")).toBeNull()
  })

  it("uses the catalog window for % scale when the adapter size is smaller by factor > 1.5 (keeps adapter size as upper bound)", () => {
    // adapter says 400k, catalog says 1M for claude-sonnet-4-6 => factor 2.5
    expect(computeContextPct(400_000, 200_000, "claude-sonnet-4-6")).toBe(20)
    // usage above the adapter cap reports full so the continuity floor stays reachable
    expect(computeContextPct(400_000, 500_000, "claude-sonnet-4-6")).toBe(100)
    // ambiguity guard still applies when size == used (indistinguishable from unknown)
    expect(computeContextPct(400_000, 400_000, "claude-sonnet-4-6")).toBeNull()
  })

  it("keeps the adapter size when the catalog window is not larger by factor > 1.5", () => {
    // adapter 800k, catalog 1M => factor 1.25, keep adapter
    expect(computeContextPct(800_000, 400_000, "claude-sonnet-4-6")).toBe(50)
  })

  it("resolves catalog window from provider/model ids", () => {
    expect(computeContextPct(undefined, 140_000, "anthropic/claude-sonnet-4-6")).toBe(14)
  })
})

describe("contextContinuityStateForPct", () => {
  const thresholds = {
    warnAtPct: 55,
    compactAtPct: 65,
    continueFreshAtPct: 75,
    hardStopAtPct: 90,
  }

  it("returns ok below warn", () => expect(contextContinuityStateForPct(54, thresholds)).toBe("ok"))
  it("returns warn at warn threshold", () => expect(contextContinuityStateForPct(55, thresholds)).toBe("warn"))
  it("returns compact at compact threshold", () =>
    expect(contextContinuityStateForPct(65, thresholds)).toBe("compact"))
  it("returns continue-fresh at continue threshold", () =>
    expect(contextContinuityStateForPct(75, thresholds)).toBe("continue-fresh"))
  it("returns hard-stop at hard-stop threshold", () =>
    expect(contextContinuityStateForPct(90, thresholds)).toBe("hard-stop"))
})

describe("contextContinuityNextAction", () => {
  it("manual mode only acts on hard-stop", () => {
    expect(contextContinuityNextAction("ok", "manual")).toBe("none")
    expect(contextContinuityNextAction("warn", "manual")).toBe("none")
    expect(contextContinuityNextAction("compact", "manual")).toBe("none")
    expect(contextContinuityNextAction("continue-fresh", "manual")).toBe("none")
    expect(contextContinuityNextAction("hard-stop", "manual")).toBe("hard-stop")
  })

  it("ask mode surfaces warnings and asks at action thresholds", () => {
    expect(contextContinuityNextAction("ok", "ask")).toBe("none")
    expect(contextContinuityNextAction("warn", "ask")).toBe("warn")
    expect(contextContinuityNextAction("compact", "ask")).toBe("ask")
    expect(contextContinuityNextAction("continue-fresh", "ask")).toBe("ask")
    expect(contextContinuityNextAction("hard-stop", "ask")).toBe("hard-stop")
  })

  it("auto mode compacts and continues fresh", () => {
    expect(contextContinuityNextAction("ok", "auto")).toBe("none")
    expect(contextContinuityNextAction("warn", "auto")).toBe("warn")
    expect(contextContinuityNextAction("compact", "auto")).toBe("compact")
    expect(contextContinuityNextAction("continue-fresh", "auto")).toBe("continue-fresh")
    expect(contextContinuityNextAction("hard-stop", "auto")).toBe("hard-stop")
  })
})

describe("computeContextContinuityStatus", () => {
  const policy = CONTEXT_CONTINUITY_DEFAULTS

  it("reports unknown when no context telemetry exists", () => {
    const status = computeContextContinuityStatus("sess_1", policy, undefined, undefined)
    expect(status.contextPct).toBeNull()
    expect(status.state).toBe("ok")
    expect(status.nextThresholdDelta).toBeNull()
  })

  it("reports warn at 55%", () => {
    const status = computeContextContinuityStatus("sess_1", policy, 1000, 550)
    expect(status.contextPct).toBe(55)
    expect(status.state).toBe("warn")
    expect(status.nextAction).toBe("warn")
    expect(status.nextThresholdDelta).toBe(10)
  })

  it("reports compact at 65%", () => {
    const status = computeContextContinuityStatus("sess_1", policy, 1000, 650)
    expect(status.state).toBe("compact")
    expect(status.nextAction).toBe("ask")
  })

  it("reports continue-fresh at 75%", () => {
    const status = computeContextContinuityStatus("sess_1", policy, 1000, 750)
    expect(status.state).toBe("continue-fresh")
    expect(status.nextAction).toBe("ask")
  })

  it("reports hard-stop at 90%", () => {
    const status = computeContextContinuityStatus("sess_1", policy, 1000, 900)
    expect(status.state).toBe("hard-stop")
    expect(status.nextAction).toBe("hard-stop")
    expect(status.nextThresholdDelta).toBeNull()
  })

  // Regression for sess_e9edfc55 (pi adapter, moonshotai/kimi-k2.5): the
  // adapter's contextSize/contextUsed were both 9009 (its per-turn token
  // total, echoed into both fields for lack of a real window figure). The
  // rail must treat that as unknown and take no action — not hard-stop a
  // session on its very first turn.
  it("takes no rail action when contextSize === contextUsed (the pi turn-1 bug)", () => {
    const status = computeContextContinuityStatus("sess_e9edfc55", policy, 9009, 9009)
    expect(status.contextPct).toBeNull()
    expect(status.state).toBe("ok")
    expect(status.nextAction).toBe("none")
    expect(isContextContinuityHardStopped(status.contextPct, policy)).toBe(false)
  })

  it("does not flag autocompact for 200k used on a 1M window (default threshold scales)", () => {
    const status = computeContextContinuityStatus("sess_1m", policy, 1_000_000, 200_000)
    expect(status.autoCompactAtTokens).toBe(550_000)
    expect(status.autoCompactAboveThreshold).toBe(false)
  })

  it("flags autocompact at 55% of a 1M window", () => {
    const status = computeContextContinuityStatus("sess_1m", policy, 1_000_000, 550_000)
    expect(status.autoCompactAboveThreshold).toBe(true)
  })

  it("uses a relative proportion on a 200k window (no fixed 150k floor)", () => {
    // 55% of 200k = 110k
    const below = computeContextContinuityStatus("sess_200k", policy, 200_000, 109_000)
    expect(below.autoCompactAtTokens).toBe(110_000)
    expect(below.autoCompactAboveThreshold).toBe(false)
    expect(computeContextContinuityStatus("sess_200k", policy, 200_000, 110_000).autoCompactAboveThreshold).toBe(true)
  })

  it("honours an explicit absolute threshold regardless of window size", () => {
    const explicit = resolveContextContinuityPolicy(undefined, undefined, undefined, {
      autoCompactAtTokens: 150_000,
    })
    const status = computeContextContinuityStatus("sess_1m", explicit, 1_000_000, 200_000)
    expect(status.autoCompactAtTokens).toBe(150_000)
    expect(status.autoCompactAboveThreshold).toBe(true)
  })

  it("propagates autoCompactEnabled/atPct/minPct through policy layers", () => {
    const resolved = resolveContextContinuityPolicy(
      { autoCompactEnabled: true, autoCompactAtPct: 80, autoCompactMinPct: 10 },
      undefined,
      { autoCompactAtPct: 90 },
      { autoCompactEnabled: false },
    )
    expect(resolved.autoCompactEnabled).toBe(false)
    expect(resolved.autoCompactAtPct).toBe(90)
    expect(resolved.autoCompactMinPct).toBe(10)
  })

  it("keeps 0 (disabled) on a 1M window", () => {
    const off = resolveContextContinuityPolicy(undefined, undefined, undefined, { autoCompactAtTokens: 0 })
    expect(computeContextContinuityStatus("sess_1m", off, 1_000_000, 900_000).autoCompactAboveThreshold).toBe(false)
  })

  it("takes no rail action when contextSize is entirely absent", () => {
    const status = computeContextContinuityStatus("sess_1", policy, undefined, 500)
    expect(status.nextAction).toBe("none")
    expect(isContextContinuityHardStopped(status.contextPct, policy)).toBe(false)
  })
})

describe("layerContextSettings", () => {
  it("returns undefined when no layer is given", () => {
    expect(layerContextSettings()).toBeUndefined()
    expect(layerContextSettings(undefined, undefined)).toBeUndefined()
  })

  it("returns a copy of a single layer", () => {
    const layer: ContextContinuityPolicy = { mode: "auto", warnAtPct: 50 }
    const out = layerContextSettings(layer)
    expect(out).toEqual(layer)
    expect(out).not.toBe(layer)
  })

  it("later layers win per key, and an undefined key or layer is skipped", () => {
    const out = layerContextSettings(
      { mode: "manual", warnAtPct: 40, hardStopAtPct: 95 },
      undefined,
      { mode: "auto", hardStopAtPct: undefined, compactAtPct: 60 },
    )
    expect(out).toEqual({
      mode: "auto",
      warnAtPct: 40,
      hardStopAtPct: 95,
      compactAtPct: 60,
    })
  })
})

describe("describeBandLayers", () => {
  it("names each layer that sets a percent band, with its values, lowest layer first", () => {
    expect(
      describeBandLayers([
        { name: "daemon defaults", block: { warnAtPct: 70, hardStopAtPct: 95, autoCompactAtTokens: 0 } },
        { name: "adapter mock", block: undefined },
        { name: "request", block: { warnAtPct: 80 } },
      ]),
    ).toBe("daemon defaults sets warnAtPct=70, hardStopAtPct=95; request sets warnAtPct=80")
  })

  it("says so when no layer sets a percent band", () => {
    expect(describeBandLayers([{ name: "request", block: { autoCompactAtTokens: 1000 } }])).toBe(
      "no layer sets a percent band",
    )
  })
})

describe("coldWakeGuard settings", () => {
  it("validates mode, atPct and idleMinutes", () => {
    expect(validateContextContinuityPolicy({ coldWakeGuard: { mode: "auto", atPct: 50, idleMinutes: 60 } }).ok).toBe(true)
    expect(validateContextContinuityPolicy({ coldWakeGuard: {} }).ok).toBe(true)
    const badMode = validateContextContinuityPolicy({ coldWakeGuard: { mode: "on" as never } })
    expect(badMode.ok).toBe(false)
    if (!badMode.ok) expect(badMode.reason).toContain("coldWakeGuard.mode")
    const badPct = validateContextContinuityPolicy({ coldWakeGuard: { atPct: 120 } })
    expect(badPct.ok).toBe(false)
    if (!badPct.ok) expect(badPct.reason).toContain("coldWakeGuard.atPct")
    const badIdle = validateContextContinuityPolicy({ coldWakeGuard: { idleMinutes: -1 } })
    expect(badIdle.ok).toBe(false)
    if (!badIdle.ok) expect(badIdle.reason).toContain("coldWakeGuard.idleMinutes")
  })

  it("resolve merges the guard per key across layers and leaves it unset by default", () => {
    expect(resolveContextContinuityPolicy(undefined, undefined, undefined, undefined).coldWakeGuard).toBeUndefined()
    const resolved = resolveContextContinuityPolicy(
      { coldWakeGuard: { atPct: 70, idleMinutes: 30 } },
      undefined,
      undefined,
      { coldWakeGuard: { mode: "auto" } },
    )
    expect(resolved.coldWakeGuard).toEqual({ mode: "auto", atPct: 70, idleMinutes: 30 })
  })

  it("resolve keeps a lower layer's guard field when a higher layer sets it to undefined", () => {
    const resolved = resolveContextContinuityPolicy(
      { coldWakeGuard: { mode: "auto", atPct: 70 } },
      undefined,
      undefined,
      { coldWakeGuard: { mode: undefined, atPct: undefined, idleMinutes: 10 } },
    )
    expect(resolved.coldWakeGuard).toEqual({ mode: "auto", atPct: 70, idleMinutes: 10 })
  })

  it("layerContextSettings keeps a lower layer's guard keys when a higher layer sets only mode", () => {
    const layered = layerContextSettings(
      { coldWakeGuard: { atPct: 80, idleMinutes: 45 } },
      { coldWakeGuard: { mode: "auto", atPct: undefined } },
    )
    expect(layered?.coldWakeGuard).toEqual({ mode: "auto", atPct: 80, idleMinutes: 45 })
    expect(layerContextSettings({ coldWakeGuard: { mode: "auto" } }, { warnAtPct: 40 })?.coldWakeGuard).toEqual({
      mode: "auto",
    })
  })
})
