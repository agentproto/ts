import { afterEach, describe, expect, it } from "vitest"
import { TransportError, createCollector, createConnectorRegistry, defineConnector, memoryStore, readAll } from "../index"
import {
  type BrowserClock,
  type BrowserTransportHandle,
  type BrowserTransportOptions,
  CHROME_DEVTOOLS_PROFILE,
  CHROME_DEVTOOLS_INDEX_PROFILE,
  TAB_TOOLS_PROFILE,
  createBrowserTransport,
  createMcpClient,
  detectChallengeInBody,
} from "../node"
import { enc, fakeConnector, fakeHttp, recipeOf } from "./engine-helpers"
import { type FakeMcp, type FakeMcpOptions, type FakeSite, startFakeMcp } from "./fake-mcp"

const servers: FakeMcp[] = []
afterEach(async () => {
  while (servers.length) await servers.pop()!.close()
})

const SITE: Record<string, FakeSite> = {
  "https://a.test/cf": { status: 403, contentType: "text/plain", text: "x", headers: { "cf-mitigated": "challenge" } },
  "https://a.test/huge-cf": { status: 403, contentType: "text/html", text: `<div class="cf-turnstile"></div>${"x".repeat(500)}` },
  "https://a.test/huge": { status: 200, contentType: "text/plain", text: "y".repeat(500) },
  "https://a.test/redirected": { redirect: "https://a.test/page" },
  "https://c.test/loads-more": { contentType: "text/html", text: "page one", onScroll: "https://c.test/check" },
  "https://c.test/slow": { contentType: "text/html", text: "loading", onQuery: "https://c.test/check" },
  "https://a.test/": { contentType: "text/html", text: "home of a", title: "A" },
  "https://a.test/page": { contentType: "text/html", text: "a page", title: "overlay | A page" },
  "https://a.test/api": { contentType: "application/json", text: '{"n":1}' },
  "https://a.test/to-b": { redirect: "https://b.test/api" },
  "https://a.test/blocked": { status: 403, contentType: "text/html", text: '<html><div id="cf-challenge-running"></div></html>' },
  "https://a.test/denied": { status: 403, contentType: "application/json", text: '{"error":"no"}' },
  "https://b.test/": { contentType: "text/html", text: "home of b" },
  "https://b.test/api": { contentType: "application/json", text: '{"b":true}' },
  "https://c.test/check": { contentType: "text/html", text: "Verify you are human", title: "Just a moment...", selectors: ["#challenge-form"] },
  "https://c.test/text-only": { contentType: "text/html", text: "Checking your browser before accessing the site" },
  "https://c.test/article": { contentType: "text/html", text: ("An article about captcha design and bots. ".repeat(100)), title: "captcha design" },
  "https://c.test/wait": { contentType: "text/html", text: "x", selectors: ["#ready"] },
}

async function setup(mcp: FakeMcpOptions = {}, extra: Partial<BrowserTransportOptions> = {}) {
  const server = await startFakeMcp({ site: structuredClone(SITE), ...mcp })
  servers.push(server)
  const client = createMcpClient({ endpoint: server.endpoint, timeoutMs: 2000 })
  const profile = { "tab-tools": TAB_TOOLS_PROFILE, "chrome-devtools": CHROME_DEVTOOLS_PROFILE, "chrome-devtools-index": CHROME_DEVTOOLS_INDEX_PROFILE }[mcp.profile ?? "tab-tools"]
  const transport = createBrowserTransport({
    client,
    profile,
    ...(mcp.proxy ? { proxy: mcp.proxy } : {}),
    ...(mcp.instance ? { instance: mcp.instance } : {}),
    pace: { minMs: 0, maxMs: 0 },
    ...extra,
  })
  return { server, client, transport }
}

const fail = async (p: Promise<unknown>): Promise<TransportError> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  )
  expect(e).toBeInstanceOf(TransportError)
  return e as TransportError
}

/** Every tab the transport opened was closed, and no foreign tab was touched. */
function expectClean(server: FakeMcp, t?: BrowserTransportHandle) {
  expect(server.closed.sort()).toEqual(server.opened.sort())
  expect(server.foreignTouched).toEqual([])
  if (t) expect(t.openPages()).toEqual([])
}

