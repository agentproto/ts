import { describe, expect, it, vi } from "vitest"
import { bareAssetRequest, pruneUiCaches, fetchUiAsset, fetchUiDocument, isUiAssetRequest, isUiDocumentRequest, type UiCache } from "../lib/ui-cache"

function memoryCache(): UiCache & { store: Map<string, Response> } {
  const store = new Map<string, Response>()
  return {
    store,
    async match(req) {
      return store.get(req.url)?.clone()
    },
    async put(req, res) {
      // Like the real Cache: reading the body to the end is part of `put`.
      store.set(req.url, new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers }))
    },
  }
}

const URL_UI = "https://x.example.test/d/abc/apps/@agentik/session-chat/ui/"

function page(body: string, etag?: string, status = 200): Response {
  return new Response(status === 304 ? null : body, { status, headers: etag ? { etag } : {} })
}

describe("isUiDocumentRequest", () => {
  it.each([
    ["GET", "/apps/@agentik/session-chat/ui/", true],
    ["GET", "/apps/@agentik/session-chat/ui", true],
    ["GET", "/apps/demo/ui/", true],
    ["GET", "/apps/@agentik/session-chat/ui/?embed=1", false],
    ["GET", "/apps/@agentik/session-chat/ui/assets/sw.js", false],
    ["GET", "/apps/@agentik/session-chat/tool-call", false],
    ["GET", "/sessions", false],
    ["POST", "/apps/@agentik/session-chat/ui/", false],
    ["GET", "/apps/demo/ui/?embed=1", false],
    ["GET", "/apps/demo/ui/?x=1&embed=1", false],
  ])("%s %s -> %s", (method, path, expected) => {
    expect(isUiDocumentRequest(method, path)).toBe(expected)
  })
})

describe("fetchUiDocument", () => {
  it("fetches on a miss and stores a complete 200 with an etag", async () => {
    const cache = memoryCache()
    const work: Promise<unknown>[] = []
    const fetcher = vi.fn(async () => page("<html>v1</html>", '"v1"'))
    const res = await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher, waitUntil: p => work.push(p) })
    expect(await res.text()).toBe("<html>v1</html>")
    await Promise.all(work)
    expect(await (await cache.match(new Request(URL_UI)))!.text()).toBe("<html>v1</html>")
  })

  it("does not store a page without an etag, or a failed one", async () => {
    for (const res of [page("a"), page("b", '"x"', 500)]) {
      const cache = memoryCache()
      const work: Promise<unknown>[] = []
      await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher: async () => res, waitUntil: p => work.push(p) })
      await Promise.all(work)
      expect(cache.store.size).toBe(0)
    }
  })

  it("stores nothing when the body never completes", async () => {
    const cache = memoryCache()
    const work: Promise<unknown>[] = []
    const broken = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("<html>par"))
          c.error(new Error("channel dropped"))
        },
      }),
      { headers: { etag: '"v1"' } },
    )
    const res = await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher: async () => broken, waitUntil: p => work.push(p) })
    await res.text().catch(() => {})
    await Promise.all(work)
    expect(cache.store.size).toBe(0)
  })

  it("serves a hit at once and revalidates with If-None-Match (304 keeps the copy)", async () => {
    const cache = memoryCache()
    await cache.put(new Request(URL_UI), page("<html>v1</html>", '"v1"'))
    const work: Promise<unknown>[] = []
    const fetcher = vi.fn(async (r: Request) => {
      expect(r.headers.get("if-none-match")).toBe('"v1"')
      return page("", undefined, 304)
    })
    const res = await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher, waitUntil: p => work.push(p) })
    expect(await res.text()).toBe("<html>v1</html>")
    await Promise.all(work)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(await (await cache.match(new Request(URL_UI)))!.text()).toBe("<html>v1</html>")
  })

  it("replaces the copy when the refresh brings a new version, served on the next open", async () => {
    const cache = memoryCache()
    await cache.put(new Request(URL_UI), page("<html>v1</html>", '"v1"'))
    const work: Promise<unknown>[] = []
    const fetcher = vi.fn(async () => page("<html>v2</html>", '"v2"'))
    const first = await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher, waitUntil: p => work.push(p) })
    expect(await first.text()).toBe("<html>v1</html>")
    await Promise.all(work)
    const second = await fetchUiDocument({ cache, request: new Request(URL_UI), fetcher: async () => page("", undefined, 304), waitUntil: p => work.push(p) })
    expect(await second.text()).toBe("<html>v2</html>")
  })

  it("still serves the hit when the refresh fails (daemon unreachable)", async () => {
    const cache = memoryCache()
    await cache.put(new Request(URL_UI), page("<html>v1</html>", '"v1"'))
    const work: Promise<unknown>[] = []
    const res = await fetchUiDocument({
      cache,
      request: new Request(URL_UI),
      fetcher: async () => {
        throw new Error("offline")
      },
      waitUntil: p => work.push(p),
    })
    expect(await res.text()).toBe("<html>v1</html>")
    await expect(Promise.all(work)).resolves.toBeDefined()
  })

  it("keys the entry by URL only: the page's own headers do not split it", async () => {
    const cache = memoryCache()
    const work: Promise<unknown>[] = []
    await fetchUiDocument({
      cache,
      request: new Request(URL_UI, { headers: { accept: "text/html", "x-other": "1" } }),
      fetcher: async () => page("<html>v1</html>", '"v1"'),
      waitUntil: p => work.push(p),
    })
    await Promise.all(work)
    expect(await cache.match(new Request(URL_UI, { headers: { accept: "*/*" } }))).toBeDefined()
  })
})

