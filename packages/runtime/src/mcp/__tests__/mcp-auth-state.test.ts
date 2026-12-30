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
import { loginMcpOAuth, type McpOAuthSecretIO } from "../oauth.js"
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

function entryFor(server: FakeOAuthServer): ImportedMcpEntry {
  return {
    id: "manual:test:shop",
    alias: "shop",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      id: "manual:test:shop",
      source: "workspace",
      scope: "manual",
      name: "shop",
      type: "http",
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
})
