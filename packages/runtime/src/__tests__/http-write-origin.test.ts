/**
 * HTTP write routes go through one browser-origin check by default, through the real daemon server: a foreign origin
 * (and `null`) is refused with 403 and nothing behind the route is touched; a request with no Origin, an allowed origin
 * or the per-boot token is served as before; a route that is not known is checked too; a listed route keeps its own
 * answer. Every value is invented.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry } from "../sessions/sessions.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { WRITE_ORIGIN_EXEMPTIONS, writeNeedsOriginCheck } from "../http/write-origin-exemptions.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import { openAnswering } from "./helpers/open-answering.js"

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "http-write-origin-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
  openAnswering()
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
const conversations = (): ConversationStore => ({ async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id })

const TOKEN = "test-daemon-token"
const run = { runId: "run_1", workflowId: "wf", status: "running" }

async function withServer(fn: (base: string, seen: { touched: string[]; calls: string[] }) => Promise<void>, over: { token?: boolean } = {}): Promise<void> {
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  const seen = { touched: [] as string[], calls: [] as string[] }
  // Anything behind a route records that it was reached; a refused write must leave this empty.
  const watched = (name: string): never => new Proxy({}, { get: (_t, key) => { seen.touched.push(`${name}.${String(key)}`); return undefined } }) as never
  const runner = {
    list: () => [run],
    status: (id: string) => (id === "run_1" ? run : undefined),
    start: async () => { seen.calls.push("start"); return run },
    cancel: () => { seen.calls.push("cancel") },
    resolve: () => { seen.calls.push("resolve") },
  } as unknown as WorkflowRunner
  const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() { seen.calls.push("tick") } }
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    ...(over.token === false ? {} : { token: TOKEN }),
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: conversations(),
    events: createRuntimeEvents(),
    heartbeat,
    sessions: registry,
    meta: { workspace: process.cwd(), registered: [] },
    workflowRunner: runner,
    routineRegistrar: watched("routineRegistrar"),
    supervisor: watched("supervisor"),
    sentinels: watched("sentinels"),
    llmEndpoint: watched("llmEndpoint"),
    pairings: watched("pairings"),
    configTools: watched("configTools"),
  })
  try {
    await fn(`http://127.0.0.1:${port}`, seen)
  } finally {
    await http.stop()
    registry.shutdown()
  }
}

const json = { "content-type": "application/json" }
const WRITES: Array<[string, string, string]> = [
  ["POST", "/workflows", JSON.stringify({ workflowId: "wf", stages: [{ steps: [] }] })],
  ["POST", "/workflows/run_1/cancel", "{}"],
  ["POST", "/workflows/run_1/escalation/resolve", JSON.stringify({ stageIndex: 0, stepIndex: 0, response: "ok" })],
  ["POST", "/routine-defs/reconcile", "{}"],
  ["POST", "/routine-defs/r1/trigger", "{}"],
  ["POST", "/routine-defs/r1/enabled", JSON.stringify({ enabled: true })],
  ["POST", "/policies", "{}"],
  ["POST", "/policies/p1/cancel", "{}"],
  ["POST", "/policies/p1/ack", "{}"],
  ["POST", "/sentinels", "{}"],
  ["DELETE", "/sentinels/s1", ""],
  ["POST", "/llm-endpoint/restart", "{}"],
  ["POST", "/heartbeat/tick", ""],
  ["POST", "/not-a-route-yet", "{}"],
  ["PUT", "/also-not-a-route", "{}"],
]
const send = (base: string, [method, path, body]: [string, string, string], headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(body ? json : {}), ...headers }, ...(body ? { body } : {}) })

describe("HTTP write routes go through one browser-origin check by default", () => {
  it("refuse a foreign origin and `null` with 403 on every route, and nothing behind them is touched", async () => {
    await withServer(async (base, seen) => {
      for (const w of WRITES) {
        for (const origin of ["https://elsewhere.example", "null"]) {
          const res = await send(base, w, { origin })
          expect(res.status, `${w[0]} ${w[1]} from ${origin}`).toBe(403)
          expect(((await res.json()) as { error?: string }).error).toBe("forbidden_origin")
        }
      }
      expect(seen.touched).toEqual([])
      expect(seen.calls).toEqual([])
    })
  })

  it("serve a request with no Origin, an allowed origin or the per-boot token as before, with the real status and the write done", async () => {
    await withServer(async (base, seen) => {
      const port = new URL(base).port
      // The status each route answers when it is served, and what it did.
      const served: Record<string, number> = {
        "POST /workflows": 201,
        "POST /workflows/run_1/cancel": 200,
        "POST /workflows/run_1/escalation/resolve": 200,
        "POST /heartbeat/tick": 202,
        "POST /not-a-route-yet": 404,
        "PUT /also-not-a-route": 404,
      }
      const behind: Record<string, string> = { "/routine-defs": "routineRegistrar.", "/policies": "supervisor.", "/sentinels": "sentinels.", "/llm-endpoint": "llmEndpoint." }
      for (const w of WRITES) {
        for (const headers of [{}, { origin: `http://localhost:${port}` }, { origin: "https://elsewhere.example", authorization: `Bearer ${TOKEN}` }] as Array<Record<string, string>>) {
          const label = `${w[0]} ${w[1]} ${JSON.stringify(headers)}`
          const callsBefore = seen.calls.length
          const touchedBefore = seen.touched.length
          const res = await send(base, w, headers)
          const body = (await res.json().catch(() => ({}))) as { error?: string }
          expect(body.error, label).not.toBe("forbidden_origin")
          const key = `${w[0]} ${w[1]}`
          if (key in served) expect(res.status, label).toBe(served[key])
          if (key in served && served[key] !== 404) expect(seen.calls.length, label).toBe(callsBefore + 1)
          const family = Object.keys(behind).find(f => w[1].startsWith(f))
          // The route was reached: it used its service, or it answered its own validation (400) first.
          if (family) expect(seen.touched.slice(touchedBefore).some(t => t.startsWith(behind[family]!)) || res.status === 400, label).toBe(true)
          if (family) expect(res.status, label).not.toBe(404)
        }
      }
      expect(seen.calls.filter(c => c === "start")).toHaveLength(3)
      expect(seen.calls.filter(c => c === "tick")).toHaveLength(3)
    })
  })

  it("take a cancel with no body, and a body that is not JSON, as before", async () => {
    await withServer(async (base, seen) => {
      expect((await fetch(`${base}/workflows/run_1/cancel`, { method: "POST" })).status).toBe(200)
      expect((await fetch(`${base}/workflows/run_1/cancel`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "a=b" })).status).toBe(200)
      expect(seen.calls).toEqual(["cancel", "cancel"])
    })
  })

  it("refuse a write on a path it does not know with a foreign origin, and answer 404 to anyone else", async () => {
    await withServer(async base => {
      expect((await fetch(`${base}/brand-new-route`, { method: "POST", headers: { origin: "https://elsewhere.example" } })).status).toBe(403)
      expect((await fetch(`${base}/brand-new-route`, { method: "POST" })).status).toBe(404)
    })
  })

  it("leave reads to their own gate", async () => {
    await withServer(async base => {
      expect((await fetch(`${base}/workflows`)).status).toBe(200)
      expect((await fetch(`${base}/workflows`, { headers: { origin: "https://elsewhere.example" } })).status).toBe(403)
    })
  })
})

describe("the listed routes keep their own gate", () => {
  it("answer 401 `sessions_unauthorized` to a foreign origin with no token, with nothing behind them touched, on one real write of each token-gated prefix", async () => {
    await withServer(async (base, seen) => {
      const uploadTarget = join(home, "uploaded.txt")
      const cases: Array<[string, string, string]> = [
        ["POST", "/sessions/s1/prompt", "{}"],
        ["POST", "/sessions/s1/artifacts", "{}"],
        ["POST", `/files/upload?cwd=${encodeURIComponent(home)}&name=uploaded.txt`, "x"],
        ["POST", "/host/orphans/reap", "{}"],
        ["POST", "/host/processes/1/stop", "{}"],
        ["POST", "/workspaces", "{}"],
        ["PUT", "/workspaces/active", "{}"],
        ["DELETE", "/workspaces/some-slug", ""],
        ["PATCH", "/config", "{}"],
        ["POST", "/mcps/imports", "{}"],
        ["DELETE", "/mcps/imports/x", ""],
        ["POST", "/mcps/proxy/call", "{}"],
        ["POST", "/user-presets", "{}"],
        ["DELETE", "/user-presets/x", ""],
        ["POST", "/bundles", "{}"],
        ["PUT", "/bundles/x", "{}"],
        ["DELETE", "/bundles/x", ""],
        ["POST", "/sandboxes/exec", "{}"],
        ["POST", "/permissions/perm_1", "{}"],
        ["POST", "/pairings/offer", "{}"],
        ["POST", "/devices/add", "{}"],
        ["POST", "/providers/reload", "{}"],
      ]
      for (const [method, path, body] of cases) {
        const res = await fetch(`${base}${path}`, { method, headers: { ...(body ? json : {}), origin: "https://elsewhere.example" }, ...(body ? { body } : {}) })
        expect(res.status, `${method} ${path}`).toBe(401)
        expect(((await res.json()) as { error?: string }).error, `${method} ${path}`).toBe("sessions_unauthorized")
      }
      expect(seen.touched).toEqual([])
      expect(existsSync(uploadTarget)).toBe(false)
    })
  })

  it("answer the pairing request as before from a foreign origin, and refuse any other write under /device-pair", async () => {
    await withServer(async base => {
      const open = await fetch(`${base}/device-pair/request`, { method: "POST", headers: json, body: "{}" })
      const foreign = await fetch(`${base}/device-pair/request`, { method: "POST", headers: { ...json, origin: "https://elsewhere.example" }, body: "{}" })
      expect(foreign.status).toBe(open.status)
      expect(((await foreign.json().catch(() => ({}))) as { error?: string }).error).not.toBe("forbidden_origin")
      for (const path of ["/device-pair/invented", "/device-pair/request/x", "/device-pair"]) {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: { ...json, origin: "https://elsewhere.example" }, body: "{}" })
        expect(res.status, path).toBe(403)
        expect(((await res.json()) as { error?: string }).error).toBe("forbidden_origin")
      }
    })
  })

  it("check the token-gated families too when no token is configured: a foreign origin is refused with 403 and nothing is touched; no Origin is served as before", async () => {
    await withServer(async (base, seen) => {
      const writes: Array<[string, string]> = [["POST", "/sessions/s1/prompt"], ["POST", "/workspaces"], ["PUT", "/bundles/x"], ["POST", "/user-presets"], ["PATCH", "/config"], ["POST", "/pairings/offer"], ["POST", "/sandboxes/exec"], ["POST", "/providers/reload"]]
      for (const [method, path] of writes) {
        const res = await fetch(`${base}${path}`, { method, headers: { ...json, origin: "https://elsewhere.example" }, body: "{}" })
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(((await res.json()) as { error?: string }).error).toBe("forbidden_origin")
      }
      expect(seen.touched).toEqual([])
      for (const [method, path] of writes) {
        const res = await fetch(`${base}${path}`, { method, headers: json, body: "{}" })
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        expect(body.error, `${method} ${path}`).not.toBe("forbidden_origin")
        expect(res.status, `${method} ${path}`).not.toBe(401)
      }
    }, { token: false })
  })

  it("leave /inbound, /mcp and /approvals to their own answer for a foreign origin, never the shared one", async () => {
    await withServer(async base => {
      for (const path of ["/inbound", "/mcp", "/approvals"]) {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: { ...json, origin: "https://elsewhere.example" }, body: "{}" })
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        expect(body.error, path).not.toBe("forbidden_origin")
        expect(res.status, path).not.toBe(200)
      }
    })
  })

  it("keep the view registration of a panel host served from a foreign origin with no token, while another token-gated family answers 403", async () => {
    await withServer(async base => {
      const foreign = { ...json, origin: "https://elsewhere.example" }
      const views = await fetch(`${base}/mcp-app-sandbox/views`, { method: "POST", headers: foreign, body: JSON.stringify({ html: "<p>x</p>" }) })
      expect(((await views.json().catch(() => ({}))) as { error?: string }).error).not.toBe("forbidden_origin")
      const other = await fetch(`${base}/workspaces`, { method: "POST", headers: foreign, body: "{}" })
      expect(other.status).toBe(403)
    }, { token: false })
  })

  it("lists each exemption with a reason, and the check applies to anything else", () => {
    for (const e of WRITE_ORIGIN_EXEMPTIONS) {
      expect(e.reason.length).toBeGreaterThan(10)
      expect(writeNeedsOriginCheck("POST", e.path)).toBe(false)
      expect(writeNeedsOriginCheck("POST", `${e.path}/x`)).toBe(e.exact === true)
      expect(writeNeedsOriginCheck("POST", e.path, false)).toBe(e.needsToken === true)
    }
    expect(writeNeedsOriginCheck("POST", "/mcpx")).toBe(true)
    expect(writeNeedsOriginCheck("POST", "/workflows")).toBe(true)
    for (const m of ["GET", "HEAD", "OPTIONS", undefined]) expect(writeNeedsOriginCheck(m, "/workflows")).toBe(false)
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(writeNeedsOriginCheck(m, "/anything")).toBe(true)
  })
})
