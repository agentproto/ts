/** One access, over real HTTP: who gets in, and what is left of what the request says about itself. */

import { request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import { connect } from "node:net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { currentCallerProof } from "../../../operator-proof/context.js"
import { openAccess, type Access } from "../access.js"
import { APP_SESSION_TOOLS, doorCallRefusal } from "../allowed.js"

const APP = "@acme/app"
let access: Access
let owner: string | undefined
let served: Array<{ url: string | undefined; headers: IncomingHttpHeaders; rawHeaders: string[]; proof: unknown; body: unknown; builtFor: string }>
const logs: string[] = []

beforeEach(async () => {
  served = []
  logs.length = 0
  owner = APP
  let builtFor = ""
  access = await openAccess({
    sessionId: "sess_a", appId: APP, appOfSession: () => owner, log: l => logs.push(l),
    daemon: {
      buildServer: async id => { builtFor = id; return {} as never },
      serve: async (req: IncomingMessage, res: ServerResponse, _server, _id, body) => {
        served.push({ url: req.url, headers: req.headers, rawHeaders: req.rawHeaders, proof: currentCallerProof(), body, builtFor })
        res.end("{}")
      },
    },
  })
})
afterEach(() => access.close())

const list = { jsonrpc: "2.0", id: 1, method: "tools/list" }
const callOf = (name: string, args: object = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
/** Raw `http.request`: `fetch` does not let a test choose `Host`. */
const send = (o: { headers?: Record<string, string>; body?: unknown; method?: string; path?: string; raw?: string } = {}): Promise<{ status: number; text: string; headers: IncomingHttpHeaders }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: access.port, method: o.method ?? "POST", path: o.path ?? "/mcp", headers: { authorization: `Bearer ${access.secret}`, "content-type": "application/json", ...o.headers } }, res => {
      let text = ""
      res.on("data", d => (text += d)).on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }))
    })
    req.on("error", reject)
    req.end(o.raw ?? JSON.stringify(o.body ?? list))
  })

