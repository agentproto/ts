import { describe, expect, it } from "vitest"

import { findConfigKey } from "../../config/config-schema.js"

describe("approvals.linkAnswerBots", () => {
  it("is a list of aliases, read at boot, that no daemon call writes", () => {
    const key = findConfigKey("approvals.linkAnswerBots")!
    expect(key).toMatchObject({ apply: "restart", writable: false })
    expect(key.schema.safeParse(["second"]).success).toBe(true)
    for (const bad of [5, "second", [""], [7]]) expect(key.schema.safeParse(bad).success).toBe(false)
  })
})
