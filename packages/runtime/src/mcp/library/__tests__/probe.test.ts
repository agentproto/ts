/** The probe and the search, against fake servers on this machine. Nothing here reaches the internet. */
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { probeServer } from "../probe.js"
import { searchLibrary } from "../search.js"
import type { LibraryEntry, LibrarySource } from "../types.js"

const servers: Server[] = []
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close() } })

async function serve(handler: RequestListener): Promise<number> {
  const s = createServer(handler)
  servers.push(s)
  await new Promise<void>(r => s.listen(0, "127.0.0.1", r))
  return (s.address() as AddressInfo).port
}

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }

/** A server that records everything it is sent. */
async function recording(handler: (req: Seen, res: ServerResponse, seen: Seen[]) => void): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = []
  const port = await serve((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => {
      const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() }
      seen.push(s)
      handler(s, res, seen)
    })
  })
  return { port, seen }
}

const json = (res: ServerResponse, value: unknown, status = 200, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers })
  res.end(JSON.stringify(value))
}

const TOOLS = [{ name: "search", annotations: { readOnlyHint: true } }, { name: "delete" }]
const mcp = (s: Seen, res: ServerResponse): void => {
  const m = s.body ? (JSON.parse(s.body) as { id?: number; method: string }) : { method: "" }
  if (m.method === "initialize") json(res, { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }, 200, { "mcp-session-id": "s1" })
  else if (m.method === "tools/list") json(res, { jsonrpc: "2.0", id: m.id, result: { tools: TOOLS } })
  else { res.writeHead(202); res.end() }
}

const local = { resolve: async () => ["127.0.0.1"], admits: () => true, retryDelayMs: 0, timeoutMs: 1500 }

describe("probe", () => {
  it("asks initialize then tools/list, keeps the session, and reads the read-only hints", async () => {
    const { port, seen } = await recording(mcp)
    const r = await probeServer(`http://site.example:${port}/mcp`, local)
    expect(r.status).toBe("open")
    expect(r.tools).toEqual([{ name: "search", readOnlyHint: true }, { name: "delete" }])
    expect(seen.map(s => (s.body ? (JSON.parse(s.body) as { method: string }).method : s.method))).toEqual(["initialize", "notifications/initialized", "tools/list"])
    expect(seen[2]!.headers["mcp-session-id"]).toBe("s1")
  })

  it("sends no token, no registration and no search word", async () => {
    const { port, seen } = await recording((s, res) => (s.url.includes("/.well-known/") ? json(res, {}, 404) : s.body.includes('"initialize"') ? json(res, {}, 401) : mcp(s, res)))
    await probeServer(`http://site.example:${port}/mcp`, local)
    const open = await recording(mcp)
    await probeServer(`http://site.example:${open.port}/mcp`, local)
    for (const s of [...seen, ...open.seen]) {
      expect(s.headers.authorization).toBeUndefined()
      expect(s.headers.cookie).toBeUndefined()
      expect(s.url).not.toMatch(/register|token|authorize/)
      expect(s.url + s.body).not.toMatch(/notion|query|search=/i)
      expect(s.method === "POST" ? s.url : "/mcp").toBe("/mcp")
    }
  })

  it("reads an answer that comes as an event stream that never ends", async () => {
    const { port } = await recording((s, res) => {
      const m = s.body ? (JSON.parse(s.body) as { id?: number; method: string }) : { method: "" }
      if (m.method === "notifications/initialized") { res.writeHead(202); res.end(); return }
      res.writeHead(200, { "content-type": "text/event-stream" })
      const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "s", version: "1" } } : { tools: TOOLS }
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`)
    })
    expect((await probeServer(`http://site.example:${port}/mcp`, local)).status).toBe("open")
  })

  describe("a server that wants an account", () => {
    const unauthorized = (docs: Record<string, unknown>) => async (): Promise<{ port: number; seen: Seen[] }> => {
      const holder: { port?: number } = {}
      const r = await recording((s, res) => {
        const doc = docs[s.url]
        if (s.method === "GET" && doc !== undefined) json(res, typeof doc === "function" ? (doc as (p: number) => unknown)(holder.port!) : doc)
        else if (s.method === "GET") json(res, {}, 404)
        else json(res, { error: "unauthorized" }, 401, { "www-authenticate": 'Bearer realm="x"' })
      })
      holder.port = r.port
      return r
    }
    const resource = (port: number) => ({ resource: `http://site.example:${port}/mcp`, authorization_servers: [`http://auth.example:${port}`] })

    it("is 'sign-in' when the publisher lets a program register or present an identity document, and registers nothing", async () => {
      const a = await unauthorized({ "/.well-known/oauth-protected-resource": resource, "/.well-known/oauth-authorization-server": (p: number) => ({ issuer: `http://auth.example:${p}`, registration_endpoint: `http://auth.example:${p}/register` }) })()
      expect((await probeServer(`http://site.example:${a.port}/mcp`, local)).status).toBe("sign-in")
      expect(a.seen.filter(s => s.method === "POST" && s.url !== "/mcp")).toEqual([])
      const b = await unauthorized({ "/.well-known/oauth-protected-resource": resource, "/.well-known/oauth-authorization-server": { client_id_metadata_document_supported: true } })()
      expect((await probeServer(`http://site.example:${b.port}/mcp`, local)).status).toBe("sign-in")
    })

    it("is 'needs-client' when only a pre-made application can sign in, and 'needs-key' when nothing is published", async () => {
      const a = await unauthorized({ "/.well-known/oauth-protected-resource": resource, "/.well-known/oauth-authorization-server": { issuer: "x" } })()
      expect((await probeServer(`http://site.example:${a.port}/mcp`, local)).status).toBe("needs-client")
      const b = await unauthorized({})()
      expect((await probeServer(`http://site.example:${b.port}/mcp`, local)).status).toBe("needs-key")
    })

    it("refuses a sign-in document that points to the local network, and never contacts it", async () => {
      const inner = await recording((_s, res) => json(res, { registration_endpoint: "http://x/register" }))
      const a = await unauthorized({ "/.well-known/oauth-protected-resource": () => ({ authorization_servers: [`http://inner.example:${inner.port}`] }) })()
      const deps = { ...local, resolve: async (h: string) => [h === "inner.example" ? "127.0.0.2" : "127.0.0.1"], admits: (ip: string) => ip === "127.0.0.1" }
      const r = await probeServer(`http://site.example:${a.port}/mcp`, deps)
      expect(r.status).toBe("unreachable")
      expect(r.reason).toMatch(/not a public address/)
      expect(inner.seen).toHaveLength(0)
    })
  })

  it("refuses a private address before connecting", async () => {
    const { port, seen } = await recording(mcp)
    const r = await probeServer(`http://site.example:${port}/mcp`, { resolve: async () => ["10.0.0.5"], retryDelayMs: 0 })
    expect(r.status).toBe("unreachable")
    expect(r.reason).toMatch(/not a public address/)
    expect(seen).toHaveLength(0)
    expect((await probeServer(`http://127.0.0.1:${port}/mcp`, { retryDelayMs: 0 })).status).toBe("unreachable")
    expect(seen).toHaveLength(0)
  })

  it("refuses a redirect to 127.0.0.1 and never reaches what is behind it", async () => {
    const inner = await recording(mcp)
    const outer = await recording((_s, res) => { res.writeHead(307, { location: `http://inner.example:${inner.port}/mcp` }); res.end() })
    const deps = { ...local, resolve: async (h: string) => [h === "inner.example" ? "127.0.0.2" : "127.0.0.1"], admits: (ip: string) => ip === "127.0.0.1" }
    const r = await probeServer(`http://site.example:${outer.port}/mcp`, deps)
    expect(r.status).toBe("unreachable")
    expect(r.reason).toMatch(/inner\.example is not a public address/)
    expect(inner.seen).toHaveLength(0)
  })

  it("gives a cut connection a second chance, but only one", async () => {
    let cuts = 0
    const flaky = await recording((s, res) => {
      if (s.body.includes('"initialize"') && cuts++ === 0) { res.socket?.destroy(); return }
      mcp(s, res)
    })
    expect((await probeServer(`http://site.example:${flaky.port}/mcp`, local)).status).toBe("open")
    expect(cuts).toBe(2)
    let tries = 0
    const dead = await recording((_s, res) => { tries++; res.socket?.destroy() })
    expect((await probeServer(`http://site.example:${dead.port}/mcp`, local)).status).toBe("unreachable")
    expect(tries).toBe(2)
  })

  it("stops waiting for a mute server", async () => {
    const mute = await serve(() => undefined)
    const started = Date.now()
    const r = await probeServer(`http://site.example:${mute}/mcp`, { ...local, timeoutMs: 150 })
    expect(r.status).toBe("unreachable")
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it("stops reading a server that never stops talking, after 400 KB", async () => {
    let sent = 0
    const chatty = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      const push = (): void => {
        while (!res.destroyed) {
          sent += 64 * 1024
          if (!res.write(": " + "x".repeat(64 * 1024) + "\n")) { res.once("drain", push); return }
        }
      }
      push()
    })
    const r = await probeServer(`http://site.example:${chatty}/mcp`, { ...local, timeoutMs: 3000 })
    expect(r.status).toBe("unreachable")
    expect(r.reason).toMatch(/too large/)
    expect(sent).toBeLessThan(40 * 1024 * 1024)
  })
})

