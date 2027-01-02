/**
 * An app served on its own origin, seen from a real HTTP server: the host it answers on, what that host serves, what the usual host does for it,
 * and what does not change when nothing is set. Requests are made with `node:http` so that `Host` and `Origin` are exactly what the case says.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { request, createServer } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { labelOfApp, readIsolationSetting } from "../apps/isolated/settings.js"
import { APPROVALS_PANEL_APP_ID } from "@agentproto/apps"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { mintSessionToken, clearSessionCredentials } from "../sessions/credentials.js"
import { SESSION_TOKEN_HEADER } from "../sessions/credentials.js"
import { installIsolation, installRoutines, installRunApps } from "../apps/isolated/reach.js"
import { withReservedActCounting } from "../operator-proof/reserved-acts.js"
import { isolationInputOf, isolatedIdsOf, serveEdge, type IsolationInput } from "../http/edge.js"
import { OWN_ORIGIN_PANEL_READ_PATTERNS } from "../apps/builtin-apps.js"
const isolatedInput = (reg: Parameters<typeof isolationInputOf>[0], i: IsolationInput): IsolationInput => isolationInputOf(reg, i)
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { openAnswering } from "./helpers/open-answering.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const conversations: ConversationStore = { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id }
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

let dir: string
let prevHome: string | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "own-origin-"))
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = join(dir, "home")
  ensureOperatorCredentialFile()
  openAnswering()
})
afterEach(async () => {
  clearSessionCredentials()
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = prevHome
  await rm(dir, { recursive: true, force: true })
})

let approvals: ApprovalsEngine | undefined
let approvalsWebOrigins: string[] | undefined
let appRegistryOverride: ReturnType<typeof createAppRegistry> | undefined
let fakeCron: Record<string, unknown> | undefined
let fakeRegistrar: Record<string, unknown> | undefined
let fakeRunner: Record<string, unknown> | undefined
let dispatchOverride: ((tool: string, args: Record<string, unknown>) => Promise<unknown>) | undefined
interface Answer { status: number; headers: Record<string, string | string[] | undefined>; body: string }
interface Rig { port: number; usual: string; label: (id: string) => string; own: (id: string) => string; call: (path: string, init?: Init) => Promise<Answer>; upgrade: (host: string, path: string) => Promise<string>; upgradeBody: (host: string, path: string) => Promise<string> }
interface Init { method?: string; host?: string; headers?: Record<string, string>; body?: string }

async function withServer<T>(isolation: IsolationInput | undefined, fn: (rig: Rig) => Promise<T>, installed: string[] = [RULES, OTHER]): Promise<T> {
  await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>page</body></html>")
  const appRegistry = appRegistryOverride ?? createAppRegistry()
  for (const appId of appRegistryOverride ? [] : installed) appRegistry.upsertApp({ appId, dir, agents: [], workflows: appId === RULES ? [{ id: "wf-rules" }] as never : [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["app_tool_call", "app_call", "app_data_read", "bureau_screenshot", "workflow_start"] } })
  const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
  const port = await freePort()
  const http = await startHttpServer({
    port, auth: { mode: "bearer", token: "test-bearer" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations, events: createRuntimeEvents(), heartbeat, meta: { workspace: process.cwd(), registered: [] }, sessions: registry,
    resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
    appRegistry, appLinkKeyPath: join(dir, "key"),
    appToolCallDeps: { exposedToolsMode: "read", callImportedTool: async () => ({ content: [] }), dispatchTool: async (tool, args) => (dispatchOverride ? dispatchOverride(tool, args) : { tool, args }) },
    ...(isolation ? { appIsolation: isolatedInput(appRegistry, isolation) } : {}),
    ...(approvals ? { approvals } : {}),
    ...(approvalsWebOrigins ? { approvalsWebOrigins, token: "test-bearer" } : {}),
    ...(fakeCron ? { cronScheduler: fakeCron as never } : {}),
    ...(fakeRegistrar ? { routineRegistrar: fakeRegistrar as never } : {}),
    ...(fakeRunner ? { workflowRunner: fakeRunner as never } : {}),
  } satisfies RuntimeHttpServerOptions)
  const label = (id: string) => `${labelOfApp(id)}.localhost:${port}`
  const uninstallIso = installIsolation(isolation ? isolatedInput(appRegistry, isolation) : undefined)
  installRunApps(fakeRunner ? (runId: string) => (fakeRunner!.status as (r: string) => { appId?: string } | undefined)(runId)?.appId : undefined)
  const uninstallRoutines = installRoutines(fakeRegistrar ? { appsOfRoutine: ref => (ref.startsWith(`${RULES}/`) ? [RULES] : []), appsOfJob: id => (id === "job-rules" ? [RULES] : []), routineOfJob: () => undefined, settled: () => true, jobOf: () => undefined } : undefined)
  const uninstall = () => { uninstallIso(); installRunApps(undefined); uninstallRoutines() }
  try {
    return await fn({
      port, usual: `127.0.0.1:${port}`, label, own: id => `http://${label(id)}`,
      call: (path, init = {}) => new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host: init.host ?? `127.0.0.1:${port}`, ...(init.body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(init.body)) } : {}), ...(init.headers ?? {}) } }, res => {
          let body = ""
          res.on("data", c => (body += c))
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
        })
        req.on("error", reject)
        if (init.body !== undefined) req.write(init.body)
        req.end()
      }),
      upgradeBody: (host, path) => new Promise((resolve, reject) => {
        const s = connect(port, "127.0.0.1", () => s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`))
        let got = ""
        s.on("data", d => { got += d.toString() })
        s.on("close", () => resolve(got))
        s.on("error", reject)
        setTimeout(() => { s.destroy() }, 1500)
      }),
      upgrade: (host, path) => new Promise((resolve, reject) => {
        const s = connect(port, "127.0.0.1", () => s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`))
        let got = ""
        s.on("data", d => { got += d.toString() })
        s.on("close", () => resolve(got.split("\r\n")[0] ?? ""))
        s.on("error", reject)
        setTimeout(() => { s.destroy() }, 1500)
      }),
    })
  } finally {
    uninstall()
    await http.stop()
    registry.shutdown()
  }
}

const isolated: IsolationInput = { setting: readIsolationSetting({ isolated: [RULES] }) }
const enc = encodeURIComponent
const tool = (id: string) => `/apps/${enc(id)}/tool-call`
const ui = (id: string) => `/apps/${enc(id)}/ui`
const post = { method: "POST", body: JSON.stringify({ tool: "x", args: {} }) }

describe("nothing set: nothing changes", () => {
  it("the answers are the same, byte for byte, with no setting, an empty one, and a table that names no installed app", async () => {
    const paths: Array<[string, Init?]> = [
      [ui(RULES)], [ui(OTHER)], [tool(OTHER), { ...post }], [tool(RULES), { ...post, headers: { origin: "http://evil.example" } }],
      ["/health"], ["/nope"], ["/apps/%E0%A4%A/ui"], [ui(OTHER), { host: "foo.localhost:1" }], ["/health", { host: "evil.example" }],
    ]
    const run = async (iso: IsolationInput | undefined) => withServer(iso, async rig => {
      const out: Answer[] = []
      for (const [p, i] of paths) { const a = await rig.call(p, i); out.push({ status: a.status, headers: { "content-type": a.headers["content-type"], "access-control-allow-origin": a.headers["access-control-allow-origin"] }, body: p === "/health" ? "" : a.body.replace(/(127\.0\.0\.1|localhost):\d+/g, "$1:PORT").replace(/\b[0-9a-f]{32,}\b/g, "TOKEN") }) }
      return out
    })
    const none = await run(undefined)
    const empty = await run({ setting: readIsolationSetting(undefined) })
    for (let i = 0; i < none.length; i++) expect(empty[i], paths[i]![0]).toEqual(none[i])
    expect(await run({ setting: readIsolationSetting(undefined) })).toEqual(none)
    expect(await run({ setting: readIsolationSetting({ isolated: [] }) })).toEqual(none)
    expect(await run({ setting: readIsolationSetting({ isolated: ["@nobody/installed"] }) })).toEqual(none)
    expect(none.some(a => a.status === 200)).toBe(true)
  })
})

describe("the host of an app served on its own origin", () => {
  it("serves its page and assets route, and nothing else of the daemon", async () => {
    await withServer(isolated, async rig => {
      const page = await rig.call(ui(RULES), { host: rig.label(RULES) })
      expect(page.status).toBe(200)
      expect(page.headers["access-control-allow-origin"]).toBeUndefined()
      for (const p of [ui(OTHER), tool(OTHER), "/mcp", "/approvals", "/sessions", "/health", "/apps", `${tool(RULES)}/x`, `/apps/${enc(RULES)}/ui/../../mcp`, `/apps/${enc(RULES)}/ui/%2e%2e/x`]) {
        const a = await rig.call(p, { host: rig.label(RULES) })
        expect(a.status, p).toBe(403)
        expect(a.body, p).toMatch(/forbidden_isolated_route/)
      }
      expect((await rig.call(`${tool(RULES)}?crossApp=${enc(OTHER)}`, { ...post, host: rig.label(RULES), headers: { origin: rig.own(RULES) } })).status).toBe(403)
    })
  })
  it("a WebSocket upgrade is refused", async () => {
    await withServer(isolated, async rig => {
      expect(await rig.upgrade(rig.label(RULES), "/sessions/x/pty")).toMatch(/403/)
    })
  })
  it("a host that is not in the table, or has another port, is still refused by validateHost", async () => {
    await withServer(isolated, async rig => {
      for (const host of [`other-12345678.localhost:${rig.port}`, `${labelOfApp(RULES)}.localhost:${rig.port + 1}`, `${labelOfApp(RULES)}.localhost`, `${labelOfApp(RULES)}.example.com:${rig.port}`, `x.${labelOfApp(RULES)}.localhost:${rig.port}`]) {
        const a = await rig.call(ui(RULES), { host })
        expect(a.status, host).toBe(403)
        expect(a.body, host).toMatch(/forbidden_host/)
      }
    })
  })
  it("a request that carries a proxy header is not served there", async () => {
    await withServer(isolated, async rig => {
      const a = await rig.call(ui(RULES), { host: rig.label(RULES), headers: { "x-forwarded-for": "1.2.3.4" } })
      expect(a.status).toBe(403)
      expect(a.body).toMatch(/app_isolated_unreachable/)
    })
  })
  it("its tool routes take its own origin as `Origin`, and no other, `null`, or none", async () => {
    await withServer(isolated, async rig => {
      const own = await rig.call(tool(RULES), { ...post, host: rig.label(RULES), headers: { origin: rig.own(RULES) } })
      expect(own.status).toBe(200)
      expect(own.headers["access-control-allow-origin"]).toBeUndefined()
      for (const origin of [`http://127.0.0.1:${rig.port}`, "null", "http://evil.example", rig.own(OTHER), `${rig.own(RULES)}.evil.example`]) {
        const a = await rig.call(tool(RULES), { ...post, host: rig.label(RULES), headers: { origin } })
        expect(a.status, origin).toBe(403)
      }
      expect((await rig.call(tool(RULES), { ...post, host: rig.label(RULES) })).status).toBe(403)
    })
  })
})

describe("the mark of an isolated host needs all three conditions", () => {
  it("the origin of another isolated app, or of this one sent to the other's host, is refused; the same origin on the usual host is refused", async () => {
    await withServer({ setting: readIsolationSetting({ isolated: [RULES, OTHER] }) }, async rig => {
      expect((await rig.call(tool(RULES), { ...post, host: rig.label(RULES), headers: { origin: rig.own(RULES) } })).status).toBe(200)
      expect((await rig.call(tool(OTHER), { ...post, host: rig.label(OTHER), headers: { origin: rig.own(OTHER) } })).status).toBe(200)
      expect((await rig.call(tool(RULES), { ...post, host: rig.label(RULES), headers: { origin: rig.own(OTHER) } })).status).toBe(403)
      expect((await rig.call(tool(OTHER), { ...post, host: rig.label(RULES), headers: { origin: rig.own(RULES) } })).status).toBe(403)
      expect((await rig.call(tool(RULES), { ...post, headers: { origin: rig.own(RULES) } })).status).toBe(403)
      expect((await rig.call(ui(RULES), { host: rig.label(OTHER) })).status).toBe(403)
    })
  })
})

describe("the usual host, for an app served on its own origin", () => {
  it("redirects its page to its own host, keeping the path and the query", async () => {
    await withServer(isolated, async rig => {
      const a = await rig.call(`${ui(RULES)}?x=1`)
      expect(a.status).toBe(302)
      expect(a.headers.location).toBe(`${rig.own(RULES)}${ui(RULES)}?x=1`)
      expect((await rig.call(ui(OTHER))).status).toBe(200)
    })
  })
  it("its tool routes refuse any `Origin` but its own, `null` too, and a simple POST with no pre-flight is refused all the same", async () => {
    await withServer(isolated, async rig => {
      for (const origin of [`http://127.0.0.1:${rig.port}`, "null", "http://evil.example", rig.own(OTHER)]) {
        const a = await rig.call(tool(RULES), { method: "POST", body: "{}", headers: { origin, "content-type": "text/plain" } })
        expect(a.status, origin).toBe(403)
      }
      // Its own origin on the usual host: the origin is not allowlisted anywhere, so the usual guard refuses it.
      expect((await rig.call(tool(RULES), { ...post, headers: { origin: rig.own(RULES) } })).status).toBe(403)
    })
  })
  it("with no `Origin`, only a proven operator is served: not a claim, an anonymous call, a session, a scope or a paired device", async () => {
    await withServer(isolated, async rig => {
      const url = `http://127.0.0.1:${rig.port}${tool(RULES)}`
      const body = post.body
      const proof = operatorCredentialHeaders({ url, method: "POST", body, env: {} })
      const paired = operatorCredentialHeaders({ url, method: "POST", body, env: {}, origin: "paired:01234567" })
      const token = mintSessionToken("sess-a")
      const cases: Array<[string, Record<string, string>, string, number]> = [
        ["operator", proof, tool(RULES), 200],
        ["anonymous", {}, tool(RULES), 403],
        ["claim", {}, `${tool(RULES)}?callerSessionId=sess-a`, 403],
        ["session", { [SESSION_TOKEN_HEADER]: token }, tool(RULES), 403],
        ["paired", paired, tool(RULES), 403],
        ["invalid proof", { "x-agentproto-operator-credential": "garbage" }, tool(RULES), 403],
        ["a proof for another body", operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} }), tool(RULES), 403],
      ]
      for (const [name, headers, path, status] of cases) {
        const a = await rig.call(path, { ...post, headers })
        expect(a.status, name).toBe(status)
        if (status === 403) expect(a.body, name).toMatch(/operator_proof_required/)
      }
    })
  })
  it("from a tunnel or a proxy nothing of it is served, with a clear answer", async () => {
    await withServer(isolated, async rig => {
      for (const p of [ui(RULES), tool(RULES)]) {
        const a = await rig.call(p, { ...(p === tool(RULES) ? post : {}), headers: { "x-forwarded-for": "1.2.3.4" } })
        expect(a.status, p).toBe(403)
        expect(a.body, p).toMatch(/app_isolated_not_here/)
      }
    })
  })
  it("a page navigation from a tunnel gets a short page, not the JSON, with nothing of the app in it", async () => {
    await withServer(isolated, async rig => {
      const tunnel = { "x-forwarded-for": "1.2.3.4", accept: "text/html,application/xhtml+xml" }
      const cases: Array<[string, Init, string]> = [
        ["usual host", { headers: tunnel }, "app_isolated_not_here"],
        ["own host", { host: rig.label(RULES), headers: tunnel }, "app_isolated_unreachable"],
      ]
      for (const [name, init, code] of cases) {
        const a = await rig.call(ui(RULES), init)
        expect(a.status, name).toBe(403)
        expect(a.headers["content-type"], name).toMatch(/^text\/html/)
        expect(a.headers["x-agentproto-refusal"], name).toBe(code)
        expect(a.headers["cache-control"], name).toBe("no-store")
        expect(a.headers["x-content-type-options"], name).toBe("nosniff")
        expect(String(a.headers["content-security-policy"]), name).toMatch(/default-src 'none'/)
        expect(String(a.headers["content-security-policy"]), name).not.toMatch(/script-src|unsafe-eval/)
        expect(a.body, name).toMatch(/This app opens on your Mac/)
        expect(a.body, name).not.toMatch(/<script/i)
        for (const secret of [RULES, "rules-desk", "acme", labelOfApp(RULES), "/apps/", "ui", String(rig.port)]) expect(a.body.toLowerCase().includes(secret.toLowerCase()) && secret !== "ui", `${name}: ${secret}`).toBe(false)
      }
      const head = await rig.call(ui(RULES), { method: "HEAD", headers: tunnel })
      expect(head.status).toBe(403)
      expect(head.body).toBe("")
    })
  })
  it("anything but a page navigation from a tunnel keeps the JSON refusal", async () => {
    await withServer(isolated, async rig => {
      const via = { "x-forwarded-for": "1.2.3.4" }
      const cases: Array<[string, string, Init, string]> = [
        ["tool-call", tool(RULES), { ...post, headers: { ...via, accept: "text/html" } }, "app_isolated_not_here"],
        ["tool-call GET", tool(RULES), { headers: { ...via, accept: "text/html" } }, "app_isolated_not_here"],
        ["POST page", ui(RULES), { ...post, headers: { ...via, accept: "text/html" } }, "app_isolated_not_here"],
        ["json GET", ui(RULES), { headers: { ...via, accept: "application/json" } }, "app_isolated_not_here"],
        ["no accept", ui(RULES), { headers: via }, "app_isolated_not_here"],
        ["asset", `${ui(RULES)}/assets/app.js`, { headers: { ...via, accept: "text/html" } }, "app_isolated_not_here"],
        ["own host json", ui(RULES), { host: rig.label(RULES), headers: { ...via, accept: "application/json" } }, "app_isolated_unreachable"],
      ]
      for (const [name, path, init, code] of cases) {
        const a = await rig.call(path, init)
        expect(a.status, name).toBe(403)
        expect(a.headers["content-type"], name).toBe("application/json")
        expect(JSON.parse(a.body).error, name).toBe(code)
      }
    })
  })
  it("on the Mac directly a page navigation still redirects to the own host", async () => {
    await withServer(isolated, async rig => {
      const a = await rig.call(ui(RULES), { headers: { accept: "text/html" } })
      expect(a.status).toBe(302)
      expect(String(a.headers.location)).toContain(`${labelOfApp(RULES)}.localhost:${rig.port}`)
    })
  })
  it("a built-in app marked as requiring it is never served here, whatever the setting says", async () => {
    for (const setting of [readIsolationSetting(undefined), readIsolationSetting({ isolated: "nope" }), readIsolationSetting({ isolated: [OTHER] })]) {
      await withServer({ setting, required: [RULES] }, async rig => {
        const a = await rig.call(ui(RULES))
        expect([302, 503]).toContain(a.status)
        expect(a.status === 302 ? a.headers.location : a.body).toMatch(a.status === 302 ? /localhost/ : /apps_isolated_setting_invalid/)
        expect([403, 503]).toContain((await rig.call(ui(RULES), { headers: { "x-forwarded-for": "1.2.3.4" } })).status)
      })
    }
  })
})

describe("a setting that is wrong closes the apps, not the daemon", () => {
  it("every page and tool route of an app answers 503 naming the setting; the rest of the daemon answers", async () => {
    for (const bad of [{ isolated: "x" }, { isolated: [1] }, { isolated: ["not an id"] }, { isolated: [{}] }]) {
      await withServer({ setting: readIsolationSetting(bad) }, async rig => {
        for (const [p, i] of [[ui(OTHER)], [ui(RULES)], [tool(OTHER), post], [tool(RULES), post]] as Array<[string, Init?]>) {
          const a = await rig.call(p, i)
          expect(a.status, JSON.stringify(bad) + p).toBe(503)
          expect(a.body).toMatch(/apps\.isolated/)
        }
        expect((await rig.call("/health")).status).toBe(200)
      })
    }
  })
  it("two ids with one label are refused", () => {
    expect(readIsolationSetting({ isolated: [RULES, RULES] })).toMatchObject({ state: "ok", ids: [RULES] })
    expect(labelOfApp("@a/b-c")).not.toBe(labelOfApp("@a-b/c"))
  })
})

describe("the page of an app served on its own origin", () => {
  it("may be framed by an editor webview only: no web origin, none of the daemon's other origins", async () => {
    await withServer(isolated, async rig => {
      const own = await rig.call(ui(RULES), { host: rig.label(RULES) })
      const csp = String(own.headers["content-security-policy"])
      expect(csp).toContain("frame-ancestors 'self'")
      expect(csp).toContain("vscode-webview:")
      expect(csp).not.toMatch(/https?:/)
      const usual = await rig.call(ui(OTHER))
      expect(String(usual.headers["content-security-policy"])).toMatch(/https:\/\/web\.telegram\.org/)
    })
  })
})

describe("the origin of an app can neither sign a decision nor be allowlisted", () => {
  it("the same origin on the routes that take an allowlist is refused", async () => {
    await withServer(isolated, async rig => {
      for (const p of ["/sessions", "/permissions", "/approvals"]) {
        const a = await rig.call(p, { headers: { origin: rig.own(RULES) } })
        expect([401, 403, 404], p).toContain(a.status)
        expect(a.headers["access-control-allow-origin"], p).not.toBe(rig.own(RULES))
        expect(a.headers["access-control-allow-credentials"], p).toBeUndefined()
      }
    })
  })
})

describe("review: what the edge does not recognise is refused, never let through", () => {
  const under = (id: string, rest: string) => `/apps/${enc(id)}${rest}`
  it("a path under an isolated app that is not explicitly permitted is refused on the usual host", async () => {
    await withServer(isolated, async rig => {
      for (const [method, rest] of [["GET", "/ui/%2e%2e/x"], ["GET", "/ui/../x"], ["GET", "/manifest.webmanifest/x"], ["GET", ""], ["GET", "/"], ["POST", "/apply"], ["DELETE", "/apply"], ["GET", "/whatever"], ["POST", "/operator-session"], ["GET", "/ui/assets/%2f"]] as const) {
        const a = await rig.call(under(RULES, rest), { method, ...(method === "POST" ? { body: "{}" } : {}) })
        expect(a.status, `${method} ${rest}`).toBe(403)
        expect(a.body, rest).toMatch(/forbidden_isolated_route/)
      }
      expect((await rig.call(`/apps/${RULES}`)).status).toBe(403)
      expect((await rig.call(`/apps/${RULES}/ui/%2e%2e/x`)).status).toBe(403)
    })
  })
  it("the same reading as the server's: `/apps/@acme/ui/tool-call` is the tool of the app `@acme/ui`, not the page of an app `@acme`", async () => {
    await withServer({ setting: readIsolationSetting({ isolated: ["@acme/ui"] }) }, async rig => {
      for (const p of ["/apps/@acme/ui/tool-call", `/apps/${enc("@acme/ui")}/tool-call`]) {
        const a = await rig.call(p, post)
        expect(a.status, p).toBe(403)
        expect(a.body, p).toMatch(/operator_proof_required/)
      }
      for (const p of ["/apps/@acme/ui/ui", "/apps/@acme/ui/ui/"]) expect((await rig.call(p)).status, p).toBe(302)
      expect((await rig.call("/apps/@acme/ui/ui/tool-call")).status).toBe(403)
      expect((await rig.call("/apps/@acme/ui/icons/x.png")).status).toBe(302)
    }, ["@acme/ui", OTHER])
  })
  it("an old name of an installed app is the app: the setting and the request are compared once resolved", async () => {
    const NEW = "@agentproto/session-chat"
    const OLD = "@agentik/session-chat"
    for (const listed of [NEW, OLD]) {
      await withServer({ setting: readIsolationSetting({ isolated: [listed] }) }, async rig => {
        for (const id of [NEW, OLD]) {
          const page = await rig.call(ui(id))
          expect(page.status, `${listed} page ${id}`).toBe(302)
          const call = await rig.call(tool(id), { ...post, headers: { origin: "http://evil.example" } })
          expect(call.status, `${listed} tool ${id}`).toBe(403)
          expect(call.body).toMatch(/forbidden_origin/)
        }
      }, [NEW, OTHER])
    }
  })
  it("`?crossApp=<isolated app>` on the route of another app is refused, on both hosts", async () => {
    await withServer(isolated, async rig => {
      for (const origin of ["http://evil.example", `http://127.0.0.1:${rig.port}`]) {
        const a = await rig.call(`${tool(OTHER)}?crossApp=${enc(RULES)}`, { ...post, headers: { origin } })
        expect(a.status, origin).toBe(403)
      }
      const noOrigin = await rig.call(`${tool(OTHER)}?crossApp=${enc(RULES)}`, post)
      expect(noOrigin.status).toBe(403)
      expect(noOrigin.body).toMatch(/forbidden_isolated_route/)
      expect((await rig.call(`${tool(OTHER)}?crossApp=${enc(OTHER)}`, post)).body).not.toMatch(/forbidden_isolated_route/)
    })
  })
  it("a GET of data on the isolated host is accepted with no `Origin` only when the browser says it is same-origin", async () => {
    await withServer(isolated, async rig => {
      const blob = `/apps/${enc(RULES)}/external-blob`
      const refused: Array<Record<string, string>> = [{}, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }]
      for (const headers of refused) {
        const a = await rig.call(blob, { host: rig.label(RULES), headers })
        expect(a.status, JSON.stringify(headers)).toBe(403)
      }
      const ok = await rig.call(blob, { host: rig.label(RULES), headers: { "sec-fetch-site": "same-origin" } })
      expect(ok.body).not.toMatch(/forbidden_origin|forbidden_isolated_route/)
      expect(ok.status).not.toBe(403)
    })
  })
})

describe("review: the listener's real port", () => {
  it("the host of an app is its own when it names the port the request arrived on, not the configured one", () => {
    const answers: Array<{ status: number; body: string }> = []
    const res = { s: 0, writeHead(this: { s: number }, s: number) { this.s = s }, end(this: { s: number }, b: string) { answers.push({ status: this.s, body: b }) } } as never
    const mk = (host: string) => ({ method: "GET", url: `/apps/${enc(RULES)}/ui`, headers: { host }, socket: { remoteAddress: "127.0.0.1", localPort: 41234 } }) as never
    const sandbox = { classifyHost: () => null, isSandboxRequest: () => false } as never
    const input: IsolationInput = { setting: readIsolationSetting({ isolated: [RULES] }) }
    expect(serveEdge(mk(`${labelOfApp(RULES)}.localhost:41234`), res, sandbox, input)).toBe(false)
    expect(answers).toEqual([])
    expect(serveEdge(mk(`${labelOfApp(RULES)}.localhost:0`), res, sandbox, input)).toBe(false)
    expect(answers).toEqual([]) // not ours: validateHost refuses it
  })
})

describe("review: the list daemon_health shows", () => {
  it("is the edge's own list: the listed apps and the required ones", () => {
    const input = isolationInputOf({ getApp: () => undefined }, { setting: { state: "ok", ids: [RULES] }, required: ["@acme/panel"] })
    expect([...isolatedIdsOf(input)].sort()).toEqual([RULES, "@acme/panel"].sort())
    expect(isolatedIdsOf({ setting: { state: "invalid", reason: "x" }, required: ["@acme/panel"] })).toEqual(["@acme/panel"])
  })
})

describe("review 3890: the redirect is built from the path that was read, never rewritten from the URL", () => {
  const cases: Array<[string, string, string]> = [
    ["@acme/ui", "/apps/@acme/ui/ui", "/apps/%40acme%2Fui/ui"],
    ["@acme/ui", "/apps/@acme/ui/ui/settings?x=1", "/apps/%40acme%2Fui/ui/settings?x=1"],
    ["@acme/ui", "/apps/%40acme%2Fui/ui", "/apps/%40acme%2Fui/ui"],
    ["@acme/icons", "/apps/@acme/icons/ui", "/apps/%40acme%2Ficons/ui"],
    ["@acme/icons", "/apps/@acme/icons/icons/192.png", "/apps/%40acme%2Ficons/icons/192.png"],
    ["@agentproto/session-chat", "/apps/@agentik/session-chat/ui?a=1&b=2", "/apps/%40agentproto%2Fsession-chat/ui?a=1&b=2"],
  ]
  for (const [id, requested, expected] of cases) {
    it(`${requested} -> ${expected}`, async () => {
      await withServer({ setting: readIsolationSetting({ isolated: [id] }) }, async rig => {
        const a = await rig.call(requested)
        expect(a.status).toBe(302)
        expect(a.headers.location).toBe(`${rig.own(id)}${expected}`)
        const followed = await rig.call(expected, { host: rig.label(id) })
        // The icon file of this test app does not exist: the route answers its own 404, which is not the edge's refusal.
        if (expected.includes("/icons/")) expect([403, 302]).not.toContain(followed.status)
        else expect(followed.status, followed.body).toBe(200)
      }, [id, OTHER])
    })
  }
})

describe("review 3890: a WebSocket to the host of an app has its own refusal", () => {
  it("the app's host says forbidden_isolated_route; a sandbox host keeps forbidden_sandbox_origin", async () => {
    await withServer(isolated, async rig => {
      const a = await rig.upgrade(rig.label(RULES), "/sessions/x/pty")
      expect(a).toMatch(/403/)
      expect(await rig.upgradeBody(rig.label(RULES), "/sessions/x/pty")).toMatch(/forbidden_isolated_route/)
      expect(await rig.upgradeBody("abc123.sandbox.localhost:" + rig.port, "/sessions/x/pty")).toMatch(/forbidden_sandbox_origin/)
    })
  })
})

describe("other doors: an app served on its own origin is not reached through /d/ or A2A", () => {
  it("`/d/<fingerprint>/apps/<isolated app>/…` is never served: page, tool route and external blob", async () => {
    await withServer(isolated, async rig => {
      for (const path of [`/d/abc${ui(RULES)}`, `/d/abc${tool(RULES)}`, `/d/abc/apps/${enc(RULES)}/external-blob`, `/d/abc/x${ui(RULES)}`]) {
        for (const init of [{} as Init, post as Init, { ...post, headers: { origin: "http://evil.example" } } as Init]) {
          const a = await rig.call(path, init)
          expect([200, 302], `${path} ${JSON.stringify(init.headers ?? {})}`).not.toContain(a.status)
        }
      }
      expect((await rig.call(`/d/abc${ui(OTHER)}`)).status).not.toBe(403)
    })
  })
  it("an A2A task for it is refused from a page, and from nowhere without a proof; its card stays readable", async () => {
    await withServer(isolated, async rig => {
      const rpc = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params: {} }) }
      for (const headers of [{ origin: "http://evil.example" }, { origin: rig.own(OTHER) }, {}] as Array<Record<string, string>>) {
        const a = await rig.call(`/a2a/apps/${enc(RULES)}`, { ...rpc, headers })
        expect(a.status, JSON.stringify(headers)).toBe(403)
      }
      const card = await rig.call(`/a2a/apps/${enc(RULES)}/.well-known/agent-card.json`)
      expect(card.status).not.toBe(403)
    })
  })
})

describe("other doors: the remaining routes under /apps/ of an app served on its own origin", () => {
  it("apply, operator-session, and an unknown route are refused on the usual host for every method, and on its own host", async () => {
    await withServer(isolated, async rig => {
      for (const route of ["apply", "operator-session", "state", "whatever/else"]) {
        for (const method of ["GET", "POST", "DELETE"]) {
          for (const host of [undefined, rig.label(RULES)]) {
            const a = await rig.call(`/apps/${enc(RULES)}/${route}`, { method, ...(host ? { host } : {}), headers: method === "GET" ? {} : { "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) })
            expect(a.status, `${method} ${route} ${host ?? "usual"}`).toBe(403)
            expect(a.body).toMatch(/forbidden_isolated_route/)
          }
        }
      }
    })
  })
  it("a signed link of the app on the usual host, even one that came through a proxy, serves nothing", async () => {
    await withServer(isolated, async rig => {
      for (const headers of [{ "x-forwarded-for": "203.0.113.5" }, { forwarded: "for=203.0.113.5" }] as Array<Record<string, string>>) {
        const a = await rig.call(`${ui(RULES)}?link=abc`, { headers })
        expect(a.status, JSON.stringify(headers)).toBe(403)
        const b = await rig.call(`/apps/${enc(RULES)}/link-auth`, { ...post, headers })
        expect(b.status).toBe(403)
      }
    })
  })
})

describe("other doors: a tool named through the route of another app reaches the same wrapper, and is refused before it has any effect", () => {
  it("app_tool_call, app_call, app_data_read, an exposed tool of the isolated app and workflow_start", async () => {
    const effects: string[] = []
    const handlers = new Map<string, (a: unknown, extra: unknown) => unknown>()
    const wrapped = withReservedActCounting({ tool: (name: string, _d: string, h: (a: unknown, e: unknown) => unknown) => { handlers.set(name, h) } } as never) as unknown as { tool: (n: string, d: string, h: (a: unknown, e: unknown) => unknown) => void }
    for (const name of ["app_tool_call", "app_call", "app_data_read", "bureau_screenshot", "workflow_start"]) wrapped.tool(name, "d", async () => { effects.push(name); return { content: [{ type: "text", text: "done" }] } })
    dispatchOverride = async (tool, args) => handlers.get(tool)!(args, {})
    try {
      await withServer(isolated, async rig => {
        const args: Record<string, Record<string, unknown>> = {
          app_tool_call: { appId: RULES, tool: "x" }, app_call: { appId: RULES, tool: "x" }, app_data_read: { appId: RULES, path: "x" },
          workflow_start: { appId: RULES, workflowId: "w", stages: [{ steps: [{ id: "s" }] }] },
        }
        for (const tool of Object.keys(args)) {
          const a = await rig.call(tool_(OTHER), { method: "POST", body: JSON.stringify({ tool, args: args[tool] }), headers: { origin: `http://127.0.0.1:${rig.port}` } })
          // The meta-call of one app's route that names another app is turned down by the route itself, before the wrapper.
          if (tool === "app_tool_call") expect([400, 403], tool).toContain(a.status)
          else expect(a.body, `${tool}: ${a.status}`).toMatch(/app_isolated|may only address its own|not in the app|allowlist|isError|error/i)
          expect(a.body, tool).not.toMatch(/\bdone\b/)
        }
        for (const inner of ["app_data_read", "app_call", "workflow_start"]) {
          const a = await rig.call(tool_(OTHER), { method: "POST", body: JSON.stringify({ tool: "app_tool_call", args: { appId: OTHER, tool: inner, args: args[inner] ?? {} } }), headers: { origin: `http://127.0.0.1:${rig.port}` } })
          expect(a.body, `grouped ${inner}: ${a.status}`).not.toMatch(/\bdone\b/)
        }
        expect(effects).toEqual([])
        // Not isolated: the same calls on another app reach the tool.
        const ok = await rig.call(tool_(OTHER), { method: "POST", body: JSON.stringify({ tool: "app_data_read", args: { appId: OTHER, path: "x" } }), headers: { origin: `http://127.0.0.1:${rig.port}` } })
        expect(ok.body).not.toMatch(/app_isolated/)
      })
    } finally { dispatchOverride = undefined }
  })
})
const tool_ = (id: string) => `/apps/${encodeURIComponent(id)}/tool-call`

describe("the /workflows routes judge the app a run belongs to, like the tools of the same name", () => {
  const runs: Record<string, { runId: string; appId?: string; workflowId: string; status: string }> = {
    r1: { runId: "r1", appId: RULES, workflowId: "w", status: "running" },
    r2: { runId: "r2", appId: OTHER, workflowId: "w", status: "running" },
    r3: { runId: "r3", workflowId: "w", status: "running" },
  }
  const effects: string[] = []
  const withRunner = async (fn: (rig: Rig) => Promise<void>): Promise<void> => {
    effects.length = 0
    fakeRunner = {
      list: () => Object.values(runs), status: (id: string) => runs[id],
      cancel: (id: string) => { effects.push(`cancel ${id}`) }, resolve: (id: string) => { effects.push(`resolve ${id}`) },
      start: async (i: { workflowId: string }) => { effects.push(`start ${i.workflowId}`); return { runId: "new", ...i, status: "running" } },
    }
    try { await withServer(isolated, fn) } finally { fakeRunner = undefined }
  }
  const resolveBody = JSON.stringify({ stageIndex: 0, stepIndex: 0, response: "x" })
  const startBody = JSON.stringify({ workflowId: "w", appId: RULES, stages: [{ steps: [{ id: "s" }] }] })
  it("a page, a session, and an unproven call do not read, cancel, resolve or start for an isolated app; nothing happens", async () => {
    await withRunner(async rig => {
      const token = mintSessionToken("sess-a")
      for (const headers of [{ origin: `http://127.0.0.1:${rig.port}` }, { origin: rig.own(OTHER) }, {}, { [SESSION_TOKEN_HEADER]: token, origin: `http://127.0.0.1:${rig.port}` }] as Array<Record<string, string>>) {
        const label = JSON.stringify(headers)
        const get = await rig.call("/workflows/r1", { headers })
        const cancel = await rig.call("/workflows/r1/cancel", { method: "POST", body: "{}", headers })
        const resolve = await rig.call("/workflows/r1/escalation/resolve", { method: "POST", body: resolveBody, headers })
        if (headers.origin !== undefined) {
          for (const a of [cancel, resolve]) { expect(a.status, label).toBe(403) }
          // Either the browser-origin guard in front of the route, or the door: a page reads nothing.
          expect(get.status, label).toBe(403)
          expect(get.body, label).toMatch(/app_isolated|forbidden_origin/)
        }
        expect(get.body, label).not.toMatch(/"runId":"r1"/)
      }
      expect(effects).toEqual([])
    })
  })
  it("with no request proof at all, the routes of an isolated app's run are refused (nothing read, nothing changed)", async () => {
    await withRunner(async rig => {
      const a = await rig.call("/workflows/r1")
      const b = await rig.call("/workflows/r1/cancel", { method: "POST", body: "{}" })
      for (const x of [a, b]) {
        // Either an upstream guard turned it down, or the door did: in neither case is the run read or cancelled.
        expect([401, 403]).toContain(x.status)
      }
      expect(effects).toEqual([])
    })
  })
  it("a proven operator without an Origin reaches the run", async () => {
    await withRunner(async rig => {
      const url = `http://127.0.0.1:${rig.port}/workflows/r1/cancel`
      const proof = operatorCredentialHeaders({ url, method: "POST", body: "{}", env: {} })
      const a = await rig.call("/workflows/r1/cancel", { method: "POST", body: "{}", headers: proof })
      expect(a.status, a.body).toBe(200)
      expect(effects).toEqual(["cancel r1"])
    })
  })
  it("POST /workflows judges the app that owns the workflow id, and ignores `appId` in the body", async () => {
    await withRunner(async rig => {
      const own = JSON.stringify({ workflowId: "wf-rules", stages: [{ steps: [{ id: "s" }] }] })
      for (const headers of [{ origin: "http://evil.example" }, {}, { origin: `http://127.0.0.1:${rig.port}` }, { origin: rig.own(OTHER) }] as Array<Record<string, string>>) {
        const a = await rig.call("/workflows", { method: "POST", body: own, headers })
        expect(a.status, JSON.stringify(headers)).toBe(403)
      }
      // A body that names the app but whose workflow id belongs to no isolated app is not judged on `appId`: it is not forwarded either.
      const plain = await rig.call("/workflows", { method: "POST", body: JSON.stringify({ workflowId: "plain", appId: RULES, stages: [{ steps: [{ id: "s" }] }] }) })
      expect(plain.status).toBe(201)
      expect(plain.body).not.toMatch(/appId/)
      expect(effects).toEqual(["start plain"])
    })
  })
  it("a run of a non-isolated app, and a run of no app, are unchanged", async () => {
    await withRunner(async rig => {
      const origin = { origin: "http://127.0.0.1:" + rig.port }
      for (const id of ["r2", "r3"]) {
        const get = await rig.call(`/workflows/${id}`, { headers: origin })
        expect(get.body, id).not.toMatch(/app_isolated/)
      }
    })
  })
  it("GET /workflows leaves out the runs of an isolated app for a caller that may not reach it, and keeps them for an operator", async () => {
    await withRunner(async rig => {
      const a = await rig.call("/workflows", { headers: { origin: "http://127.0.0.1:" + rig.port } })
      expect(a.status, a.body).toBe(200)
      const ids = (JSON.parse(a.body).runs as Array<{ runId: string }>).map(r => r.runId)
      expect(ids).not.toContain("r1")
      expect(ids).toEqual(expect.arrayContaining(["r2", "r3"]))
      const url = `http://127.0.0.1:${rig.port}/workflows`
      const proof = operatorCredentialHeaders({ url, method: "GET", env: {} })
      const b = await rig.call("/workflows", { headers: proof })
      expect(b.status).toBe(200)
      expect((JSON.parse(b.body).runs as Array<{ runId: string }>).map(r => r.runId)).toContain("r1")
    })
  })
})

describe("POST /approvals that names an app is judged like approval_request", () => {
  it("a page cannot open a request in the name of an isolated app; an unnamed or non-isolated one is unchanged", async () => {
    approvals = createApprovalsEngine({ homeDir: join(dir, "home"), sessionEvents: createSessionEventBus() })
    try {
      await withServer(isolated, async rig => {
        const open = (extra: Record<string, unknown>, headers: Record<string, string>) => rig.call("/approvals", { method: "POST", body: JSON.stringify({ kind: "k", title: "t", payload: { n: 1 }, ...extra }), headers })
        const page = { origin: `http://127.0.0.1:${rig.port}` }
        expect((await open({ appId: RULES }, page)).status).toBe(403)
        expect((await open({ appId: RULES }, {})).status).toBe(403)
        expect(approvals!.list().length).toBe(0)
        const ok = await open({ appId: OTHER }, page)
        expect(ok.body).not.toMatch(/app_isolated/)
      })
    } finally { approvals!.dispose(); approvals = undefined }
  })
})

describe("a request of an isolated app keeps its place in /approvals and loses its content for a reader that cannot reach the app", () => {
  const LISTED = "https://panel.example"
  let engines = 0
  const withApprovals = async (isolation: IsolationInput | undefined, fn: (rig: Rig, ids: { mine: string; other: string; none: string }) => Promise<void>): Promise<void> => {
    approvals = createApprovalsEngine({ homeDir: join(dir, `approvals-${++engines}`), sessionEvents: createSessionEventBus() })
    approvalsWebOrigins = [LISTED]
    try {
      const make = (extra: Record<string, unknown>) => approvals!.request({ kind: "k", title: "SECRET-TITLE", preview: { summary: "SECRET-PREVIEW" }, payload: { n: "SECRET-PAYLOAD" }, ...extra } as never, { operator: true }).id
      const ids = { mine: make({ appId: RULES }), other: make({ appId: OTHER }), none: make({}) }
      await withServer(isolation, rig => fn(rig, ids))
    } finally { approvals!.dispose(); approvals = undefined; approvalsWebOrigins = undefined }
  }
  const KEPT = ["id", "appId", "status", "kind", "category", "requestedAt", "expiresAt", "consumedAt", "cancelledAt", "withheld"]
  it("the list and the inbox keep the request, with a closed set of fields and a stable marker; the others are whole", async () => {
    await withApprovals(isolated, async (rig, ids) => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      const list = await rig.call("/approvals", { headers: page })
      expect(list.status, list.body).toBe(200)
      const rows = JSON.parse(list.body).approvals as Array<Record<string, unknown>>
      expect(rows.map(r => r.id).sort()).toEqual(Object.values(ids).sort())
      const mine = rows.find(r => r.id === ids.mine)!
      expect(Object.keys(mine).every(k => KEPT.includes(k)), JSON.stringify(Object.keys(mine))).toBe(true)
      expect(mine.withheld).toBe("app_isolated")
      expect(list.body.match(/SECRET-/g)?.length).toBe(4) // title and preview of the two requests that are not the app's, whole
      expect(rows.find(r => r.id === ids.other)!.title).toBe("SECRET-TITLE")
      const inbox = await rig.call("/approvals/inbox", { headers: page })
      expect(inbox.status, inbox.body).toBe(200)
      expect(inbox.body).toContain(ids.mine)
      expect(inbox.body.match(/SECRET-TITLE|SECRET-PAYLOAD|SECRET-PREVIEW/g)?.length ?? 0).toBeGreaterThan(0)
      expect(JSON.stringify((JSON.parse(inbox.body) as unknown))).not.toMatch(new RegExp(`${ids.mine}[^}]*SECRET`))
    })
  })
  it("one request and its wait are withheld, its files are refused, and a filter on a withheld field cannot tell what it holds", async () => {
    await withApprovals(isolated, async (rig, ids) => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      const one = await rig.call(`/approvals/${ids.mine}`, { headers: page })
      expect(one.status).toBe(200)
      expect(one.body).not.toMatch(/SECRET/)
      expect(JSON.parse(one.body).withheld).toBe("app_isolated")
      expect((await rig.call(`/approvals/${ids.mine}/wait?timeoutMs=1`, { headers: page })).body).not.toMatch(/SECRET/)
      const files = await rig.call(`/approvals/${ids.mine}/attachments`, { headers: page })
      expect(files.status).toBe(403)
      expect(files.body).toMatch(/app_isolated/)
      expect((await rig.call(`/approvals/${ids.other}`, { headers: page })).body).toMatch(/SECRET-TITLE/)
      // `session` is a withheld field: the request is matched on what it keeps, so a guess and a miss answer alike.
      const guess = JSON.parse((await rig.call("/approvals?session=sess-that-is-not-there", { headers: page })).body).approvals as Array<{ id: string }>
      const miss = JSON.parse((await rig.call("/approvals?session=another-miss", { headers: page })).body).approvals as Array<{ id: string }>
      expect(guess.map(r => r.id)).toEqual(miss.map(r => r.id))
      expect(guess.map(r => r.id)).toContain(ids.mine)
      expect(guess.map(r => r.id)).not.toContain(ids.other)
    })
  })
  it("a state filter returns a withheld request only when the state its kept fields give is the one asked for", async () => {
    await withApprovals(isolated, async (rig, ids) => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      const idsOf = async (q: string) => (JSON.parse((await rig.call(`/approvals${q}`, { headers: page })).body).approvals as Array<{ id: string }>).map(r => r.id)
      expect(await idsOf("?state=pending")).toContain(ids.mine)
      expect(await idsOf("?state=granted")).not.toContain(ids.mine)
      expect(await idsOf("?state=cancelled")).not.toContain(ids.mine)
    })
  })
  it("the ETag follows the answer as it is rendered, not the stored records", async () => {
    await withApprovals(isolated, async rig => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      const a = await rig.call("/approvals", { headers: page })
      const url = `http://127.0.0.1:${rig.port}/approvals`
      const b = await rig.call("/approvals", { headers: operatorCredentialHeaders({ url, method: "GET", env: {} }) })
      expect(a.headers.etag).toBeDefined()
      expect(a.headers.etag).not.toEqual(b.headers.etag)
    })
  })
  it("a proven operator, a proven session and the person who holds the web_click proof see the content", async () => {
    await withApprovals(isolated, async (rig, ids) => {
      const url = `http://127.0.0.1:${rig.port}/approvals/${ids.mine}`
      const op = await rig.call(`/approvals/${ids.mine}`, { headers: operatorCredentialHeaders({ url, method: "GET", env: {} }) })
      expect(op.body, "operator").toMatch(/SECRET-TITLE/)
      const session = await rig.call(`/approvals/${ids.mine}`, { headers: { [SESSION_TOKEN_HEADER]: mintSessionToken("sess-a") } })
      expect(session.body, "session").toMatch(/SECRET-TITLE/)
      const person = await rig.call(`/approvals/${ids.mine}`, { headers: { origin: LISTED, authorization: "Bearer test-bearer" } })
      expect(person.body, "person").toMatch(/SECRET-TITLE/)
      // The origin alone, or the token alone, is not that proof.
      expect((await rig.call(`/approvals/${ids.mine}`, { headers: { origin: LISTED } })).body).not.toMatch(/SECRET-TITLE/)
      expect((await rig.call(`/approvals/${ids.mine}`, { headers: { origin: "https://other.example", authorization: "Bearer test-bearer" } })).body).not.toMatch(/SECRET-TITLE/)
    })
  })
  it("a decision, a consume and a cancel answer with the same view", async () => {
    await withApprovals(isolated, async (rig, ids) => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      for (const [path, body] of [[`/approvals/${ids.mine}/cancel`, "{}"], [`/approvals/${ids.mine}/consume`, JSON.stringify({ payload: { n: "SECRET-PAYLOAD" } })]] as const) {
        const a = await rig.call(path, { method: "POST", body, headers: page })
        expect(a.status, path).toBe(403)
        expect(a.body, path).toMatch(/app_isolated/)
        expect(a.body, path).not.toMatch(/SECRET/)
      }
      // Nothing was changed, and the requests of the other apps are still served.
      expect(approvals!.get(ids.mine)?.status).toBe("pending")
      expect((await rig.call(`/approvals/${ids.other}/cancel`, { method: "POST", body: "{}", headers: page })).status).toBe(200)
      expect(approvals!.get(ids.other)?.status).toBe("cancelled")
    })
  })
  it("with no app isolated every answer is what it was", async () => {
    const answers: string[] = []
    for (const iso of [undefined, { setting: readIsolationSetting({ isolated: [] }) }] as Array<IsolationInput | undefined>) {
      await withApprovals(iso, async (rig, ids) => {
        const page = { origin: `http://127.0.0.1:${rig.port}` }
        const norm = (t: string) => t.replace(/"[A-Za-z]*(?:At|ts)":"[^"]+"/g, "T").replace(/(?:appr|apr)[_-]?[0-9a-f-]{8,}|"(?:requestedAt|expiresAt|ts)":"[^"]+"|[0-9a-f]{16,}/g, "X")
        const list = await rig.call("/approvals", { headers: page })
        const one = await rig.call(`/approvals/${ids.mine}`, { headers: page })
        answers.push(norm(list.body) + norm(one.body))
        expect(list.body).toMatch(/SECRET-TITLE/)
        expect(one.body).not.toMatch(/withheld/)
      })
    }
        expect(answers[1]).toEqual(answers[0])
  })
})

describe("the routine and cron routes follow the app a routine or a job was made for", () => {
  const effects: string[] = []
  const withAutomation = async (fn: (rig: Rig) => Promise<void>): Promise<void> => {
    effects.length = 0
    const job = { id: "job-rules", schedule: "0 4 * * *", recurring: true, action: { kind: "tool", tool: "x", inputs: {} }, active: true, createdAt: "2026-01-01T00:00:00Z" }
    fakeCron = {
      list: () => [job], get: (id: string) => (id === "job-rules" ? job : undefined), runState: () => ({ running: false }), runs: () => ({ runs: [] }),
      update: async (id: string) => { effects.push(`update ${id}`); return job }, delete: (id: string) => { effects.push(`delete ${id}`) },
      run: async (id: string) => { effects.push(`run ${id}`); return { fired: true } }, shutdown() {},
    }
    fakeRegistrar = {
      list: () => [], reconcile: async () => ({ registered: [], skipped: [], removed: [], errors: [] }), trigger: async () => ({ ok: true, summary: "x" }),
      setAppRoutineEnabled: async (ref: string) => { effects.push(`enable ${ref}`); return { registered: [], skipped: [], removed: [], errors: [] } },
      eventBindings: () => [], settled: () => true, appsOfRoutine: () => [], appsOfJob: () => [], routineOfJob: () => undefined, actingApp: () => undefined,
    }
    try { await withServer(isolated, fn) } finally { fakeCron = undefined; fakeRegistrar = undefined }
  }
  it("a page cannot switch on the app's routine, nor change or delete its job; the other jobs and routines, and a proven operator, are served", async () => {
    await withAutomation(async rig => {
      const page = { origin: `http://127.0.0.1:${rig.port}` }
      const enable = `/routine-defs/${enc(`${RULES}/nightly`)}/enabled`
      for (const headers of [page, {}] as Array<Record<string, string>>) {
        for (const a of [await rig.call(enable, { method: "POST", body: JSON.stringify({ enabled: true }), headers }), await rig.call("/cron/job-rules", { method: "PATCH", body: JSON.stringify({ active: true }), headers }), await rig.call("/cron/job-rules", { method: "DELETE", headers })]) {
          expect(a.status, JSON.stringify(headers)).toBe(403)
          if (headers.origin !== undefined) expect(a.body).toMatch(/app_isolated/)
        }
      }
      expect(effects).toEqual([])
      expect((await rig.call(`/routine-defs/${enc(`${OTHER}/nightly`)}/enabled`, { method: "POST", body: JSON.stringify({ enabled: true }), headers: page })).status).toBe(200)
      const url = `http://127.0.0.1:${rig.port}/cron/job-rules`
      const body = JSON.stringify({ active: true })
      const op = await rig.call("/cron/job-rules", { method: "PATCH", body, headers: operatorCredentialHeaders({ url, method: "PATCH", body, env: {} }) })
      expect(op.status, op.body).toBe(200)
      expect(effects).toEqual([`enable ${OTHER}/nightly`, "update job-rules"])
    })
  })
})

describe("the reads a required panel declares are the only thing served on its host outside /apps/<id>/", () => {
  const PANEL = "@acme/panel-desk"
  const INBOX = "/approvals/inbox"
  const same = { "sec-fetch-site": "same-origin" }
  const withPanel = (ids: unknown, extra: Partial<IsolationInput> = {}): IsolationInput => ({ setting: readIsolationSetting(ids === undefined ? undefined : { isolated: ids }), required: [PANEL], reads: { [PANEL]: [INBOX] }, ...extra })
  const onPanel = (rig: Rig, path: string, init: Init = {}) => rig.call(path, { ...init, host: rig.label(PANEL), headers: { ...same, ...(init.headers ?? {}) } })
  let engines = 0
  const withApprovals = async (isolation: IsolationInput | undefined, fn: (rig: Rig, ids: { mine: string; other: string; none: string }) => Promise<void>): Promise<void> => {
    approvals = createApprovalsEngine({ homeDir: join(dir, `panel-reads-${++engines}`), sessionEvents: createSessionEventBus() })
    try {
      const make = (extra: Record<string, unknown>) => approvals!.request({ kind: "k", title: "SECRET-TITLE", preview: { summary: "SECRET-PREVIEW" }, payload: { n: "SECRET-PAYLOAD" }, ...extra } as never, { operator: true }).id
      const ids = { mine: make({ appId: RULES }), other: make({ appId: OTHER }), none: make({}) }
      await withServer(isolation, rig => fn(rig, ids))
    } finally { approvals!.dispose(); approvals = undefined }
  }
  const proofHeaders = (rig: Rig, path: string): Record<string, string> => {
    const signed = operatorCredentialHeaders({ url: `http://127.0.0.1:${rig.port}${path}`, method: "GET", env: {} })
    expect(Object.keys(signed).length, `a proof was signed for ${path}`).toBeGreaterThan(0)
    return signed
  }
  const refusedAt = (a: Answer) => a.status === 403 && /forbidden_isolated_route|forbidden_origin/.test(a.body)

  it("a browser's own GET (Sec-Fetch-Site: same-origin, no Origin) is served; its own Origin is too", async () => {
    await withApprovals(withPanel([]), async rig => {
      const a = await onPanel(rig, `${INBOX}?limit=5`)
      expect(a.status, a.body).toBe(200)
      const b = await onPanel(rig, INBOX, { headers: { origin: rig.own(PANEL) } })
      expect(b.status, b.body).toBe(200)
    })
  })
  it("every other route, method, proof of origin and spelling of the path is refused on the host of the panel", async () => {
    await withApprovals(withPanel([]), async (rig, ids) => {
      const paths = ["/approvals", "/approvals/rules", "/approvals/rules/preview", `/approvals/${ids.other}`, `/approvals/${ids.other}/decision`, "/sessions", "/mcp", "/workflows", "/health", "/", "/apps",
        `${INBOX}/`, `/${INBOX}`, `${INBOX}/..%2Frules`, "/approvals/%69nbox", "/Approvals/inbox", "/approvals/INBOX", `${INBOX};x`, `${INBOX}%00`, `${INBOX}/x`, "/approvals/inbox2", "/x/../approvals/inbox", `${INBOX}?crossApp=${encodeURIComponent(RULES)}`, `${INBOX}?crossApp=`]
      for (const p of paths) expect(refusedAt(await onPanel(rig, p)), p).toBe(true)
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        const a = await onPanel(rig, INBOX, { method, ...(["POST", "PUT", "PATCH"].includes(method) ? { body: "{}" } : {}) })
        // A HEAD answer has no body: its status is all there is to read.
        if (method === "HEAD") expect(a.status, method).toBe(403)
        else expect(refusedAt(a), method).toBe(true)
      }
      const refusedHeaders: Array<Record<string, string>> = [{ "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "none" }, { origin: "http://evil.example" }, { origin: rig.own(OTHER) }, { origin: `http://127.0.0.1:${rig.port}` }, { origin: "null" }]
      for (const headers of refusedHeaders) {
        expect(refusedAt(await rig.call(INBOX, { host: rig.label(PANEL), headers })), JSON.stringify(headers)).toBe(true)
        expect(refusedAt(await onPanel(rig, INBOX, { headers })), JSON.stringify(headers)).toBe(true)
      }
      // No proof presented on this host opens another route: not the daemon's token, not an app's call token, not an operator's signed proof.
      // The proof is signed for the loopback address the daemon answers on (the only host it signs for), one signature per path tried, then sent to the panel's host.
      for (const p of ["/approvals/rules", "/approvals", "/sessions", `/approvals/${ids.other}`]) {
        expect(refusedAt(await onPanel(rig, p, { headers: { authorization: "Bearer test-bearer", [APP_CALL_TOKEN_HEADER]: "x" } })), `token ${p}`).toBe(true)
        expect(refusedAt(await onPanel(rig, p, { headers: proofHeaders(rig, p) })), `operator proof ${p}`).toBe(true)
      }
    })
  })
  it("the same proofs on the read itself do not show the content an isolated app's request keeps back", async () => {
    await withApprovals(withPanel([RULES]), async (rig, ids) => {
      // On this host the `Host` is not a loopback name, so a proof signed for the loopback address cannot be checked: it reads as an
      // invalid proof, never as an operator's. No route refuses an invalid proof, so the read is served, exactly as to an anonymous reader.
      // The daemon's token only opens the loopback gate it already was open on. Each answers 200, and the content stays back.
      const cases: Array<[string, Record<string, string>]> = [
        ["operator proof", proofHeaders(rig, INBOX)],
        ["daemon token", { authorization: "Bearer test-bearer" }],
        ["both", { ...proofHeaders(rig, INBOX), authorization: "Bearer test-bearer" }],
      ]
      for (const [name, headers] of cases) {
        const a = await onPanel(rig, INBOX, { headers })
        expect(a.status, `${name}: ${a.body}`).toBe(200)
        const items = JSON.parse(a.body).items as Array<{ id: string; approval: Record<string, unknown> }>
        const mine = items.find(i => i.id === ids.mine)
        expect(mine?.approval.withheld, name).toBe("app_isolated")
        expect(mine?.approval.title, name).toBeUndefined()
        expect(items.find(i => i.id === ids.other)?.approval.title, name).toBe("SECRET-TITLE")
        expect(a.body, name).not.toMatch(new RegExp(`${ids.mine}[^}]*SECRET`))
      }
    })
  })
  it("the decided view keeps the row of an isolated app's request and still withholds its content", async () => {
    await withApprovals(withPanel([RULES]), async (rig, ids) => {
      await approvals!.cancel(ids.mine, { operator: true })
      await approvals!.cancel(ids.other, { operator: true })
      const a = await onPanel(rig, `${INBOX}?decided=true`)
      expect(a.status, a.body).toBe(200)
      const items = JSON.parse(a.body).items as Array<{ id: string; approval: Record<string, unknown> }>
      expect(items.map(i => i.id).sort()).toEqual([ids.mine, ids.other].sort())
      expect(items.find(i => i.id === ids.mine)!.approval.withheld).toBe("app_isolated")
      expect(items.find(i => i.id === ids.mine)!.approval.title).toBeUndefined()
      expect(items.find(i => i.id === ids.other)!.approval.title).toBe("SECRET-TITLE")
    })
  })
  it("a read whose path carries an id is served for the panel that declares it, one segment of plain characters, GET only", async () => {
    const pathPattern = /^\/approvals\/apr_[a-z0-9]{1,64}$/
    // A card's link names one request: the panel reads it on its own host, and nothing wider opens with it.
    await withApprovals(withPanel([], { readPatterns: { [PANEL]: [pathPattern] } }), async (rig, ids) => {
      const a = await onPanel(rig, `/approvals/${ids.other}`)
      expect(a.status, a.body).toBe(200)
      expect(JSON.parse(a.body).id).toBe(ids.other)
      for (const p of ["/approvals/", "/approvals/a/b", `/approvals/${ids.other}/decision`, `/approvals/${ids.other}/attachments`, "/approvals/rules/preview", "/sessions"]) {
        expect(refusedAt(await onPanel(rig, p)), p).toBe(true)
      }
      expect(refusedAt(await onPanel(rig, `/approvals/${ids.other}`, { method: "POST", body: "{}" })), "POST").toBe(true)
      expect(refusedAt(await rig.call(`/approvals/${ids.other}`, { host: rig.label(PANEL), headers: { "sec-fetch-site": "cross-site" } })), "cross-site").toBe(true)
      // Another host answers its own refusal (a host check, not the isolate rule): still a 403, never the request.
      const elsewhere = await rig.call(`/approvals/${ids.other}`, { host: rig.label(OTHER), headers: same })
      expect(elsewhere.status, elsewhere.body).toBe(403)
    })
    // Declared reads alone never open it, and a declaration for an app that is not a required panel is never read.
    await withApprovals(withPanel([]), async (rig, ids) => {
      expect(refusedAt(await onPanel(rig, `/approvals/${ids.other}`))).toBe(true)
    })
    await withApprovals(withPanel([], { readPatterns: { "@acme/not-required": [pathPattern] } }), async (rig, ids) => {
      expect(refusedAt(await onPanel(rig, `/approvals/${ids.other}`))).toBe(true)
    })
  })
  it("the default declaration opens one request for the approvals panel alone", async () => {
    // `OWN_ORIGIN_PANEL_READ_PATTERNS` names the built-in approvals panel: no other id gets the pattern by default.
    expect(Object.keys(OWN_ORIGIN_PANEL_READ_PATTERNS)).toEqual([APPROVALS_PANEL_APP_ID])
    for (const path of ["/approvals/apr_1", "/approvals/apr_0f1d55b6f0e0499e9520d5"]) {
      expect(OWN_ORIGIN_PANEL_READ_PATTERNS[APPROVALS_PANEL_APP_ID]!.some(re => re.test(path)), path).toBe(true)
    }
    for (const path of ["/approvals/", "/approvals/a/b", "/approvals/apr_1/decision", "/approvals/apr_1?decided=true", "/approvals/Rules", "/approvals/APR_1", "/approvals/apr_" + "a".repeat(65)]) {
      expect(OWN_ORIGIN_PANEL_READ_PATTERNS[APPROVALS_PANEL_APP_ID]!.some(re => re.test(path)), path).toBe(false)
    }
  })
  it("the list is for the app of the host: another isolated app's host, a required panel without a declaration, and an unlisted host read nothing", async () => {
    await withApprovals(withPanel([RULES]), async rig => {
      expect(refusedAt(await rig.call(INBOX, { host: rig.label(RULES), headers: same }))).toBe(true)
      expect((await onPanel(rig, INBOX)).status).toBe(200)
    })
    await withApprovals(withPanel([], { reads: {} }), async rig => {
      expect(refusedAt(await onPanel(rig, INBOX))).toBe(true)
    })
    await withApprovals(withPanel([], { reads: { "@acme/not-required": [INBOX] } }), async rig => {
      expect(refusedAt(await onPanel(rig, INBOX))).toBe(true)
    })
  })
  it("the usual host and another app's page answer as they did before the panel existed", async () => {
    const answers: string[][] = []
    for (const isolation of [{ setting: readIsolationSetting({ isolated: [RULES] }) }, withPanel([RULES])]) {
      await withApprovals(isolation, async rig => {
        const out: string[] = []
        for (const [p, init] of [[INBOX, {}], ["/approvals", {}], ["/approvals/rules", {}], [ui(OTHER), {}], [tool(OTHER), post], [INBOX, { headers: same }]] as Array<[string, Init]>) {
          const a = await rig.call(p, init)
          out.push(`${p} ${a.status} ${/^\{/.test(a.body) ? Object.keys(JSON.parse(a.body)).sort().join(",") : "html"}`)
        }
        const w = await rig.call(INBOX, { host: rig.label(RULES), headers: same })
        out.push(`rules-host ${w.status}`)
        answers.push(out)
      })
    }
    expect(answers[1]).toEqual(answers[0])
  })
  it("with a setting that cannot be read, the read is refused with 503 like the pages, and nothing else is opened", async () => {
    await withApprovals(withPanel("nope"), async rig => {
      const a = await onPanel(rig, INBOX)
      expect(a.status, a.body).toBe(503)
      expect(a.body).toMatch(/apps_isolated_setting_invalid/)
      expect((await onPanel(rig, "/approvals")).status).not.toBe(200)
      expect((await rig.call(INBOX)).status, "the usual host is not asked").not.toBe(503)
    })
  })
  it("a browser's own read has no Origin: the content of an isolated app's request is withheld, the others are whole", async () => {
    await withApprovals(withPanel([RULES]), async (rig, ids) => {
      const a = await onPanel(rig, INBOX)
      expect(a.status, a.body).toBe(200)
      expect(a.body).toContain(ids.mine)
      expect(JSON.stringify(JSON.parse(a.body))).not.toMatch(new RegExp(`${ids.mine}[^}]*SECRET`))
      const mine = (JSON.parse(a.body).items as Array<{ id: string; approval: Record<string, unknown> }>).find(i => i.id === ids.mine)!
      expect(mine.approval.withheld).toBe("app_isolated")
      expect(mine.approval.title).toBeUndefined()
      const other = (JSON.parse(a.body).items as Array<{ id: string; approval: Record<string, unknown> }>).find(i => i.id === ids.other)!
      expect(other.approval.title).toBe("SECRET-TITLE")
    })
  })
})

describe("an app recorded under the id of the approvals panel before it existed", () => {
  const PANEL_ID = "@agentproto/approvals"
  const enc2 = encodeURIComponent(PANEL_ID)
  const record = (appId: string, uiPath: string) => ({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: uiPath, tools: ["app_data_read"] } })
  it("is not loaded: the page of the panel is served, none of the old app's files, tools or icons, and its record stays in the file, writes included", async () => {
    const uiPath = join(dir, "old-ui.html")
    await writeFile(uiPath, "<!doctype html><html><head></head><body>OLD-APP-PAGE</body></html>")
    const persistPath = join(dir, "apps-before.json")
    const before = createAppRegistry({ persistPath })
    before.upsertApp(record(PANEL_ID, uiPath))
    before.upsertApp(record(OTHER, uiPath))
    const lines: string[] = []
    const warn = console.warn
    console.warn = (l: unknown) => { lines.push(String(l)) }
    let reopened: ReturnType<typeof createAppRegistry>
    try { reopened = createAppRegistry({ persistPath }) } finally { console.warn = warn }
    expect(reopened.getApp(PANEL_ID)).toBeUndefined()
    expect(reopened.listApps().map(a => a.appId)).toEqual([OTHER])
    expect(lines.join("\n")).toMatch(/built-in panel/)
    // A write of the reopened registry (another app installed) must not lose the record that was set aside.
    reopened.upsertApp(record("@acme/third-desk", uiPath))
    const file = readFileSync(persistPath, "utf8")
    expect(file).toContain(PANEL_ID)
    expect(file).toContain("@acme/third-desk")
    // Reopened for real, from the file: the record set aside is still not loaded, and the file still holds it.
    console.warn = () => {}
    let again: ReturnType<typeof createAppRegistry>
    try { again = createAppRegistry({ persistPath }) } finally { console.warn = warn }
    expect(again.getApp(PANEL_ID)).toBeUndefined()
    expect(again.listApps().map(a => a.appId).sort()).toEqual([OTHER, "@acme/third-desk"].sort())
    // The file is read again AFTER the registry was reopened: that is what proves the record set aside survived the whole round.
    const afterReopen = readFileSync(persistPath, "utf8")
    expect((JSON.parse(afterReopen) as { apps: Array<{ appId: string }> }).apps.map(a => a.appId)).toContain(PANEL_ID)
    appRegistryOverride = reopened
    const dispatched: string[] = []
    dispatchOverride = async (tool, args) => { dispatched.push(`${tool} ${String(args.appId)}`); return { ran: tool } }
    try {
      await withServer(undefined, async rig => {
        const same = { "sec-fetch-site": "same-origin" }
        // The panel's own page, not the old app's.
        const page = await rig.call(`/apps/${enc2}/ui`, { host: rig.label(PANEL_ID), headers: same })
        expect(page.status, page.body).toBe(200)
        expect(page.body).toContain("<title>agentproto approvals</title>")
        expect(page.body).not.toContain("OLD-APP-PAGE")
        // A well-formed call of a tool the old app declared. The witness is an app that is installed and not served on its own origin:
        // it is called on the usual host (its own `<label>.localhost` host is no host of the daemon, since it is not isolated).
        const body = (id: string) => JSON.stringify({ tool: "app_data_read", args: { appId: id, path: "x" } })
        await rig.call(`/apps/${encodeURIComponent(OTHER)}/tool-call`, { method: "POST", body: body(OTHER) })
        expect(dispatched, "the same call reaches an installed app").toEqual([`app_data_read ${OTHER}`])
        // ...and never reaches the one that was set aside, on its own host or on the usual one, whatever the status says.
        const a = await rig.call(`/apps/${enc2}/tool-call`, { method: "POST", host: rig.label(PANEL_ID), body: body(PANEL_ID), headers: { origin: rig.own(PANEL_ID) } })
        const b = await rig.call(`/apps/${enc2}/tool-call`, { method: "POST", body: body(PANEL_ID) })
        for (const r of [a, b]) {
          expect(r.body).not.toMatch(/"ran":"app_data_read"/)
          if (r.status === 200) expect(r.body).toMatch(/isError|error/)
        }
        expect(dispatched).toEqual([`app_data_read ${OTHER}`])
        for (const p of [`/apps/${enc2}/ui/assets/x.js`, `/apps/${enc2}/icons/a.png`, `/apps/${enc2}/manifest.webmanifest`]) {
          const r = await rig.call(p, { host: rig.label(PANEL_ID), headers: same })
          expect(r.body, p).not.toContain("OLD-APP-PAGE")
          expect(r.status === 200 && p.includes("icons"), p).toBe(false)
        }
      }, [])
    } finally { appRegistryOverride = undefined; dispatchOverride = undefined }
  })
})
