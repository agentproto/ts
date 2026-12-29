/**
 * The durable delivery of an approval's answer is wired into the real gateway: a session opens a request, a
 * human channel decides it, `delivery.json` is written in the gateway's own approvals directory (a throwaway
 * one when persistence is off, never the real home), and the session reads `resumption` back with
 * `approval_get`. Removing the wiring in `createGateway` makes this fail.
 */

import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import type { GatewayHandle } from "../index.js"
import type { AgentSessionLike } from "../sessions/sessions.js"

let home = ""
let gateway: GatewayHandle

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "approval-delivery-gateway-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("USERPROFILE", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  const { createGateway } = await import("../index.js")
  gateway = await createGateway({ workspace: home, specs: [], port: await freePort(), boot: false, persist: false })
}, 60_000)
afterEach(async () => {
  await gateway?.stop()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

async function callAs(sessionId: string, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp?callerSessionId=${encodeURIComponent(sessionId)}`)))
  try {
    const r = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text: string }> }
    return JSON.parse(r.content.map(c => c.text).join("\n")) as Record<string, unknown>
  } finally {
    await client.close()
  }
}

describe("durable delivery in the real gateway", { timeout: 60_000 }, () => {
  it("writes delivery.json in the throwaway approvals dir and shows `resumption` through approval_get", async () => {
    const agentSession = { sessionId: "acp", async *send() {}, async cancel() {}, async close() {} } as AgentSessionLike
    const asker = gateway.sessions.spawnAgent({ workspaceSlug: "default", cwd: home, agentSession, adapterSlug: "mock" }).id
    const record = gateway.approvals.request({ kind: "send", title: "Send it", preview: {}, payload: { n: 1 } }, { sessionId: asker })
    expect(record.resume).toMatchObject({ origin: { sessionId: asker } })
    // persist:false -> the engine writes into a temp dir, never the real home.
    expect(gateway.approvals.homeDir.startsWith(tmpdir()) || gateway.approvals.homeDir.includes("agentproto-approvals-")).toBe(true)
    expect(gateway.approvals.homeDir.startsWith(join(home, ".agentproto"))).toBe(false)

    const { ticket } = gateway.approvals.mintCardTicket(record.id)
    await gateway.approvals.decideByChannel(record.id, "approve", "ui_card", { ipAddress: "127.0.0.1", userAgent: "test" }, { ticket })
    const file = join(gateway.approvals.homeDir, record.id, "delivery.json")
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !(existsSync(file) && ["delivered", "resumed"].includes((JSON.parse(readFileSync(file, "utf8")) as { state: string }).state))) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ approvalId: record.id, origin: asker })
    expect(["delivered", "resumed"]).toContain((JSON.parse(readFileSync(file, "utf8")) as { state: string }).state)

    const seen = await callAs(asker, "approval_get", { id: record.id })
    // The asker reading its answer back is the acknowledgement: what the call returns is already `resumed`.
    expect((seen.resumption as { state: string } | undefined)?.state).toBe("resumed")
  })
})

describe("throwaway dirs of a persist:false gateway", () => {
  it("exist while the gateway lives and are gone after stop(); a neighbour dir survives", async () => {
    const neighbour = await mkdtemp(join(tmpdir(), "agentproto-approvals-neighbour-"))
    const own = gateway.approvals.homeDir
    try {
      expect(existsSync(own)).toBe(true)
      await gateway.stop()
      expect(existsSync(own)).toBe(false)
      expect(existsSync(neighbour)).toBe(true)
    } finally {
      await rm(neighbour, { recursive: true, force: true })
    }
  })
})
