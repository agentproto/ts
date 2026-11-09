import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  COOKIE_NAME,
  MAX_GUARD_LINKS,
  createLinkGuard,
} from "../remote-providers/link-guard.js"
import type { RemoteProvider } from "../remote-providers/types.js"
import { TunnelRegistry } from "../tunnel-registry.js"
import { registerTunnelTools } from "../tunnel-tools.js"

function startTarget(): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ url: req.url, headers: req.headers }))
  })
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve({ server, port: typeof addr === "object" && addr !== null ? addr.port : 0 })
    })
  })
}

/** Open a link the way a browser does: `?t=` once, then the cookie. Resolves
 *  the status of an authenticated follow-up request. */
async function visit(base: string, token: string): Promise<{ first: number; second: number; body?: any }> {
  const first = await fetch(`${base}/page?t=${token}`, { redirect: "manual" })
  if (first.status !== 303) return { first: first.status, second: (await fetch(`${base}/page`)).status }
  const cookie = first.headers.get("set-cookie")!.split(";")[0]!
  const second = await fetch(`${base}/page`, { headers: { cookie } })
  return { first: first.status, second: second.status, body: second.status === 200 ? await second.json() : undefined }
}

async function cookieFor(base: string, token: string): Promise<string> {
  const res = await fetch(`${base}/?t=${token}`, { redirect: "manual" })
  expect(res.status).toBe(303)
  return res.headers.get("set-cookie")!.split(";")[0]!
}

