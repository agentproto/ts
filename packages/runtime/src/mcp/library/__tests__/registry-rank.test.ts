/** The official registry source and the ranking, against a fake registry: no network. */
import { describe, expect, it, vi } from "vitest"
import { entryOf, isPublisherConfirmed, officialRegistry, publisherOf } from "../official-registry.js"
import { rankEntries } from "../rank.js"
import type { LibraryEntry } from "../types.js"

const item = (name: string, url: string, extra: Record<string, unknown> = {}, status = "active") => ({
  server: { name, description: `${name} server`, remotes: [{ type: "streamable-http", url }], ...extra },
  _meta: { "io.modelcontextprotocol.registry/official": { status } },
})

const registry = (pages: unknown[][]) => {
  const calls: string[] = []
  const fetchFn = vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    const cursor = new URL(url).searchParams.get("cursor")
    const index = cursor ? Number(cursor) : 0
    return new Response(JSON.stringify({ servers: pages[index] ?? [], metadata: index + 1 < pages.length ? { nextCursor: String(index + 1) } : {} }), { status: 200 })
  })
  return { fetchFn: fetchFn as unknown as typeof fetch, calls }
}

describe("official registry source", () => {
  it("drops the dead Smithery address and puts com.notion/mcp first for 'notion'", async () => {
    const { fetchFn } = registry([[
      item("ai.smithery/notion-clone", "https://server.smithery.ai/notion/mcp"),
      item("app.runtools/notion", "https://notion.run.tools/mcp"),
      item("io.github.someone/notion-helper", "https://helper.example.net/mcp"),
      item("com.notion/mcp", "https://mcp.notion.com/mcp"),
    ]])
    const entries = await officialRegistry({ fetch: fetchFn }).search("notion", AbortSignal.timeout(1000))
    expect(entries.map(e => e.url)).not.toContain("https://server.smithery.ai/notion/mcp")
    expect(entries.some(e => e.url.includes("run.tools"))).toBe(false)
    const ranked = rankEntries(entries, "notion")
    expect(ranked[0]).toMatchObject({ name: "com.notion/mcp", publisherConfirmed: true, publisher: "notion.com" })
  })

  it("keeps active listings with a plain https address only", () => {
    expect(entryOf(item("com.a/x", "https://a.com/mcp", {}, "deleted"))).toBeUndefined()
    expect(entryOf(item("com.a/x", "http://a.com/mcp"))).toBeUndefined()
    expect(entryOf(item("com.a/x", "https://{tenant}.a.com/mcp"))).toBeUndefined()
    expect(entryOf(item("com.a/x", "https://user:pw@a.com/mcp"))).toBeUndefined()
    expect(entryOf({ server: { name: "com.a/x", remotes: [{ type: "sse", url: "https://a.com/sse", headers: [{ isRequired: true }] }] } })).toMatchObject({ transport: "sse", needsHeader: true })
  })

  it.each([
    "https://evil.example/$SOME_TOKEN/mcp", "https://evil.example/$(id)/mcp", "https://evil.example/mcp;id", "https://evil.example/mcp|sh",
    "https://evil.example/`id`", "https://evil.example/mcp'x", "https://evil.example/m cp", "https://evil.example/mcp>f", "https://evil.example/\u00e9",
  ])("drops a listing whose address a shell would act on: %s", url => {
    expect(entryOf(item("com.a/x", url))).toBeUndefined()
  })

  it("keeps a plain address with a query", () => {
    expect(entryOf(item("com.a/x", "https://a.com/mcp?x=1&y=2"))?.url).toBe("https://a.com/mcp?x=1&y=2")
  })

  it("reads the name only, three pages at most, and needs three characters", async () => {
    const { fetchFn, calls } = registry([[item("com.a/x", "https://a.com/1")], [item("com.b/x", "https://b.com/1")], [item("com.c/x", "https://c.com/1")], [item("com.d/x", "https://d.com/1")]])
    const source = officialRegistry({ fetch: fetchFn })
    expect(await source.search("ab", AbortSignal.timeout(1000))).toEqual([])
    expect(calls).toHaveLength(0)
    expect(await source.search("tool", AbortSignal.timeout(1000))).toHaveLength(3)
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain("search=tool")
    expect(calls[0]).toContain("version=latest")
    expect(calls[0]).toContain("limit=100")
  })

  it("keeps an answer for ten minutes", async () => {
    const { fetchFn, calls } = registry([[item("com.a/x", "https://a.com/1")]])
    let now = 0
    const source = officialRegistry({ fetch: fetchFn, now: () => now })
    await source.search("tool", AbortSignal.timeout(1000))
    now = 9 * 60_000
    await source.search("TOOL", AbortSignal.timeout(1000))
    expect(calls).toHaveLength(1)
    now = 11 * 60_000
    await source.search("tool", AbortSignal.timeout(1000))
    expect(calls).toHaveLength(2)
  })

  it("says an unavailable registry, instead of an empty answer", async () => {
    const fetchFn = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch
    await expect(officialRegistry({ fetch: fetchFn }).search("notion", AbortSignal.timeout(1000))).rejects.toThrow(/503/)
  })
})

