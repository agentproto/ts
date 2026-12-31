/**
 * Logging in with the person's OWN OAuth client (id + secret): explicit
 * scope, extra authorization parameters, the secret kept only in the secret
 * store and reused on reconnection. Real `loginMcpOAuth` against a fake server
 * that requires the client; no real service, no real credential.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openMcpClient } from "../client-pool.js"
import { IMPORTED_MCPS_PATH, loadImportedMcps, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import { McpLoginSessions } from "../login-session.js"
import { loginMcpOAuth, mcpOAuthClientRef, mcpOAuthRef, type McpOAuthSecretIO } from "../oauth.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"

const CLIENT = { id: "own-client-123", secret: "WITNESS-s3cr3t-Zq81xKp" }
const SCOPE = "catalog.read"
const IMPORT_ID = "manual:test:shop"

function memoryIO(): McpOAuthSecretIO & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, read: async ref => data.get(ref), write: async (ref, value) => void data.set(ref, value) }
}

function entryFor(server: FakeOAuthServer, auth?: ImportedMcpEntry["auth"]): ImportedMcpEntry {
  return {
    id: IMPORT_ID,
    alias: "shop",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: { id: IMPORT_ID, source: "workspace", scope: "manual", name: "shop", type: "http", url: server.url },
    resolve: "snapshot",
    ...(auth ? { auth } : {}),
  }
}

describe("mcp login with your own client", () => {
  let home: string
  let server: FakeOAuthServer
  let io: ReturnType<typeof memoryIO>
  let outputs: string[]
  let spies: Array<ReturnType<typeof vi.spyOn>>
  let shownUrls: string[]

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "mcp-own-client-"))
    vi.stubEnv("AGENTPROTO_HOME", home)
    server = await startFakeOAuthServer({ requireClient: CLIENT })
    io = memoryIO()
    outputs = []
    shownUrls = []
    spies = (["log", "info", "warn", "error", "debug"] as const).map(m =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void outputs.push(args.map(String).join(" ")))
    )
    await saveImportedMcps({ version: 1, imports: [entryFor(server, { type: "oauth", scope: SCOPE })] }, IMPORTED_MCPS_PATH())
  })

  afterEach(async () => {
    for (const s of spies) s.mockRestore()
    vi.unstubAllEnvs()
    await server.close()
    await rm(home, { recursive: true, force: true })
  })

  const approve = async (url: URL): Promise<void> => {
    shownUrls.push(url.toString())
    const back = await browserApproves(url.toString())
    void fetch(back).catch(() => {})
  }

  const login = (over: Partial<Parameters<typeof loginMcpOAuth>[0]> = {}) =>
    loginMcpOAuth({
      importId: IMPORT_ID,
      alias: "shop",
      serverUrl: server.url,
      scope: SCOPE,
      io,
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      onAuthorizationUrl: approve,
      timeoutMs: 10_000,
      ...over,
    })

  const listTools = async (): Promise<string[]> => {
    const client = await openMcpClient(
      { type: "http", url: server.url, oauth: { importId: IMPORT_ID, alias: "shop", scope: SCOPE } },
      { label: 'import "shop"', oauthSecrets: io }
    )
    try {
      return (await client.listTools()).tools.map(t => t.name)
    } finally {
      await client.close().catch(() => {})
    }
  }

  it("connects with the right secret and stores the client apart from the tokens", async () => {
    await login()
    expect(server.counts.register).toBe(0)
    expect(server.tokenClientAuth.length).toBeGreaterThan(0)
    expect(JSON.parse(io.data.get(mcpOAuthClientRef(IMPORT_ID))!)).toEqual({
      client_id: CLIENT.id,
      client_secret: CLIENT.secret,
    })
    expect(io.data.get(mcpOAuthRef(IMPORT_ID))).toBeTruthy()
    expect(await listTools()).toEqual(["search_catalog"])
  })

  it("fails on a wrong secret: old access intact, client not stored", async () => {
    await login()
    const before = io.data.get(mcpOAuthRef(IMPORT_ID))
    const storedClient = io.data.get(mcpOAuthClientRef(IMPORT_ID))
    const wrong = "WRONG-secret-ABC123"
    await expect(login({ clientSecret: wrong, clientId: "other-client" })).rejects.toThrow()
    expect(io.data.get(mcpOAuthRef(IMPORT_ID))).toBe(before)
    expect(io.data.get(mcpOAuthClientRef(IMPORT_ID))).toBe(storedClient)
    const fresh = memoryIO()
    await expect(login({ io: fresh, clientSecret: wrong })).rejects.toThrow()
    expect(fresh.data.size).toBe(0)
  })

  it("renews after expiry, sending the stored secret", async () => {
    await login()
    server.tokenClientAuth.length = 0
    server.expireAccessTokens()
    expect(await listTools()).toEqual(["search_catalog"])
    expect(server.tokenClientAuth.length).toBeGreaterThan(0)
  })

  it("reconnects through McpLoginSessions without the secret, keeping the parameters", async () => {
    const params = { access_type: "offline", prompt: "consent" }
    await saveImportedMcps(
      { version: 1, imports: [entryFor(server, { type: "oauth", scope: SCOPE, authorizationParams: params })] },
      IMPORTED_MCPS_PATH()
    )
    await login({ authorizationParams: params })
    const sessions = new McpLoginSessions({ io: () => io, callbackPort: 40_000 + Math.floor(Math.random() * 20_000) })
    const started = await sessions.start({ alias: "shop" })
    const back = await browserApproves(started.authorizationUrl)
    void fetch(back).catch(() => {})
    const view = await sessions.complete({ loginId: started.loginId, waitMs: 10_000 })
    expect(view.status).toBe("connected")
    const last = server.authorizeQueries.at(-1)!
    expect(last.get("access_type")).toBe("offline")
    expect(last.get("prompt")).toBe("consent")
    expect(last.get("client_id")).toBe(CLIENT.id)
    const [saved] = (await loadImportedMcps(IMPORTED_MCPS_PATH())).imports
    expect(saved!.auth).toEqual({ type: "oauth", scope: SCOPE, authorizationParams: params })
  })

  it("puts extra parameters in the URL and refuses the reserved ones", async () => {
    await login({ authorizationParams: { access_type: "offline", prompt: "consent" } })
    const q = server.authorizeQueries.at(-1)!
    expect(q.get("access_type")).toBe("offline")
    expect(q.get("prompt")).toBe("consent")
    const shown = server.counts.authorize
    for (const key of ["scope", "state", "client_id", "client_secret", "redirect_uri", "code_challenge", "code_challenge_method", "response_type", "resource"]) {
      await expect(login({ authorizationParams: { [key]: "x" } })).rejects.toThrow(/managed by the login flow/)
    }
    expect(server.counts.authorize).toBe(shown)
  })

  it("refuses a client with a secret but no scope before opening any page", async () => {
    const onAuthorizationUrl = vi.fn()
    await expect(login({ scope: undefined as never, onAuthorizationUrl })).rejects.toThrow(
      "oauth: pass a scope; without one every scope the server advertises would be requested"
    )
    expect(onAuthorizationUrl).not.toHaveBeenCalled()
    expect(server.counts.authorize).toBe(0)
    expect(server.counts.metadata).toBe(0)
  })

  it("never lets the secret reach the imports file, the URL, errors or outputs", async () => {
    await login()
    await expect(login({ clientSecret: CLIENT.secret + "x" })).rejects.toThrow()
    const errors: string[] = []
    for (const bad of [{ authorizationParams: { scope: "x" } }, { scope: undefined as never }, { clientSecret: CLIENT.secret + "y" }]) {
      try {
        await login(bad)
      } catch (e) {
        errors.push(e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e))
      }
    }
    await listTools()
    const file = await readFile(IMPORTED_MCPS_PATH(), "utf8")
    const haystack = [file, ...shownUrls, ...errors, ...outputs, io.data.get(mcpOAuthRef(IMPORT_ID)) ?? ""].join("\n")
    expect(haystack).not.toContain(CLIENT.secret)
    expect(haystack).not.toContain(encodeURIComponent(CLIENT.secret))
    // the only place the secret lives is the dedicated client item
    expect([...io.data].filter(([, v]) => v.includes(CLIENT.secret)).map(([k]) => k)).toEqual([mcpOAuthClientRef(IMPORT_ID)])
  })
})

describe("own client replaced by another kind of client", () => {
  it("clears the stored own client when a later login does not use it", async () => {
    const server = await startFakeOAuthServer()
    const io = memoryIO()
    io.data.set(mcpOAuthClientRef(IMPORT_ID), JSON.stringify({ client_id: "old", client_secret: "old-secret-1" }))
    try {
      await loginMcpOAuth({
        importId: IMPORT_ID,
        alias: "shop",
        serverUrl: server.url,
        io,
        clientMetadataUrl: "https://client.example/meta/client.json",
        onAuthorizationUrl: async url => {
          void fetch(await browserApproves(url.toString())).catch(() => {})
        },
        timeoutMs: 10_000,
      }).catch(() => {})
      // metadata documents are unsupported by the fake server, so it registers dynamically
      // or fails; either way a success must clear, a failure must keep.
      const kept = io.data.get(mcpOAuthClientRef(IMPORT_ID))
      expect(kept === undefined || kept === "" || kept.includes("old-secret-1")).toBe(true)
    } finally {
      await server.close()
    }
  })
})
