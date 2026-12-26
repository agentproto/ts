/**
 * Reads and unclassified acts under `defaults.identity.anonymousOperator`, on a real gateway:
 * `/mcp`, `/tools`, GET routes, writes the route table does not know, MCP resources and the panel's own routes.
 * Home and workspace are temporary directories, the port is a free one: never the real daemon.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { OWN_ORIGIN_PANEL_POSTS, OWN_ORIGIN_PANEL_READS } from "../../apps/builtin-apps.js"
import { rulesGrants } from "../../approvals/rules-read/grants.js"
import { stableAppEmbedToken } from "../../embed-tokens.js"
import { createGateway, type GatewayHandle } from "../../index.js"
import { mintAppLinkSessionToken } from "../../apps/link-token.js"
import { APP_OPERATOR_HEADER, appOperatorUrl } from "../../apps/app-operator.js"
import { mintSessionToken, revokeSessionTokens } from "../../sessions/credentials.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { configureOpenRoutes, OPEN_ROUTES, openRouteOf, PANEL_PATHS_OPENED_ON_GRANT, PANEL_PATHS_STAYING_CLOSED } from "../open-routes.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { actOfCall, countedToolNames, gateActOf, MAX_VIA_LABELS, observeReservedAct, reservedActsReport, resetReservedActCounts } from "../reserved-acts.js"

let home: string
let prev: string | undefined
let gw: GatewayHandle | undefined
const dirs: string[] = []

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-reads-"))
  dirs.push(home)
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
  await gw?.stop().catch(() => {})
  gw = undefined
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  configureOpenRoutes({})
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

describe("what is a read, what is unclassified", () => {
  it("a known read, an unknown tool and a reserved act are told apart", () => {
    expect(gateActOf("session_list")).toBe("local_read")
    expect(gateActOf("a_tool_added_next_month")).toBe("unclassified")
    expect(gateActOf("config_set")).toBe("config_write")
    // the counter's own helper still says "not counted" for a known read
    expect(actOfCall("session_list")).toBeUndefined()
  })

  it("the list of open routes is short and each entry says why", () => {
    expect(OPEN_ROUTES.map(r => r.id)).toEqual([
      "health", "app-ui-shell", "inbound-endpoint", "device-pairing", "link-auth", "device-grant", "parent-relay", "credential-relay",
      "device-token-tool-call", "link-session-tool-call", "app-operator-right", "device-token-session-read", "link-session-read", "mcp-sandbox-origin", "panel-grant-read", "panel-grant-post",
      "link-session-approval-read", "owner-opening-entry", "owner-key-tool-call",
    ])
    for (const r of OPEN_ROUTES) expect(r.reason.length, r.id).toBeGreaterThan(20)
  })

  it("every path the approvals panel declares on its own host is opened on a grant, or named as staying closed", () => {
    const declared = [...Object.values(OWN_ORIGIN_PANEL_READS), ...Object.values(OWN_ORIGIN_PANEL_POSTS)].flat()
    for (const p of declared) expect([...PANEL_PATHS_OPENED_ON_GRANT, ...PANEL_PATHS_STAYING_CLOSED], p).toContain(p)
  })
})

describe("every tool the gateway lists went through the wrapper", () => {
  it("`self_inspect` and the spec tools too: closed without proof, served signed, by /mcp and /tools", async () => {
    const g = await boot()
    const signed = await connect(g.url, true)
    const listed = (await signed.listTools()).tools.map(t => t.name)
    expect(listed).toContain("self_inspect")
    expect(listed.filter(n => !countedToolNames().has(n)), "tools the wrapper never saw").toEqual([])
    await setting(CLOSED)
    const bare = await connect(g.url, false)
    expect(refusedText(toolText(await bare.callTool({ name: "self_inspect", arguments: { agentId: "nope" } })))).toBe(true)
    expect(refusedText(toolText(await signed.callTool({ name: "self_inspect", arguments: { agentId: "nope" } })))).toBe(false)
    expect(refusedText((await http(g.url, "POST", "/tools/self_inspect", { body: "{\"agentId\":\"nope\"}" })).text)).toBe(true)
    expect(refusedText((await http(g.url, "POST", "/tools/self_inspect", { signed: true, body: "{\"agentId\":\"nope\"}" })).text)).toBe(false)
    await bare.close()
    await signed.close()
  })
})

describe("the counts stay small", () => {
  it("a count keeps a bounded number of labels; the rest is counted under `other`", () => {
    for (let i = 0; i < MAX_VIA_LABELS + 20; i++) observeReservedAct("unclassified", { kind: "anonymous" }, `GET /route_${i}`)
    const via = reservedActsReport().reservedActs.unclassified!.via
    expect(Object.keys(via).length).toBe(MAX_VIA_LABELS + 1)
    expect(via.other).toBe(20)
    // a label already kept keeps counting under its own name
    observeReservedAct("unclassified", { kind: "anonymous" }, "GET /route_0")
    expect(reservedActsReport().reservedActs.unclassified!.via["GET /route_0"]).toBe(2)
  })
})

describe("the open routes that need a right do not open on host or Origin alone", () => {
  const req = (headers: Record<string, string>): IncomingMessage => ({ headers, url: "/" }) as unknown as IncomingMessage

  it("the panel's own-host reads open on a valid, unspent grant and on nothing else", () => {
    const grants = rulesGrants()
    const minted = grants.mintCode()!
    const exchanged = grants.exchange(grants.mintCode()!.code)
    if (!exchanged.ok) throw new Error("exchange failed")
    const origin = { origin: "http://approvals.localhost:1", "sec-fetch-site": "same-origin" }
    expect(openRouteOf(req(origin), "GET", "/approvals/rules")).toBeUndefined()
    expect(openRouteOf(req({ ...origin, "x-approvals-grant": "art_" + "x".repeat(43) }), "GET", "/approvals/rules")).toBeUndefined()
    expect(openRouteOf(req({ ...origin, "x-approvals-grant": exchanged.token }), "GET", "/approvals/rules")).toBe("panel-grant-read")
    expect(openRouteOf(req({ ...origin, "x-approvals-grant": exchanged.token }), "GET", "/approvals/rules/draft")).toBe("panel-grant-read")
    expect(openRouteOf(req({ "x-approvals-grant": exchanged.token }), "POST", "/approvals/rules/draft/send")).toBe("panel-grant-post")
    // a code opens the rules read only, and only while unspent
    expect(openRouteOf(req({ "x-approvals-code": minted.code }), "GET", "/approvals/rules")).toBe("panel-grant-read")
    expect(openRouteOf(req({ "x-approvals-code": minted.code }), "GET", "/approvals/rules/preview")).toBeUndefined()
    expect(openRouteOf(req({ "x-approvals-code": minted.code }), "POST", "/approvals/rules/draft")).toBeUndefined()
    grants.exchange(minted.code)
    expect(openRouteOf(req({ "x-approvals-code": minted.code }), "GET", "/approvals/rules")).toBeUndefined()
    // the inbox asks for no grant: a grant does not open it
    expect(openRouteOf(req({ "x-approvals-grant": exchanged.token }), "GET", "/approvals/inbox")).toBeUndefined()
  })

  it("the MCP App sandbox hosts open through the host's own probe, and never without it", () => {
    const r = req({ host: "sandbox.example" })
    expect(openRouteOf(r, "GET", "/anything")).toBeUndefined()
    configureOpenRoutes({ sandbox: x => x.headers.host === "sandbox.example" })
    expect(openRouteOf(r, "GET", "/anything")).toBe("mcp-sandbox-origin")
    expect(openRouteOf(req({ host: "127.0.0.1:1" }), "GET", "/anything")).toBeUndefined()
  })
})

async function boot(): Promise<GatewayHandle> {
  const workspace = await mkdtemp(join(tmpdir(), "op-reads-ws-"))
  dirs.push(workspace)
  gw = await createGateway({ workspace, specs: [], port: await freePort(), boot: false, persist: false })
  return gw
}

const setting = async (value: unknown): Promise<void> => {
  await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: value === undefined ? {} : { anonymousOperator: value } } }))
  noteAnonymousOperatorChange()
}

async function http(base: string, method: string, path: string, how: { signed?: boolean; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
  const url = `${base}${path}`
  const signed = how.signed ? operatorCredentialHeaders({ url, method, ...(how.body !== undefined ? { body: how.body } : {}), env: {} }) : {}
  const res = await fetch(url, { method, ...(how.body !== undefined ? { body: how.body, } : {}), headers: { ...(how.body !== undefined ? { "content-type": "application/json" } : {}), ...(how.headers ?? {}), ...signed } })
  return { status: res.status, text: await res.text() }
}

async function connect(base: string, signed: boolean): Promise<Client> {
  const client = new Client({ name: "op-reads", version: "0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      fetch: (input, init) => {
        if (!signed) return fetch(input, init)
        const extra = operatorCredentialHeaders({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined, env: {} })
        const headers = new Headers(init?.headers)
        for (const [k, v] of Object.entries(extra)) headers.set(k, v)
        return fetch(input, { ...init, headers })
      },
    }),
  )
  return client
}

/** A raw request with the `Host` header of our choice (fetch does not allow it). */
function rawGet(base: string, path: string, host: string): Promise<{ status: number; text: string }> {
  const u = new URL(base)
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: u.hostname, port: u.port, path, method: "GET", headers: { host } }, res => {
      let text = ""
      res.on("data", c => (text += String(c)))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }))
    })
    r.on("error", reject)
    r.end()
  })
}

