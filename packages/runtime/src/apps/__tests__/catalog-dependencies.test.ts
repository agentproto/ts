import { describe, expect, it } from "vitest"
import { AppCatalogEntrySchema } from "../catalog.js"

const base = {
  appId: "@acme/app",
  source: { kind: "agentapp" as const, url: "https://example.test/app-1.0.0.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
}

describe("AppCatalogEntrySchema dependencies", () => {
  it("keeps the dependencies of an entry", () => {
    const dependencies = [{ id: "@acme/provider", version: "^1.2" }, { id: "@acme/base", optional: true }]
    expect(AppCatalogEntrySchema.parse({ ...base, dependencies }).dependencies).toEqual(dependencies)
  })

  it("still accepts an entry without dependencies", () => {
    const parsed = AppCatalogEntrySchema.parse(base)
    expect(parsed.dependencies).toBeUndefined()
  })

  it.each([[[{ id: "" }]], [[{ version: "1" }]], [["@acme/provider"]], [[{ id: "@acme/p", optional: "yes" }]]])(
    "rejects a malformed list %j",
    (dependencies) => {
      expect(AppCatalogEntrySchema.safeParse({ ...base, dependencies }).success).toBe(false)
    },
  )
})