describe("link guard: named, individually revocable links", () => {
  let target: { server: Server; port: number } | undefined
  let stop: (() => Promise<void>) | undefined

  afterEach(async () => {
    vi.useRealTimers()
    await stop?.()
    stop = undefined
    if (target) await new Promise<void>(r => target!.server.close(() => r()))
    target = undefined
  })

  async function setup(onLog?: (line: string) => void) {
    target = await startTarget()
    const guard = createLinkGuard({ target: { host: "127.0.0.1", port: target.port }, ...(onLog ? { onLog } : {}) })
    const handle = await guard.start()
    stop = () => guard.stop()
    return { guard, handle, base: `http://127.0.0.1:${handle.port}` }
  }

  it("revoking one named link does not break the others, the default link, or their cookies", async () => {
    const { guard, handle, base } = await setup()
    const alice = guard.createLink({ label: "alice" })
    const bob = guard.createLink({ label: "bob" })
    const aliceCookie = await cookieFor(base, alice.token)
    const bobCookie = await cookieFor(base, bob.token)
    const defaultCookie = await cookieFor(base, handle.token)

    guard.revokeLink("alice")

    expect((await fetch(`${base}/x`, { headers: { cookie: aliceCookie } })).status).toBe(403)
    expect((await fetch(`${base}/x?t=${alice.token}`, { redirect: "manual" })).status).toBe(403)
    expect((await fetch(`${base}/x`, { headers: { cookie: bobCookie } })).status).toBe(200)
    expect((await fetch(`${base}/x`, { headers: { cookie: defaultCookie } })).status).toBe(200)
    expect((await fetch(`${base}/x?t=${bob.token}`, { redirect: "manual" })).status).toBe(303)
  })

  it("revokes by id as well as by label, and is idempotent", async () => {
    const { guard, base } = await setup()
    const a = guard.createLink({ label: "a" })
    const b = guard.createLink({ label: "b" })
    expect(guard.revokeLink(a.id).status).toBe("revoked")
    expect(guard.revokeLink(a.id).status).toBe("revoked")
    expect(guard.revokeLink("b").id).toBe(b.id)
    expect((await visit(base, a.token)).first).toBe(403)
    expect((await visit(base, b.token)).first).toBe(403)
    expect(() => guard.revokeLink("nope")).toThrow(/no link/)
  })

  it("refuses an expired link, and its cookie, while the others keep working", async () => {
    const { guard, base } = await setup()
    const short = guard.createLink({ label: "short", ttlMs: 60_000 })
    const long = guard.createLink({ label: "long", ttlMs: 3_600_000 })
    const shortCookie = await cookieFor(base, short.token)
    expect((await fetch(`${base}/x`, { headers: { cookie: shortCookie } })).status).toBe(200)

    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.now() + 61_000)

    expect((await fetch(`${base}/x`, { headers: { cookie: shortCookie } })).status).toBe(403)
    expect((await fetch(`${base}/x?t=${short.token}`, { redirect: "manual" })).status).toBe(403)
    expect((await fetch(`${base}/x?t=${long.token}`, { redirect: "manual" })).status).toBe(303)
    expect(guard.listLinks().find(l => l.id === short.id)?.status).toBe("expired")
  })

  it("refuses a revoked link", async () => {
    const { guard, base } = await setup()
    const link = guard.createLink({ label: "gone" })
    expect((await visit(base, link.token)).second).toBe(200)
    guard.revokeLink(link.id)
    expect((await visit(base, link.token)).first).toBe(403)
  })

  it("an unnamed default link keeps working next to named links, and global revoke() still kills everything", async () => {
    const { guard, handle, base } = await setup()
    const named = guard.createLink({ label: "team" })
    guard.revokeLink("team")
    expect((await visit(base, handle.token)).second).toBe(200)

    const stillNamed = guard.createLink({ label: "again" })
    const fresh = guard.revoke()
    expect(fresh.token).not.toBe(handle.token)
    expect((await visit(base, handle.token)).first).toBe(403)
    expect((await visit(base, stillNamed.token)).first).toBe(403)
    expect((await visit(base, named.token)).first).toBe(403)
    expect((await visit(base, fresh.token)).second).toBe(200)
  })

  it("a named link carries no caller identity and adds no restriction", async () => {
    const { guard, base } = await setup()
    const link = guard.createLink({ label: "shared" })

    expect(Object.keys(link).sort()).toEqual(["createdAt", "expiresAt", "id", "label", "status", "token"])
    const [id, secret] = link.token.split(".")
    expect(id).toBe(link.id)
    expect(Buffer.from(secret!, "base64url").length).toBe(32)
    expect(() => JSON.parse(Buffer.from(link.token, "base64url").toString("utf8"))).toThrow()

    const { body } = await visit(base, link.token)
    const seen = Object.keys(body.headers as Record<string, string>)
    expect(seen.filter(h => /session|identity|caller|telegram|authorization|^cookie$/i.test(h))).toEqual([])
    expect(body.url).toBe("/page")
  })

  it("lists links without ever exposing a token, and never logs one", async () => {
    const lines: string[] = []
    const { guard, handle } = await setup(l => lines.push(l))
    const link = guard.createLink({ label: "quiet" })
    guard.revokeLink("quiet")
    const dump = JSON.stringify(guard.listLinks())
    for (const token of [handle.token, link.token]) {
      expect(dump).not.toContain(token)
      expect(dump).not.toContain(token.split(".")[1]!)
      expect(lines.join("\n")).not.toContain(token.split(".")[1]!)
    }
    expect(guard.listLinks().map(l => [l.label, l.status])).toEqual([
      [undefined, "active"],
      ["quiet", "revoked"],
    ])
  })

  it("rejects duplicate active labels, frees a label on revoke, and bounds tracked links", async () => {
    const { guard } = await setup()
    guard.createLink({ label: "dup" })
    expect(() => guard.createLink({ label: "dup" })).toThrow(/already active/)
    guard.revokeLink("dup")
    expect(() => guard.createLink({ label: "dup" })).not.toThrow()
    expect(() => guard.createLink({ label: "  " })).toThrow(/label/)
  })

  it("bounds tracked links, pruning revoked ones before refusing", async () => {
    const { guard } = await setup()
    for (let i = guard.listLinks().length; i < MAX_GUARD_LINKS; i++) guard.createLink()
    expect(guard.listLinks()).toHaveLength(MAX_GUARD_LINKS)
    expect(() => guard.createLink()).toThrow(/too many/)
    const [first] = guard.listLinks()
    guard.revokeLink(first!.id)
    expect(() => guard.createLink()).not.toThrow()
    expect(guard.listLinks()).toHaveLength(MAX_GUARD_LINKS)
  })

  it("a token needs both halves: a known id with a wrong secret is refused", async () => {
    const { guard, base } = await setup()
    const link = guard.createLink({ label: "x" })
    expect((await fetch(`${base}/?t=${link.id}.wrong`, { redirect: "manual" })).status).toBe(403)
    expect((await fetch(`${base}/?t=${link.id}`, { redirect: "manual" })).status).toBe(403)
    expect(COOKIE_NAME).toBe("__Host-ap_tunnel")
  })
})