describe("tab-tools profile", () => {
  it("opens, evaluates and closes one background tab, wrapping the script as an IIFE", async () => {
    const { server, transport } = await setup({ instance: "inst-1" })
    const page = await transport.open("https://a.test/page")
    const v = await transport.evaluate<string>(page, "return document.body.innerText")
    expect(v).toBe("a page")
    await transport.close(page)
    expectClean(server, transport)
    const evalCall = server.calls.find((c) => c.tool === "browser_evaluate" && String(c.args.expression).includes("innerText"))!
    expect(String(evalCall.args.expression)).toMatch(/^\(async \(\) => \{[\s\S]*\}\)\(\)$/)
    expect(evalCall.args.tabId).toBe(server.opened[0])
    // The fixed instance is on every call.
    expect(server.calls.every((c) => c.args.instance === "inst-1")).toBe(true)
    const created = server.calls.find((c) => c.tool === "browser_new_tab")!.args
    expect(created.focus).toBe(false)
    expect(String(created.url)).toMatch(/^data:text\/html,collect-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it("uses nothing but the declared tools: no click or type", async () => {
    const { server, transport } = await setup()
    const page = await transport.open("https://c.test/wait")
    await transport.scroll(page, { steps: 2, pixels: 300 })
    await transport.waitFor(page, { selector: "#ready", timeoutMs: 500 })
    await transport.close(page)
    expect(new Set(server.calls.map((c) => c.tool))).toEqual(new Set(["browser_new_tab", "browser_navigate", "browser_evaluate", "browser_close_tab"]))
    expect("click" in transport || "type" in transport || "fill" in transport).toBe(false)
  })

  it("never touches a page it did not open", async () => {
    const { server, transport } = await setup()
    const own = await transport.open("https://a.test/")
    await transport.close(own)
    const foreign = { id: "user", url: "https://user-tab.test/" }
    await expect(transport.evaluate(foreign, "return 1")).rejects.toBeInstanceOf(TransportError)
    await transport.close(foreign)
    expect(server.calls.some((c) => c.args.tabId === "user")).toBe(false)
    expectClean(server)
  })

  it("does not rely on document.title: an overlay prefix changes nothing", async () => {
    const { transport, server } = await setup()
    const page = await transport.open("https://a.test/page")
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("a page")
    await transport.close(page)
    expectClean(server)
  })

  describe("errors", () => {
    it("reports a truncated result with its reason, never silently", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://a.test/")
      server.inject.truncated!.add("browser_evaluate")
      const e = await fail(transport.evaluate(page, "return 1"))
      expect(e.cause).toBe("empty")
      expect(e.message).toMatch(/truncated.*larger than 100 KB/)
      await transport.close(page)
      expectClean(server)
    })

    it("turns isError into a typed error", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://a.test/")
      server.inject.isError!.set("browser_evaluate", "Execution context was destroyed")
      const e = await fail(transport.evaluate(page, "return 1"))
      expect(e.message).toContain("Execution context was destroyed")
      await transport.close(page)
      expectClean(server)
    })

    it("turns a script error into a typed error", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://a.test/")
      const e = await fail(transport.evaluate(page, "throw new Error('boom')"))
      expect(e.message).toContain("boom")
      await transport.close(page)
      expectClean(server)
    })

    it("turns JSON-RPC -32603 into a typed error and closes the tab it had opened", async () => {
      const { server, transport } = await setup()
      server.inject.rpcError!.set("browser_navigate", -32603)
      const e = await fail(transport.open("https://a.test/"))
      expect(e.message).toContain("-32603")
      expect(server.opened).toHaveLength(1)
      expectClean(server, transport)
    })

    it("times out a script", async () => {
      const { server, transport } = await setup({}, { evaluateTimeoutMs: 80 })
      const page = await transport.open("https://a.test/")
      server.inject.hang!.add("browser_evaluate")
      const e = await fail(transport.evaluate(page, "return 1"))
      expect(e.cause).toBe("network")
      expect(e.message).toMatch(/no reply within 80 ms/)
      server.inject.hang!.clear()
      // The transport cleans up by itself: the test does not close the tab.
      await transport.closeAll()
      expect(page.id).toBeTruthy()
      expectClean(server, transport)
    })

    it("reports an unreadable result", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://a.test/")
      server.inject.rawText!.set("browser_evaluate", "not json at all")
      expect((await fail(transport.evaluate(page, "return 1"))).cause).toBe("empty")
      await transport.close(page)
    })
  })

  describe("challenge detection", () => {
    it("raises `challenge` on a bot-check page and closes the tab", async () => {
      const { server, transport } = await setup()
      const e = await fail(transport.open("https://c.test/check"))
      expect(e.cause).toBe("challenge")
      expect(e.message).toMatch(/#challenge-form/)
      expectClean(server, transport)
    })

    it("detects a short text-only interstitial", async () => {
      const { server, transport } = await setup()
      expect((await fail(transport.open("https://c.test/text-only"))).cause).toBe("challenge")
      expectClean(server, transport)
    })

    it("does not flag a long article that talks about captchas", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://c.test/article")
      await transport.close(page)
      expectClean(server)
    })

    it("does not take a normal article for a challenge because it carries a captcha badge", async () => {
      const { server, transport } = await setup()
      const article = "A long article about many things. ".repeat(200)
      server.site["https://c.test/badge"] = { contentType: "text/html", text: article, selectors: ['iframe[src*="recaptcha"]', ".g-recaptcha", ".cf-turnstile"] }
      server.site["https://c.test/short-badge"] = { contentType: "text/html", text: "Please wait.", selectors: ['iframe[src*="recaptcha"]'] }
      const page = await transport.open("https://c.test/badge")
      await transport.close(page)
      // The same widget on a short interstitial page is a challenge.
      expect((await fail(transport.open("https://c.test/short-badge"))).cause).toBe("challenge")
      expectClean(server, transport)
    })

    it("applies the same rule to a fetched page: widgets count on a refusal or a short page, not in a long 200 article", () => {
      const long = `<html><body>${"<p>A long article about many things.</p>".repeat(200)}<iframe src="https://www.google.com/recaptcha/enterprise/anchor"></iframe><div class="g-recaptcha"></div></body></html>`
      expect(detectChallengeInBody(200, "text/html", long)).toBeUndefined()
      expect(detectChallengeInBody(403, "text/html", long)).toBeDefined()
      expect(detectChallengeInBody(200, "text/html", '<html><body><div class="cf-turnstile"></div>Please wait</body></html>')).toBe("cf-turnstile")
      // A strong container fires even when the visible text is well over the short-page limit.
      const longText = "<p>A long article about many things.</p>".repeat(200)
      const visible = longText.replace(/<[^>]*>/g, "").length
      expect(visible).toBeGreaterThanOrEqual(3000)
      expect(detectChallengeInBody(200, "text/html", `<html><body>${longText}<div id="px-captcha"></div></body></html>`)).toBe("px-captcha")
    })

    it("detects a challenge page in a fetched response", () => {
      expect(detectChallengeInBody(403, "text/html", '<div class="cf-turnstile"></div>')).toBe("cf-turnstile")
      expect(detectChallengeInBody(200, "application/json", '{"captcha":"x"}')).toBeUndefined()
      expect(detectChallengeInBody(429, "application/json", '{"error":"rate limited"}')).toBeUndefined()
      expect(detectChallengeInBody(200, "text/html", "<html>fine article</html>")).toBeUndefined()
    })
  })

  describe("fetchInPage", () => {
    it("navigates to the target origin first, then fetches same-origin", async () => {
      const { server, transport } = await setup()
      const page = await transport.open("https://a.test/page")
      const res = await transport.fetchInPage(page, { url: "https://b.test/api", headers: { accept: "application/json" } })
      expect(res.status).toBe(200)
      expect(new TextDecoder().decode(res.body)).toBe('{"b":true}')
      expect(res.headers["content-type"]).toBe("application/json")
      expect(res.url).toBe("https://b.test/api")
      const navs = server.calls.filter((c) => c.tool === "browser_navigate").map((c) => c.args.url)
      expect(navs).toEqual(["https://a.test/page", "https://b.test/"])
      // A second fetch on the same origin does not navigate again.
      await transport.fetchInPage(page, { url: "https://b.test/api" })
      expect(server.calls.filter((c) => c.tool === "browser_navigate")).toHaveLength(2)
      await transport.close(page)
      expectClean(server)
    })

    it("returns non-2xx responses as they are", async () => {
      const { transport, server } = await setup()
      const page = await transport.open("https://a.test/")
      const res = await transport.fetchInPage(page, { url: "https://a.test/denied" })
      expect(res.status).toBe(403)
      await transport.close(page)
      expectClean(server)
    })

    it("has cause `blocked` for a redirect that leaves the origin (CORS failure)", async () => {
      const { transport, server } = await setup()
      const page = await transport.open("https://a.test/")
      const e = await fail(transport.fetchInPage(page, { url: "https://a.test/to-b" }))
      expect(e.cause).toBe("blocked")
      expect(e.message).toMatch(/cross-origin|CORS/)
      await transport.close(page)
      expectClean(server)
    })

    it("refuses a write method and a non-http URL", async () => {
      const { transport, server } = await setup()
      const page = await transport.open("https://a.test/")
      expect((await fail(transport.fetchInPage(page, { url: "https://a.test/api", method: "POST", body: "x" }))).cause).toBe("blocked")
      expect((await fail(transport.fetchInPage(page, { url: "file:///etc/passwd" }))).cause).toBe("blocked")
      expect((await fail(transport.open("javascript:alert(1)"))).cause).toBe("blocked")
      await transport.close(page)
      expectClean(server)
    })

    it("raises `challenge` for a verification page in a response", async () => {
      const { transport, server } = await setup()
      const page = await transport.open("https://a.test/")
      const e = await fail(transport.fetchInPage(page, { url: "https://a.test/blocked" }))
      expect(e.cause).toBe("challenge")
      await transport.close(page)
      expectClean(server)
    })
  })

  describe("pacing and cap", () => {
    function clock() {
      const c = { t: 1_000_000, sleeps: [] as number[], now: () => c.t, sleep: async (ms: number) => void (c.sleeps.push(ms), (c.t += ms)) }
      return c satisfies BrowserClock & { sleeps: number[] }
    }

    it("waits a random time between min and max, but not before the first action", async () => {
      const c = clock()
      const rs = [0, 0.5, 1]
      const { transport, server } = await setup({}, { pace: { minMs: 1000, maxMs: 3000, random: () => rs.shift() ?? 0, clock: c } })
      const p1 = await transport.open("https://a.test/")
      expect(c.sleeps).toEqual([])
      const p2 = await transport.open("https://a.test/page")
      await transport.close(p1)
      await transport.close(p2)
      const p3 = await transport.open("https://a.test/api")
      await transport.close(p3)
      expect(c.sleeps).toEqual([1000, 2000])
      expectClean(server)
    })

    it("counts time already spent against the wait", async () => {
      const c = clock()
      const { transport } = await setup({}, { pace: { minMs: 1000, maxMs: 1000, random: () => 0.5, clock: c } })
      const p1 = await transport.open("https://a.test/")
      c.t += 600
      const p2 = await transport.open("https://a.test/page")
      expect(c.sleeps).toEqual([400])
      await transport.closeAll()
      expect(p1.id).not.toBe(p2.id)
    })

    it("stops at the page cap without opening another tab", async () => {
      const { transport, server } = await setup({}, { maxPages: 2 })
      const p1 = await transport.open("https://a.test/")
      const p2 = await transport.open("https://a.test/page")
      const e = await fail(transport.open("https://a.test/api"))
      expect(e.cause).toBe("blocked")
      expect(e.message).toMatch(/page cap reached \(2/)
      expect(server.opened).toHaveLength(2)
      await transport.close(p1)
      await transport.close(p2)
      expect(transport.pagesUsed()).toBe(2)
      expectClean(server)
    })
  })

  it("closeAll closes tabs the caller left open", async () => {
    const { transport, server } = await setup()
    await transport.open("https://a.test/")
    await transport.open("https://a.test/page")
    expect(transport.openPages()).toHaveLength(2)
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("keeps a tab whose close failed, so closeAll can retry it", async () => {
    const { transport, server } = await setup()
    const page = await transport.open("https://a.test/")
    server.inject.isError!.set("browser_close_tab", "temporarily unavailable")
    await fail(transport.close(page))
    expect(transport.openPages()).toHaveLength(1)
    server.inject.isError!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("waitFor times out with `empty` when the selector never shows", async () => {
    const c = { t: 0, now: () => c.t, sleep: async (ms: number) => void (c.t += ms) }
    const { transport, server } = await setup({}, { pace: { minMs: 0, maxMs: 0, clock: c } })
    const page = await transport.open("https://a.test/")
    // The deadline runs on the fake clock, and each poll is bounded by what is left of it in REAL time. A deadline far beyond any poll is never the bound of a poll,
    // so only the fake clock ends the wait; a poll that is bounded by the deadline is covered by the tests of the poll's bound below.
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 20_000 }))
    expect(e.cause).toBe("empty")
    await transport.close(page)
    expectClean(server)
  })
})

describe("chrome-devtools-index profile", () => {
  it("opens a background page, selects it, unwraps the fenced result and closes it", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index", framing: "json", session: true })
    const page = await transport.open("https://a.test/page")
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("a page")
    const res = await transport.fetchInPage(page, { url: "https://a.test/api" })
    expect(new TextDecoder().decode(res.body)).toBe('{"n":1}')
    await transport.close(page)
    expectClean(server, transport)
    const ev = server.calls.find((c) => c.tool === "evaluate_script")!
    expect(String(ev.args.function)).toMatch(/^async \(\) => \{/)
    expect(server.calls.find((c) => c.tool === "new_page")!.args.background).toBe(true)
    expect(server.calls.filter((c) => c.tool === "select_page").length).toBeGreaterThan(0)
  })

  it("raises a challenge and still closes the page", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    expect((await fail(transport.open("https://c.test/check"))).cause).toBe("challenge")
    expectClean(server, transport)
  })
})

