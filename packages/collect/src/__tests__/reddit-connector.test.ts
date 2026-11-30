import { describe, expect, it } from "vitest"
import { createCollector, memoryStore, readAll, type BrowserPage, type BrowserTransport, type HttpRequest, type HttpResponse, type ParseInput } from "../index"
import { shippedConnectors, reddit, redditTask } from "../connectors"
import { enc, fakeClock } from "./engine-helpers"

/** One post as the listing JSON or the rendered page gives it. */
const post = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "1abc",
  title: "A post about ferries",
  score: 12,
  upvote_ratio: 0.91,
  num_comments: 3,
  author: "jo",
  permalink: "/r/examples/comments/1abc/a_post_about_ferries/",
  url: "https://www.reddit.com/r/examples/comments/1abc/a_post_about_ferries/",
  is_self: true,
  subreddit: "examples",
  created: 1764000000,
  ...over,
})

const listing = (children: Array<Record<string, unknown>>): Uint8Array =>
  enc({ data: { children: children.map((data) => ({ data })) }, subreddit: "examples", listing: "json" })

interface BrowserCall {
  opened: string[]
  waited: Array<Partial<{ selector: string }>>
  closed: string[]
  fetchStatus: number
  fetchBody: Uint8Array
  page: Record<string, unknown> | null
}

/** A browser that answers one configured scenario; it records what the connector did. */
function browserOf(over: Partial<BrowserCall> = {}): BrowserTransport & { calls: BrowserCall } {
  const calls: BrowserCall = {
    opened: [],
    waited: [],
    closed: [],
    fetchStatus: 403,
    fetchBody: enc("denied"),
    page: null,
    ...over,
  }
  return {
    calls,
    async open(url) {
      calls.opened.push(url)
      return { id: `p${calls.opened.length}`, url } as BrowserPage
    },
    async fetchInPage(_p: BrowserPage, request: HttpRequest): Promise<HttpResponse> {
      void request
      return { status: calls.fetchStatus, headers: {}, body: calls.fetchBody, url: "https://www.reddit.com/x" }
    },
    async waitFor(_p: BrowserPage, opts: { selector?: string }) {
      calls.waited.push(opts)
    },
    async evaluate<T>(p: BrowserPage): Promise<T> {
      return (calls.page ?? { data: { children: [] } }) as T
    },
    async scroll() {},
    async close(p: BrowserPage) {
      calls.closed.push(p.id)
    },
  }
}

const fetchContext = { secrets: { get: async () => undefined }, now: "2026-11-30T10:00:00Z" }

/** The task type fetch and parse take: params filled. */
const asTask = (t: { id: string; kind?: string; params?: Record<string, unknown> }): Parameters<typeof reddit.fetch>[0] =>
  ({ id: t.id, ...(t.kind ? { kind: t.kind } : {}), params: t.params ?? {} })

const input = (bytes: Uint8Array, over: Partial<ParseInput["raw"]> = {}): ParseInput => ({
  connector: "reddit",
  task: asTask(redditTask("examples", 5)),
  raw: { ref: "raw/reddit/2026-11/x.json.gz", url: "https://www.reddit.com/r/examples/hot/", ext: "json", bytes, httpStatus: 200, fetchedAt: "2026-11-30T10:00:00Z", transport: "browser", ...over },
})

describe("reddit connector declaration", () => {
  it("is shipped, browser only, behind a reddit.com session, with score as its primary counter", () => {
    expect(shippedConnectors).toContain(reddit)
    expect(reddit).toMatchObject({
      id: "reddit",
      transports: ["browser"],
      access: { level: "session", site: "reddit.com" },
      capabilities: ["list"],
      counters: [{ name: "score", primary: true }, { name: "comments" }],
    })
    expect(reddit.sessionCheck).toMatchObject({ url: "https://www.reddit.com/" })
  })
})

describe("reddit plan", () => {
  const plan = (sources: Array<{ options?: Record<string, unknown>; queries?: Array<{ text: string; subject: string }> }>) =>
    reddit.plan({ sources: sources.map((s) => ({ connector: "reddit", queries: [], ...s })), workers: 8 }, sources.map((s) => ({ connector: "reddit", queries: [], ...s })))

  it("makes one deterministic task per source, capped at the listing limit", () => {
    const sources = [{ options: { subreddit: "examples", limit: 3 } }, { options: { subreddit: "Examples" } }, { options: { subreddit: "examples", limit: 999 } }]
    const tasks = plan(sources)
    expect(tasks.map((t) => t.id)).toEqual(["hot:examples", "hot:Examples"])
    expect(plan(sources)).toEqual(tasks)
    // The same subreddit asked at 3 then at 999 merges, and the larger listing (the cap) wins.
    expect(tasks[0]).toMatchObject({ kind: "listing", params: { subreddit: "examples", limit: 100 } })
    expect(tasks[1]).toMatchObject({ params: { subreddit: "Examples", limit: 5 } })
  })

  it("merges the subjects of the same subreddit asked twice and keeps the larger limit", () => {
    const sources = [
      { options: { subreddit: "examples", limit: 3 }, queries: [{ text: "ferries", subject: "one" }] },
      { options: { subreddit: "examples", limit: 7 }, queries: [{ text: "ferries", subject: "two" }] },
    ]
    const tasks = plan(sources)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ params: { subreddit: "examples", limit: 7 } })
    expect(tasks[0]!.params!.context).toMatchObject({ subjects: [{ label: "one", provenance: "query" }, { label: "two", provenance: "query" }] })
  })

  it("keeps an invalid subreddit as a task that fails visibly instead of dropping it", () => {
    const tasks = plan([{ options: { subreddit: "not a name" } }])
    expect(tasks.map((t) => t.id)).toEqual(["invalid:not a name"])
  })
})

