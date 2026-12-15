import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CollectItem, canonicalUrl, createCollector, itemIdFromUrl, memoryStore, readAll, type HttpRequest, type HttpResponse, type ParseInput } from "../index"
import { shippedConnectors, web, webTask, extractArticle } from "../connectors"
import { enc, fakeBrowser, fakeClock, fakeHttp } from "./engine-helpers"

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(__dirname, "fixtures", "web", name)))

const input = (name: string, url: string, over: Partial<ParseInput["raw"]> = {}): ParseInput => ({
  connector: "web",
  task: { id: canonicalUrl(url), kind: "read", params: { url } },
  raw: { ref: "raw/web/2026-11/x.html.gz", url, ext: name.endsWith(".pdf") ? "pdf" : "html", bytes: fixture(name), httpStatus: 200, fetchedAt: "2026-11-28T10:00:00Z", transport: "http", ...over },
})

async function parseItem(name: string, url: string) {
  const result = await web.parse(input(name, url))
  expect(result.items).toHaveLength(1)
  return { item: result.items![0]!, actors: result.actors ?? [] }
}

describe("web connector declaration", () => {
  it("is shipped, reads by URL over http then browser, with no access and no counters", () => {
    expect(shippedConnectors).toContain(web)
    expect(web).toMatchObject({ id: "web", transports: ["http", "browser"], access: { level: "none" }, capabilities: ["read-by-url"], counters: [] })
  })
})

describe("web plan", () => {
  const plan = (sources: Array<{ options?: Record<string, unknown>; queries?: Array<{ text: string; subject: string }>; instance?: string }>) =>
    web.plan({ sources: sources.map((s) => ({ connector: "web", queries: [], ...s })), workers: 8 }, sources.map((s) => ({ connector: "web", queries: [], ...s })))

  it("makes one task per URL from options.urls and from URL queries, deterministically and without duplicates", () => {
    const sources = [
      { options: { urls: ["https://a.example.test/x?utm_source=q", "https://a.example.test/x/", "https://b.example.test/y#top"] }, instance: "blog" },
      { queries: [{ text: "https://c.example.test/z", subject: "ferries" }] },
    ]
    const tasks = plan(sources)
    expect(tasks.map((t) => t.id)).toEqual(["https://a.example.test/x", "https://b.example.test/y", "https://c.example.test/z"])
    expect(plan(sources)).toEqual(tasks)
    expect(tasks[0]).toMatchObject({ kind: "read", params: { context: { sourceInstance: "blog" } } })
    expect(tasks[2]!.params?.context).toMatchObject({ subjects: [{ label: "ferries", provenance: "query" }], query: "https://c.example.test/z" })
  })

  it("merges the subjects of the same page asked twice", () => {
    const tasks = plan([{ options: { urls: ["https://a.example.test/x"] }, queries: [{ text: "https://a.example.test/x/", subject: "one" }, { text: "https://a.example.test/x?utm_source=z", subject: "one" }] }, { queries: [{ text: "https://a.example.test/x", subject: "two" }] }])
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.params?.context).toMatchObject({ subjects: [{ label: "one", provenance: "query" }, { label: "two", provenance: "query" }] })
  })

  it("keeps a non-URL entry as a task that fails visibly instead of dropping it", () => {
    const tasks = plan([{ options: { urls: ["not a url"] } }, { queries: [{ text: "some words", subject: "s" }] }])
    expect(tasks.map((t) => t.id)).toEqual(["invalid:not a url", "invalid:some words"])
  })

  it("webTask gives the same id for the same canonical URL", () => {
    expect(webTask("https://X.example.test/a/?fbclid=1#f").id).toBe(webTask("https://x.example.test/a").id)
    expect(webTask("https://x.example.test/a", { from: "hackernews:1" }).params).toEqual({ url: "https://x.example.test/a", context: { from: "hackernews:1" } })
  })
})