describe("an access", () => {
  it("serves its own session, as the app and nothing else", async () => {
    expect((await send()).status).toBe(200)
    expect(served).toHaveLength(1)
    expect(served[0]).toMatchObject({ proof: { kind: "app", appId: APP, sessionId: "sess_a" }, builtFor: "sess_a", body: list })
  })

  it.each([
    ["any Origin", { headers: { origin: "http://localhost:3000" } }, 403],
    ["its own address as Origin", { headers: { origin: "SELF" } }, 403],
    ["the opaque Origin", { headers: { origin: "null" } }, 403],
    ["another Host", { headers: { host: "evil.test" } }, 403],
    ["localhost as Host", { headers: { host: "localhost" } }, 403],
    ["no secret", { headers: { authorization: "" } }, 401],
    ["a wrong secret", { headers: { authorization: `Bearer ${"x".repeat(43)}` } }, 401],
    ["another path", { path: "/sessions" }, 404],
    ["a query", { path: "/mcp?callerSessionId=sess_b" }, 404],
    ["the daemon's other entries", { path: "/mcp/caller/sess_b" }, 404],
    ["GET", { method: "GET" }, 405],
    ["OPTIONS", { method: "OPTIONS" }, 405],
    ["several messages at once", { body: [list, list] }, 400],
    ["what is not JSON", { raw: "{" }, 400],
  ] as Array<[string, Parameters<typeof send>[0] & object, number]>)("refuses %s", async (_what, given, status) => {
    const headers = given.headers?.origin === "SELF" ? { origin: `http://127.0.0.1:${access.port}` } : given.headers
    const r = await send({ ...given, ...(headers ? { headers } : {}) })
    expect(r.status).toBe(status)
    expect(Object.keys(r.headers).filter(h => h.startsWith("access-control"))).toEqual([])
    expect(served).toEqual([])
  })

  it("passes on nothing the request says about its caller", async () => {
    const claims = {
      "x-agentproto-operator-credential": "v1.x", "x-agentproto-session-token": "apst_x", "x-agentproto-caller-session-id": "sess_b", "x-agentproto-app-call": "t",
      "x-forwarded-for": "1.2.3.4", cookie: "a=b", "x-anything": "1",
    }
    expect((await send({ headers: claims })).status).toBe(200)
    expect(Object.keys(served[0]!.headers).sort()).toEqual(["content-length", "content-type", "host"])
    expect(served[0]!.rawHeaders.join(" ").toLowerCase()).not.toMatch(/x-|cookie|authorization/)
    expect(served[0]!.proof).toEqual({ kind: "app", appId: APP, sessionId: "sess_a" })
  })

  it("answers the methods an agent needs and no other", async () => {
    for (const method of ["resources/list", "resources/read", "resources/templates/list", "prompts/list", "server/discover", "logging/setLevel", "completion/complete"]) {
      expect(JSON.parse((await send({ body: { jsonrpc: "2.0", id: 7, method } })).text), method).toMatchObject({ id: 7, error: { code: -32601 } })
    }
    expect(served).toEqual([])
    for (const method of ["initialize", "ping", "tools/list"]) await send({ body: { jsonrpc: "2.0", id: 7, method } })
    await send({ body: { jsonrpc: "2.0", method: "notifications/initialized" } })
    expect(served).toHaveLength(4)
  })

  it("refuses a tool that is not in the list, and another app, before anything is built; it says so once", async () => {
    for (const [tool, args] of [["agent_start", {}], ["config_set", {}], ["mcp_imported_call", {}], ["browser_navigate", {}], ["app_tool_call", { appId: APP }], ["never_heard_of", {}], ["app_data_read", { appId: "@acme/other", path: "x" }], ["agent_start", {}]] as const) {
      const { result } = JSON.parse((await send({ body: callOf(tool, args) })).text) as { result: { isError: boolean; content: [{ text: string }] } }
      expect(result.isError, tool).toBe(true)
      expect(result.content[0].text, tool).toContain("app_door")
    }
    expect(served).toEqual([])
    expect(logs.filter(l => l.includes("agent_start"))).toHaveLength(1)
    await send({ body: callOf("app_data_read", { appId: APP, path: "x" }) })
    expect(served).toHaveLength(1)
  })

  it("writes a refused name in the log cut short, on one line", async () => {
    await send({ body: callOf(`x\n[daemon] forged ${"y".repeat(5000)}`) })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('"x\\n[daemon] forged')
    expect(logs[0]).not.toContain("\n")
    expect(logs[0]!.length).toBeLessThan(250)
  })

  it("is worth nothing once the session is not its app's, and once closed", async () => {
    owner = undefined
    expect((await send()).status).toBe(403)
    owner = "@acme/other"
    expect((await send()).status).toBe(403)
    owner = APP
    await access.close()
    await expect(send()).rejects.toThrow(/ECONNREFUSED/)
    expect(served).toEqual([])
  })

  it("does not change protocol, and refuses a body over the limit", async () => {
    const answer = await new Promise<string>(resolve => {
      const s = connect(access.port, "127.0.0.1", () => s.write(`GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${access.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`))
      let got = ""
      s.on("data", d => (got += d)).on("close", () => resolve(got)).on("error", () => resolve(got))
    })
    expect(answer).toBe("")
    const status = await send({ raw: `"${"x".repeat(16 * 1024 * 1024)}"` }).then(r => r.status, () => 413)
    expect(status).toBe(413)
    expect(served).toEqual([])
  })

  it("gives each session its own secret", async () => {
    const other = await openAccess({ sessionId: "sess_b", appId: APP, appOfSession: () => APP, daemon: { buildServer: vi.fn(), serve: vi.fn() } })
    try {
      expect(other.secret).not.toBe(access.secret)
      expect(other.secret).toMatch(/^[\w-]{43}$/)
      expect((await send({ headers: { authorization: `Bearer ${other.secret}` } })).status).toBe(401)
    } finally { await other.close() }
  })
})

it("the list holds no tool that starts, installs, imports or drives something else", () => {
  const outside = /^(agent|session|workflow|cron|routine|browser|bureau|mcp|terminal|config|tunnel|remote|sandbox|review|inbound|desktop|conversation)_|_install$|created_tool|app_(run|call|tool_call|install)$/
  expect([...APP_SESSION_TOOLS].filter(t => outside.test(t))).toEqual([])
  expect(doorCallRefusal(APP, "constructor", {})).toBeDefined()
})
