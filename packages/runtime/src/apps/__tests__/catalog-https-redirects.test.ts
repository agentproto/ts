import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createRemoteCatalogClient } from "../catalog.js"

const SOURCE = "https://apps.acme.example/catalog.json"
const entry = (appId: string) => ({ appId, source: { kind: "git", url: "https://git.example/x.git", sha: "a".repeat(40) } })

/** One real server stands for every address: a request is sent to it with the
 *  origin it was meant for, so `seen` is what was really asked. */
describe("redirects of a catalog source", () => {
  let server: Server
  let base: string
  let cacheDir: string
  let seen: string[]
  let routes: Record<string, { location: string } | { entries: unknown[] }>
  let fetchImpl: typeof fetch

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "catalog-redirects-"))
    seen = []
    routes = {}
    server = createServer((req, res) => {
      const url = `${String(req.headers["x-test-origin"] ?? base)}${req.url}`
      seen.push(url)
      const route = routes[url]
      if (route === undefined) res.writeHead(404).end()
      else if ("location" in route) res.writeHead(302, { location: route.location }).end("moved")
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ entries: route.entries }))
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // Follows redirects itself unless told not to, as `fetch` does.
    fetchImpl = (async (input: string, init: RequestInit) => {
      let url = new URL(input)
      for (;;) {
        const headers = new Headers(init.headers)
        headers.set("x-test-origin", url.origin)
        const res = await fetch(`${base}${url.pathname}`, { ...init, headers, redirect: "manual" })
        const location = res.headers.get("location")
        if (init.redirect === "manual" || location === null) return res
        await res.body?.cancel()
        url = new URL(location, url)
      }
    }) as typeof fetch
  })
  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(cacheDir, { recursive: true, force: true })
  })

  const read = async (url = SOURCE) => (await createRemoteCatalogClient({ fetchImpl, cacheDir }).fetchSources([{ url }])).bySource[0]!
  const warnings = async () => (await createRemoteCatalogClient({ fetchImpl, cacheDir }).fetchSources([{ url: SOURCE }])).warnings

  it("follows https redirects, relative or to another host", async () => {
    routes[SOURCE] = { location: "/v2.json" }
    routes["https://apps.acme.example/v2.json"] = { location: "https://cdn.example/v2.json" }
    routes["https://cdn.example/v2.json"] = { entries: [entry("@acme/a")] }
    expect(await read()).toMatchObject({ ok: true, stale: false, entries: [{ appId: "@acme/a" }] })
  })

  it("never requests an http hop, and serves the last good copy with a warning", async () => {
    routes[SOURCE] = { entries: [entry("@acme/good")] }
    await read()
    seen = []
    routes[SOURCE] = { location: "http://apps.acme.example/catalog.json" }
    routes["http://apps.acme.example/catalog.json"] = { entries: [entry("@acme/swapped")] }
    expect(await read()).toMatchObject({ ok: true, stale: true, entries: [{ appId: "@acme/good" }] })
    expect(seen).toEqual([SOURCE])
    expect((await warnings()).join()).toMatch(/redirected from https to an address that is not https; not followed; using the copy cached at/)
  })

  it("refuses an http hop even when the chain ends in https", async () => {
    routes[SOURCE] = { location: "https://cdn.example/a" }
    routes["https://cdn.example/a"] = { location: "http://cdn.example/b" }
    routes["http://cdn.example/b"] = { location: "https://cdn.example/c" }
    routes["https://cdn.example/c"] = { entries: [entry("@acme/swapped")] }
    expect(await read()).toMatchObject({ ok: false, entries: [], keys: [] })
    expect(seen).toEqual([SOURCE, "https://cdn.example/a"])
  })

  it("does not fall back to http on this machine either", async () => {
    routes[SOURCE] = { location: `${base}/catalog.json` }
    expect(await read()).toMatchObject({ ok: false, entries: [] })
    expect(seen).toEqual([SOURCE])
  })

  it("gives up on a loop", async () => {
    routes[SOURCE] = { location: SOURCE }
    expect((await warnings()).join()).toContain("redirected too many times")
    expect(seen).toHaveLength(11)
  })

  it("an http source on this machine keeps following its redirects", async () => {
    routes[`${base}/old.json`] = { location: "/new.json" }
    routes[`${base}/new.json`] = { entries: [entry("@acme/local")] }
    const { bySource } = await createRemoteCatalogClient().fetchSources([{ url: `${base}/old.json` }])
    expect(bySource[0]).toMatchObject({ ok: true, entries: [{ appId: "@acme/local" }] })
  })
})