describe("web parse on fixtures", () => {
  it("news article with JSON-LD", async () => {
    const { item, actors } = await parseItem("news.html", "https://news.example.test/2026/03/ferry-timetable")
    expect(item).toMatchObject({
      source: "web",
      kind: "article",
      title: "Harbour council approves new ferry timetable",
      language: "en",
      publishedAt: "2026-03-04T09:30:00+01:00",
      canonicalUrl: "https://news.example.test/2026/03/ferry-timetable",
      authorRef: "web:news.example.test/marta-oyelaran",
      textTruncated: false,
      hasMedia: true,
      ext: { site: "The Example Ledger", extractedAuthor: "Marta Oyelaran", extraction: "ok" },
    })
    expect(item.id).toBe(await itemIdFromUrl("web", "https://news.example.test/2026/03/ferry-timetable"))
    expect(item.text).toContain("Councillors spent almost two hours")
    expect(item.text).toContain("\n\n")
    expect(item.text).not.toContain("Related stories")
    expect(item.text).not.toContain("Great news for commuters")
    expect(item.text).not.toContain("Copyright")
    expect(item.text).not.toContain("Politics")
    expect(item.wordCount).toBe(item.text!.split(/\s+/).length)
    expect(item.contentId).toMatch(/^[0-9a-f]{64}$/)
    expect(item.outboundLinks).toEqual(["https://records.example.test/council/minutes-2026-03", "https://harbour.example.test/plans/ferry"])
    expect(actors).toEqual([{ ref: "web:news.example.test/marta-oyelaran", displayName: "Marta Oyelaran", audience: [] }])
    expect(CollectItem.safeParse({ ...item, firstSeenAt: "2026-11-28T10:00:00Z" }).success).toBe(true)
  })

  it("blog with a byline, a date in a time element and a canonical that leaves the site", async () => {
    const { item } = await parseItem("blog.html", "https://blog.example.test/pain-au-levain?utm_medium=x")
    expect(item).toMatchObject({
      title: "Notes sur le pain au levain",
      language: "fr",
      publishedAt: "2026-02-11",
      // The declared canonical is on another site, so the final URL is used.
      canonicalUrl: "https://blog.example.test/pain-au-levain",
      authorRef: "web:blog.example.test/camille-dupre",
      ext: { site: "blog.example.test", extractedAuthor: "Camille Dupré" },
    })
    expect(item.text).toContain("trois ans")
    expect(item.text).not.toContain("Archives")
    expect(item.text).not.toContain("Par Camille")
    // The tracking parameter and the fragment are removed from the link.
    expect(item.outboundLinks).toEqual(["https://farine.example.test/guide"])
  })

  it("docs page keeps headings, code and lists, has no author or date", async () => {
    const { item, actors } = await parseItem("docs.html", "https://docs.example.test/docs/retries")
    expect(item.title).toBe("Configuring retries")
    expect(item.ext).toMatchObject({ site: "Widget Toolkit Docs" })
    expect(item.authorRef).toBeUndefined()
    expect(item.publishedAt).toBeUndefined()
    expect(actors).toEqual([])
    expect(item.text).toContain("Options")
    expect(item.text).toContain('retries: 3,\n  backoff: "exponential"')
    expect(item.text).toContain("- Transient network errors are retried.")
    expect(item.text).not.toContain("Introduction")
    expect(item.outboundLinks).toEqual(["https://docs.example.test/docs/timeouts"])
  })

  it("page with heavy navigation, share links and comments keeps only the body", async () => {
    const { item } = await parseItem("heavy-nav.html", "https://coast.example.test/lighthouse")
    expect(item.text).toContain("nine nights in a row")
    expect(item.text).toContain("the harbour bar was full")
    for (const noise of ["Home", "Tides", "Share", "First!", "buy now", "Privacy"]) expect(item.text).not.toContain(noise)
    expect(item.outboundLinks).toEqual(["https://archive.example.test/lighthouse"])
    expect(item.title).toBe("Why the lighthouse stayed dark")
  })

  it("teaser page keeps the visible text and flags the paywall", async () => {
    const { item } = await parseItem("paywall.html", "https://metro.example.test/corner-shop")
    expect(item.ext).toMatchObject({ extraction: "ok", paywalled: true, extractedAuthor: "Jonas Pellerin" })
    expect(item.text).toContain("neighbourhood shop")
    expect(item.text).not.toContain("Subscribe to keep reading")
    expect(item.publishedAt).toBe("2026-01-20")
  })

  it("an empty JS-only shell gives no item", async () => {
    expect(await web.parse(input("shell.html", "https://app.example.test/"))).toEqual({})
  })

  it("a non-HTML raw is kept and gives no item", async () => {
    expect(await web.parse(input("report.pdf", "https://files.example.test/report.pdf"))).toEqual({})
  })

  it("a blocked status gives no item", async () => {
    expect(await web.parse(input("news.html", "https://news.example.test/a", { httpStatus: 403 }))).toEqual({})
  })

  it("is replayable: the same raw always gives the same records", async () => {
    const a = await web.parse(input("news.html", "https://news.example.test/2026/03/ferry-timetable"))
    const b = await web.parse(input("news.html", "https://news.example.test/2026/03/ferry-timetable", { ref: "raw/web/2026-12/other.html.gz", fetchedAt: "2026-12-01T00:00:00Z", transport: "browser" }))
    expect(b).toEqual(a)
  })

  it("caps a very long text on a paragraph boundary", async () => {
    const { extractArticle } = await import("../connectors")
    const para = "Another sentence about the harbour and its ferries, repeated for length. ".repeat(6).trim()
    const html = `<html><body><article>${Array.from({ length: 40 }, () => `<p>${para}</p>`).join("")}</article></body></html>`
    const r = extractArticle(html, "https://x.example.test/long", { maxChars: 2000 })
    expect(r.textTruncated).toBe(true)
    expect(r.text.length).toBeLessThanOrEqual(2000)
    expect(r.text.endsWith("length.")).toBe(true)
  })

  it("skips a bare \"by\" label and reads the name beside it", async () => {
    const { extractArticle } = await import("../connectors")
    const body = "<p>" + "Some words about a subject that readers care about, written plainly. ".repeat(3) + "</p>"
    const html = `<html><body><article><div class="entry-meta"><span class="byline"> by </span> <span class="author vcard"><a href="/author/jo">Jo Example</a></span></div>${body}</article></body></html>`
    expect(extractArticle(html, "https://x.example.test/b").author).toBe("Jo Example")
  })

  it("reads the article type of a JSON-LD block written as a full URL", async () => {
    const { extractArticle } = await import("../connectors")
    const body = "<p>" + "Some words about a subject that readers care about, written plainly. ".repeat(3) + "</p>"
    const html = `<html><head><script type="application/ld+json">{"@type":"https://schema.org/BlogPosting","author":{"name":"Ada Example"}}</script></head><body><article>${body}</article></body></html>`
    expect(extractArticle(html, "https://x.example.test/t").author).toBe("Ada Example")
  })

  it("survives malformed markup", async () => {
    const { extractArticle } = await import("../connectors")
    const html = `<html><body><div><p>Unclosed paragraph with enough words to count as real article text for the extractor, truly.<p>Second one &amp; more words here &#233; and &unknown; entity, ok.<div><span>x</div></body>`
    const r = extractArticle(html, "https://x.example.test/m")
    expect(r.extraction).toBe("ok")
    expect(r.text).toContain("Second one & more words here é and &unknown; entity")
  })
})