const CLOSED = { refuse: ["local_read", "unclassified"] }
const refusedText = (text: string): boolean => text.includes("operator_proof_required")
const gateRefusal = (text: string, act: string): boolean => {
  try {
    const b = JSON.parse(text) as { error?: string; act?: string }
    return b.error === "operator_proof_required" && b.act === act
  } catch {
    return false
  }
}
type ToolResult = { isError?: boolean; content?: Array<{ text?: string }> }
const toolText = (r: unknown): string => ((r as ToolResult).content ?? []).map(c => c.text ?? "").join("")

describe("on a real gateway", () => {
  it("with no setting nothing is refused, and the reads are counted with the kind of client", async () => {
    const g = await boot()
    expect((await http(g.url, "GET", "/sessions")).status).toBe(200)
    expect((await http(g.url, "POST", "/something/new", { body: "{}" })).status).toBe(404)
    const bare = await connect(g.url, false)
    expect(refusedText(toolText(await bare.callTool({ name: "session_list", arguments: {} })))).toBe(false)
    await bare.close()
    const r = reservedActsReport().reservedActs.local_read!
    expect(r.via["GET /sessions"]).toBeGreaterThanOrEqual(1)
    expect(r.via.session_list).toBeGreaterThanOrEqual(1)
    expect(r.byClient.program).toBeGreaterThanOrEqual(1)
    // counted by tool name or route template, never an identifier
    expect(Object.keys(r.via).every(k => !/[0-9a-f]{8,}/.test(k))).toBe(true)
  })

  it("closed: GET routes, MCP tools and REST tools refuse a call without proof and serve the signed one", async () => {
    const g = await boot()
    await setting(CLOSED)
    const refusedGet = await http(g.url, "GET", "/sessions")
    expect(refusedGet.status).toBe(403)
    expect(gateRefusal(refusedGet.text, "local_read")).toBe(true)
    expect((await http(g.url, "GET", "/sessions", { signed: true })).status).toBe(200)
    const refusedPost = await http(g.url, "POST", "/something/new", { body: "{}" })
    expect(refusedPost.status).toBe(403)
    expect(gateRefusal(refusedPost.text, "unclassified")).toBe(true)
    expect((await http(g.url, "POST", "/something/new", { signed: true, body: "{}" })).status).toBe(404)
    expect((await http(g.url, "GET", "/health")).status).toBe(200)
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    for (const name of ["session_list", "tool_modes_get"]) {
      expect(refusedText(toolText(await bare.callTool({ name, arguments: {} }))), name).toBe(true)
      expect(refusedText(toolText(await signed.callTool({ name, arguments: {} }))), name).toBe(false)
    }
    // /tools/<name> and /tools/jobs/<id> go through the same wrapper (the second one reads through `tool_job_get`)
    expect(refusedText((await http(g.url, "POST", "/tools/session_list", { body: "{}" })).text)).toBe(true)
    expect(refusedText((await http(g.url, "POST", "/tools/session_list", { signed: true, body: "{}" })).text)).toBe(false)
    expect(refusedText((await http(g.url, "GET", "/tools/jobs/tj_00000000")).text)).toBe(true)
    expect(refusedText((await http(g.url, "GET", "/tools/jobs/tj_00000000", { signed: true })).text)).toBe(false)
    await bare.close()
    await signed.close()
  })

  it("closed: a panel resource that carries a page token is not read without proof, and the refusal holds no token", async () => {
    const g = await boot()
    const signed0 = await connect(g.url, true)
    const carrying: Array<{ uri: string; token: string }> = []
    for (const { uri } of (await signed0.listResources()).resources) {
      const id = /^ui:\/\/([^/]+)\//.exec(uri)?.[1]
      if (!id) continue
      const text = JSON.stringify(await signed0.readResource({ uri }).catch(() => ({})))
      const token = stableAppEmbedToken(id)
      if (text.includes(token)) carrying.push({ uri, token })
    }
    await signed0.close()
    expect(carrying.length, "at least one panel resource carries its page token").toBeGreaterThan(0)
    await setting(CLOSED)
    const bare = await connect(g.url, false)
    const signed = await connect(g.url, true)
    for (const { uri, token } of carrying) {
      const err = await bare.readResource({ uri }).then(() => undefined, (e: unknown) => String(e))
      expect(err, uri).toMatch(/operator_proof_required/)
      expect(err, uri).not.toContain(token)
      expect(JSON.stringify(await signed.readResource({ uri })), uri).toContain(token)
    }
    await bare.close()
    await signed.close()
  })

  it("closed: the panel's own routes open on a valid grant only; the inbox stays closed", async () => {
    const g = await boot()
    await setting(CLOSED)
    const own = { origin: "http://approvals.localhost:1", "sec-fetch-site": "same-origin" }
    // no grant: the gate refuses, and says which act
    expect(gateRefusal((await http(g.url, "GET", "/approvals/rules", { headers: own })).text, "local_read")).toBe(true)
    expect(gateRefusal((await http(g.url, "POST", "/approvals/rules/draft", { body: "{}", headers: own })).text, "unclassified")).toBe(true)
    // a grant that is not valid opens nothing
    expect(gateRefusal((await http(g.url, "GET", "/approvals/rules", { headers: { ...own, "x-approvals-grant": "art_" + "x".repeat(43) } })).text, "local_read")).toBe(true)
    // a valid grant passes the gate: whatever the route answers next, it is not the gate's refusal
    const ex = rulesGrants().exchange(rulesGrants().mintCode()!.code)
    if (!ex.ok) throw new Error("exchange failed")
    const open = await http(g.url, "GET", "/approvals/rules", { headers: { ...own, "x-approvals-grant": ex.token } })
    expect(gateRefusal(open.text, "local_read")).toBe(false)
    const post = await http(g.url, "POST", "/approvals/rules/draft", { body: "{}", headers: { ...own, "x-approvals-grant": ex.token } })
    expect(gateRefusal(post.text, "unclassified")).toBe(false)
    // the inbox asks for no grant: it stays closed
    expect(gateRefusal((await http(g.url, "GET", "/approvals/inbox", { headers: { ...own, "x-approvals-grant": ex.token } })).text, "local_read")).toBe(true)
  })

  it("only the listed acts close: unclassified alone leaves reads open, local_read alone leaves unknown tools open", async () => {
    const g = await boot()
    await setting({ refuse: ["unclassified"] })
    expect((await http(g.url, "GET", "/sessions")).status).toBe(200)
    expect((await http(g.url, "POST", "/something/new", { body: "{}" })).status).toBe(403)
    await setting({ refuse: ["local_read"] })
    expect((await http(g.url, "GET", "/sessions")).status).toBe(403)
    expect((await http(g.url, "POST", "/something/new", { body: "{}" })).status).toBe(404)
  })

  it("with the daemon's own wiring: the normal host is refused, a sandbox host never reaches a daemon route", async () => {
    const g = await boot()
    await setting({ refuse: ["local_read"] })
    const port = new URL(g.url).port
    expect(gateRefusal((await rawGet(g.url, "/sessions", `127.0.0.1:${port}`)).text, "local_read")).toBe(true)
    const sandbox = await rawGet(g.url, "/sessions", `sandbox.localhost:${port}`)
    expect(gateRefusal(sandbox.text, "local_read")).toBe(false)
    expect(sandbox.status).not.toBe(200)
  })

  it("the open list never opens a reserved act: a probe that always says yes still leaves PATCH /config refused", async () => {
    const g = await boot()
    await setting({ refuse: ["config_write", "local_read", "unclassified"] })
    configureOpenRoutes({ sandbox: () => true })
    const patch = await http(g.url, "PATCH", "/config", { body: "{}" })
    expect(patch.status).toBe(403)
    expect(gateRefusal(patch.text, "config_write")).toBe(true)
    // and what the list may open, it opens: that probe opens a read
    expect((await http(g.url, "GET", "/sessions")).status).toBe(200)
  })
})

