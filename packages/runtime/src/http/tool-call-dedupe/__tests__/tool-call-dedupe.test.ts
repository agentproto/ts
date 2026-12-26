/**
 * A browser that loses a connection before the reply re-sends the same POST. The page bridge now mints one
 * `requestId` per `callTool`; the daemon runs a call once per (caller, id) and answers a re-send with the
 * same reply. The route tests drive the real `POST /apps/:appId/tool-call` over real sockets.
 */
import { request as httpRequest } from "node:http"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import vm from "node:vm"
import { afterEach, describe, expect, it } from "vitest"

import { createAppRegistry } from "../../../apps/registry.js"
import { createRuntimeEvents } from "../../../events.js"
import { STANDALONE_REST_BRIDGE_SCRIPT } from "../../../apps/ui-apps.js"
import { startHttpServer } from "../../http-server.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { DEFAULT_LIMITS, fingerprintOf, parseRequestId, ToolCallDedupe, type StoredReply } from "../store.js"

const reply = (body: string, status = 200): StoredReply => ({ status, body })
const never = new AbortController().signal

describe("ToolCallDedupe", () => {
  it("runs once for concurrent requests with the same id and gives both the same reply", async () => {
    const store = new ToolCallDedupe()
    let runs = 0
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    const exec = async () => { runs++; await gate; return reply(`run-${runs}`) }
    const a = store.run("alice", "id1", "fp", never, exec)
    const b = store.run("alice", "id1", "fp", never, exec)
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(runs).toBe(1)
    expect(ra).toEqual({ kind: "reply", reply: reply("run-1"), replayed: false })
    expect(rb).toEqual({ kind: "reply", reply: reply("run-1"), replayed: true })
  })

  it("keeps the reply for a later retry, an error reply included", async () => {
    const store = new ToolCallDedupe()
    let runs = 0
    const exec = async () => { runs++; return reply('{"isError":true}', 200) }
    await store.run("alice", "id1", "fp", never, exec)
    const again = await store.run("alice", "id1", "fp", never, exec)
    expect(runs).toBe(1)
    expect(again).toMatchObject({ kind: "reply", replayed: true, reply: reply('{"isError":true}') })
  })

  it("keeps a thrown call as a 500 reply instead of running it again", async () => {
    const store = new ToolCallDedupe()
    let runs = 0
    const exec = async (): Promise<StoredReply> => { runs++; throw new Error("boom") }
    const first = await store.run("alice", "id1", "fp", never, exec)
    const second = await store.run("alice", "id1", "fp", never, exec)
    expect(runs).toBe(1)
    expect(first).toMatchObject({ kind: "reply", reply: { status: 500 } })
    expect(second).toMatchObject({ kind: "reply", replayed: true, reply: { status: 500 } })
  })

  it("refuses the same id with another content and runs nothing", async () => {
    const store = new ToolCallDedupe()
    let runs = 0
    const exec = async () => { runs++; return reply("x") }
    await store.run("alice", "id1", fingerprintOf("t", { a: 1 }), never, exec)
    expect(await store.run("alice", "id1", fingerprintOf("t", { a: 2 }), never, exec)).toEqual({ kind: "conflict" })
    expect(runs).toBe(1)
  })

  it("never answers one caller with another caller's reply", async () => {
    const store = new ToolCallDedupe()
    let runs = 0
    const exec = async () => { runs++; return reply(`run-${runs}`) }
    await store.run("alice", "id1", "fp", never, exec)
    const bob = await store.run("bob", "id1", "fp", never, exec)
    expect(runs).toBe(2)
    expect(bob).toMatchObject({ replayed: false, reply: reply("run-2") })
  })

  it("fingerprints arguments whatever their key order", () => {
    expect(fingerprintOf("t", { a: 1, b: { c: 2, d: 3 } })).toBe(fingerprintOf("t", { b: { d: 3, c: 2 }, a: 1 }))
    expect(fingerprintOf("t", { a: 1 })).not.toBe(fingerprintOf("t", { a: "1" }))
  })

  it("forgets a finished reply after the TTL", async () => {
    let now = 1_000
    const store = new ToolCallDedupe(DEFAULT_LIMITS, () => now)
    let runs = 0
    const exec = async () => { runs++; return reply("x") }
    await store.run("a", "id1", "fp", never, exec)
    now += DEFAULT_LIMITS.ttlMs - 1
    await store.run("a", "id1", "fp", never, exec)
    expect(runs).toBe(1)
    now += 2
    await store.run("a", "id1", "fp", never, exec)
    expect(runs).toBe(2)
  })

  it("bounds the entry count by dropping the oldest finished replies", async () => {
    const store = new ToolCallDedupe({ ...DEFAULT_LIMITS, maxEntries: 3 })
    const exec = async () => reply("x")
    for (const id of ["a", "b", "c", "d", "e"]) await store.run("s", id, "fp", never, exec)
    expect(store.size).toBeLessThanOrEqual(3)
  })

  it("bounds the kept bytes, and does not keep a reply above the per-reply cap (a retry is told, not re-run)", async () => {
    const store = new ToolCallDedupe({ ...DEFAULT_LIMITS, maxReplyBytes: 10 })
    let runs = 0
    const exec = async () => { runs++; return reply("x".repeat(50)) }
    const first = await store.run("s", "big", "fp", never, exec)
    expect(first).toMatchObject({ reply: { body: "x".repeat(50) } })
    const retry = await store.run("s", "big", "fp", never, exec)
    expect(runs).toBe(1)
    expect(retry).toMatchObject({ kind: "reply", replayed: true, reply: { status: 409 } })
    expect(JSON.parse((retry as { reply: StoredReply }).reply.body).error).toBe("result_not_kept")

    const small = new ToolCallDedupe({ ...DEFAULT_LIMITS, maxTotalBytes: 25 })
    for (const id of ["a", "b", "c", "d"]) await small.run("s", id, "fp", never, async () => reply("y".repeat(10)))
    expect(small.size).toBeLessThanOrEqual(3)
  })

  it("does not abort a call the moment its client leaves, only once nobody has come back for the grace period", async () => {
    const store = new ToolCallDedupe({ ...DEFAULT_LIMITS, abandonGraceMs: 40 })
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    let seen: AbortSignal | undefined
    const exec = async (signal: AbortSignal) => { seen = signal; await gate; return reply("done") }
    const first = new AbortController()
    void store.run("s", "id", "fp", first.signal, exec)
    first.abort()
    await new Promise(r => setTimeout(r, 10))
    expect(seen?.aborted).toBe(false)
    // The retry attaches inside the grace period: the call survives it and answers the retry.
    const retry = store.run("s", "id", "fp", never, exec)
    await new Promise(r => setTimeout(r, 80))
    expect(seen?.aborted).toBe(false)
    release()
    expect(await retry).toMatchObject({ reply: reply("done"), replayed: true })

    // Nobody comes back: aborted after the grace period.
    const lone = new AbortController()
    let loneSignal: AbortSignal | undefined
    void store.run("s", "lone", "fp", lone.signal, async signal => { loneSignal = signal; await new Promise(() => {}); return reply("") })
    lone.abort()
    await new Promise(r => setTimeout(r, 80))
    expect(loneSignal?.aborted).toBe(true)
  })

  it("parses ids: absent is undefined, unusable is null", () => {
    expect(parseRequestId(undefined)).toBeUndefined()
    expect(parseRequestId("abc-123_.:")).toBe("abc-123_.:")
    for (const bad of ["", 7, null, "a b", "x".repeat(129), "é"]) expect(parseRequestId(bad)).toBeNull()
  })
})