describe("web in an engine run", () => {
  const run = async (urls: string[], http = fakeHttp(), browser?: ReturnType<typeof fakeBrowser>) => {
    const store = memoryStore()
    const report = await createCollector({ store, transports: browser ? { http, browser } : { http }, connectors: [web], clock: fakeClock() }).run({
      sources: [{ connector: "web", queries: [], options: { urls } }],
      workers: 2,
    })
    return { store, report, http }
  }
  const html = (name: string, type = "text/html; charset=utf-8") => (r: HttpRequest): HttpResponse => ({ status: 200, headers: { "content-type": type }, body: fixture(name), url: r.url })

  it("stores an item and an actor for an article, and nothing for a PDF whose raw is kept", async () => {
    const http = fakeHttp()
    http.respond.set("https://news.example.test/a", html("news.html"))
    http.respond.set("https://files.example.test/r.pdf", html("report.pdf", "application/pdf"))
    const { store, report } = await run(["https://news.example.test/a", "https://files.example.test/r.pdf"], http)
    expect(report.connectors[0]).toMatchObject({ status: "ok", tasks: { done: 2, failed: 0 }, newItems: 1 })
    const items = (await readAll(store.items())).records
    expect(items.map((i) => i.url)).toEqual(["https://news.example.test/a"])
    expect(items[0]!.authorRef).toBe("web:news.example.test/marta-oyelaran")
    expect((await readAll(store.actors())).records).toHaveLength(1)
    expect((await readAll(store.rawIndex())).records.map((r) => r.ext).sort()).toEqual(["html", "pdf"])
  })

  it("an empty shell keeps its raw as empty, tries the browser, and records when none is available", async () => {
    const http = fakeHttp()
    http.respond.set("https://app.example.test/", html("shell.html"))
    const { store, report } = await run(["https://app.example.test/"], http)
    expect(report.connectors[0]).toMatchObject({ status: "failed", tasks: { failed: 1 }, failures: { empty: 1 }, newItems: 0 })
    expect(http.calls).toHaveLength(1)
    const index = (await readAll(store.rawIndex())).records
    expect(index).toHaveLength(1)
    expect(index[0]).toMatchObject({ failure: "empty", transport: "http", ext: "html" })
  })

  it("an empty shell falls back to the browser when one is available", async () => {
    const http = fakeHttp()
    http.respond.set("https://app.example.test/", html("shell.html"))
    const browser = fakeBrowser()
    browser.evaluate = async () => new TextDecoder().decode(fixture("news.html")) as never
    const { store, report } = await run(["https://app.example.test/"], http, browser)
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 1, escalations: [{ from: "http", to: "browser", count: 1 }] })
    expect(browser.opened).toEqual(["https://app.example.test/"])
    expect((await readAll(store.items())).records).toHaveLength(1)
  })

  it("reads a large page in bounded chunks through the browser", async () => {
    const http = fakeHttp()
    http.respond.set("https://big.example.test/a", () => ({ status: 200, headers: { "content-type": "text/html" }, body: enc("<html><body></body></html>"), url: "https://big.example.test/a" }))
    const big = "word ".repeat(50_000)
    const full = `<html><head><title>Big</title></head><body><article><p>${big}</p></article></body></html>`
    let calls = 0
    const browser = fakeBrowser()
    browser.evaluate = async (_p: any, script: string) => {
      calls++
      const m = /outerHTML\.slice\((\d+),(\d+)\)/.exec(script)
      if (!m) return full as any
      const s = +m[1]!, e = +m[2]!
      return full.slice(s, e) as any
    }
    const { store, report } = await run(["https://big.example.test/a"], http, browser)
    expect(calls).toBeGreaterThan(1)
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 1 })
    const items = (await readAll(store.items())).records
    expect(items[0]!.textTruncated).toBe(true)
    expect(items[0]!.text!.startsWith("word ")).toBe(true)
    expect(items[0]!.wordCount).toBeGreaterThan(100)
  })

  it("a 403 falls back; a 404 is a final http failure", async () => {
    const http = fakeHttp()
    http.respond.set("https://a.example.test/", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://a.example.test/" }))
    const { report } = await run(["https://a.example.test/", "https://b.example.test/"], http)
    expect(report.connectors[0]).toMatchObject({ status: "failed", failures: { blocked: 1, http: 1 } })
  })

  it("a task whose URL is not valid fails visibly", async () => {
    const { report } = await run(["nope"])
    expect(report.connectors[0]).toMatchObject({ status: "failed", failures: { other: 1 } })
  })
})

