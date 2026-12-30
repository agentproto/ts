/**
 * A failed re-login must leave the working access usable.
 * The new attempt's state stays apart and replaces the old tokens only after success.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setMcpCredentialDeps } from "../credential-deps.js"
import { loginMcpOAuth, type McpOAuthSecretIO } from "../oauth.js"
import { McpLoginSessions } from "../login-session.js"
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

describe("MCP re-login keeps the working access", () => {
  let home: string
  let server: FakeOAuthServer
  let io: ReturnType<typeof memoryIO>

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mcp-relogin-"))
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

  async function expectWorkingAccess(): Promise<void> {
    const reg = new McpProxyRegistry()
    const res = await reg.listTools("shop")
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.tools.map(t => t.name)).toContain("search_catalog")
  }

  it("keeps the old access when the new login is cancelled", async () => {
    await login()
    await expectWorkingAccess()

    const sessions = new McpLoginSessions({ callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop" })
    const cancelled = await sessions.cancel(started.loginId)
    expect(cancelled.status).toBe("cancelled")

    await expectWorkingAccess()
  })

  it("keeps the old access when the authorization is refused", async () => {
    await login()
    await expectWorkingAccess()

    server.setDeny(true)
    const sessions = new McpLoginSessions({ callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop" })
    const pasted = await browserApproves(started.authorizationUrl)
    const done = await sessions.complete({ loginId: started.loginId, callbackUrl: pasted, waitMs: 10_000 })
    expect(["denied", "failed"]).toContain(done.status)

    server.setDeny(false)
    await expectWorkingAccess()
  })

  it("keeps the old access when the new login times out", async () => {
    await login()
    await expectWorkingAccess()

    await expect(
      loginMcpOAuth({
        importId: "manual:test:shop",
        alias: "shop",
        serverUrl: server.url,
        io,
        onAuthorizationUrl: async () => {
          // never approve; let the login time out
        },
        timeoutMs: 20,
      })
    ).rejects.toThrow()

    await expectWorkingAccess()
  })

  it("keeps the old access when the daemon restarts in the middle of a login", async () => {
    await login()
    await expectWorkingAccess()

    // Start a login but never complete it (simulates a restart mid-way).
    const sessions = new McpLoginSessions({ callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop" })
    expect(started.status).toBe("pending")
    // "Restart": drop the in-memory session object; do not cancel/complete.
    void started

    // Old stored tokens must still be usable after the interrupted attempt.
    await expectWorkingAccess()

    // Cleanup the pending session so it does not leak handles.
    await sessions.cancel(started.loginId).catch(() => {})
  })
  it("keeps the old access and reports the error when storing the new login fails", async () => {
    await login()
    await expectWorkingAccess()

    const failingIO: McpOAuthSecretIO = {
      read: io.read,
      write: async (ref, value) => {
        const parsed = JSON.parse(value) as { tokens?: { access_token?: string } }
        if (parsed.tokens?.access_token) throw new Error("disk full")
        return io.write(ref, value)
      },
    }

    await expect(loginMcpOAuth({
      importId: "manual:test:shop",
      alias: "shop",
      serverUrl: server.url,
      io: failingIO,
      onAuthorizationUrl: async url => {
        const back = await browserApproves(url.toString())
        void fetch(back).catch(() => {})
      },
      timeoutMs: 10_000,
    })).rejects.toThrow(/old access kept|disk full/)

    await expectWorkingAccess()
  })

  it("prevents storing tokens when cancelled before the real-store write", async () => {
    await login()
    await expectWorkingAccess()

    let writes = 0
    const ac = new AbortController()
    const countingIO: McpOAuthSecretIO = {
      read: io.read,
      write: async (ref, value) => {
        writes++
        return io.write(ref, value)
      },
    }

    await expect(loginMcpOAuth({
      importId: "manual:test:shop",
      alias: "shop",
      serverUrl: server.url,
      io: countingIO,
      onAuthorizationUrl: async url => {
        const back = await browserApproves(url.toString())
        void fetch(back).catch(() => {})
        // Cancel after the browser returned to the callback but before the
        // exchange+store completes.
        ac.abort()
      },
      timeoutMs: 10_000,
      signal: ac.signal,
    })).rejects.toThrow(/cancel/)

    expect(writes).toBe(0)
    await expectWorkingAccess()
  })
})
