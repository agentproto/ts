import { afterEach, describe, expect, it } from "vitest"
import { loginMcpOAuth, mcpOAuthClientRef, mcpOAuthRef, type McpOAuthSecretIO } from "../oauth.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"
const CLIENT = { id: "own", secret: "WITNESS-abc123" }
const ID = "manual:test:shop"
const mem = () => { const data = new Map<string, string>(); return { data, read: async (r: string) => data.get(r), write: async (r: string, v: string) => void data.set(r, v) } }
const open: FakeOAuthServer[] = []
const srv = async (o = {}) => { const s = await startFakeOAuthServer(o); open.push(s); return s }
afterEach(async () => { for (const s of open.splice(0)) await s.close() })
const login = (s: FakeOAuthServer, io: McpOAuthSecretIO, o = {}) => loginMcpOAuth({ importId: ID, alias: "shop", serverUrl: s.url, scope: "catalog.read", io, timeoutMs: 8000,
  onAuthorizationUrl: async u => { void fetch(await browserApproves(u.toString())).catch(() => {}) }, ...o })
describe("review", () => {
  it("P1 stored secret must not reach a re-pointed server", async () => {
    const a = await srv({ requireClient: CLIENT }), b = await srv({ requireClient: CLIENT }); const io = mem()
    await login(a, io, { clientId: CLIENT.id, clientSecret: CLIENT.secret })
    await login(b, io).catch(() => {})
    expect(b.tokenClientAuth).toEqual([])
  })
  it("P2 secret lives only in the client item", async () => {
    const a = await srv({ requireClient: CLIENT }); const io = mem()
    await login(a, io, { clientId: CLIENT.id, clientSecret: CLIENT.secret })
    expect([...io.data].filter(([, v]) => v.includes(CLIENT.secret)).map(([k]) => k)).toEqual([mcpOAuthClientRef(ID)])
  })
  it("P3 a failed read of the store must not end in deleting the client", async () => {
    const a = await srv(); const io = mem(); io.data.set(mcpOAuthClientRef(ID), JSON.stringify({ client_id: "own", client_secret: "s-1" }))
    let n = 0; const flaky = { ...io, read: async (r: string) => { if (r === mcpOAuthClientRef(ID) && n++ === 0) throw new Error("locked"); return io.data.get(r) } }
    await login(a, flaky).catch(() => {})
    expect(io.data.get(mcpOAuthClientRef(ID))).toContain("s-1")
  })
  it.each(["request", "request_uri", "response_mode", "client_assertion"])("P4 refuses %s", async k => {
    const a = await srv({ requireClient: CLIENT })
    await expect(login(a, mem(), { clientId: CLIENT.id, clientSecret: CLIENT.secret, authorizationParams: { [k]: "x" } })).rejects.toThrow(/managed/)
  })
  it("P5 switching to a public client id clears the stored secret", async () => {
    const a = await srv(); const io = mem(); io.data.set(mcpOAuthClientRef(ID), JSON.stringify({ client_id: "own", client_secret: "s-1" }))
    await login(a, io, { clientId: "public" })
    expect(io.data.get(mcpOAuthClientRef(ID)) || "").toBe(""); expect(io.data.get(mcpOAuthRef(ID))).toContain("public")
  })
})
