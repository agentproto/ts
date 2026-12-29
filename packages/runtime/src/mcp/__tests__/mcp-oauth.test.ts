/**
 * Generic OAuth for imported MCPs: a fake OAuth-protected MCP server
 * (RFC 9728 metadata, DCR, PKCE authorize/token with refresh, bearer-gated
 * /mcp) drives the real SDK `auth()` through `loginMcpOAuth`, then the
 * daemon path (`resolveImportConnection` → `openMcpClient`) reuses and
 * refreshes the stored state without ever starting a flow.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHash, randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { openMcpClient } from "../client-pool.js"
import { setMcpCredentialDeps } from "../credential-deps.js"
import { resolveImportConnection } from "../import-resolve.js"
import { loadImportedMcps, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import {
  DEFAULT_CLIENT_METADATA_URL,
  DEFAULT_LOGIN_CALLBACK_PORT,
  isValidClientMetadataUrl,
  loginMcpOAuth,
  mcpOAuthRef,
  revokeMcpOAuthTokens,
  McpOAuthLoginRequiredError,
  type McpOAuthSecretIO,
} from "../oauth.js"

interface FakeOAuthOptions {
  /** Advertise SEP-991 support in authorization-server metadata. */
  clientMetadataDocumentSupported?: boolean
  /** Register the `/register` endpoint (default true, as before). */
  registration?: boolean
  /** Refuse the client at the authorize redirect or the token endpoint. */
  refuseClient?: "authorize" | "token"
  /** Expected client_id on authorize/token requests, enforced by the fake AS. */
  expectedClientId?: string
  /** Delay the token endpoint response to observe in-flight browser waits. */
  tokenDelayMs?: number
  /** Announce `authorization_response_iss_parameter_supported: true` (RFC 9207). */
  announceIss?: boolean
  /** The `iss` the authorize redirect carries: the real issuer, a wrong one, or none (default). */
  issParam?: "match" | "wrong" | "none"
  /** Publish a revocation endpoint answering this status. */
  revocationStatus?: number
}

interface FakeOAuthServer {
  url: string
  origin: string
  registrations: Array<Record<string, unknown>>
  authorizeScopes: string[]
  authorizeRequests: Array<{
    client_id: string | null
    redirect_uri: string | null
    code_challenge_method: string | null
    code_challenge: string | null
    scope: string | null
  }>
  tokenClientIds: Array<string | null>
  validAccess: Set<string>
  refreshTokens: Set<string>
  tokenGrants: string[]
  revoked: Array<{ token: string | null; hint: string | null; clientId: string | null }>
  close(): Promise<void>
}

const body = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value))
}

