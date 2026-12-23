import { describe, expect, it } from "vitest"
import { resolveEffortOption } from "../_effort-option.js"

describe("resolveEffortOption", () => {
  it("uses `effort` when the harness declares it", () => {
    expect(resolveEffortOption(["model", "effort"], "medium")).toEqual({
      id: "effort",
      value: "medium",
    })
  })

  it("uses `reasoning_effort` for codex, never an undeclared `effort`", () => {
    expect(
      resolveEffortOption(["model", "service_tier", "reasoning_effort"], "medium")
    ).toEqual({ id: "reasoning_effort", value: "medium" })
  })

  it("folds levels codex does not know onto xhigh", () => {
    expect(resolveEffortOption(["reasoning_effort"], "max")?.value).toBe("xhigh")
  })

  it("drops effort for a harness with no effort axis", () => {
    expect(resolveEffortOption(["model"], "high")).toBeUndefined()
  })
})
