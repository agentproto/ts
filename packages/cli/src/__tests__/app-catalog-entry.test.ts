/**
 * Tests for the pure catalog-entry builder (`app-catalog-entry.ts`):
 * slug derivation, GitHub Releases asset URL, and AppCatalogEntry
 * construction/validation for `app pack --release --entry`.
 */

import { describe, expect, it } from "vitest"

import { AppCatalogEntrySchema } from "@agentproto/runtime/app-catalog"
import {
  APP_RELEASES_BASE,
  buildCatalogEntry,
  bundleReleaseAssetUrl,
  catalogDependencies,
  catalogSlug,
} from "../app-catalog-entry.js"

describe("catalogSlug", () => {
  it("takes the last segment of a scoped appId", () => {
    expect(catalogSlug("@agentik/session-chat")).toBe("session-chat")
  })

  it("keeps an unscoped appId as-is", () => {
    expect(catalogSlug("job-hunter")).toBe("job-hunter")
    expect(catalogSlug("acme/tools/inspector")).toBe("inspector")
  })
})

describe("bundleReleaseAssetUrl", () => {
  it("encodes the @ of the tag as %40", () => {
    expect(bundleReleaseAssetUrl("session-chat", "1.2.3")).toBe(
      `${APP_RELEASES_BASE}/session-chat%401.2.3/session-chat-1.2.3.agentapp`,
    )
  })
})

describe("buildCatalogEntry", () => {
  const base = {
    appId: "@agentik/session-chat",
    name: "Session Chat",
    description: "Chat with your sessions",
    category: "productivity",
    icon: "icon.svg",
    placement: "any" as const,
    version: "1.2.3",
    publisher: "Acme",
    url: bundleReleaseAssetUrl("session-chat", "1.2.3"),
    sha256: "a".repeat(64),
    size: 12345,
  }

  it("carries `replaces` through, and the schema keeps it for a string or a list", () => {
    const entry = buildCatalogEntry({ ...base, replaces: "@agentik/session-chat" })
    expect(entry.replaces).toBe("@agentik/session-chat")
    expect(AppCatalogEntrySchema.parse(entry).replaces).toBe("@agentik/session-chat")
    const list = buildCatalogEntry({ ...base, replaces: ["@a/x", "@b/y"] })
    expect(AppCatalogEntrySchema.parse(list).replaces).toEqual(["@a/x", "@b/y"])
    expect(buildCatalogEntry(base)).not.toHaveProperty("replaces")
    expect(AppCatalogEntrySchema.safeParse({ ...entry, replaces: "" }).success).toBe(false)
  })

  it("carries the app's minimum agentproto release", () => {
    expect(buildCatalogEntry({ ...base, minAgentprotoVersion: "2.1.0" }).minAgentprotoVersion).toBe("2.1.0")
    expect(buildCatalogEntry(base)).not.toHaveProperty("minAgentprotoVersion")
  })

  it("builds a schema-valid bundle entry with a free license", () => {
    const entry = buildCatalogEntry(base)
    expect(AppCatalogEntrySchema.parse(entry)).toEqual(entry)
    expect(entry.tier).toBe("bundle")
    expect(entry.license).toEqual({ kind: "free" })
    expect(entry.source).toEqual({
      kind: "agentapp",
      url: base.url,
      sha256: base.sha256,
      version: "1.2.3",
      size: 12345,
    })
  })

  it("omits optional metadata when absent (publisher, icon, placement...)", () => {
    const entry = buildCatalogEntry({ ...base, name: undefined, description: undefined, category: undefined, icon: undefined, placement: undefined, publisher: undefined })
    expect(entry.name).toBeUndefined()
    expect(entry.publisher).toBeUndefined()
    expect(entry.publisherUrl).toBeUndefined()
    expect(entry.icon).toBeUndefined()
    expect(entry.placement).toBeUndefined()
    expect(AppCatalogEntrySchema.safeParse(entry).success).toBe(true)
  })

  it("rejects an empty sha256 or url (schema validation before returning)", () => {
    expect(() => buildCatalogEntry({ ...base, sha256: "" })).toThrow(/invalid catalog entry/)
    expect(() => buildCatalogEntry({ ...base, url: "" })).toThrow(/invalid catalog entry/)
  })

  it("rejects a non-positive size", () => {
    expect(() => buildCatalogEntry({ ...base, size: -1 })).toThrow(/invalid catalog entry/)
  })
})

describe("catalogDependencies", () => {
  it("turns requires.apps into id, version and optional only", () => {
    expect(
      catalogDependencies([
        "@acme/base",
        { id: "@acme/provider", version: "^1.2", workflows: ["sync"], tools: ["acme_lookup"] },
        { id: "@acme/extra", optional: true },
        { id: "@acme/never", optional: false },
      ]),
    ).toEqual([
      { id: "@acme/base" },
      { id: "@acme/provider", version: "^1.2" },
      { id: "@acme/extra", optional: true },
      { id: "@acme/never" },
    ])
  })

  it("keeps ids and versions as written, like the APP.md reader, and drops blank ones", () => {
    expect(catalogDependencies([" @acme/a ", { id: " @acme/b", version: " ^1" }, "  ", { id: " " }])).toEqual([
      { id: " @acme/a " },
      { id: " @acme/b", version: " ^1" },
    ])
  })

  it("reads both the direct list and the `{ apps }` form", () => {
    expect(catalogDependencies(["@acme/a"])).toEqual([{ id: "@acme/a" }])
    expect(catalogDependencies({ apps: ["@acme/a"], browser: true })).toEqual([{ id: "@acme/a" }])
  })

  it("leaves out an optional entry naming the app itself, and only that one", () => {
    const requires = { apps: [{ id: "@acme/me", optional: true, tools: ["acme_write"] }, { id: "@acme/base" }] }
    expect(catalogDependencies(requires, "@acme/me")).toEqual([{ id: "@acme/base" }])
    expect(catalogDependencies(requires)).toEqual([{ id: "@acme/me", optional: true }, { id: "@acme/base" }])
    expect(catalogDependencies([{ id: "@acme/me" }], "@acme/me")).toEqual([{ id: "@acme/me" }])
    expect(catalogDependencies({ apps: [{ id: "@acme/me", optional: true }] }, "@acme/me")).toBeUndefined()
  })

  it("gives nothing for an absent or empty list", () => {
    expect(catalogDependencies(undefined)).toBeUndefined()
    expect(catalogDependencies([])).toBeUndefined()
  })
})

