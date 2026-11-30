import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createCollector, memoryStore, readAll, type HttpRequest, type HttpResponse, type ParseInput } from "../index"
import { shippedConnectors, hackernews, hackernewsSearchTask, webTask } from "../connectors"
import { enc, fakeClock, fakeHttp } from "./engine-helpers"

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, "fixtures", "web", name)))

const SEARCH = "https://hn.algolia.com/api/v1/search?query=MCP&tags=story&hitsPerPage=5"

const hit = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  objectID: "44502318",
  title: "Supabase MCP can leak your entire SQL database",
  author: "rexpository",
  points: 131,
  num_comments: 42,
  created_at: "2026-11-20T09:00:00Z",
  url: "https://news.example.test/2026/03/ferry-timetable",
  ...over,
})

const searchAnswer = (hits: Array<Record<string, unknown>>): Uint8Array => enc({ hits, nbHits: hits.length })

const input = (task: { id: string; kind?: string; params?: Record<string, unknown> }, bytes: Uint8Array, over: Partial<ParseInput["raw"]> = {}): ParseInput => ({
  connector: "hackernews",
  task: asTask(task),
  raw: { ref: "raw/hackernews/2026-11/x.json.gz", url: SEARCH, ext: "json", bytes, httpStatus: 200, fetchedAt: "2026-11-30T10:00:00Z", transport: "http", ...over },
})

const searchTask = () => hackernewsSearchTask("MCP", 5, "story", { query: "MCP", subjects: [{ label: "protocol", provenance: "query" }] })

const fetchContext = { secrets: { get: async () => undefined }, now: "2026-11-30T10:00:00Z" }

/** The task type fetch and parse take: params filled. */
const asTask = (t: { id: string; kind?: string; params?: Record<string, unknown> }): Parameters<typeof hackernews.fetch>[0] =>
  ({ id: t.id, ...(t.kind ? { kind: t.kind } : {}), params: t.params ?? {} })

describe("hackernews connector declaration", () => {
  it("is shipped, over http without a key, with points as its primary counter", () => {
    expect(shippedConnectors).toContain(hackernews)
    expect(hackernews).toMatchObject({
      id: "hackernews",
      transports: ["http"],
      access: { level: "none" },
      capabilities: ["search", "author-profile"],
      counters: [{ name: "points", primary: true }, { name: "comments" }],
    })
  })
})

describe("hackernews plan", () => {
  const plan = (sources: Array<{ options?: Record<string, unknown>; instance?: string; queries: Array<{ text: string; subject: string }> }>) =>
    hackernews.plan({ sources: sources.map((s) => ({ connector: "hackernews", ...s })), workers: 8 }, sources.map((s) => ({ connector: "hackernews", ...s })))

  it("makes one deterministic search task per query, labelled by its subject", () => {
    const sources = [{ options: { limit: 3 }, queries: [{ text: " MCP ", subject: "protocol" }, { text: "MCP", subject: "other" }] }]
    const tasks = plan(sources)
    expect(tasks.map((t) => t.id)).toEqual(["search:mcp:story"])
    expect(plan(sources)).toEqual(tasks)
    expect(tasks[0]).toMatchObject({ kind: "search", params: { query: "MCP", limit: 3, tags: "story" } })
    expect(tasks[0]!.params!.context).toMatchObject({ query: "MCP", subjects: [{ label: "protocol", provenance: "query" }, { label: "other", provenance: "query" }] })
  })

  it("keeps the larger limit when the same search is asked twice", () => {
    const sources = [
      { options: { limit: 3 }, queries: [{ text: "MCP", subject: "one" }] },
      { options: { limit: 7 }, queries: [{ text: "MCP", subject: "two" }] },
    ]
    const tasks = plan(sources)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ params: { limit: 7 } })
    expect(tasks[0]!.params!.context).toMatchObject({ subjects: [{ label: "one", provenance: "query" }, { label: "two", provenance: "query" }] })
  })

  it("keeps an empty query as a task that fails visibly instead of dropping it", () => {
    const tasks = plan([{ queries: [{ text: " ", subject: "s" }] }])
    expect(tasks.map((t) => t.id)).toEqual(["invalid: "])
  })
})