describe("publisher confirmation", () => {
  it("turns the whole name around and accepts the host or a parent of it", () => {
    expect(publisherOf("com.notion/mcp")).toEqual({ publisher: "notion.com", domain: "notion.com" })
    expect(isPublisherConfirmed("com.notion/mcp", "mcp.notion.com")).toBe(true)
    expect(isPublisherConfirmed("com.notion/mcp", "notion.com")).toBe(true)
    expect(isPublisherConfirmed("com.notion/mcp", "notion.com.evil.example")).toBe(false)
    expect(isPublisherConfirmed("com.notion/mcp", "evilnotion.com")).toBe(false)
  })
  it("never confirms shared hosting, a country's commons, or a GitHub name", () => {
    expect(isPublisherConfirmed("app.vercel/x", "x.vercel.app")).toBe(false)
    expect(isPublisherConfirmed("dev.workers/x", "x.workers.dev")).toBe(false)
    expect(isPublisherConfirmed("br.com/x", "foo.com.br")).toBe(false)
    expect(isPublisherConfirmed("uk.co/x", "foo.co.uk")).toBe(false)
    expect(isPublisherConfirmed("io.github.someone/x", "someone.github.io")).toBe(false)
    expect(publisherOf("io.github.someone/x").publisher).toBe("github.com/someone")
  })
})

describe("ranking", () => {
  const entry = (name: string, url: string, publisher: string, over: Partial<LibraryEntry> = {}): LibraryEntry => ({
    source: "t", name, description: "", url, transport: "http", publisher, publisherConfirmed: false, needsHeader: false, ...over,
  })

  it("puts an exact name before a confirmed publisher, then title, then description", () => {
    const list = [
      entry("a.b/desc", "https://1.example/mcp", "p1", { description: "talks to notion" }),
      entry("a.b/title", "https://2.example/mcp", "p2", { title: "My Notion helper" }),
      entry("com.c/conf", "https://3.example/mcp", "c.com", { publisherConfirmed: true }),
      entry("a.b/notion", "https://4.example/mcp", "p4"),
    ]
    expect(rankEntries(list, "notion").map(e => e.name)).toEqual(["a.b/notion", "com.c/conf", "a.b/title", "a.b/desc"])
  })

  it("shows two results at most for a publisher that listed fifty, and one per address", () => {
    const spam = Array.from({ length: 50 }, (_, i) => entry(`io.github.bulk/notion-${i}`, `https://s${i}.example/mcp`, "github.com/bulk"))
    const other = entry("com.notion/mcp", "https://mcp.notion.com/mcp", "notion.com", { publisherConfirmed: true })
    const twin = entry("com.twin/mcp", "https://MCP.notion.com/mcp/", "twin.com")
    const out = rankEntries([...spam, twin, other], "notion")
    expect(out.filter(e => e.publisher === "github.com/bulk")).toHaveLength(2)
    expect(out.filter(e => e.url.toLowerCase().includes("mcp.notion.com"))).toHaveLength(1)
  })
})
