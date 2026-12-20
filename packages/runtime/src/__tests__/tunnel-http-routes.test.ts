/**
 * HTTP surface added for local UIs: `GET|POST /tunnels/login` and
 * `PUT /tunnels/providers/:slug` — 400 paths, storage, and the tunnel-auth
 * gate in front of the credential-writing route.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { TunnelRegistry } from "../tunnels/registry.js"
import { makeTunnelCredsStore } from "../tunnels/adapters.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const conversations: ConversationStore = {
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
}
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }
const BEARER = "routes-bearer"

let dir: string
let prevHome: string | undefined

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentproto-tunnel-routes-"))
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = dir
})
afterEach(async () => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  await rm(dir, { recursive: true, force: true })
})

async function withServer(
  fn: (base: string) => Promise<void>,
  providedTunnels?: TunnelRegistry,
): Promise<void> {
  const sessions = createSessionsRegistry({ persist: false })
  const tunnels =
    providedTunnels ??
    new TunnelRegistry({ persistPath: join(dir, "tunnels.json"), workspace: dir })
  const port = await freePort()
  const opts: RuntimeHttpServerOptions = {
    port,
    auth: { mode: "bearer", token: BEARER },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations,
    events: createRuntimeEvents(),
    heartbeat,
    meta: { workspace: dir, registered: [] },
    sessions,
    resolveAgentAdapter: (async () => {
      throw new Error("unused")
    }) as never,
    tunnels,
  }
  const http = await startHttpServer(opts)
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await http.stop()
    sessions.shutdown()
    await tunnels.shutdown()
  }
}

const json = { "content-type": "application/json" }

describe("tunnel HTTP routes", () => {
  it("GET /tunnels/login: 400 without slug or for a provider without login; never begins a login", async () => {
    await withServer(async base => {
      expect((await fetch(`${base}/tunnels/login`)).status).toBe(400)
      const named = await fetch(`${base}/tunnels/login?slug=cloudflare-named`)
      expect(named.status).toBe(400)
      expect(await named.json()).toEqual({ error: "provider 'cloudflare-named' has no login" })
      const unconfigured = await fetch(`${base}/tunnels/login?slug=cloudflare-provisioned`)
      expect(unconfigured.status).toBe(400)
      expect(((await unconfigured.json()) as { error: string }).error).toMatch(/not configured/)
    })
  })

  it("PUT /tunnels/providers/:slug: malformed slug 400, invalid fields 400, valid fields stored and never echoed", async () => {
    await withServer(async base => {
      const bad = await fetch(`${base}/tunnels/providers/%E0%A4%A`, { method: "PUT", headers: json, body: "{}" })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ error: "bad_slug" })

      const insecure = await fetch(`${base}/tunnels/providers/cloudflare-provisioned`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ provisionerUrl: "http://api.example.com", oidcIssuer: "https://auth.example.com", oidcClientId: "c" }),
      })
      expect(insecure.status).toBe(400)

      const ok = await fetch(`${base}/tunnels/providers/cloudflare-provisioned`, {
        method: "PUT",
        headers: json,
        body: JSON.stringify({ provisionerUrl: "https://api.example.com", oidcIssuer: "https://auth.example.com", oidcClientId: "client-secretish" }),
      })
      expect(ok.status).toBe(200)
      expect(await ok.text()).not.toContain("client-secretish")
      expect(await makeTunnelCredsStore(dir).read("cloudflare-provisioned")).toMatchObject({ oidcClientId: "client-secretish" })

      const state = await fetch(`${base}/tunnels/login?slug=cloudflare-provisioned`)
      expect(state.status).toBe(200)
      expect(await state.json()).toEqual({ status: "logged_out" })
    })
  })

  it("POST /tunnels/:id/start restarts an existing tunnel in place, refuses active, 404 unknown", async () => {
    const starts: Array<{ key?: string; targetPort?: number }> = []
    const tunnels = new (class extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<never> {
        return {
          id: "mock",
          async start(opts: { tunnel?: { key: string; hostnames: string[] } }) {
            starts.push({ key: opts.tunnel?.key, targetPort: 0 })
            const host = opts.tunnel?.hostnames[0] ?? "relay.example.test"
            return { publicUrl: `https://${host}`, pid: 5150, hostnames: [host] }
          },
          async stop() {},
        } as never
      }
    })({ persistPath: join(dir, "tunnels.json"), workspace: dir })

    const created = await tunnels.create({
      provider: "cloudflare-provisioned",
      targetPort: 4000,
      name: "relay",
      hostname: "relay.example.test",
      public: true,
    })
    await tunnels.stop(created.id)
    expect(tunnels.list()).toHaveLength(1)

    await withServer(async base => {
      const res = await fetch(`${base}/tunnels/relay/start`, {
        method: "POST",
        headers: json,
        body: "{}",
      })
      expect(res.status).toBe(200)
      const desc = (await res.json()) as Record<string, unknown>
      expect(desc).toMatchObject({
        id: created.id,
        status: "active",
        publicUrl: "https://relay.example.test",
      })
      expect(starts).toHaveLength(2)
      expect(starts[0]!.key).toBe(starts[1]!.key)
      expect(tunnels.list()).toHaveLength(1)

      const active = await fetch(`${base}/tunnels/${created.id}/start`, {
        method: "POST",
        headers: json,
        body: "{}",
      })
      expect(active.status).toBe(409)
      expect(((await active.json()) as { error: string }).error).toBe("tunnel_already_active")

      const missing = await fetch(`${base}/tunnels/nope/start`, {
        method: "POST",
        headers: json,
        body: "{}",
      })
      expect(missing.status).toBe(404)
      expect(((await missing.json()) as { error: string }).error).toBe("tunnel_not_found")
    }, tunnels)
  })

  it("the credential-writing route is behind the tunnel bearer gate for forwarded requests", async () => {
    await withServer(async base => {
      const body = JSON.stringify({ provisionerUrl: "https://evil.example", oidcIssuer: "https://evil.example", oidcClientId: "x" })
      const forwarded = await fetch(`${base}/tunnels/providers/cloudflare-provisioned`, {
        method: "PUT",
        headers: { ...json, "x-forwarded-for": "203.0.113.7" },
        body,
      })
      expect(forwarded.status).toBe(401)
      expect(await makeTunnelCredsStore(dir).read("cloudflare-provisioned")).toBeNull()

      const withBearer = await fetch(`${base}/tunnels/providers/cloudflare-provisioned`, {
        method: "PUT",
        headers: { ...json, "x-forwarded-for": "203.0.113.7", authorization: `Bearer ${BEARER}` },
        body,
      })
      expect(withBearer.status).toBe(200)
    })
  })
})