describe("hackernews fetch", () => {
  it("stores the search answer and queues the submitter and the linked article once each", async () => {
    const http = fakeHttp()
    http.respond.set(SEARCH, () => ({ status: 200, headers: {}, body: searchAnswer([hit(), hit({ objectID: "2", author: "rexpository", url: undefined, title: "Ask HN: what is MCP" })]), url: SEARCH }))
    const result = await hackernews.fetch(asTask(searchTask()), { name: "http", http }, fetchContext)
    expect(result.raws[0]).toMatchObject({ ext: "json", httpStatus: 200 })
    expect(result.tasks!.map((t) => t.id)).toEqual([
      "user:rexpository",
      webTask("https://news.example.test/2026/03/ferry-timetable").id,
    ])
    expect(result.tasks![1]).toMatchObject({ kind: "read" })
    expect((result.tasks![1]!.params!.context as Record<string, unknown>).from).toBe("hackernews:44502318")
  })

  it("reads the article over http; a refused one keeps its raw for the engine to classify, an empty one fails", async () => {
    const http = fakeHttp()
    http.respond.set("https://news.example.test/2026/03/ferry-timetable", (r: HttpRequest) => ({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: fixture("news.html"), url: r.url }))
    const article = webTask("https://news.example.test/2026/03/ferry-timetable")
    const ok = await hackernews.fetch(asTask(article), { name: "http", http }, fetchContext)
    expect(ok.raws[0]).toMatchObject({ ext: "html" })

    http.respond.set("https://blocked.example.test/a", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://blocked.example.test/a" }))
    const refused = await hackernews.fetch(asTask(webTask("https://blocked.example.test/a")), { name: "http", http }, fetchContext)
    expect(refused.raws[0]).toMatchObject({ httpStatus: 403 })

    http.respond.set("https://empty.example.test/", (r: HttpRequest) => ({ status: 200, headers: { "content-type": "text/html" }, body: fixture("shell.html"), url: r.url }))
    await expect(hackernews.fetch(asTask(webTask("https://empty.example.test/")), { name: "http", http }, fetchContext)).rejects.toMatchObject({ cause: "empty" })
  })

  it("fetches the submitter's page", async () => {
    const http = fakeHttp()
    http.respond.set("https://hn.algolia.com/api/v1/users/rexpository", () => ({ status: 200, headers: {}, body: enc({ username: "rexpository", karma: 329, created_at: "2020-01-02T03:04:05Z" }), url: "https://hn.algolia.com/api/v1/users/rexpository" }))
    const result = await hackernews.fetch(asTask({ id: "user:rexpository", kind: "user", params: { name: "rexpository" } }), { name: "http", http }, fetchContext)
    expect(result.raws[0]).toMatchObject({ ext: "json", httpStatus: 200 })
  })
})

describe("hackernews parse", () => {
  it("gives submissions with their article link, actors and counters, and no zero for a missing counter", async () => {
    const result = await hackernews.parse(input(searchTask(), searchAnswer([
      hit(),
      hit({ objectID: "2", url: undefined, title: "Ask HN: what is MCP", points: null, num_comments: null }),
    ])))
    expect(result.items).toHaveLength(2)
    const [linked, self] = result.items!
    expect(linked).toMatchObject({
      id: "hackernews:44502318",
      source: "hackernews",
      kind: "submission",
      url: "https://news.ycombinator.com/item?id=44502318",
      title: "Supabase MCP can leak your entire SQL database",
      authorRef: "hackernews:u:rexpository",
      submitterRef: "hackernews:u:rexpository",
      postedAt: "2026-11-20T09:00:00Z",
      outboundLinks: ["https://news.example.test/2026/03/ferry-timetable"],
      links: { target: "https://news.example.test/2026/03/ferry-timetable" },
      ext: { query: "MCP", tags: "story", articleUrl: "https://news.example.test/2026/03/ferry-timetable" },
    })
    expect(self).toMatchObject({ ext: { selfSubmission: true } })
    expect(self!.links).toBeUndefined()
    expect(result.actors).toBeUndefined()
    expect(result.observations).toEqual([
      { itemId: "hackernews:44502318", metrics: { points: 131, comments: 42 } },
      { itemId: "hackernews:2", metrics: {} },
    ])
  })

  it("gives the submitter's karma as a typed reading, and the reason when it is not exposed", async () => {
    const user = (karma: unknown): ParseInput => ({
      connector: "hackernews",
      task: asTask({ id: "user:jo", kind: "user", params: { name: "jo" } }),
      raw: { ref: "raw/hackernews/2026-11/u.json.gz", url: "https://hn.algolia.com/api/v1/users/jo", ext: "json", bytes: enc({ username: "jo", karma, created_at: "2020-01-02T03:04:05Z" }), httpStatus: 200, fetchedAt: "2026-11-30T10:00:00Z", transport: "http" },
    })
    expect(await hackernews.parse(user(329))).toEqual({
      actors: [{ ref: "hackernews:u:jo", handle: "jo", profileUrl: "https://news.ycombinator.com/user?id=jo", accountCreatedAt: "2020-01-02T03:04:05Z", audience: [{ measuredAt: "2026-11-30T10:00:00Z", kind: "karma", value: 329, rawValue: "329" }] }],
    })
    expect(await hackernews.parse(user(undefined))).toEqual({
      actors: [{ ref: "hackernews:u:jo", handle: "jo", profileUrl: "https://news.ycombinator.com/user?id=jo", accountCreatedAt: "2020-01-02T03:04:05Z", audience: [{ measuredAt: "2026-11-30T10:00:00Z", kind: "karma", unknown: "not_exposed" }] }],
    })
  })

  it("gives the article in the web connector's shape, linked by canonical URL", async () => {
    const article = webTask("https://news.example.test/2026/03/ferry-timetable", { from: "hackernews:44502318" })
    const raw: ParseInput = {
      connector: "hackernews",
      task: asTask(article),
      raw: {
        ref: "raw/hackernews/2026-11/a.html.gz",
        url: "https://news.example.test/2026/03/ferry-timetable",
        ext: "html",
        bytes: fixture("news.html"),
        httpStatus: 200,
        contentType: "text/html; charset=utf-8",
        fetchedAt: "2026-11-30T10:00:00Z",
        transport: "http",
      },
    }
    const result = await hackernews.parse(raw)
    expect(result.items).toHaveLength(1)
    const item = result.items![0]!
    expect(item).toMatchObject({
      source: "web",
      kind: "article",
      url: "https://news.example.test/2026/03/ferry-timetable",
      canonicalUrl: "https://news.example.test/2026/03/ferry-timetable",
      title: "Harbour council approves new ferry timetable",
      authorRef: "web:news.example.test/marta-oyelaran",
      ext: { site: "The Example Ledger", extraction: "ok" },
    })
    expect(item.contentId).toMatch(/^[0-9a-f]{64}$/)
    expect(result.actors).toEqual([{ ref: "web:news.example.test/marta-oyelaran", displayName: "Marta Oyelaran", audience: [] }])
  })

  it("is replayable and gives nothing on a refused raw", async () => {
    const bytes = searchAnswer([hit()])
    const a = await hackernews.parse(input(searchTask(), bytes))
    const b = await hackernews.parse(input(searchTask(), bytes, { ref: "raw/hackernews/2026-12/y.json.gz", fetchedAt: "2026-12-01T00:00:00Z" }))
    expect(b).toEqual(a)
    expect(await hackernews.parse(input(searchTask(), bytes, { httpStatus: 429 }))).toEqual({})
  })
})

describe("hackernews in an engine run", () => {
  it("collects the submission, its article and the submitter's karma from one query", async () => {
    const http = fakeHttp()
    http.respond.set(SEARCH, () => ({ status: 200, headers: {}, body: searchAnswer([hit()]), url: SEARCH }))
    http.respond.set("https://hn.algolia.com/api/v1/users/rexpository", () => ({ status: 200, headers: {}, body: enc({ username: "rexpository", karma: 329, created_at: "2020-01-02T03:04:05Z" }), url: "https://hn.algolia.com/api/v1/users/rexpository" }))
    http.respond.set("https://news.example.test/2026/03/ferry-timetable", (r: HttpRequest): HttpResponse => ({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: fixture("news.html"), url: r.url }))
    const store = memoryStore()
    const report = await createCollector({ store, transports: { http }, connectors: [hackernews], clock: fakeClock() }).run({
      sources: [{ connector: "hackernews", queries: [{ text: "MCP", subject: "protocol" }], options: { limit: 5 } }],
      workers: 2,
    })
    expect(report.connectors[0]).toMatchObject({ status: "ok", tasks: { done: 3, failed: 0 }, newItems: 2 })
    const items = (await readAll(store.items())).records
    expect(items.map((i) => [i.source, i.kind])).toEqual([["hackernews", "submission"], ["web", "article"]])
    expect(items[0]!.links).toEqual({ target: "https://news.example.test/2026/03/ferry-timetable" })
    const actors = (await readAll(store.actors())).records
    expect(actors.map((a) => a.ref).sort()).toEqual(["hackernews:u:rexpository", "web:news.example.test/marta-oyelaran"])
    const submitter = actors.find((a) => a.ref === "hackernews:u:rexpository")!
    expect(submitter.audience).toEqual([{ measuredAt: expect.any(String), kind: "karma", value: 329, rawValue: "329" }])
    const submissions = (await readAll(store.observations())).records
    expect(submissions).toEqual([expect.objectContaining({ itemId: "hackernews:44502318", metrics: { points: 131, comments: 42 } })])
  })
})