describe("the device-grant entry opens the three POST routes and nothing next to them", () => {
  it("POST request, exchange and revoke match; a GET, a neighbouring path or a longer path does not", () => {
    const bare = { headers: {}, url: "/" } as unknown as IncomingMessage
    for (const step of ["request", "exchange", "revoke"]) {
      expect(openRouteOf(bare, "POST", `/apps/some-app/device-grant/${step}`), step).toBe("device-grant")
      expect(openRouteOf(bare, "GET", `/apps/some-app/device-grant/${step}`), `GET ${step}`).toBeUndefined()
      expect(openRouteOf(bare, "POST", `/apps/some-app/device-grant/${step}/more`), `${step}/more`).toBeUndefined()
    }
    for (const p of ["/apps/some-app/device-grant/autre", "/apps/some-app/device-grant", "/apps/some-app/device-grant/", "/device-grant/request"]) {
      expect(openRouteOf(bare, "POST", p), p).toBeUndefined()
    }
  })
})

describe("a link session opens the tool-call route of its own app only", () => {
  it("the right app is open; a link of another app and no link stay closed", () => {
    const keyPath = join(home, "link-key")
    configureOpenRoutes({ appLinkKeyPath: keyPath })
    const mint = (appId: string): IncomingMessage => ({ headers: { authorization: `Bearer ${mintAppLinkSessionToken({ appId, claims: { sessionId: "s1" }, ttlMs: 60_000, keyPath }).token}` }, url: "/" }) as unknown as IncomingMessage
    expect(openRouteOf(mint("some-app"), "POST", "/apps/some-app/tool-call")).toBe("link-session-tool-call")
    expect(openRouteOf(mint("other-app"), "POST", "/apps/some-app/tool-call")).toBeUndefined()
    expect(openRouteOf({ headers: {}, url: "/" } as unknown as IncomingMessage, "POST", "/apps/some-app/tool-call")).toBeUndefined()
    // only that route, only POST
    expect(openRouteOf(mint("some-app"), "POST", "/apps/some-app/apply")).toBeUndefined()
    expect(openRouteOf(mint("some-app"), "GET", "/apps/some-app/tool-call")).toBeUndefined()
  })
})