describe("proxy wrapper", () => {
  it("sends every call through one tool with alias, toolName and args", async () => {
    const proxy = { tool: "call_remote", alias: "main" }
    const { server, transport } = await setup({ proxy, instance: "i1" })
    const page = await transport.open("https://a.test/page")
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("a page")
    await transport.close(page)
    expectClean(server)
    expect(server.calls.length).toBeGreaterThan(3)
    expect(server.methods.filter((m) => m === "tools/call").length).toBe(server.calls.length)
  })

  it("reports an unknown alias as an error", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE), proxy: { tool: "call_remote", alias: "main" } })
    servers.push(server)
    const transport = createBrowserTransport({
      client: createMcpClient({ endpoint: server.endpoint }),
      profile: TAB_TOOLS_PROFILE,
      proxy: { tool: "call_remote", alias: "other" },
      pace: { minMs: 0, maxMs: 0 },
    })
    const e = await fail(transport.open("https://a.test/"))
    expect(e.message).toContain("unknown alias")
  })
})

describe("engine, end to end", () => {
  const page = (id: string) => JSON.stringify({ posts: [{ id, url: `https://news.test/${id}`, text: `text of ${id}`, views: 7 }] })

  function connectorOver() {
    const base = fakeConnector({ id: "news", transports: ["http", "browser"], host: "news.test", tasks: ["a", "b"] })
    return defineConnector({
      ...base,
      async fetch(task, transport) {
        const url = String(task.params.url)
        if (transport.name !== "browser") {
          const res = await transport.http.request({ url })
          return { raws: [{ url: res.url, ext: "json", bytes: res.body, httpStatus: res.status }] }
        }
        const pg = await transport.browser.open(url)
        try {
          const text = await transport.browser.evaluate<string>(pg, "return document.body.innerText")
          return { raws: [{ url, ext: "json", bytes: enc(text), httpStatus: 200 }] }
        } finally {
          await transport.browser.close(pg)
        }
      },
    })
  }

  it("falls back from http (403) to the browser transport against the MCP server", async () => {
    const { server, transport } = await setup({ site: { "https://news.test/a": { contentType: "text/html", text: page("a") }, "https://news.test/b": { contentType: "text/html", text: page("b") } } })
    const http = fakeHttp()
    http.respond.set("https://news.test/a", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://news.test/a" }))
    http.respond.set("https://news.test/b", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://news.test/b" }))
    const store = memoryStore()
    const registry = createConnectorRegistry([connectorOver()])
    const real = createCollector({ store, transports: { http, browser: transport }, secrets: { get: async () => undefined }, connectors: registry })
    const report = await real.run(recipeOf(["news"]))
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 2, escalations: [{ from: "http", to: "browser", count: 2 }] })
    expect((await readAll(store.items("news"))).records).toHaveLength(2)
    expectClean(server, transport)
    expect(server.opened).toHaveLength(2)
  })

  it("stops the connector on a challenge and leaves no tab open", async () => {
    const { server, transport } = await setup({ site: { "https://news.test/a": { contentType: "text/html", text: "Verify you are human", selectors: ["#challenge-form"] } } })
    const http = fakeHttp()
    http.respond.set("https://news.test/a", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://news.test/a" }))
    http.respond.set("https://news.test/b", () => ({ status: 403, headers: {}, body: enc("denied"), url: "https://news.test/b" }))
    const store = memoryStore()
    const registry = createConnectorRegistry([connectorOver()])
    const report = await createCollector({ store, transports: { http, browser: transport }, secrets: { get: async () => undefined }, connectors: registry }).run(recipeOf(["news"]))
    expect(report.connectors[0]).toMatchObject({ status: "failed", failures: { challenge: 1 } })
    expect(report.connectors[0]!.tasks).toMatchObject({ done: 0, skipped: 1 })
    expectClean(server, transport)
    expect(server.opened).toHaveLength(1)
  })
})

describe("cleanup survives cancellation", () => {
  it("closes the tab of a navigation that was cancelled, with its own deadline", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE) })
    servers.push(server)
    const run = new AbortController()
    const client = createMcpClient({ endpoint: server.endpoint, timeoutMs: 2000, signal: run.signal })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, pace: { minMs: 0, maxMs: 0 }, signal: run.signal })
    server.inject.hang!.add("browser_navigate")
    const opening = transport.open("https://a.test/page").then(
      () => undefined,
      (e: unknown) => e,
    )
    while (!server.calls.some((c) => c.tool === "browser_navigate")) await new Promise((r) => setTimeout(r, 5))
    run.abort()
    const e = await opening
    expect(e).toBeInstanceOf(TransportError)
    // The aborted run could not stop the cleanup: the tab is already closed.
    expectClean(server, transport)
    expect(server.opened).toHaveLength(1)
  })

  it("closeAll still works after the run was aborted", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE) })
    servers.push(server)
    const run = new AbortController()
    const client = createMcpClient({ endpoint: server.endpoint, timeoutMs: 2000, signal: run.signal })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, pace: { minMs: 0, maxMs: 0 }, signal: run.signal })
    await transport.open("https://a.test/")
    await transport.open("https://a.test/page")
    run.abort()
    await transport.closeAll()
    expectClean(server, transport)
    expect(server.opened).toHaveLength(2)
  })

  it.each(["tab-tools", "chrome-devtools", "chrome-devtools-index"] as const)("%s: a create that times out and lands late is found by its marker and closed", async (profile) => {
    const { server, transport } = await setup({ profile }, { navigationTimeoutMs: 80 })
    server.inject.createDelayMs = 300
    const e = await fail(transport.open("https://a.test/"))
    expect(e.message).toMatch(/no reply within 80 ms/)
    expect(server.opened).toHaveLength(0)
    // Another tab, tracked normally.
    const live = await transport.open("https://a.test/page")
    expect(live.id).toBeTruthy()
    // The first tab lands late, before the final cleanup.
    await new Promise((r) => setTimeout(r, 350))
    expect(server.opened).toHaveLength(2)
    await transport.closeAll()
    expectClean(server, transport)
    expect(server.closed).toHaveLength(2)
  })
})