describe("buildCatalogEntry dependencies", () => {
  const input = {
    appId: "@acme/app",
    version: "1.0.0",
    url: bundleReleaseAssetUrl("app", "1.0.0"),
    sha256: "a".repeat(64),
    size: 10,
  }

  it("writes the dependencies of an app that declares @acme/provider", () => {
    const entry = buildCatalogEntry({ ...input, dependencies: [{ id: "@acme/provider", version: "^1" }, { id: "@acme/base", optional: true }] })
    expect(entry.dependencies).toEqual([{ id: "@acme/provider", version: "^1" }, { id: "@acme/base", optional: true }])
    expect(AppCatalogEntrySchema.safeParse(entry).success).toBe(true)
  })

  it("writes no field without dependencies", () => {
    expect("dependencies" in buildCatalogEntry(input)).toBe(false)
    expect("dependencies" in buildCatalogEntry({ ...input, dependencies: [] })).toBe(false)
  })
})

describe("buildCatalogEntry (free and paid)", () => {
  const input = {
    appId: "@acme/shop-app",
    name: "Shop App",
    description: "A shop",
    category: "commerce",
    placement: "any" as const,
    version: "2.0.1",
    publisher: "Acme",
    minAgentprotoVersion: "2.1.0",
    dependencies: [{ id: "@acme/base", version: "^1" }],
    url: "https://example.test/a.agentapp",
    sha256: "a".repeat(64),
    size: 123,
    replaces: "@acme/old",
  }

  // Written by the builder as it was before paid entries existed.
  const FREE_GOLDEN = "{\n  \"appId\": \"@acme/shop-app\",\n  \"name\": \"Shop App\",\n  \"description\": \"A shop\",\n  \"category\": \"commerce\",\n  \"source\": {\n    \"kind\": \"agentapp\",\n    \"url\": \"https://example.test/a.agentapp\",\n    \"sha256\": \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\n    \"version\": \"2.0.1\",\n    \"size\": 123\n  },\n  \"placement\": \"any\",\n  \"version\": \"2.0.1\",\n  \"tier\": \"bundle\",\n  \"publisher\": \"Acme\",\n  \"license\": {\n    \"kind\": \"free\"\n  },\n  \"minAgentprotoVersion\": \"2.1.0\",\n  \"dependencies\": [\n    {\n      \"id\": \"@acme/base\",\n      \"version\": \"^1\"\n    }\n  ],\n  \"replaces\": \"@acme/old\"\n}\n"

  it("writes a free entry byte for byte as before", () => {
    expect(JSON.stringify(buildCatalogEntry(input), null, 2) + "\n").toBe(FREE_GOLDEN)
  })

  it("writes the archive sum into the source when it is given, and nothing else changes", () => {
    const entry = buildCatalogEntry({ ...input, archiveSha256: "b".repeat(64) })
    expect(entry.source).toMatchObject({ kind: "agentapp", archiveSha256: "b".repeat(64) })
    expect({ ...entry, source: { ...entry.source, archiveSha256: undefined } }).toEqual({
      ...buildCatalogEntry(input),
      source: { ...buildCatalogEntry(input).source, archiveSha256: undefined },
    })
  })

  it("refuses a paid entry without the archive sum", () => {
    expect(() =>
      buildCatalogEntry({ ...input, paid: { purchaseUrl: "https://shop.example.test/buy", releasedAt: "2026-12-01" } }),
    ).toThrow(/archiveSha256/)
  })

  it("refuses an archive sum that is not 64 hex characters", () => {
    expect(() => buildCatalogEntry({ ...input, archiveSha256: "abc" })).toThrow(/archiveSha256/)
  })

  it("writes a paid entry with its entitlement, release date and paid license", () => {
    const entry = buildCatalogEntry({ ...input, archiveSha256: "b".repeat(64), paid: { purchaseUrl: "https://shop.example.test/buy", releasedAt: "2026-12-01" } })
    expect(entry.entitlement).toEqual({ required: true, purchaseUrl: "https://shop.example.test/buy" })
    expect(entry.releasedAt).toBe("2026-12-01")
    expect(entry.license).toEqual({ kind: "paid" })
  })

  it.each([["2026-02-30"], ["soon"]])("refuses the release date %s", releasedAt => {
    expect(() => buildCatalogEntry({ ...input, archiveSha256: "b".repeat(64), paid: { purchaseUrl: "https://shop.example.test/buy", releasedAt } })).toThrow(/releasedAt/)
  })

  it("refuses a purchase address with credentials", () => {
    expect(() =>
      buildCatalogEntry({ ...input, archiveSha256: "b".repeat(64), paid: { purchaseUrl: "https://a@evil.example/", releasedAt: "2026-12-01" } }),
    ).toThrow(/purchaseUrl/)
  })
})