describe("an app operator right opens the operator-session and tool-call routes of its own app only", () => {
  const sessionId = "sess_open_routes_operator_fixture"
  afterEach(() => { revokeSessionTokens(sessionId); delete process.env.AGENTPROTO_OPERATOR_APPS })
  it("a right granted for that app is open; the header alone, an invented right and another app's right stay closed", () => {
    process.env.AGENTPROTO_OPERATOR_APPS = "some-app,other-app"
    mintSessionToken(sessionId)
    const rightOf = (appId: string): string => new URLSearchParams(new URL(appOperatorUrl(appId, "http://127.0.0.1:18790", sessionId, undefined, undefined)!).hash.slice(1)).get("operator")!
    const withRight = (value: string): IncomingMessage => ({ headers: { [APP_OPERATOR_HEADER]: value }, url: "/" }) as unknown as IncomingMessage
    for (const path of ["/apps/some-app/operator-session", "/apps/some-app/tool-call"]) {
      expect(openRouteOf(withRight(rightOf("some-app")), "POST", path), path).toBe("app-operator-right")
      expect(openRouteOf(withRight(rightOf("other-app")), "POST", path), path).toBeUndefined()
      expect(openRouteOf(withRight("not-a-right"), "POST", path), path).toBeUndefined()
      expect(openRouteOf({ headers: {}, url: "/" } as unknown as IncomingMessage, "POST", path), path).toBeUndefined()
    }
    // only these two routes, only POST
    expect(openRouteOf(withRight(rightOf("some-app")), "POST", "/apps/some-app/apply")).toBeUndefined()
    expect(openRouteOf(withRight(rightOf("some-app")), "GET", "/apps/some-app/tool-call")).toBeUndefined()
  })

  it("a renamed app: its old id in the path is open with the right of the installed app, not with another app's right", () => {
    process.env.AGENTPROTO_OPERATOR_APPS = "@agentproto/session-chat,other-app"
    mintSessionToken(sessionId)
    const rightOf = (appId: string): string => new URLSearchParams(new URL(appOperatorUrl(appId, "http://127.0.0.1:18790", sessionId, undefined, undefined)!).hash.slice(1)).get("operator")!
    const withRight = (value: string): IncomingMessage => ({ headers: { [APP_OPERATOR_HEADER]: value }, url: "/" }) as unknown as IncomingMessage
    for (const path of ["/apps/%40agentik%2Fsession-chat/operator-session", "/apps/%40agentik%2Fsession-chat/tool-call", "/apps/%40agentproto%2Fsession-chat/tool-call"]) {
      expect(openRouteOf(withRight(rightOf("@agentproto/session-chat")), "POST", path), path).toBe("app-operator-right")
      expect(openRouteOf(withRight(rightOf("other-app")), "POST", path), path).toBeUndefined()
    }
  })

  it("a path that does not decode is not open, and nothing throws", () => {
    process.env.AGENTPROTO_OPERATOR_APPS = "some-app"
    mintSessionToken(sessionId)
    const right = new URLSearchParams(new URL(appOperatorUrl("some-app", "http://127.0.0.1:18790", sessionId, undefined, undefined)!).hash.slice(1)).get("operator")!
    const req = { headers: { [APP_OPERATOR_HEADER]: right }, url: "/" } as unknown as IncomingMessage
    for (const path of ["/apps/%ZZ/tool-call", "/apps/%ZZ/operator-session"]) expect(() => openRouteOf(req, "POST", path), path).not.toThrow()
    expect(openRouteOf(req, "POST", "/apps/%ZZ/tool-call")).toBeUndefined()
    expect(openRouteOf(req, "POST", "/apps/%ZZ/operator-session")).toBeUndefined()
  })
})

