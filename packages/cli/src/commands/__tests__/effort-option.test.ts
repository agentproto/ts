import { describe, expect, it } from "vitest"
import { resolveEffortOption } from "../_effort-option.js"

const CLAUDE_EFFORT = {
  id: "effort",
  enum: ["low", "medium", "high", "xhigh", "max", "ultracode"],
}
const PI_EFFORT = {
  id: "effort",
  enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
}
const HERMES_EFFORT = {
  id: "effort",
  enum: ["low", "medium", "high", "xhigh", "max"],
}
const CODEX_EFFORT = {
  id: "reasoning_effort",
  enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
}

describe("resolveEffortOption", () => {
  it("uses `effort` when the harness declares it", () => {
    expect(resolveEffortOption([{ id: "model" }, CLAUDE_EFFORT], "medium")).toEqual({
      id: "effort",
      value: "medium",
    })
  })

  it("uses `reasoning_effort` for codex, never an undeclared `effort`", () => {
    expect(
      resolveEffortOption(
        [{ id: "model" }, { id: "service_tier" }, CODEX_EFFORT],
        "medium"
      )
    ).toEqual({ id: "reasoning_effort", value: "medium" })
  })

  it("folds levels codex does not know onto xhigh", () => {
    expect(resolveEffortOption([CODEX_EFFORT], "max")?.value).toBe("xhigh")
    expect(resolveEffortOption([CODEX_EFFORT], "ultracode")?.value).toBe("xhigh")
  })

  it("folds levels a declared `effort` enum lacks onto the closest declared one", () => {
    expect(resolveEffortOption([PI_EFFORT], "max")?.value).toBe("xhigh")
    expect(resolveEffortOption([PI_EFFORT], "ultracode")?.value).toBe("xhigh")
    expect(resolveEffortOption([HERMES_EFFORT], "ultracode")?.value).toBe("max")
  })

  it("keeps a label the enum accepts and passes unknowns through to validation", () => {
    expect(resolveEffortOption([PI_EFFORT], "xhigh")?.value).toBe("xhigh")
    expect(resolveEffortOption([PI_EFFORT], "huge")?.value).toBe("huge")
  })

  it("does not clamp a declared string effort option with no enum", () => {
    expect(resolveEffortOption([{ id: "effort" }], "ultracode")?.value).toBe(
      "ultracode"
    )
  })

  it("returns undefined for a harness with no effort axis", () => {
    expect(resolveEffortOption([{ id: "model" }], "high")).toBeUndefined()
  })
})
