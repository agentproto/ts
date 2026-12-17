import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { DEFAULT_CATALOG_SOURCE_URL } from "../apps/catalog.js"
import { FIRST_PARTY_CATALOG_ENTRIES } from "../first-party-catalog.js"
import { renderFirstPartyCatalogTs } from "../first-party-catalog-gen.js"

const SOURCE_URL = new URL("../first-party-catalog.ts", import.meta.url)

describe("embedded first-party catalog", () => {
  it("is exactly what the sync script renders from its entries", async () => {
    const file = await readFile(SOURCE_URL, "utf8")
    expect(file).toBe(renderFirstPartyCatalogTs(FIRST_PARTY_CATALOG_ENTRIES))
  })

  it("lists the same ids and versions as the published catalog", async (ctx) => {
    if (process.env.AGENTPROTO_CATALOG_FRESHNESS !== "1") {
      ctx.skip("live catalog freshness runs in the Catalog Sync job")
      return
    }
    const res = await fetch(DEFAULT_CATALOG_SOURCE_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    })
    expect(res.ok, `published catalog returned HTTP ${res.status}`).toBe(true)
    const doc = (await res.json()) as { entries?: Array<{ appId?: unknown; version?: unknown }> }
    expect(Array.isArray(doc.entries), "published catalog has no entries array").toBe(true)

    const shape = (entries: ReadonlyArray<{ appId?: unknown; version?: unknown }>) =>
      entries
        .map(e => ({ appId: e.appId, version: e.version }))
        .sort((a, b) => String(a.appId).localeCompare(String(b.appId)))
    expect(shape(FIRST_PARTY_CATALOG_ENTRIES)).toEqual(shape(doc.entries ?? []))
  }, 20_000)
})
