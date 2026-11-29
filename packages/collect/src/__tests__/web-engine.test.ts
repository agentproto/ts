import { describe, expect, it } from "vitest"
import { TransportError, createCollector, memoryStore, readAll, type HttpRequest, type HttpResponse } from "../index"
import { web } from "../connectors"
import { enc, fakeBrowser, fakeClock, fakeHttp } from "./engine-helpers"

const words = "Some plain words about a subject that readers care about, written with care and enough length to count. "
const article = (title: string, extra = "") =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${words}${extra}</p><p>${words}</p></article></body></html>`
const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><div class="cf-turnstile"></div><p>Checking your browser before accessing the site.</p></body></html>`

const reply = (body: Uint8Array | string, type = "text/html; charset=utf-8", status = 200) => (r: HttpRequest): HttpResponse => ({
  status,
  headers: { "content-type": type },
  body: typeof body === "string" ? enc(body) : body,
  url: r.url,
})

async function run(urls: string[], http = fakeHttp(), browser?: ReturnType<typeof fakeBrowser>) {
  const store = memoryStore()
  const report = await createCollector({ store, transports: browser ? { http, browser } : { http }, connectors: [web], clock: fakeClock() }).run({
    sources: [{ connector: "web", queries: [], options: { urls } }],
    workers: 1,
  })
  return { store, report }
}
const snapshot = (b: ReturnType<typeof fakeBrowser>, html: string) => {
  b.evaluate = async () => html as never
}

describe("url and redirects", () => {
  it("the item url is the requested one; the final url resolves links and the canonical url", async () => {
    const http = fakeHttp()
    http.respond.set("https://short.example.test/x", (r) => ({ ...reply(article("Redirected", `<a href="/rel">rel</a>`))(r), url: "https://final.example.test/long/post?utm_source=a" }))
    const { store } = await run(["https://short.example.test/x"], http)
    const [item] = (await readAll(store.items())).records
    expect(item).toMatchObject({ url: "https://short.example.test/x", canonicalUrl: "https://final.example.test/long/post" })
    expect(item!.outboundLinks).toEqual(["https://final.example.test/rel"])
  })
})

describe("charset", () => {
  it("a windows-1252 page with a header-only charset survives the store and a replay", async () => {
    const text = `<p>Un café crème, à la française, ${words}</p><p>${words}</p>`
    const bytes = Uint8Array.from(Array.from(`<!doctype html><html lang="fr"><head><title>Café</title></head><body><article>${text}</article></body></html>`, (c) => c.charCodeAt(0)))
    const http = fakeHttp()
    http.respond.set("https://latin.example.test/a", reply(bytes, "text/html; charset=windows-1252"))
    const { store } = await run(["https://latin.example.test/a"], http)
    const [item] = (await readAll(store.items())).records
    expect(item!.text).toContain("Un café crème, à la française")
    const [entry] = (await readAll(store.rawIndex())).records
    expect(entry!.contentType).toBe("text/html; charset=windows-1252")
    // Replay from the stored body and its recorded content type.
    const stored = (await store.getRaw(entry!.ref))!
    const again = await web.parse({
      connector: "web",
      task: { id: "https://latin.example.test/a", kind: "read", params: { url: "https://latin.example.test/a" } },
      raw: { ref: entry!.ref, url: entry!.url, ext: entry!.ext, bytes: stored, httpStatus: entry!.httpStatus, contentType: entry!.contentType, fetchedAt: entry!.fetchedAt, transport: "http" },
    })
    expect(again.items![0]!.text).toBe(item!.text)
    expect(again.items![0]!.contentId).toBe(item!.contentId)
  })
})