describe("chrome-devtools-index: the selected page must be ours", () => {
  it("fails with a typed error, running nothing, when the selection changes under us", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("https://a.test/page")
    const before = server.calls.filter((c) => c.tool === "evaluate_script").length
    server.inject.afterSelect = () => server.select(0)
    server.select(0)
    const e = await fail(transport.evaluate(page, "return 1"))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/selection changed/)
    expect(server.calls.filter((c) => c.tool === "evaluate_script").length).toBe(before)
    expect(server.foreignTouched).toEqual([])
    server.inject.afterSelect = undefined
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("fails closed, closing only its own page by its exact marker, when another page appears while opening", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    server.inject.afterNewTab = () => {
      server.inject.afterNewTab = undefined
      server.pages.splice(1, 0, { id: "user-1", url: "https://other.test/", foreign: true })
    }
    const e = await fail(transport.open("https://a.test/page"))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/another page appeared/)
    expect(server.foreignTouched).toEqual([])
    expect(server.pages.map((p) => p.id)).toEqual(["user-0", "user-1"])
    expect(server.closed).toEqual(server.opened)
  })

  it("matches the marker exactly: a page whose URL only contains it is never taken for ours", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    server.inject.afterNewTab = () => {
      server.inject.afterNewTab = undefined
      const ours = server.pages[server.pages.length - 1]!
      // A look-alike (the token as a substring and as a prefix) listed after ours.
      server.pages.push({ id: "spoof-1", url: `${ours.url}-and-more`, foreign: true }, { id: "spoof-2", url: `x${ours.url}`, foreign: true })
    }
    const e = await fail(transport.open("https://a.test/page"))
    expect(e.cause).toBe("blocked")
    // Only the page with the exact marker was closed; the look-alikes were not touched.
    expect(server.foreignTouched).toEqual([])
    expect(server.pages.map((p) => p.id)).toEqual(["user-0", "spoof-1", "spoof-2"])
    expect(server.closed).toEqual(server.opened)
  })

  it("fails closed, doing nothing, when a foreign page at the same URL appears next to ours", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("https://a.test/page")
    const calls = server.calls.length
    server.pages.push({ id: "user-same", url: "https://a.test/page", foreign: true })
    const e = await fail(transport.evaluate(page, "return 1"))
    expect(e.cause).toBe("blocked")
    expect(server.calls.slice(calls).filter((c) => c.tool === "evaluate_script" || c.tool === "navigate_page" || c.tool === "close_page")).toEqual([])
    expect((await fail(transport.close(page))).cause).toBe("blocked")
    expect(server.foreignTouched).toEqual([])
    expect(server.closed).toEqual([])
  })

  it("fails closed when its page disappears, and closes nothing in its place", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("https://a.test/page")
    server.pages.splice(1, 1)
    expect((await fail(transport.evaluate(page, "return 1"))).cause).toBe("blocked")
    expect((await fail(transport.close(page))).cause).toBe("blocked")
    expect(server.foreignTouched).toEqual([])
    expect(server.closed).toEqual([])
    expect(transport.openPages()).toEqual([])
  })

  it("looks at a page that moved to another URL for a verification page before anything else", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("https://a.test/page")
    // The page itself navigated (same page, same place in the list).
    server.pages.find((p) => !p.foreign)!.url = "https://c.test/check"
    const evaluated = server.calls.filter((c) => String(c.args.function ?? "").includes("1234")).length
    const e = await fail(transport.evaluate(page, "return 1234"))
    expect(e.cause).toBe("challenge")
    expect(server.calls.filter((c) => String(c.args.function ?? "").includes("1234")).length).toBe(evaluated)
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("keeps the indices of two tabs on the same URL in step with its own closes", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const first = await transport.open("https://a.test/page")
    const twinA = await transport.open("https://a.test/api")
    const twinB = await transport.open("https://a.test/api")
    await transport.close(first)
    const selected = () => server.calls.filter((c) => c.tool === "select_page").map((c) => c.args.pageIdx)
    await transport.evaluate(twinA, "return 1")
    expect(selected().at(-1)).toBe(1)
    await transport.evaluate(twinB, "return 1")
    expect(selected().at(-1)).toBe(2)
    await transport.close(twinA)
    expect(server.closed).toHaveLength(2)
    await transport.evaluate(twinB, "return 1")
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("never closes a page it cannot recognise", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("https://a.test/page")
    // The page was taken over: it now shows something unrelated, at the same index.
    server.pages.find((p) => !p.foreign)!.url = "https://elsewhere.test/"
    server.pages.unshift({ id: "user-3", url: "https://unrelated.test/", foreign: true })
    await fail(transport.close(page))
    expect(server.foreignTouched).toEqual([])
    expect(server.closed).toEqual([])
    expect(server.pages.some((p) => p.id === "user-3")).toBe(true)
  })
})

