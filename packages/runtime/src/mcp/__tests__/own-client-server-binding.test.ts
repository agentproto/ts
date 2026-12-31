/**
 * The stored own client goes only to the authorization server it was made
 * for (the address discovery used), and revocation authenticates with it.
 * Tiny hand-built servers; no real service.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { loginMcpOAuth, McpOAuthProvider, mcpOAuthClientRef, revokeMcpOAuthTokens, type McpOAuthSecretIO } from "../oauth.js"
import { browserApproves } from "./fake-oauth-server.js"

const CLIENT = { id: "own-client", secret: "WITNESS-binding-9f3k" }
const IMPORT_ID = "manual:test:bound"

type Mode = "honest" | "claims-other-issuer" | "no-metadata"

const servers: Server[] = []
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
})

async function listen(
  handle: (u: URL, body: string, auth: string, origin: string) => { status: number; json?: unknown; location?: string }
): Promise<string> {
  let origin = ""
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const c of req) body += c
    const out = handle(new URL(req.url!, origin), body, req.headers.authorization ?? "", origin)
    if (out.location) return void res.writeHead(302, { location: out.location }).end()
    res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.json ?? {}))
  })
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
  servers.push(server)
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return origin
}

const credentialOf = (auth: string, body: string): string =>
  auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString() : body

async function authorizationServer(mode: Mode, claimedIssuer?: string) {
  const tokenRequests: string[] = []
  const revocations: string[] = []
  const origin = await listen((u, body, auth, o) => {
    if (u.pathname === "/.well-known/oauth-authorization-server" && mode !== "no-metadata") {
      return {
        status: 200,
        json: {
          issuer: mode === "claims-other-issuer" ? claimedIssuer : o,
          authorization_endpoint: `${o}/authorize`,
          token_endpoint: `${o}/token`,
          revocation_endpoint: `${o}/revoke`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        },
      }
    }
    if (u.pathname === "/authorize") {
      const back = new URL(u.searchParams.get("redirect_uri")!)
      back.searchParams.set("code", "c")
      back.searchParams.set("state", u.searchParams.get("state")!)
      return { status: 302, location: back.href }
    }
    if (u.pathname === "/token") {
      tokenRequests.push(credentialOf(auth, body))
      return { status: 200, json: { access_token: "at", refresh_token: "rt", token_type: "Bearer", expires_in: 3600 } }
    }
    if (u.pathname === "/revoke") {
      revocations.push(credentialOf(auth, body))
      return { status: 200 }
    }
    return { status: 404 }
  })
  return { origin, tokenRequests, revocations }
}

async function resourceServer(first: string) {
  let current = first
  const origin = await listen((u, _b, _a, o) =>
    u.pathname.startsWith("/.well-known/oauth-protected-resource")
      ? { status: 200, json: { resource: `${o}/mcp`, authorization_servers: [current] } }
      : { status: 404 }
  )
  return { url: `${origin}/mcp`, pointAt: (next: string) => void (current = next) }
}

function memoryIO(): McpOAuthSecretIO & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, read: async r => data.get(r), write: async (r, v) => void data.set(r, v) }
}

const login = (url: string, io: McpOAuthSecretIO, extra: Record<string, unknown> = {}) =>
  loginMcpOAuth({
    importId: IMPORT_ID,
    alias: "bound",
    serverUrl: url,
    scope: "x",
    io,
    timeoutMs: 6_000,
    onAuthorizationUrl: async u => void fetch(await browserApproves(u.toString())).catch(() => {}),
    ...extra,
  })

const own = { clientId: CLIENT.id, clientSecret: CLIENT.secret }

describe("own client bound to its authorization server", () => {
  it.each(["honest", "claims-other-issuer", "no-metadata"] as const)(
    "sends nothing to another authorization server (%s)",
    async mode => {
      const good = await authorizationServer("honest")
      const resource = await resourceServer(good.origin)
      const io = memoryIO()
      await login(resource.url, io, own)
      expect(JSON.parse(io.data.get(mcpOAuthClientRef(IMPORT_ID))!).authorization_server).toBe(good.origin)
      const other = await authorizationServer(mode, good.origin)
      resource.pointAt(other.origin)
      await login(resource.url, io).catch(() => {})
      expect(other.tokenRequests.filter(r => r.includes(CLIENT.secret))).toEqual([])
    }
  )

  it("revocation authenticates with the stored own client", async () => {
    const good = await authorizationServer("honest")
    const resource = await resourceServer(good.origin)
    const io = memoryIO()
    await login(resource.url, io, own)
    const report = await revokeMcpOAuthTokens({ importId: IMPORT_ID, serverUrl: resource.url, io })
    expect(report.status).toBe("revoked")
    expect(good.revocations).toHaveLength(2)
    for (const r of good.revocations) expect(r).toContain(CLIENT.secret)
  })

  it("revocation does not send the secret for another authorization server", async () => {
    const good = await authorizationServer("honest")
    const resource = await resourceServer(good.origin)
    const io = memoryIO()
    await login(resource.url, io, own)
    const other = await authorizationServer("claims-other-issuer", good.origin)
    resource.pointAt(other.origin)
    await revokeMcpOAuthTokens({ importId: IMPORT_ID, serverUrl: resource.url, io })
    expect(other.revocations.filter(r => r.includes(CLIENT.secret))).toEqual([])
  })

  it("keeps the secret with its server when discovery answers differ from one request to the next", async () => {
    const good = await authorizationServer("honest")
    // The resource's answer changes per request: bit n of `mask` picks the other server.
    let calls = 0
    let mask = 0
    let other = good.origin
    const origin = await listen((u, _b, _a, o) =>
      u.pathname.startsWith("/.well-known/oauth-protected-resource")
        ? { status: 200, json: { resource: `${o}/mcp`, authorization_servers: [(mask >> calls++) & 1 ? other : good.origin] } }
        : { status: 404 }
    )
    const url = `${origin}/mcp`
    const io = memoryIO()
    await login(url, io, own)
    const saved = new Map(io.data)
    const leaked: string[] = []
    for (const mode of ["honest", "claims-other-issuer", "no-metadata"] as const) {
      const alt = await authorizationServer(mode, good.origin)
      for (let m = 1; m < 32; m++) {
        io.data.clear()
        for (const [k, v] of saved) io.data.set(k, v)
        alt.tokenRequests.length = 0
        other = alt.origin
        mask = m
        calls = 0
        await login(url, io, { timeoutMs: 1_500 }).catch(() => {})
        if (alt.tokenRequests.some(r => r.includes(CLIENT.secret))) leaked.push(`${mode}:${m}`)
      }
    }
    expect(leaked).toEqual([])
  }, 90_000)

  it("stamps the verified authorization server on a caller-supplied client too", async () => {
    const good = await authorizationServer("honest")
    const resource = await resourceServer(good.origin)
    const provider = new McpOAuthProvider({
      importId: IMPORT_ID,
      alias: "bound",
      serverUrl: resource.url,
      io: memoryIO(),
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      interactive: { redirectUrl: "http://127.0.0.1:1/callback", onAuthorize: () => {} },
    })
    expect(await provider.clientInformation()).toMatchObject({
      client_id: CLIENT.id,
      client_secret: CLIENT.secret,
      issuer: good.origin,
    })
  })
})
