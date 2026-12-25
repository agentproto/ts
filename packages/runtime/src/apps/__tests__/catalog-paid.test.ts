import { generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
  AppCatalogEntrySchema,
  AppCatalogShowcaseSchema,
  createRemoteCatalogClient,
  paidEntryProblems,
} from "../catalog.js"

const spki = () =>
  generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64")

const source = {
  kind: "agentapp" as const,
  url: "https://example.test/app-1.0.0.agentapp",
  sha256: "a".repeat(64),
  version: "1.0.0",
}
const paid = {
  appId: "@acme/app",
  source,
  entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
  releasedAt: "2026-12-01",
}
const showcase = {
  appId: "@acme/app",
  entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
  publisherCatalogUrl: "https://shop.example.test/catalog.json",
}

function client(docs: Record<string, unknown>) {
  return createRemoteCatalogClient({
    fetchImpl: (async (url: string) => ({ ok: true, status: 200, json: async () => docs[url] })) as unknown as typeof fetch,
  })
}

describe("paid entries", () => {
  it("reads an entry with its entitlement, purchase address and release date", () => {
    const parsed = AppCatalogEntrySchema.parse(paid)
    expect(parsed.entitlement).toEqual(paid.entitlement)
    expect(parsed.releasedAt).toBe("2026-12-01")
  })

  it("reads a free entry exactly as before", () => {
    const free = { appId: "@acme/free", source, license: { kind: "free" } }
    expect(AppCatalogEntrySchema.parse(free)).toEqual(free)
  })

  it.each([
    ["http://shop.example.test/buy"],
    ["not a url"],
    ["https://trusted.example@evil.example/"],
    ["https://user:pw@shop.example.test/buy"],
    ["https://shop.example.test\\evil.example/"],
  ])("refuses the purchase address %s", purchaseUrl => {
    expect(AppCatalogEntrySchema.safeParse({ ...paid, entitlement: { required: true, purchaseUrl } }).success).toBe(false)
  })

  it("reads the purchase address in its normalised form", () => {
    const parsed = AppCatalogEntrySchema.parse({ ...paid, entitlement: { required: true, purchaseUrl: "https://SHOP.Example.test" } })
    expect(parsed.entitlement?.purchaseUrl).toBe("https://shop.example.test/")
  })

  it("keeps the schema shape-only for a paid entry without a release date, and reports it for verification", () => {
    const { releasedAt: _d, ...noDate } = paid
    expect(AppCatalogEntrySchema.safeParse(noDate).success).toBe(true)
    expect(paidEntryProblems(noDate)).toHaveLength(1)
    expect(paidEntryProblems(paid)).toEqual([])
    expect(paidEntryProblems({ appId: "@acme/free" })).toEqual([])
  })
})

describe("showcases", () => {
  it("an entry schema without `source` rejects a showcase (what a daemon before this change does)", () => {
    expect(AppCatalogEntrySchema.safeParse(showcase).success).toBe(false)
    expect(AppCatalogShowcaseSchema.safeParse(showcase).success).toBe(true)
  })

  it.each([["https://trusted.example@evil.example/"], ["https://a.example.test\\b"], ["http://a.example.test/"]])(
    "refuses the publisher catalog address %s",
    publisherCatalogUrl => {
      expect(AppCatalogShowcaseSchema.safeParse({ ...showcase, publisherCatalogUrl }).success).toBe(false)
    },
  )

  it("reads the publisher catalog address in its normalised form", () => {
    expect(AppCatalogShowcaseSchema.parse({ ...showcase, publisherCatalogUrl: "https://SHOP.example.test" }).publisherCatalogUrl).toBe(
      "https://shop.example.test/",
    )
  })

  it("needs the publisher catalog address", () => {
    const { publisherCatalogUrl: _u, ...bare } = showcase
    expect(AppCatalogShowcaseSchema.safeParse(bare).success).toBe(false)
  })

  it("is returned apart from the installable entries", async () => {
    const url = "https://a.example.test/apps.json"
    const res = await client({ [url]: { entries: [paid, showcase] } }).fetchSources([{ url }])
    expect(res.entries.map(e => e.appId)).toEqual(["@acme/app"])
    expect(res.entries[0]?.source).toBeDefined()
    expect(res.bySource[0]?.showcases).toEqual([showcase])
    expect(res.warnings).toEqual([])
  })

  it("an entry with neither a source nor a showcase shape is still skipped with a warning", async () => {
    const url = "https://a.example.test/apps.json"
    const res = await client({ [url]: { entries: [{ appId: "@acme/x" }] } }).fetchSources([{ url }])
    expect(res.bySource[0]?.showcases).toEqual([])
    expect(res.warnings[0]).toContain("entries[0] invalid")
  })
})

