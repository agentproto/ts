/**
 * Unit tests for InboundEndpointStore.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import * as durable from "../../durable-file.js"
import { runWithProof } from "../../operator-proof/context.js"
import { isUnsignedLegacyEndpoint } from "../inbound-endpoints.js"
import { createInboundEndpointStore } from "../inbound-endpoints.js"

describe("InboundEndpointStore", () => {
  it("upserts and retrieves an endpoint", () => {
    const store = createInboundEndpointStore({ persist: false })
    const endpoint = store.upsert({
      insecure: true,
      slug: "tg-bot",
      provider: "telegram",
      alias: "tg",
      mode: "route-or-spawn",
    })
    expect(endpoint.slug).toBe("tg-bot")
    expect(endpoint.provider).toBe("telegram")
    expect(endpoint.mode).toBe("route-or-spawn")
    expect(endpoint.enabled).toBe(true)
    expect(store.get("tg-bot")).toEqual(endpoint)
  })

  it("lists endpoints", () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true, slug: "a", provider: "generic", alias: "a", mode: "spawn" })
    store.upsert({ slug: "b", provider: "slack", alias: "b", mode: "route", secret: "s" })
    const list = store.list()
    expect(list).toHaveLength(2)
    expect(list.map(e => e.slug).sort()).toEqual(["a", "b"])
  })

  it("preserves original createdTs across upserts", () => {
    const now = 12345
    const store = createInboundEndpointStore({
      persist: false,
      nowMs: () => now,
    })
    const first = store.upsert({
      insecure: true,
      slug: "x",
      provider: "generic",
      alias: "x",
      mode: "route-or-spawn",
    })
    const second = store.upsert({
      insecure: true,
      slug: "x",
      provider: "generic",
      alias: "x",
      mode: "spawn",
      createdTs: first.createdTs,
    })
    expect(second.createdTs).toBe(first.createdTs)
    expect(second.mode).toBe("spawn")
  })

  it("deduplicates via markSeen", () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true,
      slug: "x",
      provider: "generic",
      alias: "x",
      mode: "route-or-spawn",
    })
    expect(store.markSeen("x", "m1")).toBe(true)
    expect(store.markSeen("x", "m1")).toBe(false)
    expect(store.markSeen("x", "m2")).toBe(true)
  })

  it("removes endpoints", () => {
    const store = createInboundEndpointStore({ persist: false })
    store.upsert({
      insecure: true, slug: "x", provider: "generic", alias: "x", mode: "route-or-spawn" })
    expect(store.remove("x")).toBe(true)
    expect(store.get("x")).toBeUndefined()
    expect(store.remove("x")).toBe(false)
  })

  it("persists to disk when persist is true", () => {
    const directory = mkdtempSync(join(tmpdir(), "inbound-endpoints-"))
    try {
      const filePath = join(directory, "entries.json")
      const store = createInboundEndpointStore({ filePath })
      store.upsert({ insecure: true, slug: "a", provider: "generic", alias: "a", mode: "spawn" })
      expect(createInboundEndpointStore({ filePath }).get("a")?.slug).toBe("a")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("loads an entry with no alias as written", () => {
    const directory = mkdtempSync(join(tmpdir(), "inbound-endpoints-"))
    try {
      const filePath = join(directory, "entries.json")
      const legacy = { slug: "old-slug", provider: "telegram", secret: "fixture", enabled: true }
      writeFileSync(filePath, JSON.stringify({ legacy }))
      const store = createInboundEndpointStore({ filePath })
      expect(store.get("legacy")).toEqual(legacy)
      store.flushSync()
      expect(createInboundEndpointStore({ filePath }).get("legacy")).toEqual(legacy)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each(["ordinary caller", "owner"] as const)("retries ordinary creates and removals by the %s after a write failure", caller => {
    const directory = mkdtempSync(join(tmpdir(), "inbound-endpoints-"))
    const writer = vi.spyOn(durable, "writeFileDurableSync").mockImplementation(() => {
      throw Object.assign(new Error("fixture directory is unwritable"), { code: "EACCES" })
    })
    vi.useFakeTimers()
    try {
      const filePath = join(directory, "entries.json")
      writeFileSync(filePath, JSON.stringify({ old: { slug: "old", provider: "native" } }))
      writeFileSync(join(directory, "config.json"), JSON.stringify({ approvals: { humanTelegramIds: ["42"] } }))
      const store = createInboundEndpointStore({ filePath })
      const changeEntries = () => {
        expect(store.upsert({ slug: "first", provider: "native", alias: "test" }).slug).toBe("first")
        expect(store.upsert({ slug: "second", provider: "telegram", alias: "ordinary", secret: "fixture" }).slug).toBe("second")
        expect(store.remove("old")).toBe(true)
      }
      if (caller === "owner") runWithProof({ current: () => ({ kind: "operator" }) }, changeEntries)
      else changeEntries()
      expect(store.list().map(entry => entry.slug)).toEqual(["first", "second"])
      writer.mockRestore()
      vi.runOnlyPendingTimers()
      expect(createInboundEndpointStore({ filePath }).list().map(entry => entry.slug)).toEqual(["first", "second"])
    } finally {
      writer.mockRestore()
      vi.useRealTimers()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("refuses to create a signed-dialect endpoint without a secret or insecure", () => {
    const store = createInboundEndpointStore({ persist: false })
    expect(() => store.upsert({ slug: "n", provider: "generic", alias: "a" })).toThrow(/requires a secret/)
    expect(() => store.upsert({ slug: "n", provider: "generic", alias: "a", secret: "s" })).not.toThrow()
    expect(() => store.upsert({ slug: "nat", provider: "native", alias: "a" })).not.toThrow()
  })

  it("flags a legacy endpoint with neither secret nor insecure", () => {
    const store = createInboundEndpointStore({ persist: false })
    const ok = store.upsert({ slug: "i", provider: "generic", alias: "a", insecure: true })
    expect(isUnsignedLegacyEndpoint(ok)).toBe(false)
    expect(isUnsignedLegacyEndpoint({ ...ok, insecure: undefined })).toBe(true)
  })

})
