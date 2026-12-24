/**
 * The rules view and the preview read the folder the gateway keeps its approvals state in, the one its own gate reads, through a REAL
 * `createGateway` `/mcp` endpoint: a permissive sealed file in the default folder must change nothing, and the preview must say what the gate says.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { createGateway, type GatewayHandle } from "../index.js"
import { installedCallGate } from "../approvals/call-gate/installed.js"
import { hashRulesBlock } from "../approvals/rules/seal.js"
import { previewDecisionOf } from "../approvals/rules/view.js"

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

const permissive = { defaults: { "*": "allow" }, agents: { drafter: { rules: { "*": "allow" } } } }

describe("the gateway's own approvals folder is the one the preview and the view read", () => {
  let home: string
  let workspace: string
  let gateway: GatewayHandle | undefined
  const previous = process.env.AGENTPROTO_HOME
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "rules-gw-home-"))
    workspace = await mkdtemp(join(tmpdir(), "rules-gw-ws-"))
    process.env.AGENTPROTO_HOME = home
    // The default folder holds a permissive sealed file: a reader that falls back to it would say `allow`.
    const dflt = join(home, "approvals")
    mkdirSync(dflt, { recursive: true })
    writeFileSync(join(dflt, "rules-seal.json"), JSON.stringify({ block: permissive, hash: hashRulesBlock(permissive), author: "owner", channel: "web_click", sealedAt: "2026-12-20T10:00:00.000Z" }))
    writeFileSync(join(home, "config.json"), JSON.stringify({ approvals: { rules: permissive } }))
  })
  afterEach(async () => {
    await gateway?.stop().catch(() => {})
    gateway = undefined
    if (previous === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = previous
    rmSync(home, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  })

  async function explain(args: Record<string, unknown>): Promise<Record<string, any>> {
    gateway = gateway ?? await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
    const client = new Client({ name: "rules-gateway-dir-test", version: "0.0.1" })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`)))
    try {
      const result = await client.callTool({ name: "permissions_explain", arguments: args })
      const text = (result.content as Array<{ type: string; text?: string }>).find(c => c.type === "text")?.text
      return JSON.parse(text ?? "{}")
    } finally { await client.close() }
  }

  it("the preview is what the gateway's gate says (no rules in its folder: the path), and the default folder is not read", async () => {
    const body = await explain({ target: "app:crm/read_all", agent: "drafter" })
    expect(body.ok).toBe(true)
    const gate = installedCallGate()
    expect(gate).toBeDefined()
    const real = await gate!.check({ site: "daemon", target: "app:crm/read_all", payload: null, peek: true })
    expect(real.kind).toBe("path")
    expect(body.preview.decision).toEqual(previewDecisionOf(real))
    expect(body.preview.decision).toEqual({ kind: "path" })
  })

  it("the rules view shows the gateway's folder: no seal there, whatever the default folder holds", async () => {
    const body = await explain({ rules: true })
    expect(body.ok).toBe(true)
    expect(body.provenance).toEqual({ state: "absent" })
  })

  it("the explanation by session reads the same folder (a target, no agent)", async () => {
    const body = await explain({ target: "app:crm/read_all" })
    expect(body.ok).toBe(true)
    expect(body.policy.verdict === "allow" && body.policy.source === "sealed").toBe(false)
  })
})
