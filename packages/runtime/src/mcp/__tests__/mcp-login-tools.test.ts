/**
 * `mcp_login_start`, `mcp_login_complete`, `mcp_login_cancel` through a real
 * MCP client over an in-memory transport: what an agent sees, errors included.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { McpLoginSessions } from "../login-session.js"
import { registerMcpLoginTools } from "../login-tools.js"
import { browserApproves, startFakeOAuthServer, type FakeOAuthServer } from "./fake-oauth-server.js"

let oauth: FakeOAuthServer
let client: Client
const store = new Map<string, string>()

beforeEach(async () => {
  store.clear()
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
  const server = new McpServer({ name: "t", version: "0" })
  registerMcpLoginTools(server, { sessions: () => sessions })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  client = new Client({ name: "c", version: "0" })
  await client.connect(b)
})
afterEach(async () => {
  await client.close()
  await oauth.close()
})

const call = async (name: string, args: Record<string, unknown>) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> }
  return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text) as Record<string, unknown> }
}

describe("mcp_login_* tools", () => {
  it("start, complete with the pasted address, then connected", async () => {
    const started = await call("mcp_login_start", { alias: "shop" })
    expect(started.isError).toBe(false)
    expect(started.body).toMatchObject({ alias: "shop", status: "pending" })
    expect(String(started.body.instruction)).toContain("ask them to copy that whole address")
    const pasted = await browserApproves(String(started.body.authorizationUrl))
    const done = await call("mcp_login_complete", { loginId: started.body.loginId, callbackUrl: pasted, waitMs: 10_000 })
    expect(done.isError).toBe(false)
    expect(done.body).toMatchObject({ status: "connected" })
    expect(JSON.stringify(done.body)).not.toContain("authorizationUrl")
    const again = await call("mcp_login_complete", { loginId: started.body.loginId, callbackUrl: pasted })
    expect(again).toMatchObject({ isError: true, body: { error: "already_finished" } })
  })

  it("answers errors as data", async () => {
    expect(await call("mcp_login_start", { alias: "nope" })).toMatchObject({ isError: true, body: { error: "unknown_import" } })
    expect(await call("mcp_login_complete", { loginId: "nope" })).toMatchObject({ isError: true, body: { error: "unknown_login" } })
    const started = await call("mcp_login_start", { alias: "shop" })
    expect(await call("mcp_login_start", { alias: "shop" })).toMatchObject({ isError: true, body: { error: "login_in_progress", loginId: started.body.loginId } })
    expect(await call("mcp_login_cancel", { loginId: started.body.loginId })).toMatchObject({ isError: false, body: { status: "cancelled" } })
  })
})
