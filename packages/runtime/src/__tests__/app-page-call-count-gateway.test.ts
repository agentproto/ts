/**
 * The counter belongs to the gateway: a gateway that does not persist writes nothing in the default folder, two gateways in one process do not
 * share their counts, and a session token with no `callerSessionId` is not an app.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { createGateway, type GatewayHandle } from "../index.js"
import { mintSessionToken, clearSessionCredentials } from "../sessions/credentials.js"
import { SESSION_TOKEN_HEADER } from "../sessions/credentials.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

describe("the counter of a gateway", () => {
  let home: string
  const workspaces: string[] = []
  const gateways: GatewayHandle[] = []
  const previous = process.env.AGENTPROTO_HOME
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "page-calls-gw-")); process.env.AGENTPROTO_HOME = home })
  afterEach(async () => {
    for (const g of gateways.splice(0)) await g.stop().catch(() => {})
    for (const w of workspaces.splice(0)) await rm(w, { recursive: true, force: true })
    if (previous === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  async function boot(): Promise<GatewayHandle> {
    const workspace = await mkdtemp(join(tmpdir(), "page-calls-gw-ws-"))
    workspaces.push(workspace)
    const g = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
    gateways.push(g)
    return g
  }
  async function counts(g: GatewayHandle, query = "", headers: Record<string, string> = {}): Promise<Record<string, any>> {
    const client = new Client({ name: "page-calls-gateway-test", version: "0.0.1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${g.url}/mcp${query}`), { requestInit: { headers } }))
    try {
      const result = await client.callTool({ name: "daemon_health", arguments: { appPageCalls: true } })
      const text = (result.content as Array<{ type: string; text?: string }>).find(c => c.type === "text")?.text
      return JSON.parse(text ?? "{}")
    } finally { await client.close() }
  }
  const call = (g: GatewayHandle) => fetch(`${g.url}/apps/${encodeURIComponent("@agentproto/store")}/external-blob`, { headers: { origin: g.url } }).then(r => r.status)

  it("with persist off nothing is written in the default folder, and the counts are still readable", async () => {
    const g = await boot()
    await call(g)
    const body = await counts(g)
    expect(Object.values(body.appPageCalls.totals as Record<string, number>).reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1)
    expect(body.appPageCalls).toBeDefined()
    expect(body.appPageCalls.refused).toBeUndefined()
    expect(existsSync(join(home, "app-page-calls.json"))).toBe(false)
    await g.stop()
    expect(existsSync(join(home, "app-page-calls.json"))).toBe(false)
  })

  it("two gateways of one process keep their own counts", async () => {
    const a = await boot(); const b = await boot()
    const before = (await counts(b)).appPageCalls
    await call(a); await call(a)
    const sum = (r: any) => Object.values(r.totals as Record<string, number>).reduce((x, y) => x + y, 0)
    const afterA = sum((await counts(a)).appPageCalls)
    const afterB = sum((await counts(b)).appPageCalls)
    expect(afterB).toBe(sum(before))
    expect(afterA).toBeGreaterThanOrEqual(afterB + 2)
  })

  it("an app call (the token header) with no proved session is refused the counts, whatever session it declares; with a proved session it is served", async () => {
    const g = await boot()
    await call(g)
    const app = { "x-agentproto-app-call": "an-app-token" }
    expect((await counts(g, "", app)).appPageCalls).toMatchObject({ refused: expect.any(String) })
    expect((await counts(g, "?callerSessionId=sess-declared", app)).appPageCalls).toMatchObject({ refused: expect.any(String) })
    // No app token: the operator's call, served (this is a reserve on numbers, not an access control).
    expect((await counts(g)).appPageCalls.totals).toBeDefined()
    // A proved session (a session token) keeps being served while it carries the app token.
    const token = mintSessionToken("sess-proved")
    try {
      expect((await counts(g, "?callerSessionId=sess-proved", { ...app, [SESSION_TOKEN_HEADER]: token })).appPageCalls.totals).toBeDefined()
    } finally { clearSessionCredentials() }
  })
})