describe("browser fallback and challenges", () => {
  it("a 403 falls back to the browser; the snapshot is stored as utf-8", async () => {
    const http = fakeHttp()
    http.respond.set("https://walled.example.test/a", reply("denied", "text/plain", 403))
    const browser = fakeBrowser()
    snapshot(browser, article("Via browser", "café"))
    const { store, report } = await run(["https://walled.example.test/a"], http, browser)
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 1, escalations: [{ from: "http", to: "browser", count: 1 }] })
    const index = (await readAll(store.rawIndex())).records
    expect(index.map((r) => [r.transport, r.contentType ?? ""])).toEqual([
      ["http", "text/plain"],
      ["browser", "text/html; charset=utf-8"],
    ])
    expect((await readAll(store.items())).records[0]!.text).toContain("café")
  })

  it("a challenge page in the browser snapshot is not an article: the connector stops", async () => {
    const http = fakeHttp()
    http.respond.set("https://walled.example.test/a", reply("denied", "text/plain", 403))
    http.respond.set("https://walled.example.test/b", reply("denied", "text/plain", 403))
    const browser = fakeBrowser()
    snapshot(browser, CHALLENGE)
    const { store, report } = await run(["https://walled.example.test/a", "https://walled.example.test/b"], http, browser)
    expect(report.connectors[0]).toMatchObject({ status: "failed", newItems: 0, failures: { challenge: 1 }, tasks: { failed: 1, skipped: 1 } })
    expect((await readAll(store.items())).records).toHaveLength(0)
    expect((await readAll(store.rawIndex())).records.some((r) => r.transport === "browser" && r.failure === "challenge")).toBe(true)
  })

  it("the browser transport's own typed challenge error stops the connector the same way", async () => {
    const http = fakeHttp()
    http.respond.set("https://walled.example.test/a", reply("denied", "text/plain", 403))
    http.respond.set("https://walled.example.test/b", reply("denied", "text/plain", 403))
    const browser = fakeBrowser()
    browser.evaluate = async () => {
      throw new TransportError("challenge", "captcha shown", { body: enc(CHALLENGE), ext: "html" })
    }
    const { store, report } = await run(["https://walled.example.test/a", "https://walled.example.test/b"], http, browser)
    expect(report.connectors[0]).toMatchObject({ status: "failed", failures: { challenge: 1 }, tasks: { skipped: 1 } })
    expect((await readAll(store.items())).records).toHaveLength(0)
  })

  it("a 200 challenge page over http is not an article and falls back", async () => {
    const http = fakeHttp()
    http.respond.set("https://walled.example.test/a", reply(CHALLENGE))
    const browser = fakeBrowser()
    snapshot(browser, article("Real"))
    const { report } = await run(["https://walled.example.test/a"], http, browser)
    expect(report.connectors[0]).toMatchObject({ status: "ok", newItems: 1, escalations: [{ from: "http", to: "browser", count: 1 }] })
  })
})

describe("the connectors entry stays pure", () => {
  it("imports no Node built-in", async () => {
    const { readdirSync, readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const dir = join(__dirname, "..", "connectors")
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/from\s+["'](?:node:|fs|path|os|crypto|http|https|zlib|url|util|stream|buffer)["']/)
  })
})

describe("failed responses keep their content type", () => {
  it("an empty or challenged response is stored with the content type it came with", async () => {
    const http = fakeHttp()
    http.respond.set("https://walled.example.test/a", () => {
      throw new TransportError("blocked", "blocked", { status: 403, url: "https://walled.example.test/a", body: enc("denied"), ext: "html", contentType: "text/html; charset=windows-1252" })
    })
    http.respond.set("https://walled.example.test/b", reply(`<!doctype html><html><body><div id="root"></div></body></html>`, "text/html; charset=iso-8859-2"))
    const { store } = await run(["https://walled.example.test/a", "https://walled.example.test/b"], http)
    const types = (await readAll(store.rawIndex())).records.map((r) => [r.url, r.failure, r.contentType])
    expect(types).toContainEqual(["https://walled.example.test/a", "blocked", "text/html; charset=windows-1252"])
    expect(types).toContainEqual(["https://walled.example.test/b", "empty", "text/html; charset=iso-8859-2"])
  })
})

describe("the connectors entry builds for the browser", () => {
  it("bundles with no Node built-in, direct or transitive", async () => {
    const { createRequire } = await import("node:module")
    const { join } = await import("node:path")
    // esbuild comes with tsup; resolve it from there.
    const esbuild = createRequire(createRequire(import.meta.url).resolve("tsup/package.json"))("esbuild") as { build(options: Record<string, unknown>): Promise<{ errors: unknown[] }> }
    const entry = join(__dirname, "..", "connectors", "index.ts")
    const options = { bundle: true, platform: "browser", format: "esm", write: false, logLevel: "silent" } as const
    const out = await esbuild.build({ ...options, entryPoints: [entry] })
    expect(out.errors).toEqual([])
    // The same check fails on a built-in, with or without the `node:` prefix.
    for (const spec of ["node:fs", "fs"]) {
      await expect(esbuild.build({ ...options, stdin: { contents: `import "${spec}"`, resolveDir: __dirname } })).rejects.toThrow()
    }
  })
})

describe("a page that is too tangled to parse", () => {
  it("fails as `empty` and the reason is in the task record", async () => {
    const tangled = `<!doctype html><html><body>${"<p><b>x".repeat(2_000_000)}</body></html>`
    const http = fakeHttp()
    http.respond.set("https://tangled.example.test/a", reply(tangled))
    const { store, report } = await run(["https://tangled.example.test/a"], http)
    expect(report.connectors[0]).toMatchObject({ status: "failed", failures: { empty: 1 } })
    const failed = (await readAll(store.tasks(report.runId))).records.find((t) => t.status === "failed")
    expect(JSON.stringify(failed)).toContain("too_complex")
  }, 30_000)
})

describe("a copy kept by reparse", () => {
  it("is refused by resume with a clear error", async () => {
    const store = memoryStore()
    await store.createRun("r1", { sources: [{ connector: "web", queries: [] }], workers: 1 }, { origin: "reparse" })
    const collector = createCollector({ store, transports: { http: fakeHttp() }, connectors: [web], clock: fakeClock() })
    await expect(collector.resume("r1")).rejects.toThrow(/copy kept by reparse and cannot be resumed/)
    expect((await store.getRun("r1"))?.origin).toBe("reparse")
  })
})
