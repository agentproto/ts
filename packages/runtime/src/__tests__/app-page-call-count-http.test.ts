/**
 * The counting seen from the real HTTP server: pages of made-up apps call routes of apps, and the counter reads them. The answers are the same,
 * byte for byte, with the counting and without it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import * as counting from "../apps/cross-app-count.js"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const gate = vi.hoisted(() => ({ on: true }))
vi.mock("../apps/cross-app-count.js", async importOriginal => {
  const real = await importOriginal<typeof import("../apps/cross-app-count.js")>()
  return { ...real, countPageCall: (...a: Parameters<typeof real.countPageCall>) => (gate.on ? real.countPageCall(...a) : true) }
})

const FRONT = "@acme/front-desk"
const LEDGER = "@acme/ledger-box"
const BEARER = "test-bearer"
const conversations: ConversationStore = { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id }
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })
}

let dir: string
let prevHome: string | undefined
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "page-call-http-")); prevHome = process.env.AGENTPROTO_HOME; process.env.AGENTPROTO_HOME = join(dir, "home"); gate.on = true })
afterEach(async () => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = prevHome
  await rm(dir, { recursive: true, force: true })
})

async function withServer<T>(fn: (s: { origin: string; counter: counting.PageCallCounter; call: (path: string, headers: Record<string, string>, method?: string, body?: unknown) => Promise<{ status: number; type: string | null; body: string }> }) => Promise<T>): Promise<T> {
  await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>front</body></html>")
  const appRegistry = createAppRegistry()
  for (const appId of [FRONT, LEDGER]) appRegistry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: [] } })
  const counter = counting.pageCallCounterFor(appRegistry, undefined)
  const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
  const port = await freePort()
  const http = await startHttpServer({
    port, auth: { mode: "bearer", token: BEARER },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations, events: createRuntimeEvents(), heartbeat, meta: { workspace: process.cwd(), registered: [] }, sessions: registry,
    resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
    appRegistry, pageCalls: counter, appLinkKeyPath: join(dir, "key"),
    appToolCallDeps: { exposedToolsMode: "read", callImportedTool: async () => ({ content: [] }), dispatchTool: async (tool, args) => ({ tool, args }) },
  } satisfies RuntimeHttpServerOptions)
  const origin = `http://127.0.0.1:${port}`
  try {
    return await fn({
      origin, counter,
      call: async (path, headers, method = "POST", body = { tool: "x", args: {} }) => {
        const res = await fetch(`${origin}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) })
        return { status: res.status, type: res.headers.get("content-type"), body: (await res.text()).split(origin).join("<origin>") }
      },
    })
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

const enc = encodeURIComponent
const calls = (origin: string): Array<[string, Record<string, string>, string?]> => [
  [`/apps/${enc(FRONT)}/tool-call`, { origin, referer: `${origin}/apps/${enc(FRONT)}/ui` }],
  [`/apps/${enc(LEDGER)}/tool-call`, { origin, referer: `${origin}/apps/${enc(FRONT)}/ui` }],
  [`/apps/${enc(FRONT)}/tool-call?crossApp=${enc(LEDGER)}`, { origin, referer: `${origin}/apps/${enc(FRONT)}/ui` }],
  [`/apps/${enc(LEDGER)}/tool-call`, { origin }],
  [`/apps/${enc(LEDGER)}/tool-call`, {}],
  [`/apps/${enc(LEDGER)}/tool-call`, { origin, referer: `${origin}/apps/${enc("@evil/page")}/ui` }],
  [`/apps/${enc(LEDGER)}/external-blob`, { origin, referer: `${origin}/apps/${enc(FRONT)}/ui` }, "GET"],
  [`/apps/${enc(LEDGER)}/link-auth`, { origin, referer: `${origin}/apps/${enc(FRONT)}/ui` }],
  [`/apps/${enc(LEDGER)}/tool-call`, { origin: "http://evil.example", referer: `${origin}/apps/${enc(FRONT)}/ui` }], // refused for want of proof: not counted
  [`/apps/${enc(FRONT)}/ui`, { origin, referer: `${origin}/apps/${enc(LEDGER)}/ui` }, "GET"],
]

describe("the real server counts which page calls which app", () => {
  it("each case lands in its row, with the counts readable afterwards", async () => {
    await withServer(async ({ origin, call, counter }) => {
      for (const [path, headers, method] of calls(origin)) await call(path, headers, method)
      // A call is noted when its answer is finished: wait for the last one.
      for (let i = 0; i < 50 && Object.values((await counter.read()).totals).reduce((a, b) => a + b, 0) < 8; i++) await new Promise(r => setTimeout(r, 20))
      const report = await counter.read()
      const rows = Object.fromEntries(report.rows.map(r => [`${r.kind}:${r.from ?? "-"}>${r.to}`, r.count]))
      expect(rows).toEqual({
        [`same:${FRONT}>${FRONT}`]: 1,
        [`other:${FRONT}>${LEDGER}`]: 4, // a direct call, the declared `crossApp` form, the blob and the link-auth door
        [`unknown:-${">"}${LEDGER}`]: 2, // no Referer; a Referer naming no known app
        [`non-browser:-${">"}${LEDGER}`]: 1,
      })
      // A page load is not a call: the shell GET is not counted.
      expect(report.totals.same + report.totals.other + report.totals.unknown + report.totals["non-browser"]).toBe(8)
    })
  })
  it("the answers are the same, byte for byte, with the counting and without it", async () => {
    const answers = async (on: boolean) => {
      gate.on = on
      return withServer(async ({ origin, call }) => {
        const out = []
        for (const [path, headers, method] of calls(origin)) out.push(await call(path, headers, method))
        return out
      })
    }
    const without = await answers(false)
    const withCount = await answers(true)
    for (let i = 0; i < without.length; i++) expect(withCount[i], String(i)).toEqual(without[i])
    expect(withCount.some(a => a.status === 200)).toBe(true)
  })
})
