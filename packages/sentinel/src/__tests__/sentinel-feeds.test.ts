/**
 * Feed registry (AIP-60, feeds): persistence, the migration of the legacy
 * per-repository hook file, and the bounded natural-key window.
 */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createFeedRegistry, migrateLegacyHooks } from "../sentinel-feeds.js"
import { createWebhookHookStore } from "../sentinel-providers/webhook-hooks.js"

const FIXTURE = join(__dirname, "fixtures", "legacy-sentinel-webhooks.json")
const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "feeds-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("legacy sentinel-webhooks.json migration", () => {
  it("keeps every route key, hook id, secret, origin and holder, and leaves the legacy file untouched", () => {
    const dir = tmp()
    const legacy = join(dir, "sentinel-webhooks.json")
    copyFileSync(FIXTURE, legacy)
    const before = readFileSync(legacy, "utf8")
    const feedsFile = join(dir, "sentinel-feeds.json")

    const registry = createFeedRegistry({ filePath: feedsFile, legacyFilePath: legacy })

    const one = registry.get("github:example-org/repo-one")!
    expect(one.subscription).toEqual({
      routeKey: "0123456789abcdef0123456789abcdef",
      hookId: 111111111,
      secret: "a".repeat(64),
      origin: "https://hooks.example.com",
    })
    expect(one.subscribers).toEqual(["wh_00000001", "wh_00000002"])
    expect(one.createdAt).toBe("2026-01-02T03:04:05.000Z")
    expect(one.state).toBe("unverified")
    expect(registry.getByRouteKey("fedcba9876543210fedcba9876543210")?.key).toBe("github:example-org/repo-two")

    // Written once, 0600, and reloadable without the legacy file.
    expect(statSync(feedsFile).mode & 0o777).toBe(0o600)
    expect(readFileSync(legacy, "utf8")).toBe(before)
    const reloaded = createFeedRegistry({ filePath: feedsFile })
    expect(reloaded.list().map(f => f.key).sort()).toEqual(["github:example-org/repo-one", "github:example-org/repo-two"])
    expect(reloaded.get("github:example-org/repo-one")?.subscription?.secret).toBe("a".repeat(64))
  })

  it("persists lastHealthyAt, lastIngressAt and lastGap across a reload", () => {
    const file = join(tmp(), "sentinel-feeds.json")
    const first = createFeedRegistry({ filePath: file })
    first.put({
      ...first.ensure("github:o/r"),
      lastHealthyAt: "2026-01-01T00:00:00.000Z",
      lastIngressAt: "2026-01-01T00:01:00.000Z",
      lastGap: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:20:00.000Z", at: "2026-01-01T01:00:00.000Z" },
    })
    const again = createFeedRegistry({ filePath: file }).get("github:o/r")
    expect(again?.lastHealthyAt).toBe("2026-01-01T00:00:00.000Z")
    expect(again?.lastIngressAt).toBe("2026-01-01T00:01:00.000Z")
    expect(again?.lastGap?.to).toBe("2026-01-01T00:20:00.000Z")
  })

  it("is visible through the webhook hook store view with the same record shape as before", () => {
    const dir = tmp()
    const legacy = join(dir, "sentinel-webhooks.json")
    copyFileSync(FIXTURE, legacy)
    const store = createWebhookHookStore({
      feeds: createFeedRegistry({ filePath: join(dir, "sentinel-feeds.json"), legacyFilePath: legacy }),
    })
    expect(store.getByRepo("example-org/repo-one")).toEqual({
      key: "0123456789abcdef0123456789abcdef",
      repo: "example-org/repo-one",
      hookId: 111111111,
      secret: "a".repeat(64),
      origin: "https://hooks.example.com",
      holders: ["wh_00000001", "wh_00000002"],
      createdAt: "2026-01-02T03:04:05.000Z",
    })
    expect(store.getByKey("fedcba9876543210fedcba9876543210")?.repo).toBe("example-org/repo-two")
  })

  it("migrates a legacy file found in place at the feeds path", () => {
    const dir = tmp()
    const file = join(dir, "sentinel-webhooks.json")
    copyFileSync(FIXTURE, file)
    const registry = createFeedRegistry({ filePath: file })
    expect(registry.list()).toHaveLength(2)
    expect(JSON.parse(readFileSync(file, "utf8")).version).toBe(1)
  })

  it("does not re-read the legacy file once the feeds file exists", () => {
    const dir = tmp()
    const legacy = join(dir, "sentinel-webhooks.json")
    copyFileSync(FIXTURE, legacy)
    const feedsFile = join(dir, "sentinel-feeds.json")
    const first = createFeedRegistry({ filePath: feedsFile, legacyFilePath: legacy })
    first.remove("github:example-org/repo-two")
    writeFileSync(legacy, "{}")
    expect(createFeedRegistry({ filePath: feedsFile, legacyFilePath: legacy }).list().map(f => f.key)).toEqual([
      "github:example-org/repo-one",
    ])
  })

  it("skips malformed legacy entries instead of failing the whole file", () => {
    const feeds = migrateLegacyHooks({ "o/ok": { key: "k", repo: "o/ok", hookId: 1, secret: "s", origin: "https://h" }, "o/bad": { key: 1 } }, "2026-01-01T00:00:00.000Z")
    expect(feeds.map(f => f.key)).toEqual(["github:o/ok"])
  })
})