async function startFakeOAuthMcp(opts: FakeOAuthOptions = {}): Promise<FakeOAuthServer> {
  const codes = new Map<string, { challenge: string; redirect: string }>()
  const state: FakeOAuthServer = {
    url: "",
    origin: "",
    registrations: [],
    authorizeScopes: [],
    authorizeRequests: [],
    tokenClientIds: [],
    validAccess: new Set(),
    refreshTokens: new Set(),
    tokenGrants: [],
    revoked: [],
    close: async () => {},
  }
  let n = 0
  const server: Server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", state.origin)
    if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(res, 200, {
        resource: `${state.origin}/mcp`,
        authorization_servers: [state.origin],
        scopes_supported: ["accounts.read", "offline_access"],
      })
    }
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer: state.origin,
        authorization_endpoint: `${state.origin}/authorize`,
        token_endpoint: `${state.origin}/token`,
        ...(opts.registration === false ? {} : { registration_endpoint: `${state.origin}/register` }),
        ...(opts.clientMetadataDocumentSupported
          ? { client_id_metadata_document_supported: true }
          : {}),
        ...(opts.announceIss ? { authorization_response_iss_parameter_supported: true } : {}),
        ...(opts.revocationStatus ? { revocation_endpoint: `${state.origin}/revoke` } : {}),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      })
    }
    if (u.pathname === "/revoke" && req.method === "POST") {
      const form = new URLSearchParams(await body(req))
      state.revoked.push({
        token: form.get("token"),
        hint: form.get("token_type_hint"),
        clientId: form.get("client_id"),
      })
      res.writeHead(opts.revocationStatus ?? 200).end()
      return
    }
    if (u.pathname === "/register" && req.method === "POST") {
      const reg = JSON.parse(await body(req)) as Record<string, unknown>
      state.registrations.push(reg)
      return json(res, 201, { ...reg, client_id: `client-${state.registrations.length}` })
    }
    if (u.pathname === "/authorize") {
      state.authorizeScopes.push(u.searchParams.get("scope") ?? "")
      state.authorizeRequests.push({
        client_id: u.searchParams.get("client_id"),
        redirect_uri: u.searchParams.get("redirect_uri"),
        code_challenge_method: u.searchParams.get("code_challenge_method"),
        code_challenge: u.searchParams.get("code_challenge"),
        scope: u.searchParams.get("scope"),
      })
      const redirect = u.searchParams.get("redirect_uri") ?? ""
      const stateParam = u.searchParams.get("state") ?? ""
      const clientId = u.searchParams.get("client_id")
      if (opts.refuseClient === "authorize" || (opts.expectedClientId && clientId !== opts.expectedClientId)) {
        const back = new URL(redirect)
        back.searchParams.set("error", "invalid_client")
        back.searchParams.set("error_description", "client not recognized")
        back.searchParams.set("state", stateParam)
        res.writeHead(302, { location: back.toString() }).end()
        return
      }
      const code = `code-${++n}`
      codes.set(code, {
        challenge: u.searchParams.get("code_challenge") ?? "",
        redirect,
      })
      const back = new URL(redirect)
      back.searchParams.set("code", code)
      back.searchParams.set("state", stateParam)
      if (opts.issParam === "match") back.searchParams.set("iss", state.origin)
      if (opts.issParam === "wrong") back.searchParams.set("iss", "https://evil.example")
      res.writeHead(302, { location: back.toString() }).end()
      return
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await body(req))
      if (opts.tokenDelayMs) await new Promise(r => setTimeout(r, opts.tokenDelayMs))
      const grant = form.get("grant_type") ?? ""
      state.tokenGrants.push(grant)
      state.tokenClientIds.push(form.get("client_id"))
      if (
        opts.refuseClient === "token" ||
        (opts.expectedClientId && form.get("client_id") !== opts.expectedClientId)
      ) {
        return json(res, 401, {
          error: "invalid_client",
          error_description: "client not recognized by this server",
        })
      }
      if (grant === "authorization_code") {
        const rec = codes.get(form.get("code") ?? "")
        const verifier = form.get("code_verifier") ?? ""
        const ok =
          rec &&
          createHash("sha256").update(verifier).digest("base64url") === rec.challenge &&
          form.get("redirect_uri") === rec.redirect
        if (!ok) return json(res, 400, { error: "invalid_grant" })
        codes.delete(form.get("code") ?? "")
      } else if (grant === "refresh_token") {
        if (!state.refreshTokens.has(form.get("refresh_token") ?? "")) {
          return json(res, 400, { error: "invalid_grant" })
        }
      } else {
        return json(res, 400, { error: "unsupported_grant_type" })
      }
      const access = `at-${randomBytes(6).toString("hex")}`
      const refresh = `rt-${randomBytes(6).toString("hex")}`
      state.validAccess.add(access)
      state.refreshTokens.add(refresh)
      return json(res, 200, {
        access_token: access,
        token_type: "Bearer",
        refresh_token: refresh,
        expires_in: 3600,
        scope: "accounts.read offline_access",
      })
    }
    if (u.pathname === "/mcp") {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1]
      if (!bearer || !state.validAccess.has(bearer)) {
        res
          .writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${state.origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end()
        return
      }
      const mcp = new McpServer({ name: "fake-bank", version: "0.0.0" })
      mcp.tool("list_accounts", "List accounts (read-only)", async () => ({
        content: [{ type: "text", text: "[]" }],
      }))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on("close", () => {
        void transport.close()
        void mcp.close()
      })
      await mcp.connect(transport)
      await transport.handleRequest(req, res, JSON.parse((await body(req)) || "null"))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()))
  const port = (server.address() as AddressInfo).port
  state.origin = `http://127.0.0.1:${port}`
  state.url = `${state.origin}/mcp`
  state.close = () =>
    new Promise<void>(r => {
      server.closeAllConnections()
      server.close(() => r())
    })
  return state
}

function memoryIO(): McpOAuthSecretIO & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    read: async ref => data.get(ref),
    write: async (ref, value) => void data.set(ref, value),
  }
}

/** Follow the consent URL like a browser: authorize → 302 → loopback callback.
 *  The callback response is only sent after the code exchange, so it must not
 *  be awaited here (this runs before the login proceeds to the exchange). */
const approve = async (url: URL): Promise<void> => {
  const r = await fetch(url, { redirect: "manual" })
  void fetch(r.headers.get("location")!).catch(() => {})
}

