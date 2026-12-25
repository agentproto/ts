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