describe("a link session opens the approval it names, nothing else", () => {
  it("that approval and its files only: not another id, not the inbox, not the rules", () => {
    const keyPath = join(home, "link-key")
    configureOpenRoutes({ appLinkKeyPath: keyPath })
    const { token } = mintAppLinkSessionToken({ appId: "some-app", claims: { sessionId: "s1", approvalId: "a1" }, ttlMs: 60_000, keyPath })
    // The link check keeps its result per request object, and a request has one path in service: a fresh request for each path.
    const linked = (): IncomingMessage => ({ headers: { authorization: `Bearer ${token}` }, url: "/" }) as unknown as IncomingMessage
    expect(openRouteOf(linked(), "GET", "/approvals/a1")).toBe("link-session-approval-read")
    expect(openRouteOf(linked(), "GET", "/approvals/a1/attachments")).toBe("link-session-approval-read")
    expect(openRouteOf(linked(), "HEAD", "/approvals/a1")).toBe("link-session-approval-read")
    for (const path of ["/approvals/a2", "/approvals/inbox", "/approvals/rules", "/approvals/rules/preview", "/approvals/rules/draft"]) {
      expect(openRouteOf(linked(), "GET", path), path).toBeUndefined()
    }
    const bare = { headers: {}, url: "/" } as unknown as IncomingMessage
    expect(openRouteOf(bare, "GET", "/approvals/a1")).toBeUndefined()
  })
})
