import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"

import { startGateListener, type GateListener } from "../listener.js"

const HOST = "d1.doors.example.test"
const open: Array<GateListener | Server> = []
afterEach(async () => {
  for (const x of open.splice(0)) await ("close" in x && x.close.length === 0 ? (x as GateListener).close() : new Promise<void>(r => (x as Server).close(() => r())))
})

function get(port: number, opts: { path?: string; host?: string | null; method?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (opts.host !== null) headers.host = opts.host ?? HOST
    const req = request({ host: "127.0.0.1", port, path: opts.path ?? "/", method: opts.method ?? "GET", headers, setHost: false }, res => {
      let body = ""
      res.on("data", c => (body += c))
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

async function listener(extra: Partial<Parameters<typeof startGateListener>[0]> = {}): Promise<GateListener> {
  const l = await startGateListener({ daemonPorts: [], renderPage: nonce => `<p data-n="${nonce}">page</p>`, ...extra })
  l.setPublicHost(HOST)
  open.push(l)
  return l
}

describe("phone-connect listener", () => {
  it("answers the exact public host and nothing else", async () => {
    const l = await listener()
    expect((await get(l.port)).status).toBe(200)
    expect((await get(l.port, { host: HOST.toUpperCase() })).status).toBe(200) // host names are case-insensitive
    for (const host of [`${HOST}:${l.port}`, `x.${HOST}`, "doors.example.test", "127.0.0.1", `127.0.0.1:${l.port}`, "localhost", "evil.test", `${HOST}.evil.test`]) {
      expect((await get(l.port, { host })).status, String(host)).toBe(404)
    }
  })

  it("never answers a request without a Host (Node itself refuses it)", async () => {
    const l = await listener()
    expect([400, 404]).toContain((await get(l.port, { host: null })).status)
  })

  it("answers nothing until a public host is set, and again nothing once it is cleared", async () => {
    const l = await startGateListener({ daemonPorts: [], renderPage: () => "x" })
    open.push(l)
    expect((await get(l.port)).status).toBe(404)
    l.setPublicHost(HOST)
    expect((await get(l.port)).status).toBe(200)
    l.setPublicHost(null)
    expect((await get(l.port)).status).toBe(404)
  })

  it("asks at every request whether the door is still open", async () => {
    let live = true
    const l = await listener({ isLive: () => live })
    expect((await get(l.port)).status).toBe(200)
    live = false
    expect((await get(l.port)).status).toBe(404)
  })

  it("answers the challenge it was given, on the public host, even before the door is open, and forgets it", async () => {
    const l = await listener({ isLive: () => false })
    l.setChallenge({ path: "/check-abc", answer: "only-me" })
    expect(await get(l.port, { path: "/check-abc" })).toMatchObject({ status: 200, body: "only-me" })
    expect((await get(l.port, { path: "/check-abd" })).status).toBe(404)
    expect((await get(l.port, { path: "/check-abc", host: "other.test" })).status).toBe(404)
    expect((await get(l.port)).status).toBe(404)
    l.setChallenge(null)
    expect((await get(l.port, { path: "/check-abc" })).status).toBe(404)
  })

  it("does not let requests for another Host use up the ceiling", async () => {
    const l = await listener({ maxRequestsPerMinute: 2 })
    for (let i = 0; i < 5; i++) expect((await get(l.port, { host: "evil.test" })).status).toBe(404)
    expect((await get(l.port)).status).toBe(200)
    expect((await get(l.port)).status).toBe(200)
    expect((await get(l.port)).status).toBe(429)
  })

  it("answers 404 on every unknown route, 405 on the page with another method", async () => {
    const l = await listener()
    for (const path of ["/mcp", "/health", "/healthz", "/auth/logins", "/sessions", "/api/state", "/.env", "/index.html", "/%2e%2e/", "/..%2f", "//", "http://127.0.0.1/", "*"]) {
      const r = await get(l.port, { path })
      expect(r.status, path).toBe(404)
    }
    expect((await get(l.port, { path: "/?x=1" })).status).toBe(200)
    expect((await get(l.port, { method: "POST" })).status).toBe(405)
    expect((await get(l.port, { method: "DELETE", path: "/mcp" })).status).toBe(404)
  })

  it("never reaches a daemon that accepts calls without a token", async () => {
    let hits = 0
    const daemon = createServer((_req, res) => {
      hits++
      res.end("{}")
    })
    await new Promise<void>(r => daemon.listen(0, "127.0.0.1", r))
    open.push(daemon)
    const daemonPort = (daemon.address() as AddressInfo).port
    const l = await listener({ daemonPorts: [daemonPort] })
    for (const path of ["/mcp", "/health", "/auth/logins", "/sessions", "/rpc", "/v1/tunnels", "/"]) {
      await get(l.port, { path })
      await get(l.port, { path, method: "POST" })
    }
    expect(hits).toBe(0)
  })

  it("refuses a port of the daemon, asked for or drawn", async () => {
    const taken = createServer((_q, r) => r.end())
    await new Promise<void>(r => taken.listen(0, "127.0.0.1", r))
    open.push(taken)
    const port = (taken.address() as AddressInfo).port
    await expect(startGateListener({ daemonPorts: [port], port, renderPage: () => "" })).rejects.toThrow(/port of the daemon/)
    const l = await listener({ daemonPorts: [port] })
    expect(l.port).not.toBe(port)
  })

  it("serves the page with a nonce policy, no cache, no referrer", async () => {
    const l = await listener()
    const r = await get(l.port)
    const csp = String(r.headers["content-security-policy"])
    const nonce = /data-n="([^"]+)"/.exec(r.body)![1]!
    expect(csp).toContain(`'nonce-${nonce}'`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'none'")
    expect(r.headers["cache-control"]).toBe("no-store")
    expect(r.headers["referrer-policy"]).toBe("no-referrer")
    expect((await get(l.port)).body).not.toContain(nonce) // a new nonce each time
  })

  it("answers 429 over the ceiling", async () => {
    const l = await listener({ maxRequestsPerMinute: 3 })
    const statuses: number[] = []
    for (let i = 0; i < 5; i++) statuses.push((await get(l.port)).status)
    expect(statuses).toEqual([200, 200, 200, 429, 429])
  })

  it("stops listening when closed", async () => {
    const l = await listener()
    await l.close()
    await expect(get(l.port)).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })
})
