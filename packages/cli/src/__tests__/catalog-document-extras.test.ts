/**
 * `readShowcase` / `readBaseShowcase` (`catalog-document-extras.ts`): a showcase
 * file received to publish is written as the schema read it; a showcase of the
 * base is carried as it was written.
 */

import { describe, expect, it } from "vitest"

import { readBaseShowcase, readShowcase } from "../catalog-document-extras.js"

const written = {
  appId: "@acme/reports",
  publisherCatalogUrl: "https://SHOP.example.test/catalog.json",
  entitlement: { required: true, purchaseUrl: "https://SHOP.example.test/buy" },
}

describe("readShowcase (a showcase file received to publish)", () => {
  it("returns what the schema read: the addresses are normalised", () => {
    expect(readShowcase(written, "entry x")).toEqual({
      appId: "@acme/reports",
      publisherCatalogUrl: "https://shop.example.test/catalog.json",
      entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
    })
  })

  it.each([
    ["a member of the showcase", { ...written, secret: "x" }, /secret/],
    ["a member of the entitlement", { ...written, entitlement: { ...written.entitlement, extra: 1 } }, /extra/],
  ])("refuses %s the schema does not know, and names it", (_name, raw, message) => {
    expect(() => readShowcase(raw, "entry x")).toThrow(message)
  })

  it("still refuses a showcase the schema refuses", () => {
    expect(() => readShowcase({ appId: "@acme/reports" }, "entry x")).toThrow(/entry x invalid/)
  })
})

describe("readBaseShowcase (a showcase of the base)", () => {
  it("is carried as it was written, unknown members and addresses untouched", () => {
    const raw = { ...written, note: "kept" }
    expect(readBaseShowcase(raw, "base entries[0]")).toBe(raw)
  })

  it("still refuses a showcase the schema refuses", () => {
    expect(() => readBaseShowcase({ appId: "@acme/reports" }, "base entries[0]")).toThrow(/base entries\[0\] invalid/)
  })
})