function entryFor(server: FakeOAuthServer, over: Partial<ImportedMcpEntry> = {}): ImportedMcpEntry {
  return {
    id: "manual:cli:bank",
    alias: "bank",
    addedAt: "2026-01-01T00:00:00.000Z",
    snapshot: {
      id: "manual:cli:bank",
      source: "workspace",
      scope: "manual",
      name: "bank",
      type: "http",
      url: server.url,
    },
    resolve: "snapshot",
    auth: { type: "oauth" },
    ...over,
  }
}

describe("generic OAuth for imported MCPs", () => {
  let server: FakeOAuthServer
  let io: ReturnType<typeof memoryIO>

  beforeEach(async () => {
    server = await startFakeOAuthMcp()
    io = memoryIO()
    setMcpCredentialDeps({ resolveMcpSecret: io.read, storeMcpSecret: io.write })
  })
  afterEach(async () => {
    setMcpCredentialDeps({})
    await server.close()
  })

  const login = (scope?: string, extra: Partial<Parameters<typeof loginMcpOAuth>[0]> = {}) =>
    loginMcpOAuth({
      importId: "manual:cli:bank",
      alias: "bank",
      serverUrl: server.url,
      ...(scope ? { scope } : {}),
      io,
      onAuthorizationUrl: approve,
      timeoutMs: 10_000,
      ...extra,
    })

  const useServer = async (opts: FakeOAuthOptions): Promise<void> => {
    await server.close()
    server = await startFakeOAuthMcp(opts)
  }

  it("logs in with DCR + PKCE, then the daemon path lists tools using the stored state", async () => {
    const res = await login()
    expect(res.grantedScope).toBe("accounts.read offline_access")
    expect(server.registrations).toHaveLength(1)
    expect(server.registrations[0]!.token_endpoint_auth_method).toBe("none")
    expect(server.authorizeScopes[0]).toContain("accounts.read")
    expect(server.authorizeRequests[0]!.client_id).toBe("client-1")
    expect(server.authorizeRequests[0]!.code_challenge_method).toBe("S256")

    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: io.read,
      storeMcpSecret: io.write,
    })
    expect(config.oauth).toEqual({ importId: "manual:cli:bank", alias: "bank" })
    const client = await openMcpClient(config, { label: 'import "bank"' })
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["list_accounts"])
    } finally {
      await client.close()
    }
  })

  it("works via explicit oauthSecrets even when the ambient credential store is empty — the regression this reproduces: @agentproto/runtime ships ./mcp-oauth, ./mcp-client-pool and ./mcp-credential-deps as separate tsup entries (splitting: false), so a consumer that imports them from DIFFERENT subpaths (as the CLI does) gets independent copies of mcp-credential-deps.ts's module state; a setMcpCredentialDeps() call made through one subpath is invisible to getMcpCredentialDeps() reached through another, and openMcpClient's ambient fallback then reports 'no keychain secret store is configured' even though the caller did configure one", async () => {
    await login()
    setMcpCredentialDeps({}) // simulates the cross-entry blind spot: ambient store looks empty here
    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: io.read,
      storeMcpSecret: io.write,
    })
    await expect(openMcpClient(config, { label: 'import "bank"' })).rejects.toThrow(
      /no keychain secret store is configured/
    )
    const client = await openMcpClient(config, {
      label: 'import "bank"',
      oauthSecrets: { read: io.read, write: io.write },
    })
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["list_accounts"])
    } finally {
      await client.close()
    }
  })

  it("rejects a callback with a wrong state and still completes on the right one", async () => {
    let wrongStatus = 0
    await loginMcpOAuth({
      importId: "manual:cli:bank",
      alias: "bank",
      serverUrl: server.url,
      io,
      timeoutMs: 10_000,
      onAuthorizationUrl: async url => {
        const r = await fetch(url, { redirect: "manual" })
        const good = new URL(r.headers.get("location")!)
        const bad = new URL(good)
        bad.searchParams.set("state", "forged")
        wrongStatus = (await fetch(bad)).status
        void fetch(good).catch(() => {})
      },
    })
    expect(wrongStatus).toBe(400)
  })

  describe("manual callback paste", () => {
    /** Consent without touching the listener: capture the callback URL the browser would be sent to. */
    const consent = async (url: URL): Promise<string> =>
      (await fetch(url, { redirect: "manual" })).headers.get("location")!
    const manualLogin = (
      manualCallback: (signal: AbortSignal) => Promise<string>,
      timeoutMs = 10_000
    ) => {
      let location = ""
      const done = loginMcpOAuth({
        importId: "manual:cli:bank",
        alias: "bank",
        serverUrl: server.url,
        io,
        timeoutMs,
        onAuthorizationUrl: async url => void (location = await consent(url)),
        manualCallback: async signal => {
          // the consent URL has been shown by now
          return manualCallback(signal).then(f => {
            if (!f.startsWith("FORGE:")) return f.replace("LOCATION", location)
            const forged = new URL(location)
            forged.searchParams.set("state", "forged")
            return forged.toString()
          })
        },
      })
      return done
    }

    it("completes from a pasted callback URL (listener never hit)", async () => {
      const res = await manualLogin(async () => "LOCATION")
      expect(res.grantedScope).toBe("accounts.read offline_access")
      const { config } = await resolveImportConnection(entryFor(server), {
        resolveMcpSecret: io.read,
        storeMcpSecret: io.write,
      })
      const client = await openMcpClient(config, { label: 'import "bank"', oauthSecrets: io })
      await client.close()
    })

    it("rejects a pasted URL with a forged state, without echoing it", async () => {
      const err = await manualLogin(async () => "FORGE:LOCATION").catch(e => e as Error)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toMatch(/mismatched state/)
      expect((err as Error).message).not.toContain("forged")
    })

    it("rejects a pasted URL without a code, and a non-URL", async () => {
      await expect(manualLogin(async () => "http://127.0.0.1:1/callback?state=x")).rejects.toThrow(/no authorization code/)
      await expect(manualLogin(async () => "not a url")).rejects.toThrow(/not a valid URL/)
    })

    it("a pending paste does not block the loopback path, and is aborted afterwards", async () => {
      let aborted = false
      await loginMcpOAuth({
        importId: "manual:cli:bank",
        alias: "bank",
        serverUrl: server.url,
        io,
        timeoutMs: 10_000,
        onAuthorizationUrl: approve,
        manualCallback: signal =>
          new Promise<string>((_, reject) =>
            signal.addEventListener("abort", () => {
              aborted = true
              reject(new Error("aborted"))
            })
          ),
      })
      expect(aborted).toBe(true)
    })

    it("times out when nothing arrives", async () => {
      await expect(
        loginMcpOAuth({
          importId: "manual:cli:bank",
          alias: "bank",
          serverUrl: server.url,
          io,
          timeoutMs: 300,
          onAuthorizationUrl: () => {},
          manualCallback: signal => new Promise<string>((_, rej) => signal.addEventListener("abort", () => rej(new Error("x")))),
        })
      ).rejects.toThrow(/no authorization response within/)
    })
  })

  it("uses the Client ID Metadata Document when the server advertises SEP-991 and does not register dynamically", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      expectedClientId: DEFAULT_CLIENT_METADATA_URL,
    })
    const res = await login()
    expect(res.grantedScope).toBe("accounts.read offline_access")
    expect(server.registrations).toHaveLength(0)
    const authorize = server.authorizeRequests[0]!
    expect(authorize.client_id).toBe(DEFAULT_CLIENT_METADATA_URL)
    expect(authorize.code_challenge_method).toBe("S256")
    expect(authorize.code_challenge).toBeTruthy()
    expect(authorize.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(server.tokenClientIds).toEqual([DEFAULT_CLIENT_METADATA_URL])
    const stored = JSON.parse(io.data.get(mcpOAuthRef("manual:cli:bank"))!)
    expect(stored.clientInformation.client_id).toBe(DEFAULT_CLIENT_METADATA_URL)
  })

  it("uses the default loopback port 33418 when callbackPort is omitted", async ctx => {
    const probe = createServer()
    const free = await new Promise<boolean>(resolve => {
      probe.once("error", () => resolve(false))
      probe.listen(DEFAULT_LOGIN_CALLBACK_PORT, "127.0.0.1", () => resolve(true))
    })
    if (!free) {
      ctx.skip()
      return
    }
    await new Promise<void>(resolve => probe.close(() => resolve()))
    await useServer({ clientMetadataDocumentSupported: true, registration: false })
    await login()
    expect(server.authorizeRequests[0]!.redirect_uri).toBe("http://127.0.0.1:33418/callback")
  })

  it("prefers the fixed loopback callback port and falls back to an ephemeral port when it is busy", async () => {
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject)
      probe.listen(0, "127.0.0.1", () => resolve())
    })
    const preferred = (probe.address() as AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    await useServer({ clientMetadataDocumentSupported: true, registration: false })
    await login(undefined, { callbackPort: preferred })
    expect(server.authorizeRequests[0]!.redirect_uri).toBe(
      `http://127.0.0.1:${preferred}/callback`
    )

    const blocker = createServer()
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject)
      blocker.listen(preferred, "127.0.0.1", () => resolve())
    })
    try {
      await login(undefined, { callbackPort: preferred })
      const fallback = server.authorizeRequests[1]!.redirect_uri!
      expect(fallback).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      expect(new URL(fallback).port).not.toBe(String(preferred))
    } finally {
      await new Promise<void>(resolve => blocker.close(() => resolve()))
    }
  })

  it("accepts an explicit client metadata URL overriding the default", async () => {
    const custom = "https://oauth.example/client-metadata.json"
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      expectedClientId: custom,
    })
    await login(undefined, { clientMetadataUrl: custom })
    expect(server.registrations).toHaveLength(0)
    expect(server.authorizeRequests[0]!.client_id).toBe(custom)
  })

  it("uses a pre-registered client_id instead of the metadata document or DCR", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      expectedClientId: "registered-client-42",
    })
    await login(undefined, { clientId: "registered-client-42" })
    expect(server.registrations).toHaveLength(0)
    expect(server.authorizeRequests[0]!.client_id).toBe("registered-client-42")
    expect(server.tokenClientIds).toEqual(["registered-client-42"])
    const stored = JSON.parse(io.data.get(mcpOAuthRef("manual:cli:bank"))!)
    expect(stored.clientInformation.client_id).toBe("registered-client-42")
  })

  it("keeps dynamic registration when the server does not advertise client metadata documents", async () => {
    // A metadata URL is configured/exposed, but without the server flag the SDK
    // must still fall back to RFC 7591 registration.
    await login(undefined, { clientMetadataUrl: "https://oauth.example/client-metadata.json" })
    expect(server.registrations).toHaveLength(1)
    expect(server.authorizeRequests[0]!.client_id).toBe("client-1")
  })

  it("explains clearly when the server refuses the client at the authorize redirect", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      refuseClient: "authorize",
    })
    const err = await login().then(
      () => {
        throw new Error("expected login to be refused")
      },
      (e: Error) => e
    )
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/refused the client \(invalid_client: client not recognized\)/)
    expect(err.message).toContain(DEFAULT_CLIENT_METADATA_URL)
    expect(err.message).toMatch(/--client-id/)
  })

  it("explains clearly when the server refuses the client at the token endpoint", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      refuseClient: "token",
    })
    const err = await login().then(
      () => {
        throw new Error("expected login to be refused")
      },
      (e: Error) => e
    )
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/refused the client \(invalid_client: client not recognized by this server\)/)
    expect(err.message).toContain(DEFAULT_CLIENT_METADATA_URL)
    expect(err.message).not.toMatch(/Existing OAuth client information is required/)
    expect(err.message).toMatch(/--client-id/)
  })

  it("shows 'received' on the browser page only after the code exchange succeeds", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      tokenDelayMs: 120,
    })
    let callbackResponse: Promise<Response> | undefined
    let callbackSettled = false
    await login(undefined, {
      onAuthorizationUrl: async url => {
        const r = await fetch(url, { redirect: "manual" })
        callbackResponse = fetch(r.headers.get("location")!).then(res => {
          callbackSettled = true
          return res
        })
        // The callback reached the listener while the token exchange is still
        // pending: the browser page must not have said "received" yet.
        await new Promise(resolve => setTimeout(resolve, 40))
        expect(callbackSettled).toBe(false)
      },
    })
    const res = await callbackResponse!
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'")
    expect(await res.text()).toContain("Authorization complete")
  })

  it("shows a clear error page (and no 'received') when the code exchange is refused", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      refuseClient: "token",
    })
    let callbackResponse: Promise<Response> | undefined
    const err = await login(undefined, {
      onAuthorizationUrl: async url => {
        const r = await fetch(url, { redirect: "manual" })
        callbackResponse = fetch(r.headers.get("location")!)
      },
    }).then(
      () => {
        throw new Error("expected login to be refused")
      },
      (e: Error) => e
    )
    expect(err.message).toMatch(/refused the client/)
    const res = await callbackResponse!
    expect(res.status).toBe(400)
    const html = await res.text()
    expect(html).toContain("Authorization failed")
    expect(html).toContain("invalid_client")
    expect(html).not.toContain("Authorization complete")
  })

  describe("authorization response issuer (RFC 9207)", () => {
    const loginExpectingFailure = async (pageText = "different issuer"): Promise<Error> => {
      let page: Promise<Response> | undefined
      const err = await login(undefined, {
        onAuthorizationUrl: async url => {
          const r = await fetch(url, { redirect: "manual" })
          page = fetch(r.headers.get("location")!)
        },
      }).then(
        () => {
          throw new Error("expected the login to be refused")
        },
        (e: Error) => e
      )
      const res = await page!
      expect(res.status).toBe(400)
      const html = await res.text()
      expect(html).not.toContain("Authorization complete")
      expect(html).toContain(pageText)
      expect(res.headers.get("cache-control")).toBe("no-store")
      return err
    }

    it("accepts a matching iss when the server announced it", async () => {
      await useServer({ announceIss: true, issParam: "match" })
      await expect(login(undefined, { onAuthorizationUrl: approve })).resolves.toBeDefined()
    })

    it("refuses a different iss, announced or not, and stores no tokens", async () => {
      for (const announceIss of [true, false]) {
        await useServer({ announceIss, issParam: "wrong" })
        io = memoryIO()
        const err = await loginExpectingFailure()
        expect(err.message).toMatch(/different issuer/)
        expect(server.tokenGrants).not.toContain("authorization_code")
        expect(JSON.parse(io.data.get(mcpOAuthRef("manual:cli:bank")) ?? "{}").tokens).toBeUndefined()
      }
    })

    it("refuses a response without iss when the server announced support", async () => {
      await useServer({ announceIss: true, issParam: "none" })
      const err = await loginExpectingFailure("no issuer")
      expect(err.message).toMatch(/no issuer/)
      expect(server.tokenGrants).not.toContain("authorization_code")
    })

    it("accepts a response without iss when the server did not announce support", async () => {
      await useServer({ announceIss: false, issParam: "none" })
      await expect(login(undefined, { onAuthorizationUrl: approve })).resolves.toBeDefined()
    })

    it("applies the same check to a pasted callback URL", async () => {
      await useServer({ announceIss: true, issParam: "wrong" })
      const err = await login(undefined, {
        onAuthorizationUrl: async url => {
          const r = await fetch(url, { redirect: "manual" })
          pasted = r.headers.get("location")!
        },
        manualCallback: async () => {
          while (!pasted) await new Promise(r => setTimeout(r, 5))
          return pasted
        },
      }).then(
        () => {
          throw new Error("expected the login to be refused")
        },
        (e: Error) => e
      )
      expect(err.message).toMatch(/different issuer/)
    })
    let pasted: string | undefined
    beforeEach(() => {
      pasted = undefined
    })
  })

  it("accepts only one callback on the loopback URL (single-use)", async () => {
    await useServer({ clientMetadataDocumentSupported: true, registration: false })
    let firstResponse: Promise<Response> | undefined
    let secondResponse: Promise<Response> | undefined
    await login(undefined, {
      onAuthorizationUrl: async url => {
        const r = await fetch(url, { redirect: "manual" })
        const callback = r.headers.get("location")!
        firstResponse = fetch(callback)
        // Let the first callback be accepted and stay pending for its response.
        await new Promise(resolve => setTimeout(resolve, 30))
        secondResponse = fetch(callback)
      },
    })
    const first = await firstResponse!
    const second = await secondResponse!
    expect(first.status).toBe(200)
    expect(await first.text()).toContain("Authorization complete")
    expect(second.status).toBe(410)
    expect(await second.text()).toContain("already used")
  })

  it("closes the loopback listener at the timeout so a late callback cannot arrive", async () => {
    await useServer({ clientMetadataDocumentSupported: true, registration: false })
    let callbackUrl: URL | undefined
    const err = await login(undefined, {
      timeoutMs: 200,
      onAuthorizationUrl: async url => {
        const r = await fetch(url, { redirect: "manual" })
        callbackUrl = new URL(r.headers.get("location")!)
      },
    }).then(
      () => {
        throw new Error("expected login to time out")
      },
      (e: Error) => e
    )
    expect(err.message).toMatch(/no authorization response within/)
    await expect(fetch(callbackUrl!)).rejects.toThrow()
    expect(server.tokenGrants).toEqual([])
  })

  it("refreshes the token after a restart using the stored metadata-document client_id", async () => {
    await useServer({
      clientMetadataDocumentSupported: true,
      registration: false,
      expectedClientId: DEFAULT_CLIENT_METADATA_URL,
    })
    await login()
    server.validAccess.clear()
    // Simulate a daemon restart: a fresh secret IO over the same backing store
    // and fresh provider instances, with no in-memory state carried over.
    const restartedIO = memoryIO()
    for (const [k, v] of io.data) restartedIO.data.set(k, v)
    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: restartedIO.read,
      storeMcpSecret: restartedIO.write,
    })
    const client = await openMcpClient(config, {
      label: 'import "bank"',
      oauthSecrets: restartedIO,
    })
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["list_accounts"])
    } finally {
      await client.close()
    }
    expect(server.tokenGrants).toEqual(["authorization_code", "refresh_token"])
    expect(server.tokenClientIds).toEqual([DEFAULT_CLIENT_METADATA_URL, DEFAULT_CLIENT_METADATA_URL])
    expect(server.registrations).toHaveLength(0)
    const stored = JSON.parse(restartedIO.data.get(mcpOAuthRef("manual:cli:bank"))!)
    expect(stored.clientInformation.client_id).toBe(DEFAULT_CLIENT_METADATA_URL)
    expect(server.validAccess.has(stored.tokens.access_token)).toBe(true)
  })

  it("requests an explicit scope when configured", async () => {
    await login("accounts.read")
    expect(server.authorizeScopes[0]).toBe("accounts.read")
  })

  it("refreshes silently when the access token was revoked", async () => {
    await login()
    server.validAccess.clear()
    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: io.read,
      storeMcpSecret: io.write,
    })
    const client = await openMcpClient(config, { label: 'import "bank"' })
    try {
      expect((await client.listTools()).tools).toHaveLength(1)
    } finally {
      await client.close()
    }
    expect(server.tokenGrants).toEqual(["authorization_code", "refresh_token"])
    const stored = JSON.parse(io.data.get(mcpOAuthRef("manual:cli:bank"))!)
    expect(server.validAccess.has(stored.tokens.access_token)).toBe(true)
  })

  it("asks for a new login (never opens a flow) when the refresh token is dead", async () => {
    await login()
    server.validAccess.clear()
    server.refreshTokens.clear()
    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: io.read,
      storeMcpSecret: io.write,
    })
    await expect(openMcpClient(config, { label: 'import "bank"' })).rejects.toThrow(
      /mcp login bank/
    )
  })

  it("reports login-required when nothing is stored", async () => {
    const { config } = await resolveImportConnection(entryFor(server), {
      resolveMcpSecret: io.read,
      storeMcpSecret: io.write,
    })
    await expect(openMcpClient(config, { label: 'import "bank"' })).rejects.toThrow(
      McpOAuthLoginRequiredError
    )
  })

  it("never presents stored credentials to another origin", async () => {
    await login()
    const other = await startFakeOAuthMcp()
    try {
      const { config } = await resolveImportConnection(
        entryFor(other, { id: "manual:cli:bank" }),
        { resolveMcpSecret: io.read, storeMcpSecret: io.write }
      )
      await expect(openMcpClient(config, { label: 'import "bank"' })).rejects.toThrow(
        /mcp login bank/
      )
      expect(other.tokenGrants).toEqual([])
    } finally {
      await other.close()
    }
  })

  it("keeps secrets out of imported-mcps.json (entry only carries auth.type/scope)", async () => {

    await login()
    const e = entryFor(server, { auth: { type: "oauth", scope: "accounts.read" } })
    const dir = await mkdtemp(join(tmpdir(), "mcp-oauth-"))
    const path = join(dir, "imported-mcps.json")
    await saveImportedMcps({ version: 1, imports: [e] }, path)
    const back = await loadImportedMcps(path)
    expect(back.imports[0]!.auth).toEqual({ type: "oauth", scope: "accounts.read" })
    const raw = await readFile(path, "utf8")
    const stored = JSON.parse(io.data.get(mcpOAuthRef(e.id))!)
    expect(raw).not.toContain(stored.tokens.access_token)
    expect(raw).not.toContain(stored.tokens.refresh_token)
  })
})

