/**
 * `/mcps/login`: who may use it, and the HTTP shape of each step, against a
 * fake OAuth server (no terminal, no real account).
 */

import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { httpReservedActOf } from "../../../operator-proof/http-routes.js"
import type { ImportedMcpEntry, ImportedMcpsConfig } from "../../../mcp/imports.js"
import { McpLoginSessions } from "../../../mcp/login-session.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "../../../mcp/__tests__/fake-oauth-server.js"
import { handleMcpLoginRoutes } from "../mcp-login.js"
import type { ProviderCredentialGuards } from "../provider-credentials.js"

let server: Server
let oauth: FakeOAuthServer
let base: string
let guard: { token: boolean; session: boolean; bearer?: boolean }
let store: Map<string, string>

beforeEach(async () => {
  guard = { token: true, session: false }
  store = new Map()
  oauth = await startFakeOAuthServer()
  const sessions = new McpLoginSessions({
    load: async () => ({
      version: 1,
      imports: [
        {
          id: "manual:test:shop",
          alias: "shop",
          addedAt: "2026-01-01T00:00:00.000Z",
          snapshot: { id: "manual:test:shop", source: "workspace", scope: "manual", name: "shop", type: "http", url: oauth.url },
          resolve: "snapshot",
        },
      ],
    }),
    markOAuth: async () => {},
    io: () => ({ read: async ref => store.get(ref), write: async (ref, v) => void store.set(ref, v) }),
    callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
  })
  server = createServer((req, res) => {
    const refuse = (): boolean => {
      if (guard.token) return false
      res.writeHead(401).end("{}")
      return true
    }
    const guards: ProviderCredentialGuards = { refuseToken: refuse, refuseWrite: refuse, presentsDaemonToken: () => guard.bearer !== false, isSessionPrincipal: () => guard.session }
    void handleMcpLoginRoutes(req, res, req.url!, guards, { sessions }).then(handled => {
      if (!handled) res.writeHead(404).end("{}")
    })
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcps/login`
})
afterEach(async () => {
  await new Promise(r => server.close(r))
  await oauth.close()
})

const post = (url: string, body: unknown) => fetch(url, { method: "POST", body: JSON.stringify(body) })

describe("/mcps/login", () => {
  it("starts, takes the pasted address, and answers connected without any secret", async () => {
    const started = await post(base, { alias: "shop" })
    expect(started.status).toBe(202)
    expect(started.headers.get("cache-control")).toBe("no-store")
    const { login, authorizationUrl } = (await started.json()) as { login: { loginId: string; status: string }; authorizationUrl: string }
    expect(login.status).toBe("pending")
    expect(authorizationUrl).toContain(`${oauth.origin}/authorize`)
    const pasted = await browserApproves(authorizationUrl)
    const done = await post(`${base}/${login.loginId}/complete`, { callbackUrl: pasted, waitMs: 10_000 })
    expect(done.status).toBe(200)
    const text = await done.text()
    expect(JSON.parse(text).login).toMatchObject({ alias: "shop", status: "connected" })
    for (const secret of [...oauth.codes, ...oauth.issued, new URL(authorizationUrl).searchParams.get("state")!]) expect(text).not.toContain(secret)
    // Used once: the same address again is refused, and says nothing of the code.
    const replay = await post(`${base}/${login.loginId}/complete`, { callbackUrl: pasted })
    expect(replay.status).toBe(409)
    expect(await replay.json()).toMatchObject({ error: "already_finished" })
  })

  it("cancels", async () => {
    const { login } = (await (await post(base, { alias: "shop" })).json()) as { login: { loginId: string } }
    const gone = await fetch(`${base}/${login.loginId}`, { method: "DELETE" })
    expect(await gone.json()).toMatchObject({ login: { status: "cancelled" } })
  })

  it("needs the daemon token itself, and refuses a session", async () => {
    for (const [state, status] of [[{ token: false, session: false }, 401], [{ token: true, session: false, bearer: false }, 401], [{ token: true, session: true }, 403]] as const) {
      guard = state
      expect((await post(base, { alias: "shop" })).status).toBe(status)
      expect((await post(`${base}/x/complete`, {})).status).toBe(status)
      expect((await fetch(`${base}/x`, { method: "DELETE" })).status).toBe(status)
    }
  })

  it("refusals say why", async () => {
    expect((await post(base, {})).status).toBe(400)
    expect((await post(base, { alias: "nope" })).status).toBe(404)
    expect((await post(`${base}/missing/complete`, {})).status).toBe(404)
    expect((await fetch(base, { method: "GET" })).status).toBe(405)
    const first = (await (await post(base, { alias: "shop" })).json()) as { login: { loginId: string } }
    const busy = await post(base, { alias: "shop" })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ error: "login_in_progress", loginId: first.login.loginId })
  })

  it("creates and connects a new https import in one call (no terminal flow)", async () => {
    // build a fresh server where the import does not exist yet
    const store2 = new Map<string, string>()
    const entries: ImportedMcpEntry[] = []
    const sessions = new McpLoginSessions({
      load: async () => ({ version: 1, imports: entries }) as ImportedMcpsConfig,
      save: async (config: ImportedMcpsConfig) => { entries.splice(0, entries.length, ...config.imports) },
      markOAuth: async () => {},
      io: () => ({ read: async (ref: string) => store2.get(ref), write: async (ref: string, v: string) => void store2.set(ref, v) }),
      callbackPort: 40_000 + Math.floor(Math.random() * 20_000),
      login: async opts => {
        const { loginMcpOAuth } = await import("../../../mcp/oauth.js")
        return loginMcpOAuth({ ...opts, serverUrl: oauth.url })
      },
    })
    const server2 = createServer((req, res) => {
      const refuse = (): boolean => false
      const guards: ProviderCredentialGuards = { refuseToken: refuse, refuseWrite: refuse, presentsDaemonToken: () => true, isSessionPrincipal: () => false }
      void handleMcpLoginRoutes(req, res, req.url!, guards, { sessions }).then(handled => { if (!handled) res.writeHead(404).end("{}") })
    })
    await new Promise<void>(r => server2.listen(0, "127.0.0.1", r))
    const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}/mcps/login`
    try {
      const started = await post(base2, { alias: "newshop", url: "https://shop.example.com/mcp", scope: "catalog.read", allowTools: ["search_*"], authorizationParams: { prompt: "consent" } })
      expect(started.status).toBe(202)
      const { login, authorizationUrl } = (await started.json()) as { login: { loginId: string; status: string }; authorizationUrl: string }
      expect(login.status).toBe("pending")
      expect(entries[0]).toMatchObject({ alias: "newshop", snapshot: { url: "https://shop.example.com/mcp", type: "http" }, allowTools: ["search_*"] })
      expect(entries[0]?.auth).toMatchObject({ type: "oauth", scope: "catalog.read", authorizationParams: { prompt: "consent" } })
      const pasted = await browserApproves(authorizationUrl)
      const done = await post(`${base2}/${login.loginId}/complete`, { callbackUrl: pasted, waitMs: 10_000 })
      expect(((await done.json()) as { login: unknown }).login).toMatchObject({ alias: "newshop", status: "connected" })
    } finally {
      await new Promise(r => server2.close(r))
    }
  })

  it("rejects a non-https url", async () => {
    const res = await post(base, { alias: "shop", url: "http://example.com/mcp" })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "invalid_input" })
  })

  it("counts as a host-auth act for the operator proof", () => {
    expect(httpReservedActOf("POST", "/mcps/login")?.act).toBe("host_exec_and_auth")
    expect(httpReservedActOf("POST", "/mcps/login/abc/complete")?.act).toBe("host_exec_and_auth")
    expect(httpReservedActOf("DELETE", "/mcps/login/abc")?.act).toBe("host_exec_and_auth")
  })
})
