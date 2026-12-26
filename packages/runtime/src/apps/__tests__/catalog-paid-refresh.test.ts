import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { AppCatalogEntrySchema, AppCatalogShowcaseSchema, createRemoteCatalogClient, paidEntryProblems, paidListingProblems } from "../catalog.js"
import { sourceAnnouncements, catalogSourceListings } from "../catalog-listing.js"

const source = { kind: "agentapp" as const, url: "https://example.test/a.agentapp", sha256: "a".repeat(64), version: "1.0.0" }
const archiveSha256 = "c".repeat(64)
const entitlement = { required: true as const, purchaseUrl: "https://shop.example.test/buy" }
const paid = { appId: "@acme/app", source: { ...source, archiveSha256 }, entitlement, releasedAt: "2026-12-01" }
const url = "https://a.example.test/apps.json"

function client(doc: unknown, cacheDir?: string) {
  return createRemoteCatalogClient({
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    fetchImpl: (async () => ({ ok: true, status: 200, json: async () => doc })) as unknown as typeof fetch,
  })
}

describe("entitlementRefreshUrl", () => {
  it("is announced by a source, on its own origin", async () => {
    const res = await client({ entries: [], entitlementRefreshUrl: "https://a.example.test/refresh" }).fetchSources([{ url }])
    expect(res.bySource[0]?.entitlementRefreshUrl).toBe("https://a.example.test/refresh")
    expect(res.warnings).toEqual([])
  })

  it.each([
    ["another host", "https://evil.example.test/refresh"],
    ["a subdomain", "https://x.a.example.test/refresh"],
    ["another port", "https://a.example.test:8443/refresh"],
    ["a lookalike host", "https://a.example.test.evil.example/refresh"],
  ])("drops an address on %s, with a warning", async (_label, address) => {
    const res = await client({ entries: [], entitlementRefreshUrl: address }).fetchSources([{ url }])
    expect(res.bySource[0]?.entitlementRefreshUrl).toBeUndefined()
    expect(res.warnings).toEqual([`catalog source ${url}: entitlementRefreshUrl is not on the catalog's own origin; ignored`])
  })

  it.each([["http://a.example.test/refresh"], ["https://u:p@a.example.test/refresh"], [7], ["nonsense"]])(
    "drops %s as not an https address",
    async address => {
      const res = await client({ entries: [], entitlementRefreshUrl: address }).fetchSources([{ url }])
      expect(res.bySource[0]?.entitlementRefreshUrl).toBeUndefined()
      expect(res.warnings).toEqual([`catalog source ${url}: entitlementRefreshUrl is not an https address; ignored`])
    },
  )

  it("is never announced for a source that is not https", async () => {
    const http = "http://a.example.test/apps.json"
    const res = await client({ entries: [], entitlementRefreshUrl: "https://a.example.test/refresh" }).fetchSources([{ url: http }])
    expect(res.bySource[0]?.entitlementRefreshUrl).toBeUndefined()
  })

  it("is kept in the last good copy, and re-checked when read back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catalog-refresh-"))
    try {
      await client({ entries: [paid], entitlementRefreshUrl: "https://a.example.test/refresh" }, dir).fetchSources([{ url }])
      const down = createRemoteCatalogClient({
        cacheDir: dir,
        fetchImpl: (async () => {
          throw new Error("offline")
        }) as unknown as typeof fetch,
      })
      const res = await down.fetchSources([{ url }])
      expect(res.bySource[0]).toMatchObject({ stale: true, entitlementRefreshUrl: "https://a.example.test/refresh" })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("is reported with the source announcements, and a source with nothing else gets no block", async () => {
    const res = await client({ entries: [], entitlementRefreshUrl: "https://a.example.test/refresh" }).fetchSources([{ url }])
    const listing = catalogSourceListings([{ url, origin: "config" }], res.bySource)
    expect(sourceAnnouncements(listing)).toEqual([
      { catalogUrl: url, entitlementCatalogUrl: url, entitlementRefreshUrl: "https://a.example.test/refresh" },
    ])
    const none = await client({ entries: [] }).fetchSources([{ url }])
    expect(sourceAnnouncements(catalogSourceListings([{ url, origin: "config" }], none.bySource))).toEqual([])
  })
})

