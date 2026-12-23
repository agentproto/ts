import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { FIRST_PARTY_CATALOG_ENTRIES } from "../first-party-catalog.js"
import { renderFirstPartyCatalogTs } from "../first-party-catalog-gen.js"

const SOURCE_URL = new URL("../first-party-catalog.ts", import.meta.url)

describe("embedded first-party catalog", () => {
  it("is exactly what the sync script renders from its entries", async () => {
    const file = await readFile(SOURCE_URL, "utf8")
    expect(file).toBe(renderFirstPartyCatalogTs(FIRST_PARTY_CATALOG_ENTRIES))
  })
})