describe("searchLibrary", () => {
  const entry = (name: string, url: string): LibraryEntry => ({ source: "fake", name, description: "", url, transport: "http", publisher: name, publisherConfirmed: false, needsHeader: false })

  it("shows what answers, hides what does not, and says a source that failed", async () => {
    const good = await recording(mcp)
    const bad = await recording((_s, res) => res.socket?.destroy())
    const source: LibrarySource = { id: "fake", search: async () => [entry("a.good/notion", `http://good.example:${good.port}/mcp`), entry("b.bad/notion", `http://bad.example:${bad.port}/mcp`)] }
    const broken: LibrarySource = { id: "broken", search: async () => { throw new Error("the registry answered 503") } }
    const r = await searchLibrary("notion", [source, broken], local)
    expect(r.hits.map(h => h.entry.name)).toEqual(["a.good/notion"])
    expect(r.hidden).toBe(1)
    expect(r.failures).toEqual([{ source: "broken", error: "the registry answered 503" }])
  })

  it("keeps what answered when the time is up", async () => {
    const fast = await recording(mcp)
    const mute = await serve(() => undefined)
    const source: LibrarySource = { id: "fake", search: async () => [entry("a.fast/notion", `http://fast.example:${fast.port}/mcp`), entry("b.mute/notion", `http://mute.example:${mute}/mcp`)] }
    const r = await searchLibrary("notion", [source], { ...local, timeoutMs: 5000, budgetMs: 400 })
    expect(r.hits.map(h => h.entry.name)).toEqual(["a.fast/notion"])
  })

  it("sends the words to the sources and to no probed server", async () => {
    const a = await recording(mcp)
    const source: LibrarySource = { id: "fake", search: async () => [entry("a.x/mcp", `http://x.example:${a.port}/mcp`)] }
    await searchLibrary("secretword", [source], local)
    expect(a.seen.length).toBeGreaterThan(0)
    expect(JSON.stringify(a.seen)).not.toContain("secretword")
  })
})