describe("natural-key window", () => {
  const seed = (nowMs: () => number, extra: Partial<Parameters<typeof createFeedRegistry>[0]> = {}) => {
    const registry = createFeedRegistry({ persist: false, nowMs, ...extra })
    registry.put({
      key: "github:o/r",
      source: "github",
      scope: "o/r",
      state: "unverified",
      stateSince: "2026-01-01T00:00:00.000Z",
      subscribers: [],
      seenNatural: {},
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    return registry
  }

  it("is per sentinel: a key offered to one subscriber does not starve another", () => {
    const registry = seed(() => 1000)
    registry.markNatural("github:o/r", "pr:o/r#1:closed", ["sen_a"])
    expect(registry.hasNatural("github:o/r", "pr:o/r#1:closed", "sen_a")).toBe(true)
    expect(registry.hasNatural("github:o/r", "pr:o/r#1:closed", "sen_b")).toBe(false)
  })

  it("expires by age and trims by count", () => {
    let now = 1000
    const registry = seed(() => now, { naturalMaxAgeMs: 100, naturalMaxEntries: 2 })
    registry.markNatural("github:o/r", "k1", ["s"])
    now = 1010
    registry.markNatural("github:o/r", "k2", ["s"])
    now = 1020
    registry.markNatural("github:o/r", "k3", ["s"])
    expect(Object.keys(registry.get("github:o/r")!.seenNatural).sort()).toEqual(["k2", "k3"])
    now = 1115
    expect(registry.hasNatural("github:o/r", "k2", "s")).toBe(false)
    expect(registry.hasNatural("github:o/r", "k3", "s")).toBe(true)
  })

  it("survives a restart", () => {
    const dir = tmp()
    const filePath = join(dir, "sentinel-feeds.json")
    const first = createFeedRegistry({ filePath })
    first.put({ key: "github:o/r", source: "github", scope: "o/r", state: "unverified", stateSince: "x", subscribers: [], seenNatural: {}, createdAt: "x" })
    first.markNatural("github:o/r", "pr:o/r#1:closed", ["sen_a"])
    expect(createFeedRegistry({ filePath }).hasNatural("github:o/r", "pr:o/r#1:closed", "sen_a")).toBe(true)
  })
})

describe("feed file robustness", () => {
  it("ignores a natural-key entry without its shape instead of throwing on lookup", () => {
    const dir = tmp()
    const file = join(dir, "sentinel-feeds.json")
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        feeds: [{ key: "github:o/r", source: "github", scope: "o/r", state: "unverified", stateSince: "x", subscribers: [], createdAt: "x", seenNatural: { bad: { at: 1 }, good: { at: Date.now(), subs: ["s"] } } }],
      }),
    )
    const registry = createFeedRegistry({ filePath: file })
    expect(registry.hasNatural("github:o/r", "bad", "s")).toBe(false)
    expect(registry.hasNatural("github:o/r", "good", "s")).toBe(true)
  })
})