// ── the real route ─────────────────────────────────────────────────────────

const APP = "@example/counter"
let stop: (() => Promise<void>) | undefined
afterEach(async () => { await stop?.(); stop = undefined })

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })
}

interface Daemon {
  origin: string
  runs: { count: number; aborted: number }
  /** Holds every call until `open()`. */
  gate: { open: () => void }
  post: (body: unknown, headers?: Record<string, string>) => Promise<{ status: number; text: string }>
  /** Sends the request, then cuts the connection as soon as the daemon has it, as a dropped network does. */
  postThenCut: (body: unknown) => Promise<void>
  page: () => Promise<{ callTool: (name: string, args?: unknown) => Promise<unknown> }>
  pageBodies: unknown[]
}

async function withDaemon(fn: (d: Daemon) => Promise<void>, opts: { hold?: boolean } = {}): Promise<void> {
  daemons++
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({ appId: APP, dir: tmpdir(), agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(tmpdir(), "index.html"), tools: ["app_run"] } })
  const sessions = createSessionsRegistry({ persist: false, transcriptDir: join(tmpdir(), "dedupe-sessions") })
  const runs = { count: 0, aborted: 0 }
  let open!: () => void
  const held = new Promise<void>(r => (open = r))
  if (!opts.hold) open()
  const port = await freePort()
  const http = await startHttpServer({
    port, auth: { mode: "none" }, mcpServerFactory: async () => { throw new Error("not used") },
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(), heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions, appRegistry, meta: { workspace: process.cwd(), registered: [] },
    appToolCallDeps: {
      dispatchTool: async () => {
        runs.count++
        const n = runs.count
        await held
        return { content: [{ type: "text", text: `run-${n}` }] }
      },
    },
  } as never)
  stop = async () => { await http.stop(); sessions.shutdown() }
  const origin = `http://127.0.0.1:${port}`
  const url = `${origin}/apps/${encodeURIComponent(APP)}/tool-call`
  const pageBodies: unknown[] = []
  await fn({
    origin, runs, pageBodies, gate: { open },
    post: async (body, headers = {}) => {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
      return { status: res.status, text: await res.text() }
    },
    postThenCut: body => new Promise<void>(resolve => {
      const req = httpRequest(url, { method: "POST", headers: { "content-type": "application/json" } })
      req.on("error", () => resolve())
      req.on("socket", socket => { socket.setNoDelay(true) })
      req.end(JSON.stringify(body))
      setTimeout(() => { req.destroy(); resolve() }, 60)
    }),
    page: async () => {
      const script = STANDALONE_REST_BRIDGE_SCRIPT.replace(/^<script>|<\/script>\s*$/g, "")
      const window: Record<string, unknown> = {}
      const location = new URL(`${origin}/apps/${encodeURIComponent(APP)}/ui`)
      vm.runInNewContext(script, {
        window: Object.assign(window, { crypto: globalThis.crypto }), location, URL, URLSearchParams, history: {}, Promise, JSON, Uint8Array,
        fetch: (u: string | URL, init?: RequestInit) => { pageBodies.push(JSON.parse(String(init?.body))); return fetch(new URL(String(u), location), init) },
      })
      return (await (window.McpApp as { connect: () => Promise<never> }).connect()) as never
    },
  })
}