describe("Client ID Metadata Document", () => {
  it("ships a SEP-991 conformant public-client document whose client_id equals the default URL", async () => {
    const raw = await readFile(
      new URL("../../../../../docs/mcp/oauth-client-metadata.json", import.meta.url),
      "utf8"
    )
    expect(Buffer.byteLength(raw)).toBeLessThan(5 * 1024)
    expect(DEFAULT_LOGIN_CALLBACK_PORT).toBe(33418)
    const doc = JSON.parse(raw) as Record<string, unknown>
    expect(doc.client_id).toBe(DEFAULT_CLIENT_METADATA_URL)
    expect(isValidClientMetadataUrl(String(doc.client_id))).toBe(true)
    expect(doc.client_name).toBe("agentproto")
    expect(doc.token_endpoint_auth_method).toBe("none")
    expect(doc.grant_types).toEqual(["authorization_code", "refresh_token"])
    expect(doc.response_types).toEqual(["code"])
    expect(doc.code_challenge_methods_supported).toEqual(["S256"])
    expect(doc.redirect_uris).toEqual([`http://127.0.0.1:${DEFAULT_LOGIN_CALLBACK_PORT}/callback`])
    expect(doc).not.toHaveProperty("client_secret")
    expect(doc).not.toHaveProperty("client_secret_expires_at")
  })

  it("rejects metadata URLs a conformant server would not fetch", () => {
    expect(isValidClientMetadataUrl("https://agentproto.sh/oauth/client-metadata.json")).toBe(true)
    expect(isValidClientMetadataUrl("http://agentproto.sh/oauth/client-metadata.json")).toBe(false)
    expect(isValidClientMetadataUrl("https://agentproto.sh/")).toBe(false)
    expect(isValidClientMetadataUrl("https://user:pw@agentproto.sh/oauth/client.json")).toBe(false)
    expect(isValidClientMetadataUrl("https://agentproto.sh/oauth/client.json#frag")).toBe(false)
    expect(isValidClientMetadataUrl("not a url")).toBe(false)
  })

  it("rejects mutually exclusive or invalid login options before touching the network", async () => {
    const io = memoryIO()
    const base = {
      importId: "manual:cli:bank",
      alias: "bank",
      serverUrl: "https://mcp.example/mcp",
      io,
      onAuthorizationUrl: () => {},
    }
    await expect(
      loginMcpOAuth({ ...base, clientId: "x", clientMetadataUrl: "https://example.sh/c.json" })
    ).rejects.toThrow(/not both/)
    await expect(
      loginMcpOAuth({ ...base, clientMetadataUrl: "http://example.sh/c.json" })
    ).rejects.toThrow(/HTTPS URL/)
  })
})