describe("challenge re-checks and the page budget", () => {
  it("raises a challenge when a scroll moves the page to a verification page", async () => {
    const { server, transport } = await setup()
    const page = await transport.open("https://c.test/loads-more")
    const e = await fail(transport.scroll(page, { steps: 2 }))
    expect(e.cause).toBe("challenge")
    await transport.close(page)
    expectClean(server)
  })

  it("explains a waitFor timeout by the verification page the page moved to", async () => {
    const { server, transport } = await setup()
    const page = await transport.open("https://c.test/slow")
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 2000 }))
    expect(e.cause).toBe("challenge")
    await transport.close(page)
    expectClean(server)
  })

  it("counts a followed redirect and a page transition as navigations", async () => {
    const { server, transport } = await setup()
    const page = await transport.open("https://a.test/redirected")
    // One tab, one navigation, one redirect hop.
    expect(transport.pagesUsed()).toBe(2)
    await transport.close(page)
    const two = await transport.open("https://c.test/loads-more")
    const before = transport.pagesUsed()
    await fail(transport.scroll(two))
    expect(transport.pagesUsed()).toBe(before + 1)
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("recognises a challenge header before the size check discards the body", async () => {
    const { server, transport } = await setup({}, { maxBodyChars: 100 })
    const page = await transport.open("https://a.test/")
    expect((await fail(transport.fetchInPage(page, { url: "https://a.test/cf" }))).cause).toBe("challenge")
    expect((await fail(transport.fetchInPage(page, { url: "https://a.test/huge-cf" }))).cause).toBe("challenge")
    const big = await fail(transport.fetchInPage(page, { url: "https://a.test/huge" }))
    expect(big.cause).toBe("empty")
    await transport.close(page)
    expectClean(server)
  })
})

describe("pacing covers every page action", () => {
  const clock = () => {
    const c = { t: 1_000_000, sleeps: [] as number[], now: () => c.t, sleep: async (ms: number) => void (c.sleeps.push(ms), (c.t += ms)) }
    return c
  }

  it("paces evaluate and each scroll step", async () => {
    const c = clock()
    const { transport, server } = await setup({}, { pace: { minMs: 700, maxMs: 700, random: () => 0, clock: c } })
    const page = await transport.open("https://a.test/")
    await transport.evaluate(page, "return 1")
    await transport.scroll(page, { steps: 3 })
    // Not before the first action; then evaluate, then three scroll steps.
    expect(c.sleeps).toEqual([700, 700, 700, 700])
    await transport.close(page)
    expectClean(server)
  })

  it("polls waitFor no faster than the minimum interval", async () => {
    const c = clock()
    const { transport, server } = await setup({}, { pace: { minMs: 0, maxMs: 0, pollMinMs: 400, pollMaxMs: 400, random: () => 0, clock: c } })
    const page = await transport.open("https://a.test/")
    await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 1700 }))
    expect(c.sleeps.length).toBeGreaterThanOrEqual(3)
    expect(c.sleeps.every((ms) => ms >= 400 || ms === 100)).toBe(true)
    await transport.close(page)
    expectClean(server)
  })
})

describe("redaction through the transport", () => {
  it("never lets a header value reach an error, even when the server echoes it", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE), echoHeaders: true })
    servers.push(server)
    const client = createMcpClient({ endpoint: server.endpoint, headers: { authorization: "Bearer zz-top-secret-77" } })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, pace: { minMs: 0, maxMs: 0 } })
    server.inject.isError!.set("browser_navigate", "navigation refused")
    const e1 = await fail(transport.open("https://a.test/"))
    server.inject.isError!.clear()
    server.inject.rpcError!.set("browser_navigate", -32603)
    const e2 = await fail(transport.open("https://a.test/"))
    expect(server.echoed.join("")).toContain("zz-top-secret-77")
    for (const e of [e1, e2]) {
      expect(`${e.message} ${JSON.stringify(e.origin ?? "")}`).not.toContain("zz-top-secret-77")
      expect(e.message).toContain("[redacted]")
    }
    server.inject.rpcError!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })
})