describe("entitlement listing fields", () => {
  const read = (extra: Record<string, unknown>) => AppCatalogEntrySchema.safeParse({ ...paid, entitlement: { ...entitlement, ...extra } })

  it("reads editions, fix, model and trialUrl", () => {
    const parsed = read({ editions: ["personal", "team"], fix: true, model: "subscription", trialUrl: "https://shop.example.test/trial" })
    expect(parsed.success && parsed.data.entitlement).toEqual({
      ...entitlement,
      editions: ["personal", "team"],
      fix: true,
      model: "subscription",
      trialUrl: "https://shop.example.test/trial",
    })
  })

  it("reads an entry without them exactly as before", () => {
    const parsed = read({})
    expect(parsed.success && parsed.data.entitlement).toEqual(entitlement)
  })

  it.each([
    ["no edition", { editions: [] }],
    ["a repeated edition", { editions: ["a", "a"] }],
    ["an empty edition", { editions: [""] }],
    ["an edition with a control character", { editions: ["a\nb"] }],
    ["an edition of 257 characters", { editions: ["x".repeat(257)] }],
    ["fix: false", { fix: false }],
    ["an unknown model", { model: "lifetime" }],
    ["an http trial address", { trialUrl: "http://shop.example.test/trial" }],
    ["a trial address with credentials", { trialUrl: "https://a@evil.example/" }],
  ])("refuses %s", (_label, extra) => {
    expect(read(extra).success).toBe(false)
  })

  it("reads them on a showcase too", () => {
    const parsed = AppCatalogShowcaseSchema.safeParse({
      appId: "@acme/app",
      publisherCatalogUrl: "https://shop.example.test/catalog.json",
      entitlement: { ...entitlement, model: "purchase" },
    })
    expect(parsed.success && parsed.data.entitlement?.model).toBe("purchase")
  })
})

describe("source.archiveSha256", () => {
  it("is read on an .agentapp source, in either case", () => {
    for (const value of [archiveSha256, archiveSha256.toUpperCase()]) {
      const parsed = AppCatalogEntrySchema.safeParse({ ...paid, source: { ...source, archiveSha256: value } })
      expect(parsed.success && parsed.data.source).toMatchObject({ archiveSha256: value })
    }
  })

  it.each([["abc"], ["z".repeat(64)], ["c".repeat(65)], [""]])("refuses %j, rather than leaving the archive unchecked", value => {
    expect(AppCatalogEntrySchema.safeParse({ ...paid, source: { ...source, archiveSha256: value } }).success).toBe(false)
  })

  it("is not needed to read an entry: a free entry reads exactly as before", () => {
    const free = { appId: "@acme/free", source, license: { kind: "free" } }
    expect(AppCatalogEntrySchema.parse(free)).toEqual(free)
  })

  it("is required of a paid entry, which keeps loading without it", () => {
    const { archiveSha256: _sum, ...bare } = paid.source
    const entry = { ...paid, source: bare }
    expect(AppCatalogEntrySchema.safeParse(entry).success).toBe(true)
    expect(paidEntryProblems(entry)).toEqual([
      expect.stringContaining("source.archiveSha256"),
    ])
    expect(paidEntryProblems(paid)).toEqual([])
  })

  it("is not asked of a free entry", () => {
    expect(paidEntryProblems({ appId: "@acme/free", source })).toEqual([])
  })

  it("makes a paid entry from a git source a problem", () => {
    const problems = paidEntryProblems({ ...paid, source: { kind: "git", url: "https://example.test/r.git", sha: "abc" } })
    expect(problems).toEqual([expect.stringContaining("must be an .agentapp package")])
  })

  it("reports the date and the sum together", () => {
    const { archiveSha256: _sum, ...bare } = paid.source
    expect(paidEntryProblems({ ...paid, source: bare, releasedAt: "soon" })).toHaveLength(2)
  })
})

describe("paidListingProblems", () => {
  const showcase = { appId: "@acme/app", entitlement, releasedAt: "2026-12-01" }

  it("checks the release date of a listing that has no source", () => {
    expect(paidListingProblems(showcase)).toEqual([])
    expect(paidListingProblems({ ...showcase, releasedAt: undefined })).toEqual([expect.stringContaining("needs releasedAt")])
    expect(paidListingProblems({ ...showcase, releasedAt: "2026-02-30" })).toEqual([expect.stringContaining("releasedAt")])
  })

  it("is part of what an entry is checked for, and asks nothing about the package", () => {
    const { archiveSha256: _sum, ...bare } = paid.source
    expect(paidEntryProblems({ ...paid, source: bare, releasedAt: "2026-02-30" })).toHaveLength(2)
    expect(paidListingProblems({ ...paid, releasedAt: "2026-02-30" })).toHaveLength(1)
  })

  it("has nothing to say about a free listing", () => {
    expect(paidListingProblems({ appId: "@acme/free" })).toEqual([])
  })
})
