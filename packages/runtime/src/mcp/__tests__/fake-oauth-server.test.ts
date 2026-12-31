import { afterEach, describe, expect, it } from "vitest"
import { startFakeOAuthServer, browserApproves, type FakeOAuthServer } from "./fake-oauth-server.js"

let server: FakeOAuthServer

afterEach(async () => {
  await server?.close()
})

async function token(form: Record<string, string>): Promise<Response> {
  return fetch(`${server.origin}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  })
}

async function login(): Promise<{ access: string; refresh: string }> {
  const reg = await fetch(`${server.origin}/register`, { method: "POST", body: "{}" }).then(r => r.json() as Promise<{ client_id: string }>)
  const auth = new URL(`${server.origin}/authorize`)
  auth.searchParams.set("response_type", "code")
  auth.searchParams.set("client_id", reg.client_id)
  auth.searchParams.set("redirect_uri", "http://127.0.0.1/callback")
  auth.searchParams.set("state", "s")
  auth.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  auth.searchParams.set("code_challenge_method", "S256")
  const back = new URL(await browserApproves(auth.toString()))
  const res = await token({
    grant_type: "authorization_code",
    code: back.searchParams.get("code")!,
    redirect_uri: "http://127.0.0.1/callback",
    code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { access_token: string; refresh_token: string }
  return { access: body.access_token, refresh: body.refresh_token }
}

describe("fake-oauth-server test bench", () => {
  it("counts calls per endpoint", async () => {
    server = await startFakeOAuthServer()
    expect(server.counts).toEqual({ metadata: 0, register: 0, authorize: 0, token: 0, mcp: 0 })

    await fetch(`${server.origin}/.well-known/oauth-protected-resource/mcp`)
    await fetch(`${server.origin}/.well-known/oauth-authorization-server`)
    const { access } = await login()
    await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: "{}" })

    expect(server.counts.metadata).toBe(2)
    expect(server.counts.register).toBe(1)
    expect(server.counts.authorize).toBe(1)
    expect(server.counts.token).toBe(1)
    expect(server.counts.mcp).toBe(1)
  })

  it("revokes the refresh token so refresh returns invalid_grant", async () => {
    server = await startFakeOAuthServer()
    const { refresh } = await login()

    server.revokeRefreshTokens()
    const res = await token({ grant_type: "refresh_token", refresh_token: refresh })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: "invalid_grant" })
  })

  it("answers 503 from the token endpoint for N calls, then recovers", async () => {
    server = await startFakeOAuthServer()
    const { refresh } = await login()
    server.failTokenNext(503, 2)

    const first = await token({ grant_type: "refresh_token", refresh_token: refresh })
    const second = await token({ grant_type: "refresh_token", refresh_token: refresh })
    const third = await token({ grant_type: "refresh_token", refresh_token: refresh })

    expect(first.status).toBe(503)
    expect(second.status).toBe(503)
    expect(third.status).toBe(200)
    expect(server.counts.token).toBe(4) // 1 login + 3 attempts
  })

  it("returns 401 from MCP for a revoked access token", async () => {
    server = await startFakeOAuthServer()
    const { access } = await login()

    server.revokeAccessTokens()
    const res = await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: "{}" })

    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=")
  })

  it("returns 401 from MCP for an expired access token", async () => {
    server = await startFakeOAuthServer()
    const { access } = await login()

    server.expireAccessTokens()
    const res = await fetch(server.url, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: "{}" })

    expect(res.status).toBe(401)
  })

  it("can answer /mcp with a scripted 403 response and then clear it", async () => {
    server = await startFakeOAuthServer()
    server.setMcpResponse({ status: 403, body: "forbidden", headers: { "www-authenticate": 'Bearer error="insufficient_scope"' } })
    const refused = await fetch(server.url, { method: "POST", body: "{}" })
    expect(refused.status).toBe(403)
    expect(refused.headers.get("www-authenticate")).toContain("insufficient_scope")
    expect(await refused.text()).toBe("forbidden")

    server.setMcpResponse(undefined)
    const cleared = await fetch(server.url, { method: "POST", body: "{}" })
    expect(cleared.status).toBe(401)
  })
})