describe("late creates and the final sweep", () => {
  it.each(["tab-tools", "chrome-devtools", "chrome-devtools-index"] as const)("%s: closeAll called BEFORE the tab appears still finds it, after the grace period", async (profile) => {
    const { server, transport } = await setup({ profile }, { navigationTimeoutMs: 80, lateCreateGraceMs: 600 })
    server.inject.createDelayMs = 300
    await fail(transport.open("https://a.test/"))
    // The create gave up at 80 ms and the tab lands at 300 ms: dispose right now.
    expect(server.opened).toHaveLength(0)
    await transport.closeAll()
    expect(server.opened).toHaveLength(1)
    expectClean(server, transport)
  })

  it("waits for a create that is still in flight", async () => {
    const { server, transport } = await setup({}, { lateCreateGraceMs: 50 })
    server.inject.createDelayMs = 150
    const opening = transport.open("https://a.test/").catch((e: unknown) => e)
    while (!server.calls.some((c) => c.tool === "browser_new_tab")) await new Promise((r) => setTimeout(r, 5))
    await transport.closeAll()
    const result = await opening
    // Whether the open won the race or not, nothing is left open.
    expect(result).toBeDefined()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("says so when it cannot list tabs", async () => {
    const { transport } = await setup({}, { tools: { listTabs: "no_such_list_tool" } })
    expect(await transport.canList()).toBe(false)
  })

  it("a profile with a list tool can list", async () => {
    const { transport } = await setup()
    expect(await transport.canList()).toBe(true)
  })
})

describe("tab-tools: the browser-issued id is the identity", () => {
  it("addresses every call by tabId, never by URL or order, even with identical URLs and a foreign tab on the same URL", async () => {
    const { server, transport } = await setup()
    server.tabs.set("user-same", { id: "user-same", url: "https://a.test/page", foreign: true })
    const one = await transport.open("https://a.test/page")
    const two = await transport.open("https://a.test/page")
    await transport.close(one)
    expect(await transport.evaluate<string>(two, "return document.body.innerText")).toBe("a page")
    await transport.close(two)
    expectClean(server, transport)
    const addressed = server.calls.filter((c) => c.tool !== "browser_new_tab" && c.tool !== "browser_list_owned_tabs").map((c) => String(c.args.tabId))
    expect(addressed.every((id) => server.opened.includes(id))).toBe(true)
  })
})

describe("page actions", () => {
  it("looks for a verification page after an evaluate that moved the page", async () => {
    const { server, transport } = await setup()
    const page = await transport.open("https://c.test/loads-more")
    const e = await fail(transport.evaluate(page, "window.scrollBy(0, 1); return 1"))
    expect(e.cause).toBe("challenge")
    await transport.close(page)
    expectClean(server)
  })

  it("reads only a bounded prefix of a large body, and none of a flagged one", async () => {
    const { server, transport } = await setup({}, { maxBodyChars: 100 })
    server.site["https://a.test/big"] = { status: 200, contentType: "text/plain", text: "z".repeat(50_000) }
    const page = await transport.open("https://a.test/")
    const big = await fail(transport.fetchInPage(page, { url: "https://a.test/big" }))
    expect(big.cause).toBe("empty")
    expect(server.fetchedBytes).toBeLessThan(400)
    const before = server.fetchedBytes
    expect((await fail(transport.fetchInPage(page, { url: "https://a.test/cf" }))).cause).toBe("challenge")
    expect(server.fetchedBytes).toBe(before)
    await transport.close(page)
    expectClean(server)
  })

  it("serialises pacing reservations: concurrent actions never share a slot", async () => {
    const { server, transport } = await setup({}, { pace: { minMs: 80, maxMs: 80, random: () => 0 } })
    const page = await transport.open("https://a.test/")
    await Promise.all([transport.evaluate(page, "return 1001"), transport.evaluate(page, "return 1002"), transport.evaluate(page, "return 1003")])
    const at = [1001, 1002, 1003].map((n) => server.calls.find((c) => String(c.args.expression ?? "").includes(`return ${n}`))!.at)
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(60)
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(60)
    await transport.close(page)
    expectClean(server)
  })

  it("refuses the navigation that would exceed the page budget, before it happens", async () => {
    const { server, transport } = await setup({}, { maxPages: 1 })
    const page = await transport.open("https://a.test/")
    const navigations = server.calls.filter((c) => c.tool === "browser_navigate").length
    const e = await fail(transport.fetchInPage(page, { url: "https://b.test/api" }))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/page cap reached/)
    expect(server.calls.filter((c) => c.tool === "browser_navigate")).toHaveLength(navigations)
    await transport.close(page)
    expectClean(server)
  })

  it("bounds each waitFor poll by what is left of its deadline", async () => {
    const { server, transport } = await setup({}, { evaluateTimeoutMs: 30_000 })
    const page = await transport.open("https://a.test/")
    server.inject.hang!.add("browser_evaluate")
    const t0 = Date.now()
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 200 }))
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(e.cause).toBe("empty")
    server.inject.hang!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("a deadline reached by the poll that was bounded by it is `empty`, even when the timer fires just before the clock says so", async () => {
    // The clock never shows the last millisecond: the poll's timer (its bound is what is left of the deadline) fires while `left()` still says 1 ms.
    const t0 = Date.now()
    const base = 1_000_000
    const clock = { now: () => base + Math.min(Date.now() - t0, 199), sleep: async () => {} }
    const { server, transport } = await setup({}, { evaluateTimeoutMs: 30_000, pace: { minMs: 0, maxMs: 0, clock } })
    const page = await transport.open("https://a.test/")
    server.inject.hang!.add("browser_evaluate")
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 200 }))
    expect(e.cause).toBe("empty")
    expect(e.message).toContain("timed out after 200 ms")
    server.inject.hang!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("a poll that times out on its own bound, with deadline left, is not the deadline", async () => {
    // The bound is the evaluate timeout (shorter than what is left): its timeout is an error of the page, not the end of the wait.
    const { server, transport } = await setup({}, { evaluateTimeoutMs: 100 })
    const page = await transport.open("https://a.test/")
    server.inject.hang!.add("browser_evaluate")
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 60_000 }))
    expect(e.cause).toBe("network")
    server.inject.hang!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("a timeout of the ownership check inside a poll stays `network`, whatever deadline is left", async () => {
    // The page is not the selected one, so the poll first selects it; that call hangs and ends on the navigation timeout (80 ms), far inside the
    // deadline (10 s). The evaluate bound (30 s) is longer than what is left, which is where a deadline would otherwise be assumed.
    const { server, transport } = await setup({ profile: "chrome-devtools-index" }, { navigationTimeoutMs: 80, evaluateTimeoutMs: 30_000 })
    const page = await transport.open("https://a.test/page")
    server.select(0)
    server.inject.hang!.add("select_page")
    const e = await fail(transport.waitFor(page, { selector: "#never", timeoutMs: 10_000 }))
    expect(e.cause).toBe("network")
    expect(e.message).not.toContain("waiting for")
    server.inject.hang!.clear()
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("counts a blank tab against the page cap", async () => {
    const { server, transport } = await setup({}, { maxPages: 2 })
    const a = await transport.open("about:blank")
    const b = await transport.open("about:blank")
    const e = await fail(transport.open("about:blank"))
    expect(e.cause).toBe("blocked")
    expect(server.opened).toHaveLength(2)
    await transport.close(a)
    await transport.close(b)
    expectClean(server, transport)
  })

  it("probes with a safe data URL and 1+1, without spending the page budget", async () => {
    const { server, transport } = await setup({}, { maxPages: 1 })
    expect(await transport.probe()).toBe(2)
    expect(transport.pagesUsed()).toBe(0)
    expect(server.calls.some((c) => c.tool === "browser_navigate" && String(c.args.url).startsWith("data:text/html,collect-probe"))).toBe(true)
    expectClean(server, transport)
  })
})