describe("reddit fetch", () => {
  it("reads the listing JSON from the connected page and closes the tab", async () => {
    const browser = browserOf({ fetchStatus: 200, fetchBody: listing([post()]) })
    const result = await reddit.fetch(asTask(redditTask("examples", 5)), { name: "browser", browser }, fetchContext)
    expect(browser.calls.opened).toEqual(["https://www.reddit.com/r/examples/hot/?limit=5"])
    expect(browser.calls.closed).toHaveLength(1)
    expect(browser.calls.waited).toEqual([])
    expect(result.raws[0]).toMatchObject({ ext: "json", httpStatus: 200 })
    const stored = JSON.parse(new TextDecoder().decode(result.raws[0]!.bytes))
    expect(stored.listing).toBe("json")
    expect(stored.data.children[0].data.id).toBe("1abc")
  })

  it("falls back to the rendered page when the JSON endpoint refuses, and reads the ratio the page gives", async () => {
    const children = [{ data: post({ id: "2def", title: "A link post", url: "https://join.example.test/post", is_self: false, upvote_ratio: undefined, domain: "join.example.test" }) }, { data: post({ id: "3ghi", score: undefined }) }]
    const browser = browserOf({ page: { data: { children } } })
    const result = await reddit.fetch(asTask(redditTask("examples", 5)), { name: "browser", browser }, fetchContext)
    expect(browser.calls.fetchStatus).toBe(403)
    expect(browser.calls.waited).toEqual([{ selector: "shreddit-post", timeoutMs: 30000 }])
    const stored = JSON.parse(new TextDecoder().decode(result.raws[0]!.bytes))
    expect(stored.listing).toBe("page")
    expect(stored.data.children).toHaveLength(2)
  })

  it("fails empty when neither path reads a post", async () => {
    const browser = browserOf({ page: { data: { children: [] } } })
    await expect(reddit.fetch(asTask(redditTask("examples", 5)), { name: "browser", browser }, fetchContext)).rejects.toMatchObject({ cause: "empty" })
    expect(browser.calls.closed).toHaveLength(1)
  })

  it("refuses a transport that is not the browser", async () => {
    const http = { async request(): Promise<HttpResponse> { throw new Error("no network") } }
    await expect(reddit.fetch(asTask(redditTask("examples", 5)), { name: "http", http }, fetchContext)).rejects.toMatchObject({ cause: "blocked" })
  })
})

describe("reddit parse", () => {
  it("gives a text and a link post, with subreddit, ratio, actors and counters", async () => {
    const bytes = listing([
      post(),
      post({ id: "2def", title: "A link post", url: "https://join.example.test/post", is_self: false, domain: "join.example.test" }),
      post({ id: "3jkl", author: "[deleted]", score: undefined, num_comments: undefined }),
    ])
    const result = await reddit.parse(input(bytes))
    expect(result.items).toHaveLength(3)
    const [text, link, deleted] = result.items!
    expect(text).toMatchObject({
      id: "reddit:1abc",
      source: "reddit",
      kind: "post",
      url: "https://www.reddit.com/r/examples/comments/1abc/a_post_about_ferries/",
      ext: { subreddit: "examples", listing: "json", postKind: "text", upvoteRatio: 0.91 },
    })
    expect(text!.postedAt).toBe(new Date(1764000000 * 1000).toISOString())
    expect(link).toMatchObject({
      ext: { postKind: "link", domain: "join.example.test" },
      outboundLinks: ["https://join.example.test/post"],
      links: { target: "https://join.example.test/post" },
    })
    expect(deleted!.authorRef).toBeUndefined()
    expect(result.actors).toEqual([{ ref: "reddit:u:jo", handle: "jo", profileUrl: "https://www.reddit.com/user/jo/", audience: [] }])
    expect(result.observations).toEqual([
      { itemId: "reddit:1abc", metrics: { score: 12, comments: 3 } },
      { itemId: "reddit:2def", metrics: { score: 12, comments: 3 } },
      { itemId: "reddit:3jkl", metrics: {} },
    ])
  })

  it("is replayable and gives nothing on a refused raw", async () => {
    const bytes = listing([post()])
    const a = await reddit.parse(input(bytes))
    const b = await reddit.parse(input(bytes, { ref: "raw/reddit/2026-12/y.json.gz", fetchedAt: "2026-12-01T00:00:00Z" }))
    expect(b).toEqual(a)
    expect(await reddit.parse(input(bytes, { httpStatus: 403 }))).toEqual({})
  })
})

describe("reddit in an engine run", () => {
  it("collects posts through the browser and reports the connector as skipped without one", async () => {
    const browser = browserOf({ page: { data: { children: [{ data: post() }] } } })
    const store = memoryStore()
    const report = await createCollector({ store, transports: { browser }, connectors: [reddit], clock: fakeClock() }).run({
      sources: [{ connector: "reddit", queries: [], options: { subreddit: "examples", limit: 5 } }],
      workers: 2,
    })
    expect(report.connectors[0]).toMatchObject({ status: "ok", tasks: { done: 1, failed: 0 }, newItems: 1 })
    const items = (await readAll(store.items())).records
    expect(items.map((i) => i.id)).toEqual(["reddit:1abc"])

    const bare = memoryStore()
    const skipped = await createCollector({ store: bare, transports: { http: { async request() { throw new Error("no network") } } }, connectors: [reddit], clock: fakeClock() }).run({
      sources: [{ connector: "reddit", queries: [], options: { subreddit: "examples" } }],
      workers: 2,
    })
    expect(skipped.connectors[0]).toMatchObject({ status: "skipped" })
    expect((await readAll(bare.items())).records).toEqual([])
  })
})
