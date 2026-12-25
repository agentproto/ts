import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  AppCatalogEntrySchema,
  AppCatalogShowcaseSchema,
  catalogCachePath,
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
const archiveSha256 = "c".repeat(64)
const paid = {
  appId: "@acme/app",
  source: { ...source, archiveSha256 },
  entitlement: { required: true as const, purchaseUrl: "https://shop.example.test/buy" },
  releasedAt: "2026-12-01",
}
const showcase = {
  appId: "@acme/app",
  entitlement: { required: true as const, purchaseUrl: "https://shop.example.test/buy" },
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
    expect(paidEntryProblems({ appId: "@acme/free", source })).toEqual([])
  })

  it.each([["2026-02-30"], ["2026/12/01"], ["1 Dec 2026"], ["2026-13-01"]])("reports the unreadable release date %s", releasedAt => {
    expect(paidEntryProblems({ ...paid, releasedAt })).toHaveLength(1)
  })

  it("says in its message that fractional seconds are accepted", () => {
    expect(paidEntryProblems({ ...paid, releasedAt: "soon" })[0]).toContain("YYYY-MM-DDTHH:MM:SS[.sss]Z")
  })

  it.each([["2026-12-01"], ["2026-12-01T10:00:00Z"], ["2026-12-01T10:00:00.250Z"]])("accepts the release date %s", releasedAt => {
    expect(paidEntryProblems({ ...paid, releasedAt })).toEqual([])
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

  it("checks a showcase's publisherUrl like the other addresses", () => {
    expect(AppCatalogShowcaseSchema.safeParse({ ...showcase, publisherUrl: "https://a@evil.example/" }).success).toBe(false)
    expect(AppCatalogShowcaseSchema.parse({ ...showcase, publisherUrl: "https://ACME.example.test" }).publisherUrl).toBe("https://acme.example.test/")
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

  it("refuses a key written in non-canonical base64, so one key is never two", async () => {
    const url = "https://a.example.test/apps.json"
    const publicKey = spki()
    const spaced = `${publicKey.slice(0, 20)}\n${publicKey.slice(20)}`
    const res = await client({
      [url]: { entries: [], keys: [{ keyId: "k1", publicKey }, { keyId: "k1", publicKey: spaced }] },
    }).fetchSources([{ url }])
    expect(res.bySource[0]?.keys).toEqual([{ keyId: "k1", publicKey }])
    expect(res.warnings).toHaveLength(1)
  })

  it("returns fresh arrays for every result", async () => {
    const res = await client({}).fetchSources([{ url: "https://a.example.test/x" }, { url: "https://b.example.test/x" }])
    expect(res.bySource[0]?.keys).not.toBe(res.bySource[1]?.keys)
    expect(res.bySource[0]?.showcases).not.toBe(res.bySource[1]?.showcases)
  })

  it("a catalog without keys has none", async () => {
    const url = "https://a.example.test/apps.json"
    const res = await client({ [url]: { entries: [paid] } }).fetchSources([{ url }])
    expect(res.bySource[0]?.keys).toEqual([])
    expect(res.warnings).toEqual([])
  })
})

describe("last good copy", () => {
  const url = "https://a.example.test/apps.json"

  it("serves keys, showcases and latestCoveredUrl from disk when the source is unreachable, and warns about a bad cached showcase", async () => {
    const dir = await mkdtemp(join(tmpdir(), "catalog-paid-"))
    try {
      const key = { keyId: "k1", publicKey: spki() }
      const live = createRemoteCatalogClient({
        cacheDir: dir,
        fetchImpl: (async () => ({
          ok: true,
          status: 200,
          json: async () => ({ entries: [paid, showcase], keys: [key], latestCoveredUrl: "https://a.example.test/latest" }),
        })) as unknown as typeof fetch,
      })
      await live.fetchSources([{ url }])
      // Damage the cached showcase the way a bad disk or an older writer could.
      const file = catalogCachePath(dir, url)
      const cached = JSON.parse(await readFile(file, "utf8")) as { showcases: unknown[] }
      cached.showcases.push({ appId: "@acme/broken" })
      await writeFile(file, JSON.stringify(cached), "utf8")

      const down = createRemoteCatalogClient({
        cacheDir: dir,
        fetchImpl: (async () => {
          throw new Error("offline")
        }) as unknown as typeof fetch,
      })
      const res = await down.fetchSources([{ url }])
      const source = res.bySource[0]
      expect(source).toMatchObject({ stale: true, ok: true, keys: [key], latestCoveredUrl: "https://a.example.test/latest" })
      expect(source?.showcases).toEqual([showcase])
      expect(res.warnings.some(w => w.includes("showcases[1] invalid"))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