// The store is process-wide, as in the daemon: each test (each daemon it starts) mints ids of its own.
let daemons = 0
const id = (n: string): string => `d${daemons}-${n}`
const call = (requestId: string | undefined, args: Record<string, unknown> = { x: 1 }) => ({ tool: "app_run", args, ...(requestId !== undefined ? { requestId } : {}) })

describe("POST /apps/:appId/tool-call with a requestId", () => {
  it("runs once when the browser re-sends the same request, and answers both the same", async () => {
    await withDaemon(async d => {
      const a = await d.post(call(id("1")))
      const b = await d.post(call(id("1")))
      expect(d.runs.count).toBe(1)
      expect(b).toEqual(a)
      expect(a.text).toContain("run-1")
    })
  })

  it("a second request that arrives while the first is running waits for it and gets its reply", async () => {
    await withDaemon(async d => {
      const a = d.post(call(id("1")))
      await new Promise(r => setTimeout(r, 50))
      const b = d.post(call(id("1")))
      await new Promise(r => setTimeout(r, 50))
      d.gate.open()
      const [ra, rb] = await Promise.all([a, b])
      expect(d.runs.count).toBe(1)
      expect(rb).toEqual(ra)
      expect(ra.text).toContain("run-1")
    }, { hold: true })
  })

  it("the first client dropping the connection does not cost the retry its reply", async () => {
    await withDaemon(async d => {
      await d.postThenCut(call(id("cut")))
      expect(d.runs.count).toBe(1)
      const retry = d.post(call(id("cut")))
      await new Promise(r => setTimeout(r, 50))
      d.gate.open()
      const res = await retry
      expect(d.runs.count).toBe(1)
      expect(res.status).toBe(200)
      expect(res.text).toContain("run-1")
    }, { hold: true })
  })

  it("a second deliberate click (another id) runs again, and so does a call with no id", async () => {
    await withDaemon(async d => {
      await d.post(call(id("1")))
      await d.post(call(id("2")))
      await d.post(call(undefined))
      await d.post(call(undefined))
      expect(d.runs.count).toBe(4)
    })
  })

  it("the same id with other arguments is refused with a 409 and runs nothing", async () => {
    await withDaemon(async d => {
      await d.post(call(id("1"), { x: 1 }))
      const res = await d.post(call(id("1"), { x: 2 }))
      expect(res.status).toBe(409)
      expect(JSON.parse(res.text).error).toBe("request_id_reused")
      expect(d.runs.count).toBe(1)
    })
  })

  it("another caller's id never returns the first caller's reply", async () => {
    await withDaemon(async d => {
      const a = await d.post(call(id("1")), { cookie: "sid=alice" })
      const b = await d.post(call(id("1")), { cookie: "sid=bob" })
      expect(d.runs.count).toBe(2)
      expect(a.text).toContain("run-1")
      expect(b.text).toContain("run-2")
    })
  })

  it("an id that cannot be used is a 400 and nothing runs", async () => {
    await withDaemon(async d => {
      for (const bad of ["", "has space", "x".repeat(200), 42]) {
        const res = await d.post({ tool: "app_run", args: {}, requestId: bad })
        expect(res.status).toBe(400)
      }
      expect(d.runs.count).toBe(0)
    })
  })

  it("keeps an error reply and replays it", async () => {
    await withDaemon(async d => {
      // `not_listed` is outside the app's ui.tools: the route answers with a refusal, kept like any reply.
      const body = { tool: "not_listed", args: {}, requestId: id("err") }
      const a = await d.post(body)
      const b = await d.post(body)
      expect(b).toEqual(a)
      expect(d.runs.count).toBe(0)
    })
  })
})

describe("the injected page bridge", () => {
  it("sends one id per callTool, not inside the tool's arguments, and a second call gets another", async () => {
    await withDaemon(async d => {
      const page = await d.page()
      await page.callTool("app_run", { x: 1 })
      await page.callTool("app_run", { x: 1 })
      const [first, second] = d.pageBodies as Array<{ tool: string; args: Record<string, unknown>; requestId: string }>
      expect(first!.requestId).toMatch(/^[0-9a-f]{32}$/)
      expect(second!.requestId).toMatch(/^[0-9a-f]{32}$/)
      expect(first!.requestId).not.toBe(second!.requestId)
      expect(first!.args).toEqual({ x: 1 })
      expect(d.runs.count).toBe(2)
    })
  })
})