describe("a script is an expression or a function body", () => {
  it.each(["tab-tools", "chrome-devtools", "chrome-devtools-index"] as const)("%s: both forms return their value", async (profile) => {
    const { server, transport } = await setup({ profile })
    const page = await transport.open("https://a.test/page")
    // As the web connector writes it: a bare expression.
    expect(await transport.evaluate<string>(page, "document.body.innerText")).toBe("a page")
    expect(await transport.evaluate<number>(page, "1 + 1")).toBe(2)
    expect(await transport.evaluate<string>(page, "await Promise.resolve('x')")).toBe("x")
    // And a body with statements and a return.
    expect(await transport.evaluate<number>(page, "const a = 20; return a + 1")).toBe(21)
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("a page")
    await transport.close(page)
    expectClean(server, transport)
  })
})

describe("the ownership lock", () => {
  it("overlapping actions and closes never touch a foreign page (chrome-devtools)", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const site = (n: string) => ({ contentType: "text/html", text: n })
    for (const n of ["one", "two", "three", "four"]) server.site[`https://s.test/${n}`] = site(n)
    const one = await transport.open("https://s.test/one")
    const two = await transport.open("https://s.test/two")
    const three = await transport.open("https://s.test/three")
    const four = await transport.open("https://s.test/four")
    // All at once: closes renumber the pages while the others are checking, selecting and running.
    const results = await Promise.allSettled([
      transport.close(one),
      transport.close(three),
      transport.evaluate<string>(two, "return document.body.innerText"),
      transport.evaluate<string>(four, "return document.body.innerText"),
      transport.evaluate<string>(two, "return document.body.innerText"),
    ])
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"])
    expect((results[2] as PromiseFulfilledResult<string>).value).toBe("two")
    expect((results[3] as PromiseFulfilledResult<string>).value).toBe("four")
    expect(server.foreignTouched).toEqual([])
    await Promise.all([transport.close(two), transport.close(four)])
    expectClean(server, transport)
    expect(server.pages.map((p) => p.id)).toEqual(["user-0"])
  })

  it.each(["tab-tools", "chrome-devtools", "chrome-devtools-index"] as const)("%s: concurrent opens at the cap reserve their slot before creating a tab", async (profile) => {
    const { server, transport } = await setup({ profile }, { maxPages: 2 })
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => transport.open(n % 2 ? "https://a.test/" : "https://a.test/page")))
    const ok = results.filter((r) => r.status === "fulfilled")
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    expect(ok).toHaveLength(2)
    expect(refused).toHaveLength(3)
    expect(refused.every((r) => r.reason instanceof TransportError && r.reason.cause === "blocked")).toBe(true)
    // Nothing was created for a refused open.
    expect(server.opened).toHaveLength(2)
    await transport.closeAll()
    expectClean(server, transport)
  })

  it("a failed open gives its budget slot back", async () => {
    const { server, transport } = await setup({}, { maxPages: 2 })
    server.inject.isError!.set("browser_new_tab", "no tab for you")
    await fail(transport.open("https://a.test/"))
    await fail(transport.open("https://a.test/"))
    expect(transport.pagesUsed()).toBe(0)
    server.inject.isError!.clear()
    const one = await transport.open("https://a.test/")
    const two = await transport.open("https://a.test/page")
    expect(transport.pagesUsed()).toBe(2)
    // At the cap, a refusal costs nothing either.
    await fail(transport.open("https://a.test/"))
    expect(transport.pagesUsed()).toBe(2)
    await transport.close(one)
    await transport.close(two)
    expectClean(server, transport)
  })

  it("cleanup takes the lock with its own deadline, and acts anyway when it is still held", async () => {
    const { server, transport } = await setup({}, { cleanupTimeoutMs: 150, navigationTimeoutMs: 3000, lateCreateGraceMs: 50 })
    const first = await transport.open("https://a.test/")
    server.inject.hang!.add("browser_new_tab")
    const stuck = transport.open("https://a.test/page").catch((e: unknown) => e)
    while (!server.calls.some((c) => c.tool === "browser_new_tab" && c.args.url !== first.url && server.calls.filter((x) => x.tool === "browser_new_tab").length > 1)) await new Promise((r) => setTimeout(r, 5))
    const t0 = Date.now()
    await transport.closeAll()
    expect(Date.now() - t0).toBeLessThan(2500)
    // The tab opened before is closed even though the lock was held by the stuck open.
    expect(server.closed).toContain(server.opened[0])
    server.inject.hang!.clear()
    await transport.closeAll()
    void stuck
  })

  it("keeps the fetch result's own keys even when a credential equals one of them", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE) })
    servers.push(server)
    const client = createMcpClient({ endpoint: server.endpoint, headers: { a: "status", b: "url", c: "headers", d: "body", e: "ok" } })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, pace: { minMs: 0, maxMs: 0 } })
    const page = await transport.open("https://a.test/")
    const res = await transport.fetchInPage(page, { url: "https://a.test/api" })
    expect(res.status).toBe(200)
    expect(new TextDecoder().decode(res.body)).toBe('{"n":1}')
    await transport.close(page)
    expectClean(server, transport)
  })

  it("looks for a verification page after the fetch evaluation, before returning", async () => {
    const { server, transport } = await setup()
    server.site["https://a.test/moves"] = { status: 200, contentType: "application/json", text: "{}", onFetch: "https://c.test/check" }
    const page = await transport.open("https://a.test/")
    const e = await fail(transport.fetchInPage(page, { url: "https://a.test/moves" }))
    expect(e.cause).toBe("challenge")
    await transport.close(page)
    expectClean(server)
  })
})

describe("decoding comes before scrubbing", () => {
  const proxy = { tool: "call_remote", alias: "main" }
  it.each([
    ["direct result", undefined, false],
    ["proxy, inner result", proxy, false],
    ["proxy, inner result as JSON text", proxy, true],
  ])("%s: header values equal to protocol words change no structure, and page data is still scrubbed", async (_n, p, asText) => {
    const server = await startFakeMcp({ site: structuredClone(SITE), ...(p ? { proxy: p } : {}), ...(asText ? { proxyAsText: true } : {}) })
    servers.push(server)
    // Values that are also protocol words and schema keywords.
    const client = createMcpClient({ endpoint: server.endpoint, headers: { a: "text", b: "type", c: "value", d: "truncated", e: "content", f: "isError", g: "properties", h: "tabId" } })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, ...(p ? { proxy: p } : {}), pace: { minMs: 0, maxMs: 0 } })
    const page = await transport.open("https://a.test/page")
    // "a page": the word "page" is not a credential; the page content "home of a" neither. A page that says "text" is scrubbed.
    server.site["https://a.test/page"]!.text = "plain text and a type of value"
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("plain [redacted] and a [redacted] of [redacted]")
    const obj = await transport.evaluate<{ text: string; n: number }>(page, "return { text: 'x', n: 7 }")
    // Decoded payload keys are remote data too: a key that equals a credential is scrubbed with the values.
    expect(obj).toEqual({ "[redacted]": "x", n: 7 })
    await transport.close(page)
    expectClean(server, transport)
  })

  it("never scrubs the keywords or property names of tool descriptors", async () => {
    const server = await startFakeMcp({ site: structuredClone(SITE) })
    servers.push(server)
    const client = createMcpClient({ endpoint: server.endpoint, headers: { a: "type", b: "properties", c: "object", d: "string" } })
    const tools = await client.listTools()
    expect(tools[0]!.name).toMatch(/^browser_/)
    expect(JSON.stringify(tools[0]!.inputSchema)).toBe(JSON.stringify({ type: "object" }))
  })
})

