/**
 * The `app serve` / `app dev` bridge: a browser re-sending the same POST after a dropped connection runs the
 * tool once. Real HTTP server around `handleToolCallRequest`, a counting MCP client behind it.
 */
import { createServer, request as httpRequest, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import vm from "node:vm"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { afterEach, describe, expect, it } from "vitest"

import { buildBridgeScript, handleToolCallRequest, TOOL_CALL_PATH } from "../app-serve.js"

let server: Server | undefined
// The store is process-wide, as in the real server: each test starts its own server and mints ids of its own.
let servers = 0
const id = (n: string): string => `s${servers}-${n}`
afterEach(() => { server?.close(); server = undefined })

async function start(): Promise<{ url: string; calls: number; open: () => void; counts: () => number }> {
  servers++
  let calls = 0
  let open!: () => void
  const held = new Promise<void>(r => (open = r))
  const client = {
    callTool: async () => { calls++; const n = calls; await held; return { content: [{ type: "text", text: `run-${n}` }] } },
  } as unknown as Client
  server = createServer((req, res) => handleToolCallRequest(req, res, async () => client))
  await new Promise<void>(r => server!.listen(0, "127.0.0.1", () => r()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${TOOL_CALL_PATH}`, calls, open, counts: () => calls }
}

const post = async (url: string, body: unknown) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return { status: res.status, text: await res.text() }
}

describe("handleToolCallRequest with a requestId", () => {
  it("runs once for a re-sent request and answers both the same", async () => {
    const d = await start()
    d.open()
    const a = await post(d.url, { name: "app_run", args: { x: 1 }, requestId: id("r1") })
    const b = await post(d.url, { name: "app_run", args: { x: 1 }, requestId: id("r1") })
    expect(d.counts()).toBe(1)
    expect(b).toEqual(a)
  })

  it("a connection cut before the reply does not cost the re-send its reply", async () => {
    const d = await start()
    await new Promise<void>(resolve => {
      const req = httpRequest(d.url, { method: "POST", headers: { "content-type": "application/json" } })
      req.on("error", () => resolve())
      req.end(JSON.stringify({ name: "app_run", args: {}, requestId: id("cut") }))
      setTimeout(() => { req.destroy(); resolve() }, 60)
    })
    const retry = post(d.url, { name: "app_run", args: {}, requestId: id("cut") })
    await new Promise(r => setTimeout(r, 40))
    d.open()
    const res = await retry
    expect(d.counts()).toBe(1)
    expect(res.text).toContain("run-1")
  })

  it("another id, or none, runs again; the same id with other arguments is a 409", async () => {
    const d = await start()
    d.open()
    await post(d.url, { name: "app_run", args: {}, requestId: id("r1") })
    await post(d.url, { name: "app_run", args: {}, requestId: id("r2") })
    await post(d.url, { name: "app_run", args: {} })
    await post(d.url, { name: "app_run", args: {} })
    expect(d.counts()).toBe(4)
    const clash = await post(d.url, { name: "app_run", args: { y: 1 }, requestId: id("r1") })
    expect(clash.status).toBe(409)
    expect(d.counts()).toBe(4)
  })

  it("an unusable id is a 400", async () => {
    const d = await start()
    d.open()
    expect((await post(d.url, { name: "app_run", args: {}, requestId: "no spaces" })).status).toBe(400)
    expect(d.counts()).toBe(0)
  })
})

describe("the injected bridge script", () => {
  it("sends a fresh id per callTool, outside the arguments", async () => {
    const bodies: Array<{ name: string; args: unknown; requestId: string }> = []
    const window: Record<string, unknown> = { crypto: globalThis.crypto }
    vm.runInNewContext(buildBridgeScript(TOOL_CALL_PATH).replace(/^<script>|<\/script>\s*$/g, ""), {
      window, Promise, JSON, Uint8Array,
      fetch: async (_u: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) } },
    })
    const conn = await (window.McpApp as { connect: () => Promise<{ callTool: (n: string, a: unknown) => Promise<unknown> }> }).connect()
    await conn.callTool("app_run", { x: 1 })
    await conn.callTool("app_run", { x: 1 })
    expect(bodies[0]!.requestId).toMatch(/^[0-9a-f]{32}$/)
    expect(bodies[0]!.requestId).not.toBe(bodies[1]!.requestId)
    expect(bodies[0]!.args).toEqual({ x: 1 })
  })
})
