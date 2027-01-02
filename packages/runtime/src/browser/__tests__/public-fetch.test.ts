/** The page read that only connects to public addresses: every hop is checked, and the checked address is the one used. */
import { gzipSync } from "node:zlib"
import { createServer, type RequestListener, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { networkInterfaces } from "node:os"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchPublicPage, isPublicAddress, requestPublic } from "../public-fetch.js"

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })
async function serve(handler: RequestListener): Promise<number> {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>(r => s.listen(0, "127.0.0.1", r))
  return (s.address() as AddressInfo).port
}
const signal = () => AbortSignal.timeout(5000)

describe("isPublicAddress", () => {
  it.each(["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "::", "::ffff:7f00:1", "::ffff:127.0.0.1", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::1", "2001::1", "fd00::1", "fe80::1", "not-an-address"])("refuses %s", a => {
    expect(isPublicAddress(a)).toBe(false)
  })
  it.each(["1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"])("admits %s", a => expect(isPublicAddress(a)).toBe(true))
  it("refuses this machine's own addresses", () => {
    for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) expect(isPublicAddress(i.address), i.address).toBe(false)
  })
})

describe("fetchPublicPage", () => {
  it("connects to the address it checked, keeps the name in the Host header, and decodes the body", async () => {
    let host: string | undefined
    const port = await serve((q, s) => { host = q.headers.host; s.setHeader("content-encoding", "gzip"); s.end(gzipSync("hello")) })
    const resolve = vi.fn(async () => ["127.0.0.1"])
    const r = await fetchPublicPage(`http://site.example:${port}/a?b=1`, signal(), { resolve, admits: () => true })
    expect(r).toEqual({ status: 200, url: `http://site.example:${port}/a?b=1`, body: "hello" })
    expect(host).toBe(`site.example:${port}`)
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it("refuses a name when any of its addresses is not public", async () => {
    await expect(fetchPublicPage("http://site.example/", signal(), { resolve: async () => ["1.1.1.1", "10.0.0.5"] })).rejects.toThrow(/not a public address/)
  })

  it("checks a redirect before following it", async () => {
    let reached = 0
    const inner = await serve((_q, s) => { reached++; s.end("inside") })
    const port = await serve((_q, s) => { s.writeHead(302, { location: `http://inner.example:${inner}/` }); s.end() })
    const resolve = async (h: string) => [h === "site.example" ? "127.0.0.1" : "127.0.0.2"]
    await expect(fetchPublicPage(`http://site.example:${port}/`, signal(), { resolve, admits: a => a === "127.0.0.1" })).rejects.toThrow(/inner\.example is not a public address/)
    expect(reached).toBe(0)
  })

  it("follows an admitted redirect, and stops a loop", async () => {
    const port = await serve((q, s) => { if (q.url === "/end") s.end("done"); else { s.writeHead(302, { location: q.url === "/loop" ? "/loop" : "/end" }); s.end() } })
    const deps = { resolve: async () => ["127.0.0.1"], admits: () => true }
    expect(await fetchPublicPage(`http://site.example:${port}/`, signal(), deps)).toMatchObject({ status: 200, url: `http://site.example:${port}/end`, body: "done" })
    await expect(fetchPublicPage(`http://site.example:${port}/loop`, signal(), deps)).rejects.toThrow(/too many redirects/)
  })

  it("reads http and https only, and stops waiting for a name when aborted", async () => {
    await expect(fetchPublicPage("file:///etc/hosts", signal())).rejects.toThrow(/only http and https/)
    await expect(fetchPublicPage("http://site.example/", AbortSignal.timeout(30), { resolve: () => new Promise(() => {}) })).rejects.toThrow(/aborted/)
  })
})

describe("requestPublic", () => {
  it("keeps caller headers on the same origin and drops them when the port changes", async () => {
    const seen: Record<string, string | string[] | undefined>[] = []
    const target = await serve((req, res) => { seen.push(req.headers); res.end("done") })
    const origin = await serve((req, res) => {
      seen.push(req.headers)
      const location = req.url === "/" ? "/next" : "http://127.0.0.1:" + target + "/"
      res.writeHead(307, { location }).end()
    })

    const result = await requestPublic("http://127.0.0.1:" + origin + "/", signal(), {
      headers: { host: "caller.example", "x-caller": "fixture" },
    }, { admits: () => true })

    expect(result.body).toBe("done")
    expect(seen.map(h => h["x-caller"])).toEqual(["fixture", "fixture", undefined])
    expect(seen[2]?.host).toBe("127.0.0.1:" + target)
  })

  it("settles an identity-encoded response before the stream ends", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-encoding": "identity" })
      res.write("ready")
    })

    const result = await requestPublic("http://127.0.0.1:" + port + "/", signal(), {
      settled: text => text === "ready",
    }, { admits: () => true })

    expect(result.body).toBe("ready")
  })
})