describe("web title (host prefix)", () => {
  const page = (titleTag: string, og?: string, jsonldHeadline?: string, h1?: string) => `
<html>
<head>
  ${og ? `<meta property="og:title" content="${og}">` : ""}
  ${jsonldHeadline ? `<script type="application/ld+json">{"@type":"NewsArticle","headline":"${jsonldHeadline}"}</script>` : ""}
  <title>${titleTag}</title>
</head>
<body>${h1 ? `<h1>${h1}</h1>` : ""}<p>Enough words here to count as real article text for the extractor, truly this is a real article with plenty of content.</p></body>
</html>`

  it("uses og:title over a decorated live <title>", () => {
    const r = extractArticle(page("Host prefix | Live Title", "OG Title"), "https://x.example.test/a")
    expect(r.title).toBe("OG Title")
  })
  it("uses the JSON-LD headline over a decorated live <title>", () => {
    const r = extractArticle(page("Host prefix | Live Title", undefined, "JSON-LD Headline"), "https://x.example.test/a")
    expect(r.title).toBe("JSON-LD Headline")
  })
  it("uses the first h1 over a decorated live <title>", () => {
    const r = extractArticle(page("Host prefix | Live Title", undefined, undefined, "H1 Title"), "https://x.example.test/a")
    expect(r.title).toBe("H1 Title")
  })
  it("falls back to the live <title> only when nothing else names the page", () => {
    const r = extractArticle(page("Real Article Title"), "https://x.example.test/a")
    expect(r.title).toBe("Real Article Title")
  })
  it("strips a host suffix from the live <title> when it is the last resort", () => {
    const r = extractArticle(page("Real Article Title | x.example.test"), "https://x.example.test/a")
    expect(r.title).toBe("Real Article Title")
  })
})