describe("tunnel_link MCP tool", () => {
  const provider: RemoteProvider = {
    id: "quick",
    async start() {
      return { publicUrl: "https://mock.trycloudflare.com", pid: 1 }
    },
    async stop() {},
  }

  async function connect(home: string) {
    const registry = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<RemoteProvider> {
        return provider
      }
    })({ persistPath: join(home, "tunnels.json"), workspace: home })
    const server = new McpServer({ name: "tunnel-link-test", version: "0.0.0" })
    registerTunnelTools(server, { registry })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "tunnel-link-test-client", version: "0.0.0" })
    await client.connect(clientTransport)
    const call = async (args: Record<string, unknown>, name = "tunnel_link") => {
      const res = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean
        content: Array<{ text: string }>
      }
      return { isError: res.isError === true, text: res.content[0]!.text }
    }
    return { registry, client, call }
  }

  it("creates, lists (no token) and revokes one link, leaving the tunnel's default link alone", async () => {
    const home = await mkdtemp(join(tmpdir(), "agp-tunnel-link-"))
    try {
      const { registry, client, call } = await connect(home)
      const tunnel = JSON.parse((await call({ targetPort: 4000 }, "tunnel_create")).text)

      const a = JSON.parse((await call({ tunnelId: tunnel.id, action: "create", label: "alice", ttl: "1h" })).text)
      const b = JSON.parse((await call({ tunnelId: tunnel.id, action: "create", label: "bob" })).text)
      expect(a.url).toMatch(/^https:\/\/mock\.trycloudflare\.com\/?\?t=.+/)
      expect(a.url).not.toBe(b.url)
      expect(Date.parse(a.expiresAt) - Date.parse(a.createdAt)).toBe(3_600_000)

      const listed = await call({ tunnelId: tunnel.id, action: "list" })
      const token = new URL(a.url).searchParams.get("t")!
      expect(listed.text).not.toContain(token.split(".")[1]!)
      const links = JSON.parse(listed.text).links as Array<{ label?: string; status: string }>
      expect(links.map(l => l.label)).toEqual([undefined, "alice", "bob"])

      const revoked = JSON.parse((await call({ tunnelId: tunnel.id, action: "revoke", link: "alice" })).text)
      expect(revoked.status).toBe("revoked")
      const after = JSON.parse((await call({ tunnelId: tunnel.id, action: "list" })).text).links as Array<{
        label?: string
        status: string
      }>
      expect(after.map(l => l.status)).toEqual(["active", "revoked", "active"])
      expect(registry.get(tunnel.id)?.status).toBe("active")

      expect((await call({ tunnelId: tunnel.id, action: "revoke" })).isError).toBe(true)
      await client.close()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("errors on a public tunnel, and never persists a link token", async () => {
    const home = await mkdtemp(join(tmpdir(), "agp-tunnel-link-"))
    try {
      const { registry, client, call } = await connect(home)
      const pub = JSON.parse((await call({ targetPort: 4001, public: true }, "tunnel_create")).text)
      expect((await call({ tunnelId: pub.id, action: "create", label: "x" })).isError).toBe(true)

      const priv = JSON.parse((await call({ targetPort: 4002 }, "tunnel_create")).text)
      const link = JSON.parse((await call({ tunnelId: priv.id, action: "create", label: "kept" })).text)
      const secret = new URL(link.url).searchParams.get("t")!.split(".")[1]!
      await client.close()
      await registry.shutdown()
      const persisted = await readFile(join(home, "tunnels.json"), "utf8").catch(() => "")
      expect(persisted).not.toContain(secret)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