describe("isUiAssetRequest", () => {
  it.each([
    ["GET", "/apps/@agentik/session-chat/ui/assets/pdfjs-5.4.296.mjs", true],
    ["GET", "/apps/demo/ui/assets/index-abc123.css", true],
    ["GET", "/apps/@agentik/session-chat/ui/", false],
    ["GET", "/apps/@agentik/session-chat/ui/assets/../x", false],
    ["POST", "/apps/demo/ui/assets/a.js", false],
  ])("%s %s -> %s", (method, path, expected) => {
    expect(isUiAssetRequest(method, path)).toBe(expected)
  })
})

describe("fetchUiAsset", () => {
  const URL_ASSET = "https://x.example.test/d/abc/apps/@agentik/session-chat/ui/assets/pdfjs-1.mjs"

  it("stores a 200 and serves it without touching the tunnel afterwards", async () => {
    const cache = memoryCache()
    const fetcher = vi.fn(async () => new Response("js", { status: 200, headers: { "cache-control": "public, max-age=31536000, immutable" } }))
    const work: Promise<unknown>[] = []
    const call = () =>
      fetchUiAsset({ cache, request: new Request(URL_ASSET), fetcher, waitUntil: p => work.push(p) })
    expect(await (await call()).text()).toBe("js")
    await Promise.all(work)
    expect(await (await call()).text()).toBe("js")
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("does not keep a no-cache file such as sw.js", async () => {
    const cache = memoryCache()
    const work: Promise<unknown>[] = []
    await fetchUiAsset({
      cache,
      request: new Request(URL_ASSET.replace("pdfjs-1.mjs", "sw.js")),
      fetcher: async () => new Response("sw", { status: 200, headers: { "cache-control": "no-cache" } }),
      waitUntil: p => work.push(p),
    })
    await Promise.all(work)
    expect(cache.store.size).toBe(0)
  })

  it("does not store an error", async () => {
    const cache = memoryCache()
    const work: Promise<unknown>[] = []
    await fetchUiAsset({
      cache,
      request: new Request(URL_ASSET),
      fetcher: async () => new Response("nope", { status: 404 }),
      waitUntil: p => work.push(p),
    })
    await Promise.all(work)
    expect(cache.store.size).toBe(0)
  })
})

describe("stale entries", () => {
  it("evicts the document when the refresh says it is gone", async () => {
    const cache = Object.assign(memoryCache(), {})
    cache.delete = async req => cache.store.delete(req.url)
    cache.store.set(URL_UI, new Response("old", { headers: { etag: '"v1"' } }))
    const work: Promise<unknown>[] = []
    await fetchUiDocument({
      cache,
      request: new Request(URL_UI),
      fetcher: async () => new Response("gone", { status: 404 }),
      waitUntil: p => work.push(p),
    })
    await Promise.all(work)
    expect(cache.store.size).toBe(0)
  })

  it("prunes other buckets and keeps the current pairing's", async () => {
    const names = new Set(["agentproto-ui-document:v1:abc", "agentproto-ui-document:v1:old", "other"])
    await pruneUiCaches({ keys: async () => [...names], delete: async n => names.delete(n) }, "abc")
    expect([...names].sort()).toEqual(["agentproto-ui-document:v1:abc", "other"])
  })
})

describe("isUiDocumentRequest framing", () => {
  it("bypasses the cache for iframe loads", () => {
    expect(isUiDocumentRequest("GET", "/apps/demo/ui/", "iframe")).toBe(false)
    expect(isUiDocumentRequest("GET", "/apps/demo/ui/", "document")).toBe(true)
  })
})

describe("embed detection on the real worker path", () => {
  it("sees ?embed= once the search string is appended to the daemon path", () => {
    const daemonPath = "/apps/@agentik/session-chat/ui/"
    const search = new URL("https://x.example.test/d/abc/apps/@agentik/session-chat/ui/?embed=1&et=t").search
    expect(isUiDocumentRequest("GET", `${daemonPath}${search}`, "")).toBe(false)
    expect(isUiDocumentRequest("GET", `${daemonPath}`, "")).toBe(true)
  })
})

describe("bareAssetRequest", () => {
  it("keeps the url and drops the browser-set Origin / Referer / Sec-Fetch headers", () => {
    const original = new Request("https://x.example.test/d/abc/apps/demo/ui/assets/a.js", {
      headers: {
        origin: "https://x.example.test",
        referer: "https://x.example.test/d/abc/",
        "sec-fetch-dest": "script",
        accept: "*/*",
      },
    })
    const bare = bareAssetRequest(original)
    expect(bare.url).toBe(original.url)
    expect(bare.method).toBe("GET")
    expect(bare.headers.get("origin")).toBeNull()
    expect(bare.headers.get("referer")).toBeNull()
    expect(bare.headers.get("sec-fetch-dest")).toBeNull()
    expect(bare.headers.get("accept")).toBe("*/*")
  })
})
