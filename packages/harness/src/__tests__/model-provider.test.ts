import { describe, expect, it } from "vitest"
import { modelProvider } from "../model-provider.js"
import type { AgentCliDefinition } from "../types.js"

const define = (over: object) => ({ id: "stand-in", ...over }) as unknown as AgentCliDefinition

describe("who serves a model", () => {
  const router = define({
    provider: "router",
    models: { default: "maker/a@router", env: { router: "R", openai: "O" }, allowed: [{ id: "maker/a@router", provider: "router" }, { id: "alias/b", provider: "openai" }] },
  })
  const several = define({ models: { default: "anthropic/m", env: { anthropic: "A", openai: "O" }, allowed: ["openai/plain"] } })

  it("is what the CLI's menu says, with or without the route", () => {
    for (const model of ["maker/a", "maker/a@router"]) expect(modelProvider(router, model)).toBe("router")
    expect(modelProvider(router, "alias/b")).toBe("openai")
  })

  it("is the prefix of a model that is not in the menu, else the CLI's own provider", () => {
    for (const model of ["openai:c", "openai/c"]) expect(modelProvider(router, model)).toBe("openai")
    for (const model of ["maker/other", "other", "", undefined]) expect(modelProvider(router, model)).toBe("router")
  })

  it("is the default model's for a name without a prefix, and unknown for a prefix the CLI does not know", () => {
    for (const model of ["m", "", undefined]) expect(modelProvider(several, model)).toBe("anthropic")
    expect(modelProvider(several, "local/m")).toBeUndefined()
    expect(modelProvider(define({}), undefined)).toBeUndefined()
  })
})