describe("chrome-devtools: stable page ids (chrome-devtools-mcp v1.14 tool schema)", () => {
  it("routes every call by pageId, finds the new page by its exact marker in a titled listing, and never selects", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools" })
    const page = await transport.open("https://a.test/page")
    expect(await transport.evaluate<string>(page, "return document.body.innerText")).toBe("a page")
    const res = await transport.fetchInPage(page, { url: "https://a.test/api" })
    expect(new TextDecoder().decode(res.body)).toBe('{"n":1}')
    await transport.close(page)
    expectClean(server, transport)
    const id = server.opened[0]!
    for (const c of server.calls.filter((c) => ["navigate_page", "evaluate_script", "close_page"].includes(c.tool))) expect(c.args.pageId).toBe(Number(id))
    // The page tools name their page; the browser's selection is never touched.
    expect(server.calls.some((c) => c.tool === "select_page")).toBe(false)
    expect(server.calls.find((c) => c.tool === "new_page")!.args).toMatchObject({ background: true })
    expect(String(server.calls.find((c) => c.tool === "new_page")!.args.url)).toMatch(/^data:text\/html,collect-[0-9a-f-]{36}$/)
  })

  it("reads the page id from structured content when the server sends it", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools", structuredPages: true })
    const page = await transport.open("https://a.test/page")
    await transport.close(page)
    expectClean(server, transport)
  })

  it("is not disturbed by other pages appearing, closing or being selected: ownership is by id", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools" })
    const one = await transport.open("https://a.test/page")
    server.pages.push({ id: "900", url: "https://a.test/page", foreign: true })
    const two = await transport.open("https://a.test/api")
    server.pages.splice(0, 1)
    server.select(0)
    expect(await transport.evaluate<string>(one, "return document.body.innerText")).toBe("a page")
    expect(await transport.evaluate<string>(two, "return document.body.innerText")).toBe('{"n":1}')
    await transport.close(one)
    await transport.close(two)
    expect(server.foreignTouched).toEqual([])
    expectClean(server, transport)
  })

  it("an id is never reused: a page that was closed behind our back is an error, not another page", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools" })
    const page = await transport.open("https://a.test/page")
    server.pages.splice(server.pages.findIndex((p) => !p.foreign), 1)
    server.pages.push({ id: "901", url: "https://a.test/page", foreign: true })
    const e = await fail(transport.evaluate(page, "return 1"))
    expect(e.message).toMatch(/No page found with id/)
    expect(server.foreignTouched).toEqual([])
  })

  it("fails closed when the server ignores pageId (routing off), and closes the page it made", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools", noRouting: true })
    const e = await fail(transport.open("https://a.test/page"))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/routing/)
    // Only the read-only check ran on the wrong page; nothing was navigated, nothing else was done to it.
    expect(server.calls.filter((c) => c.tool === "navigate_page")).toHaveLength(0)
    expect(server.pages.map((p) => p.id)).toEqual(["1"])
    expect(server.closed).toEqual(server.opened)
  })

  it("probes and checks that the probe script ran on the probe page", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools" })
    expect(await transport.probe()).toBe(2)
    expectClean(server, transport)
  })
})

describe("chrome-devtools-index: the lock and the marker", () => {
  it("does not close by index when cleanup could not take the lock: the tab is reported as left open", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" }, { cleanupTimeoutMs: 100, navigationTimeoutMs: 600, lateCreateGraceMs: 10 })
    const kept = await transport.open("https://a.test/page")
    server.inject.hang!.add("new_page")
    const stuck = transport.open("https://a.test/").catch((e: unknown) => e)
    while (server.calls.filter((c) => c.tool === "new_page").length < 2) await new Promise((r) => setTimeout(r, 5))
    const closes = server.calls.filter((c) => c.tool === "close_page").length
    const e = await fail(transport.close(kept))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/left open/)
    await transport.closeAll()
    expect(server.calls.filter((c) => c.tool === "close_page")).toHaveLength(closes)
    expect(transport.leftOpen().map((p) => p.id)).toContain(kept.id)
    expect(server.closed).toEqual([])
    // Once the lock is free again, the same cleanup works.
    server.inject.hang!.clear()
    await stuck
    await transport.closeAll()
    expectClean(server, transport)
    expect(transport.leftOpen()).toEqual([])
  })

  it("never accepts another page at the index of a tab that has not been navigated", async () => {
    const { server, transport } = await setup({ profile: "chrome-devtools-index" })
    const page = await transport.open("about:blank")
    // The same index and the same number of pages, but not our marker.
    server.pages.find((p) => !p.foreign)!.url = "https://replacement.test/"
    const e = await fail(transport.evaluate(page, "return 1"))
    expect(e.cause).toBe("blocked")
    expect(e.message).toMatch(/another page is at the index/)
    expect(server.calls.filter((c) => c.tool === "evaluate_script" && String(c.args.function).includes("return 1"))).toHaveLength(0)
    expect((await fail(transport.close(page))).cause).toBe("blocked")
    expect(server.closed).toEqual([])
  })
})

describe("outward-facing URLs are scrubbed, raw ones stay internal", () => {
  it("a credential in a page URL is not in the challenge error, while the navigation used the real URL", async () => {
    const SECRET = "url-secret-5151"
    const url = `https://c.test/check?k=${SECRET}`
    const server = await startFakeMcp({ site: { ...SITE, [url]: { contentType: "text/html", text: "Verify you are human", selectors: ["#challenge-form"] } } })
    servers.push(server)
    const client = createMcpClient({ endpoint: server.endpoint, headers: { authorization: `Bearer ${SECRET}` } })
    const transport = createBrowserTransport({ client, profile: TAB_TOOLS_PROFILE, pace: { minMs: 0, maxMs: 0 } })
    const e = await fail(transport.open(url))
    expect(e.cause).toBe("challenge")
    expect(e.url).toBeDefined()
    expect(`${e.message} ${e.url}`).not.toContain(SECRET)
    // The browser was told the real URL.
    expect(server.calls.some((c) => c.tool === "browser_navigate" && String(c.args.url).includes(SECRET))).toBe(true)
    expectClean(server, transport)
  })
})
