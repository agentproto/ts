import { describe, expect, it } from "vitest"
import type { AppCatalogEntry, AppCatalogShowcase } from "../catalog.js"
import { isCatalogUpdate } from "../catalog.js"
import {
  appendRemoteRows,
  catalogSourceListings,
  paidFields,
  remoteEntryRow,
  showcaseListing,
  sourceAnnouncements,
  type CatalogSourceListing,
} from "../catalog-listing.js"
import type { InstalledApp } from "../registry.js"

const showcase = (appId: string, extra: Partial<AppCatalogShowcase> = {}): AppCatalogShowcase => ({
  appId,
  publisherCatalogUrl: "https://shop.example.test/catalog.json",
  entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
  ...extra,
})

const source = (url: string, extra: Partial<CatalogSourceListing> = {}): CatalogSourceListing => ({
  url,
  origin: "config",
  stale: false,
  keys: [],
  showcases: [],
  ...extra,
})

describe("remoteEntryRow", () => {
  const entry: AppCatalogEntry = {
    appId: "@acme/app",
    name: "App",
    description: "d",
    category: "x",
    source: { kind: "agentapp", url: "https://e.test/a.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
    placement: "any",
    version: "1.0.0",
    tier: "bundle",
    icon: "https://e.test/i.png",
    publisher: "Acme",
    publisherUrl: "https://acme.test",
    license: { kind: "free" },
    requires: { browser: true },
    dependencies: [{ id: "@acme/base" }],
    minAgentprotoVersion: "2.0.0",
    featured: true,
    replaces: "@acme/old",
  }

  // The row as `app_catalog` wrote it before paid fields existed.
  function previousRow(e: AppCatalogEntry, origin: string, catalogUrl: string, stale: boolean): Record<string, unknown> {
    return {
      appId: e.appId,
      ...(e.name ? { name: e.name } : {}),
      ...(e.description ? { description: e.description } : {}),
      ...(e.category ? { category: e.category } : {}),
      source: e.source,
      ...(e.placement ? { placement: e.placement } : {}),
      ...(e.version ? { version: e.version } : {}),
      ...(e.tier ? { tier: e.tier } : {}),
      ...(e.icon ? { icon: e.icon } : {}),
      ...(e.publisher ? { publisher: e.publisher } : {}),
      ...(e.publisherUrl ? { publisherUrl: e.publisherUrl } : {}),
      ...(e.license ? { license: e.license } : {}),
      ...(e.requires ? { requires: e.requires } : {}),
      ...(e.dependencies ? { dependencies: e.dependencies } : {}),
      ...(e.minAgentprotoVersion ? { minAgentprotoVersion: e.minAgentprotoVersion } : {}),
      ...(e.featured ? { featured: true } : {}),
      ...(e.replaces !== undefined ? { replaces: e.replaces } : {}),
      origin,
      catalogUrl,
      ...(stale ? { stale: true } : {}),
      installed: false,
      hasUi: false,
      hasArtifact: false,
      hasSkill: false,
    }
  }

  it.each([[false], [true]])("is the row written before paid fields existed, byte for byte (stale: %s)", stale => {
    const row = remoteEntryRow({ entry, origin: "config", catalogUrl: "https://c.test/x.json", stale }, undefined)
    expect(JSON.stringify(row)).toBe(JSON.stringify(previousRow(entry, "config", "https://c.test/x.json", stale)))
  })

  it("adds the entitlement and release date of a paid entry, after `replaces`", () => {
    const paid = { ...entry, entitlement: { required: true as const, purchaseUrl: "https://shop.example.test/buy" }, releasedAt: "2026-12-01" }
    const row = remoteEntryRow({ entry: paid, origin: "config", catalogUrl: "https://c.test/x.json", stale: false }, undefined)
    expect(row.entitlement).toEqual(paid.entitlement)
    expect(row.releasedAt).toBe("2026-12-01")
    expect(row.installable).toBeUndefined()
  })

  it("reports an update like isCatalogUpdate", () => {
    const installed = {
      appId: "@acme/app",
      version: "0.9.0",
      source: { kind: "agentapp", url: "https://e.test/o", sha256: "b".repeat(64), version: "0.9.0", catalogId: { url: "https://c.test/x.json", appId: "@acme/app" } },
    } as unknown as InstalledApp
    const row = remoteEntryRow({ entry, origin: "config", catalogUrl: "https://c.test/x.json", stale: false }, installed)
    expect(row.updateAvailable === true).toBe(isCatalogUpdate(installed, entry))
  })
})

describe("showcaseListing", () => {
  it("marks a showcase as not installable and gives it no source", () => {
    const [row] = showcaseListing([source("https://a.test/c.json", { showcases: [showcase("@acme/pro", { name: "Pro" })] })], new Set(), new Set())
    expect(row).toMatchObject({ appId: "@acme/pro", name: "Pro", installable: false, installed: false, catalogUrl: "https://a.test/c.json" })
    expect(row?.source).toBeUndefined()
    expect(row?.keys).toBeUndefined()
  })

  it("never lists a showcase of an app already listed, or superseded by a listed entry", () => {
    const rows = showcaseListing(
      [source("https://a.test/c.json", { showcases: [showcase("@acme/a"), showcase("@acme/b"), showcase("@acme/c")] })],
      new Set(["@acme/a"]),
      new Set(["@acme/b"]),
    )
    expect(rows.map(r => r.appId)).toEqual(["@acme/c"])
  })

  it("keeps the first source's showcase of an app", () => {
    const rows = showcaseListing(
      [
        source("https://a.test/c.json", { showcases: [showcase("@acme/a", { name: "first" })] }),
        source("https://b.test/c.json", { showcases: [showcase("@acme/a", { name: "second" })] }),
      ],
      new Set(),
      new Set(),
    )
    expect(rows.map(r => r.name)).toEqual(["first"])
  })

  it("lists nothing for sources without showcases", () => {
    expect(showcaseListing([source("https://a.test/c.json")], new Set(), new Set())).toEqual([])
  })
})

describe("sourceAnnouncements", () => {
  const key = (keyId: string) => ({ keyId, publicKey: "x" })

  it("is empty when no source announces anything", () => {
    expect(sourceAnnouncements([source("https://a.test/c.json"), source("https://b.test/c.json")])).toEqual([])
  })

  it("renders each source's keys with its own address, never merged", () => {
    const blocks = sourceAnnouncements([
      source("https://a.test/c.json", { keys: [key("a-1")], latestCoveredUrl: "https://a.test/latest", entitlementCatalogUrl: "https://a.test/c.json" }),
      source("https://b.test/c.json"),
      source("https://c.test/c.json", { keys: [key("c-1")], stale: true }),
    ])
    expect(blocks).toEqual([
      { catalogUrl: "https://a.test/c.json", entitlementCatalogUrl: "https://a.test/c.json", keys: [key("a-1")], latestCoveredUrl: "https://a.test/latest" },
      { catalogUrl: "https://c.test/c.json", keys: [key("c-1")], stale: true },
    ])
  })
})

describe("catalogSourceListings / paidFields", () => {
  it("pairs each result with its source", () => {
    const listings = catalogSourceListings(
      [{ url: "https://a.test/c.json", origin: "default" }],
      [{ url: "https://a.test/c.json", entries: [], stale: false, ok: true, keys: [], showcases: [], catalogUrl: "https://a.test/c.json" }],
    )
    expect(listings).toEqual([
      { url: "https://a.test/c.json", entitlementCatalogUrl: "https://a.test/c.json", origin: "default", stale: false, keys: [], showcases: [] },
    ])
  })

  it("paidFields is empty for a free entry", () => {
    expect(paidFields({})).toEqual({})
  })
})

describe("appendRemoteRows", () => {
  const bundle = (appId: string, extra: Partial<AppCatalogEntry> = {}): AppCatalogEntry => ({
    appId,
    source: { kind: "agentapp", url: "https://e.test/a.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
    ...extra,
  })
  const ref = (entry: AppCatalogEntry) => ({ entry, origin: "config", catalogUrl: "https://c.test/x.json", stale: false })

  it("collects `replaces` only from the entries it listed, not from a skipped duplicate", () => {
    const rows: Array<Record<string, unknown>> = []
    const seen = new Set<string>(["@acme/dup"])
    const replaced = appendRemoteRows(
      [ref(bundle("@acme/dup", { replaces: "@acme/old-dup" })), ref(bundle("@acme/new", { replaces: ["@acme/old-new"] }))],
      seen,
      new Map(),
      rows,
    )
    expect(rows.map(r => r.appId)).toEqual(["@acme/new"])
    expect([...replaced]).toEqual(["@acme/old-new"])
  })

  it("a showcase of an id superseded only by a skipped duplicate stays listed", () => {
    const replaced = appendRemoteRows([ref(bundle("@acme/dup", { replaces: "@acme/old" }))], new Set(["@acme/dup"]), new Map(), [])
    const rows = showcaseListing([source("https://a.test/c.json", { showcases: [showcase("@acme/old")] })], new Set(["@acme/dup"]), replaced)
    expect(rows.map(r => r.appId)).toEqual(["@acme/old"])
  })
})
