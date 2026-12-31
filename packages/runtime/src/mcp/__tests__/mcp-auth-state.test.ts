/**
 * OAuth state truthfulness for imported MCPs:
 * - an explicit refresh-token refusal means the import is no longer connected
 *   and needs a new sign-in (no stale "connected" state)
 * - a transient token-endpoint failure keeps the stored tokens and does not
 *   ask for a new sign-in; the next call succeeds once the server is back
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openMcpClient } from "../client-pool.js"
import { setMcpCredentialDeps } from "../credential-deps.js"
import { loginMcpOAuth, wrapOAuthFetch, McpOAuthProvider, McpOAuthUnavailableError, McpOAuthTokensRefusedError, type McpOAuthSecretIO } from "../oauth.js"
import { McpProxyRegistry } from "../proxy.js"
import { IMPORTED_MCPS_PATH, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"

function memoryIO(): McpOAuthSecretIO & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    read: async ref => data.get(ref),
    write: async (ref, value) => void data.set(ref, value),
  }
}

function entryFor(server: FakeOAuthServer, type: "http" | "sse" = "http"): ImportedMcpEntry {
  return {
    id: "manual:test:shop",
    alias: "shop",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      id: "manual:test:shop",
      source: "workspace",
      scope: "manual",
      name: "shop",
      type,
      url: server.url,
    },
    resolve: "snapshot",
    auth: { type: "oauth" },
  }
}

describe("MCP OAuth auth-state truthfulness", () => {
  let home: string
  let server: FakeOAuthServer
  let io: ReturnType<typeof memoryIO>

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mcp-auth-state-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    server = await startFakeOAuthServer()
    io = memoryIO()
    setMcpCredentialDeps({ resolveMcpSecret: io.read, storeMcpSecret: io.write })
    await saveImportedMcps({ version: 1, imports: [entryFor(server)] }, IMPORTED_MCPS_PATH())
  })

  afterEach(async () => {
    setMcpCredentialDeps({})
    vi.unstubAllEnvs()
    await server.close()
    await rm(home, { recursive: true, force: true })
  })

  async function login(): Promise<void> {
    await loginMcpOAuth({
      importId: "manual:test:shop",
      alias: "shop",
      serverUrl: server.url,
      io,
      onAuthorizationUrl: async url => {
        const back = await browserApproves(url.toString())
        void fetch(back).catch(() => {})
      },
      timeoutMs: 10_000,
    })
  }

  it("a revoked refresh token is reported as not connected with authRequired at once", async () => {
    await login()
    const reg = new McpProxyRegistry()

    const connected = await reg.listTools("shop")
    expect(connected.ok).toBe(true)

    // Force a refresh on the next call: access token is gone, refresh token is refused.
    server.expireAccessTokens()
    server.revokeRefreshTokens()
    const authorizeBefore = server.counts.authorize

    const failed = await reg.callTool("shop", "search_catalog", {})
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error).toMatch(/login required|expired or revoked/i)
      expect(failed.error).not.toMatch(/service cannot be reached/i)
    }

    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).not.toBe("connected")
    expect(status.toolCount).toBe(0)
    expect(status.authRequired?.action).toMatch(/mcp_login_start/)

    // The daemon must not start an authorization flow on its own.
    expect(server.counts.authorize).toBe(authorizeBefore)
  })

  it("a 403 on /mcp keeps the connection and tokens, without authRequired", async () => {
    await login()
    const reg = new McpProxyRegistry()
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
    const ref = "agentproto/mcp-import/manual:test:shop#oauth:state"
    const storedBefore = await io.read(ref)
    const tokensBefore = server.counts.token
    const authorizeBefore = server.counts.authorize

    for (const body of [undefined, "forbidden", "Unauthorized: body text"]) {
      server.setMcpResponse({ status: 403, ...(body !== undefined ? { body } : {}) })
      const failed = await reg.callTool("shop", "search_catalog", {})
      expect(failed.ok).toBe(false)
      if (!failed.ok) {
        expect(failed.error).toContain("HTTP 403")
        expect(failed.error).toMatch(/access denied|refused/i)
      }
      const status = (await reg.listAliases()).find(a => a.alias === "shop")!
      expect(status.status).toBe("connected")
      expect(status.authRequired).toBeUndefined()
      expect(status.lastError).toBeUndefined()
      expect(await io.read(ref)).toBe(storedBefore)
      expect(server.counts.token).toBe(tokensBefore)
      expect(server.counts.authorize).toBe(authorizeBefore)
    }

    server.setMcpResponse(undefined)
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
  })

  it("a 403 insufficient_scope on /mcp names the missing scope and never refreshes tokens", async () => {
    await login()
    const reg = new McpProxyRegistry()
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
    const ref = "agentproto/mcp-import/manual:test:shop#oauth:state"
    const storedBefore = await io.read(ref)
    const tokensBefore = server.counts.token
    const authorizeBefore = server.counts.authorize

    server.setMcpResponse({
      status: 403,
      headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="catalog.write"' },
    })
    const failed = await reg.callTool("shop", "search_catalog", {})
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.answered).toBe(true)
      expect(failed.error).toContain("HTTP 403")
      expect(failed.error).toMatch(/authorization is missing the required scope/i)
      expect(failed.error).not.toMatch(/login required/i)
    }
    const status = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(status.status).toBe("connected")
    expect(status.authRequired).toBeUndefined()
    expect(status.lastError).toBeUndefined()
    expect(await io.read(ref)).toBe(storedBefore)
    expect(server.counts.token).toBe(tokensBefore)
    expect(server.counts.authorize).toBe(authorizeBefore)

    server.setMcpResponse(undefined)
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
  })

  it.each([
    ["without WWW-Authenticate", undefined],
    ["with insufficient_scope", 'Bearer error="insufficient_scope", scope="catalog.write"'],
  ] as const)(
    "a 403 on the SSE message endpoint keeps the connection and tokens (%s)",
    async (_name, wwwAuthenticate) => {
      await server.close()
      server = await startFakeOAuthServer({ sse: true })
      io = memoryIO()
      setMcpCredentialDeps({ resolveMcpSecret: io.read, storeMcpSecret: io.write })
      await saveImportedMcps({ version: 1, imports: [entryFor(server, "sse")] }, IMPORTED_MCPS_PATH())
      await login()
      const reg = new McpProxyRegistry()
      expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
      const ref = "agentproto/mcp-import/manual:test:shop#oauth:state"
      const storedBefore = await io.read(ref)
      const tokensBefore = server.counts.token
      const authorizeBefore = server.counts.authorize
      const mcpCallsBefore = server.counts.mcp

      server.setMcpResponse({
        status: 403,
        ...(wwwAuthenticate ? { headers: { "www-authenticate": wwwAuthenticate } } : {}),
      })
      const failed = await reg.callTool("shop", "search_catalog", {})
      expect(server.counts.mcp).toBe(mcpCallsBefore + 1)
      expect(failed.ok).toBe(false)
      if (!failed.ok) {
        expect(failed.answered).toBe(true)
        expect(failed.error).toContain("HTTP 403")
        expect(failed.error).toMatch(/access denied|refused/i)
        if (wwwAuthenticate) {
          expect(failed.error).toMatch(/authorization is missing the required scope/i)
        } else {
          expect(failed.error).not.toMatch(/insufficient_scope/i)
        }
      }
      const status = (await reg.listAliases()).find(a => a.alias === "shop")!
      expect(status.status).toBe("connected")
      expect(status.authRequired).toBeUndefined()
      expect(status.lastError).toBeUndefined()
      expect(await io.read(ref)).toBe(storedBefore)
      expect(server.counts.token).toBe(tokensBefore)
      expect(server.counts.authorize).toBe(authorizeBefore)

      server.setMcpResponse(undefined)
      expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)
    }
  )

  it("a 503 from the token endpoint keeps tokens and recovers without a new sign-in", async () => {
    await login()
    const reg = new McpProxyRegistry()

    const connected = await reg.callTool("shop", "search_catalog", {})
    expect(connected.ok).toBe(true)

    // Force a refresh, but make the token endpoint temporarily unavailable.
    server.expireAccessTokens()
    server.failTokenNext(503, 1)
    const authorizeBefore = server.counts.authorize

    const unavailable = await reg.callTool("shop", "search_catalog", {})
    expect(unavailable.ok).toBe(false)
    if (!unavailable.ok) {
      expect(unavailable.error).toMatch(/service cannot be reached|unavailable/i)
      expect(unavailable.error).not.toMatch(/login required|expired or revoked/i)
    }

    const during = (await reg.listAliases()).find(a => a.alias === "shop")!
    expect(during.authRequired).toBeUndefined()

    // The server is back; the stored refresh token must still work.
    const recovered = await reg.callTool("shop", "search_catalog", {})
    expect(recovered.ok).toBe(true)

    // No browser/authorization flow was started at any point.
    expect(server.counts.authorize).toBe(authorizeBefore)
  })

  it("treats a 503 on refresh as unavailable for token endpoints without /token in the path", async () => {
    for (const tokenPath of ["/login/oauth/access_token", "/oauth2/grant"]) {
      await server.close()
      server = await startFakeOAuthServer({ tokenPath })
      io = memoryIO()
      setMcpCredentialDeps({ resolveMcpSecret: io.read, storeMcpSecret: io.write })
      await saveImportedMcps({ version: 1, imports: [entryFor(server)] }, IMPORTED_MCPS_PATH())
      await login()
      const reg = new McpProxyRegistry()

      const connected = await reg.callTool("shop", "search_catalog", {})
      expect(connected.ok).toBe(true)

      server.expireAccessTokens()
      server.failTokenNext(503, 1)
      const authorizeBefore = server.counts.authorize

      const unavailable = await reg.callTool("shop", "search_catalog", {})
      expect(unavailable.ok).toBe(false)
      if (!unavailable.ok) {
        expect(unavailable.error).toMatch(/service cannot be reached|unavailable/i)
        expect(unavailable.error).not.toMatch(/login required|expired or revoked|mcp_login_start/i)
      }

      expect(server.counts.authorize).toBe(authorizeBefore)
    }
  })

  it("an invalid_client or unauthorized_client refusal does not erase stored tokens", async () => {
    for (const code of ["invalid_client", "unauthorized_client"]) {
      await server.close()
      server = await startFakeOAuthServer()
      io = memoryIO()
      setMcpCredentialDeps({ resolveMcpSecret: io.read, storeMcpSecret: io.write })
      await saveImportedMcps({ version: 1, imports: [entryFor(server)] }, IMPORTED_MCPS_PATH())
      await login()
      const reg = new McpProxyRegistry()
      expect((await reg.listTools("shop")).ok).toBe(true)

      server.expireAccessTokens()
      server.refuseRefreshAs(code)
      const authorizeBefore = server.counts.authorize

      const failed = await reg.callTool("shop", "search_catalog", {})
      expect(failed.ok).toBe(false)
      if (!failed.ok) {
        expect(failed.error).toMatch(/login required|expired or revoked/i)
        expect(failed.error).not.toMatch(/service cannot be reached/i)
      }

      const ref = "agentproto/mcp-import/manual:test:shop#oauth:state"
      const raw = await io.read(ref)
      expect(raw).toBeTruthy()
      const parsed = JSON.parse(raw!)
      expect(parsed.tokens?.refresh_token).toBeTruthy()
      expect(server.counts.authorize).toBe(authorizeBefore)
    }
  })

  it("keeps refresh failures isolated per connection when the same alias fails in parallel", async () => {
    const server2 = await startFakeOAuthServer()
    try {
      const entry1 = entryFor(server)
      const entry2: ImportedMcpEntry = {
        ...entryFor(server2),
        id: "manual:test:shop2",
        alias: "shop",
        snapshot: { ...entryFor(server2).snapshot, id: "manual:test:shop2", name: "shop" },
      }

      await login()
      const io2 = memoryIO()
      await loginMcpOAuth({
        importId: "manual:test:shop2",
        alias: "shop",
        serverUrl: server2.url,
        io: io2,
        onAuthorizationUrl: async url => {
          const back = await browserApproves(url.toString())
          void fetch(back).catch(() => {})
        },
        timeoutMs: 10_000,
      })

      const config1 = {
        type: "http" as const,
        url: server.url,
        oauth: { importId: "manual:test:shop", alias: "shop" },
      }
      const config2 = {
        type: "http" as const,
        url: server2.url,
        oauth: { importId: "manual:test:shop2", alias: "shop" },
      }
      const client1 = await openMcpClient(config1, { label: 'import "shop"', oauthSecrets: io })
      const client2 = await openMcpClient(config2, { label: 'import "shop"', oauthSecrets: io2 })
      try {
        server.expireAccessTokens()
        server2.expireAccessTokens()
        server.failTokenNext(503, 10)
        server2.revokeRefreshTokens()

        const [r1, r2] = await Promise.allSettled([
          client1.callTool({ name: "search_catalog", arguments: {} }),
          client2.callTool({ name: "search_catalog", arguments: {} }),
        ])
        const msg = (r: PromiseSettledResult<unknown>) =>
          r.status === "rejected"
            ? String((r.reason as any)?.message ?? r.reason)
            : JSON.stringify((r as PromiseFulfilledResult<unknown>).value)

        expect(msg(r1)).toMatch(/service cannot be reached|unavailable/i)
        expect(msg(r1)).not.toMatch(/login required|expired or revoked|mcp_login_start/i)
        expect(msg(r2)).toMatch(/login required|expired or revoked/i)
        expect(msg(r2)).not.toMatch(/service cannot be reached/i)
      } finally {
        await client1.close().catch(() => {})
        await client2.close().catch(() => {})
      }
    } finally {
      await server2.close()
    }
  })

  it("reports unavailable for two parallel calls on the same connection during an outage", async () => {
    await login()
    const config = {
      type: "http" as const,
      url: server.url,
      oauth: { importId: "manual:test:shop", alias: "shop" },
    }
    const client = await openMcpClient(config, { label: 'import "shop"', oauthSecrets: io })
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("search_catalog")
      server.expireAccessTokens()
      server.failTokenNext(503, 10)
      const [r1, r2] = await Promise.allSettled([
        client.callTool({ name: "search_catalog", arguments: {} }),
        client.callTool({ name: "search_catalog", arguments: {} }),
      ])
      const msg = (r: PromiseSettledResult<unknown>) =>
        r.status === "rejected"
          ? String((r.reason as any)?.message ?? r.reason)
          : JSON.stringify((r as PromiseFulfilledResult<unknown>).value)
      for (const r of [r1, r2]) {
        expect(msg(r)).toMatch(/service cannot be reached|unavailable/i)
        expect(msg(r)).not.toMatch(/login required|expired or revoked|mcp_login_start/i)
      }
      const raw = await io.read("agentproto/mcp-import/manual:test:shop#oauth:state")
      const parsed = JSON.parse(raw!)
      expect(parsed.tokens?.refresh_token).toBeTruthy()
    } finally {
      await client.close().catch(() => {})
    }
  })

  it("reports refusal after an outage once the server refuses the refresh token", async () => {
    await login()
    const reg = new McpProxyRegistry()
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)

    // outage
    server.expireAccessTokens()
    server.failTokenNext(503, 1)
    const outage = await reg.callTool("shop", "search_catalog", {})
    expect(outage.ok).toBe(false)
    if (!outage.ok) expect(outage.error).toMatch(/service cannot be reached|unavailable/i)

    // service back but refresh token refused
    server.expireAccessTokens()
    server.revokeRefreshTokens()
    const refused = await reg.callTool("shop", "search_catalog", {})
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.error).toMatch(/login required|expired or revoked/i)
      expect(refused.error).not.toMatch(/service cannot be reached/i)
    }
  })

  it("succeeds after an outage once the service is back", async () => {
    await login()
    const reg = new McpProxyRegistry()
    expect((await reg.callTool("shop", "search_catalog", {})).ok).toBe(true)

    server.expireAccessTokens()
    server.failTokenNext(503, 1)
    const outage = await reg.callTool("shop", "search_catalog", {})
    expect(outage.ok).toBe(false)
    if (!outage.ok) expect(outage.error).toMatch(/service cannot be reached|unavailable/i)

    // recovered: refresh works again
    const ok = await reg.callTool("shop", "search_catalog", {})
    expect(ok.ok).toBe(true)
  })

  it("keeps the same-connection outage for two parallel refresh failures (direct)", async () => {
    const failure = { current: undefined as Error | undefined }
    const fetchFn = wrapOAuthFetch(
      async () => new Response(JSON.stringify({ error: "server_error" }), { status: 503, headers: { "content-type": "application/json" } }),
      "shop",
      failure,
    )
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt" }).toString()
    const [r1, r2] = await Promise.allSettled([
      fetchFn("https://auth.example/token", { method: "POST", body }),
      fetchFn("https://auth.example/token", { method: "POST", body }),
    ])
    expect(r1.status).toBe("rejected")
    expect(r2.status).toBe("rejected")
    const provider = new McpOAuthProvider({
      importId: "id",
      alias: "shop",
      serverUrl: "https://mcp.example/mcp",
      io,
      failure,
    })
    await expect(provider.redirectToAuthorization(new URL("https://auth.example/authorize"))).rejects.toBeInstanceOf(McpOAuthUnavailableError)
    await expect(provider.redirectToAuthorization(new URL("https://auth.example/authorize"))).rejects.toBeInstanceOf(McpOAuthUnavailableError)

    // after a success response, a later redirect is a normal refusal (no stale outage)
    const okFetch = wrapOAuthFetch(
      async () => new Response(JSON.stringify({ access_token: "a", token_type: "Bearer" }), { status: 200, headers: { "content-type": "application/json" } }),
      "shop",
      failure,
    )
    await okFetch("https://auth.example/token", { method: "POST", body })
    await expect(provider.redirectToAuthorization(new URL("https://auth.example/authorize"))).rejects.toBeInstanceOf(McpOAuthTokensRefusedError)
  })
})