describe("revokeMcpOAuthTokens", () => {
  const stored = (origin: string): string =>
    JSON.stringify({
      serverOrigin: origin,
      clientInformation: { client_id: "client-1" },
      tokens: { access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer" },
    })
  const setup = async (opts: FakeOAuthOptions) => {
    const server = await startFakeOAuthMcp(opts)
    const io = memoryIO()
    io.data.set(mcpOAuthRef("imp"), stored(server.origin))
    return { server, io }
  }

  it("posts both tokens to the revocation endpoint (RFC 7009) on a 200", async () => {
    const { server, io } = await setup({ revocationStatus: 200 })
    try {
      const r = await revokeMcpOAuthTokens({ importId: "imp", serverUrl: server.url, io })
      expect(r).toEqual({ status: "revoked" })
      expect(server.revoked).toEqual([
        { token: "rt-1", hint: "refresh_token", clientId: "client-1" },
        { token: "at-1", hint: "access_token", clientId: "client-1" },
      ])
    } finally {
      await server.close()
    }
  })

  it("reports a failure on a 500 without echoing a token", async () => {
    const { server, io } = await setup({ revocationStatus: 500 })
    try {
      const r = await revokeMcpOAuthTokens({ importId: "imp", serverUrl: server.url, io })
      expect(r.status).toBe("failed")
      expect(JSON.stringify(r)).toMatch(/500/)
      expect(JSON.stringify(r)).not.toMatch(/rt-1|at-1/)
    } finally {
      await server.close()
    }
  })

  it("skips, without any request, when the server publishes no revocation endpoint", async () => {
    const { server, io } = await setup({})
    try {
      const r = await revokeMcpOAuthTokens({ importId: "imp", serverUrl: server.url, io })
      expect(r).toMatchObject({ status: "skipped" })
      expect(server.revoked).toEqual([])
    } finally {
      await server.close()
    }
  })

  it("gives up on a metadata endpoint that never answers instead of hanging", async () => {
    const hang = createServer(() => {})
    await new Promise<void>(r => hang.listen(0, "127.0.0.1", () => r()))
    const origin = `http://127.0.0.1:${(hang.address() as AddressInfo).port}`
    const io = memoryIO()
    io.data.set(mcpOAuthRef("imp"), stored(origin))
    try {
      const r = await revokeMcpOAuthTokens({ importId: "imp", serverUrl: `${origin}/mcp`, io, timeoutMs: 300 })
      expect(r.status).toBe("failed")
    } finally {
      hang.closeAllConnections()
      hang.close()
    }
  })

  it("never sends tokens bound to another origin, and reports an unreachable server as failed", async () => {
    const { server, io } = await setup({ revocationStatus: 200 })
    try {
      io.data.set(mcpOAuthRef("imp"), stored("https://other.example"))
      expect(await revokeMcpOAuthTokens({ importId: "imp", serverUrl: server.url, io })).toMatchObject({
        status: "skipped",
      })
      expect(server.revoked).toEqual([])
      io.data.set(mcpOAuthRef("imp"), stored(server.origin))
    } finally {
      await server.close()
    }
    const down = await revokeMcpOAuthTokens({ importId: "imp", serverUrl: server.url, io, timeoutMs: 500 })
    expect(down.status).toBe("failed")
  })
})
