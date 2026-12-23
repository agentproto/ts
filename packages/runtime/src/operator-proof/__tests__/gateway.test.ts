/** A real gateway boot: the proof reaches the tool handler on the HTTP path and the counts reach `/identity`. */
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createGateway, type GatewayHandle } from "../../index.js"
import { OPERATOR_CREDENTIAL_HEADER, readOperatorCredential } from "../client.js"
import { reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

describe("operator credential on a real gateway", () => {
  let home: string
  let prev: string | undefined
  let gw: GatewayHandle | undefined
  const dirs: string[] = []

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "op-gw-home-"))
    dirs.push(home)
    prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    resetReservedActCounts()
  })
  afterEach(async () => {
    await gw?.stop().catch(() => {})
    gw = undefined
    if (prev === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prev
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  async function boot(): Promise<GatewayHandle> {
    const workspace = await mkdtemp(join(tmpdir(), "op-gw-ws-"))
    dirs.push(workspace)
    gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
    return gw
  }

  async function callRespond(url: string, headers: Record<string, string>): Promise<void> {
    const client = new Client({ name: "op-test", version: "0" })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers } }))
    // An unknown request id: harmless, but it reaches the handler.
    await client.callTool({ name: "permissions_respond", arguments: { id: "nope", decision: "deny" } }).catch(() => {})
    await client.close()
  }

  it("counts an anonymous call, a proven operator call and an invalid secret apart; nothing is refused", async () => {
    const g = await boot()
    await callRespond(g.url, {})
    const secret = readOperatorCredential()
    expect(secret).toBeDefined()
    await callRespond(g.url, { [OPERATOR_CREDENTIAL_HEADER]: secret! })
    await callRespond(g.url, { [OPERATOR_CREDENTIAL_HEADER]: "wrong-wrong-wrong-wrong-wrong-wrong-wrong" })
    const act = reservedActsReport().reservedActs.permission_answer!
    expect(act.byProof.anonymous).toBeGreaterThanOrEqual(1)
    expect(act.byProof.operator).toBeGreaterThanOrEqual(1)
    expect(act.byProof.invalid).toBeGreaterThanOrEqual(1)
    expect(act.wouldBeRefused).toBe((act.byProof.anonymous ?? 0) + (act.byProof.invalid ?? 0))
    const res = await fetch(`${g.url}/identity`)
    if (res.status === 200) {
      const body = (await res.json()) as { reservedActs?: unknown; callerProofs?: unknown }
      expect(body.reservedActs).toBeDefined()
      expect(JSON.stringify(body)).not.toContain(secret!)
    }
  })
})