describe("catalog keys", () => {
  it("announces keys per source, never mixed with another source's", async () => {
    const a = "https://a.example.test/apps.json"
    const b = "https://b.example.test/apps.json"
    const keyA = { keyId: "a-1", publicKey: spki() }
    const keyB = { keyId: "b-1", publicKey: spki() }
    const res = await client({
      [a]: { entries: [], keys: [keyA], latestCoveredUrl: "https://a.example.test/latest" },
      [b]: { entries: [{ ...paid, appId: "@other/app" }], keys: [keyB] },
    }).fetchSources([{ url: a }, { url: b }])
    expect(res.bySource.map(s => [s.url, s.catalogUrl, s.keys])).toEqual([
      [a, a, [keyA]],
      [b, b, [keyB]],
    ])
    expect(res.bySource[0]?.latestCoveredUrl).toBe("https://a.example.test/latest")
    expect(res.bySource[1]?.latestCoveredUrl).toBeUndefined()
    // No merged key list exists on the result.
    expect(Object.keys(res).sort()).toEqual(["bySource", "entries", "warnings"])
  })

  it("drops a malformed key with a warning and keeps the catalog", async () => {
    const url = "https://a.example.test/apps.json"
    const good = { keyId: "k1", publicKey: spki() }
    const res = await client({
      [url]: {
        entries: [paid],
        keys: [good, { keyId: "k2", publicKey: "AAAA" }, { publicKey: spki() }, "oops"],
        latestCoveredUrl: "http://insecure.example.test/",
      },
    }).fetchSources([{ url }])
    expect(res.entries).toHaveLength(1)
    expect(res.bySource[0]?.keys).toEqual([good])
    expect(res.bySource[0]?.latestCoveredUrl).toBeUndefined()
    expect(res.warnings).toHaveLength(4)
  })

  it("keeps one key when a keyId is announced twice with the same key", async () => {
    const url = "https://a.example.test/apps.json"
    const key = { keyId: "k1", publicKey: spki() }
    const res = await client({ [url]: { entries: [], keys: [key, { ...key }] } }).fetchSources([{ url }])
    expect(res.bySource[0]?.keys).toEqual([key])
    expect(res.warnings).toEqual([])
  })

  it("drops every key of a keyId announced with different keys, and warns", async () => {
    const url = "https://a.example.test/apps.json"
    const other = { keyId: "k2", publicKey: spki() }
    const res = await client({
      [url]: { entries: [], keys: [{ keyId: "k1", publicKey: spki() }, other, { keyId: "k1", publicKey: spki() }] },
    }).fetchSources([{ url }])
    expect(res.bySource[0]?.keys).toEqual([other])
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings[0]).toContain('"k1"')
  })

  it("a catalog without keys has none", async () => {
    const url = "https://a.example.test/apps.json"
    const res = await client({ [url]: { entries: [paid] } }).fetchSources([{ url }])
    expect(res.bySource[0]?.keys).toEqual([])
    expect(res.warnings).toEqual([])
  })
})
