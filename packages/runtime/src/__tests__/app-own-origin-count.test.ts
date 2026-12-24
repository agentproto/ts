import { describe, expect, it } from "vitest"
import { request, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { pageCallCounterFor } from "../apps/cross-app-count.js"
import { labelOfApp, readIsolationSetting } from "../apps/isolated/settings.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const freePort = (): Promise<number> => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => res(p)) }) })

describe("the counting stays right for an app served on its own origin", () => {
  it("a call from its own host is `same`; a refused call is not counted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "own-count-"))
    await writeFile(join(dir, "ui.html"), "<html><head></head><body>x</body></html>")
    const appRegistry = createAppRegistry()
    for (const appId of [RULES, OTHER]) appRegistry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: [] } })
    const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
    const port = await freePort()
    const counter = pageCallCounterFor(appRegistry, undefined)
    const http = await startHttpServer({
      port, auth: { mode: "bearer", token: "t" }, mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (i: string) => i } as never,
      events: createRuntimeEvents(), heartbeat: { start() {}, stop() {}, async fireNow() {} }, meta: { workspace: process.cwd(), registered: [] }, sessions: registry,
      resolveAgentAdapter: (async () => { throw new Error("x") }) as never, appRegistry, pageCalls: counter, appLinkKeyPath: join(dir, "key"),
      appToolCallDeps: { exposedToolsMode: "read", callImportedTool: async () => ({ content: [] }), dispatchTool: async (tool: string, args: unknown) => ({ tool, args }) } as never,
      appIsolation: { setting: readIsolationSetting({ isolated: [RULES] }) },
    })
    const host = `${labelOfApp(RULES)}.localhost:${port}`
    const call = (path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ tool: "x", args: {} })
      const r = request({ host: "127.0.0.1", port, path, method: "POST", headers: { host, "content-type": "application/json", "content-length": String(body.length), ...headers } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)) })
      r.on("error", reject); r.end(body)
    })
    try {
      const own = `http://${host}`
      const path = `/apps/${encodeURIComponent(RULES)}/tool-call`
      expect(await call(path, { origin: own, referer: `${own}/apps/${encodeURIComponent(RULES)}/ui` })).toBe(200)
      expect(await call(path, { origin: "http://evil.example", referer: `${own}/apps/${encodeURIComponent(RULES)}/ui` })).toBe(403)
      for (let i = 0; i < 50 && (await counter.read()).totals.same < 1; i++) await new Promise(r => setTimeout(r, 20))
      const report = await counter.read()
      expect(report.rows).toEqual([expect.objectContaining({ kind: "same", from: RULES, to: RULES, count: 1 })])
    } finally { await http.stop(); registry.shutdown(); await rm(dir, { recursive: true, force: true }) }
  })
})
