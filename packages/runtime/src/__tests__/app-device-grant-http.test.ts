/**
 * Device grants seen from a real HTTP server: the three routes on an app's own host, what the edge refuses around them, and
 * the one place a device token that is not valid is refused (every route, `/mcp` included). Requests are made with
 * `node:http` so that `Host` and `Origin` are exactly what the case says. Every value is invented.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { request, createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createMcpServer } from "@agentproto/mcp-server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { labelOfApp, readIsolationSetting } from "../apps/isolated/settings.js"
import { installIsolation } from "../apps/isolated/reach.js"
import { ensureOperatorCredentialFile } from "../operator-proof/client.js"
import { anonymousOperatorSetting, noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../operator-proof/policy.js"
import { isolationInputOf, type IsolationInput } from "../http/edge.js"
import { deviceIdOf } from "../apps/device-grant/proof.js"
import { DEVICE_GRANT_MAX_MS, DeviceGrantRegistry } from "../apps/device-grant/registry.js"
import { APP_DEVICE_HEADER, DEVICE_REQUEST_MIN_INTERVAL_MS, DeviceGrantService, deviceProofMessage } from "../apps/device-grant/service.js"
import { installDeviceGrants } from "../apps/device-grant/shared.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const NOTES = "@acme/notes-desk"
const OTHER = "@acme/other-desk"
const PLAIN = "@acme/plain-desk"
const conversations: ConversationStore = { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id }
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => { const port = (srv.address() as AddressInfo).port; srv.close(() => resolve(port)) })
  })

/**
 * A probed free port can be taken by a parallel test file between the probe
 * closing and the server listening (the port is only known to be free for an
 * instant), so retry on EADDRINUSE with a fresh port.
 */
async function startOnFreePort(options: (port: number) => RuntimeHttpServerOptions) {
  for (let attempt = 1; ; attempt++) {
    const port = await freePort()
    try {
      return { http: await startHttpServer(options(port)), port }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt >= 10) throw err
    }
  }
}

let dir: string
let prevHome: string | undefined
let t: number
let engine: ApprovalsEngine
let service: DeviceGrantService
let grants: DeviceGrantRegistry
/** Every tool the server dispatched or forwarded, for the cases that must call none. */
let toolCalls: string[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "device-grant-http-"))
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = join(dir, "home")
  ensureOperatorCredentialFile()
  t = Date.now()
  toolCalls = []
  engine = createApprovalsEngine({
    homeDir: join(dir, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  grants = new DeviceGrantRegistry({ file: join(dir, "grants.json"), now: () => t })
  service = new DeviceGrantService({ registry: grants, engine: () => engine, now: () => t })
})
afterEach(async () => {
  engine.dispose()
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME; else process.env.AGENTPROTO_HOME = prevHome
  await rm(dir, { recursive: true, force: true })
})

interface Answer { status: number; body: string; json: Record<string, unknown> }
interface Init { method?: string; host?: string; headers?: Record<string, string>; body?: string }
interface Rig { port: number; label: (id: string) => string; own: (id: string) => string; call: (path: string, init?: Init) => Promise<Answer> }

async function withServer<T>(fn: (rig: Rig) => Promise<T>): Promise<T> {
  await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>page</body></html>")
  const appRegistry = createAppRegistry()
  for (const appId of [NOTES, OTHER, PLAIN]) appRegistry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html"), tools: ["app_data_read"] } })
  const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
  const isolation: IsolationInput = isolationInputOf(appRegistry, { setting: readIsolationSetting({ isolated: [NOTES, OTHER] }) })
  const { http, port } = await startOnFreePort(port => ({
    port, auth: { mode: "bearer", token: "test-bearer" },
    mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations, events: createRuntimeEvents(), heartbeat, meta: { workspace: process.cwd(), registered: [] }, sessions: registry,
    resolveAgentAdapter: (async () => { throw new Error("not used") }) as never,
    appRegistry, appLinkKeyPath: join(dir, "key"),
    appToolCallDeps: { exposedToolsMode: "read", callImportedTool: async (...a: unknown[]) => { toolCalls.push(String(a[0])); return { content: [] } }, dispatchTool: async (tool, args) => { toolCalls.push(tool); return { tool, args } } },
    appIsolation: isolation, deviceGrants: service,
  } satisfies RuntimeHttpServerOptions))
  const label = (id: string) => `${labelOfApp(id)}.localhost:${port}`
  const uninstallIso = installIsolation(isolation)
  const uninstallGrants = installDeviceGrants(service)
  try {
    return await fn({
      port, label, own: id => `http://${label(id)}`,
      call: (path, init = {}) => new Promise((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: { host: init.host ?? `127.0.0.1:${port}`, ...(init.body !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(init.body)) } : {}), ...(init.headers ?? {}) } }, res => {
          let body = ""
          res.on("data", c => (body += c))
          res.on("end", () => {
            let json: Record<string, unknown> = {}
            try { json = JSON.parse(body) as Record<string, unknown> } catch { /* not JSON */ }
            resolve({ status: res.statusCode ?? 0, body, json })
          })
        })
        req.on("error", reject)
        if (init.body !== undefined) req.write(init.body)
        req.end()
      }),
    })
  } finally {
    uninstallGrants()
    uninstallIso()
    await http.stop()
    registry.shutdown()
  }
}

const enc = encodeURIComponent
const route = (id: string, step: "request" | "exchange" | "revoke") => `/apps/${enc(id)}/device-grant/${step}`

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const spki = publicKey.export({ format: "der", type: "spki" })
  return { publicKey: Buffer.from(spki).toString("base64url"), deviceId: deviceIdOf(new Uint8Array(spki)), privateKey }
}
type Key = ReturnType<typeof keyPair>
const signedBody = (k: Key, usage: "exchange" | "revoke", origin: string, appId: string, ids: { grantId?: string; requestId?: string }) => {
  const nonce = randomBytes(16).toString("base64url")
  const message = deviceProofMessage(usage, origin, appId, t, nonce, ids.grantId ?? ids.requestId ?? "")
  return JSON.stringify({ publicKey: k.publicKey, ...ids, ts: t, nonce, signature: sign("sha256", Buffer.from(message), { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") })
}
const approve = (id: string) => engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" })

/** Ask, have the owner say yes, exchange: the grant and a token, all over HTTP on the app's own host. */
async function grantAndToken(rig: Rig, k: Key, appId = NOTES): Promise<{ grantId: string; token: string }> {
  const asked = await rig.call(route(appId, "request"), { method: "POST", host: rig.label(appId), headers: { origin: rig.own(appId) }, body: JSON.stringify({ publicKey: k.publicKey, label: "laptop" }) })
  expect(asked.status, asked.body).toBe(202)
  expect(asked.json.deviceShort).toBe(k.deviceId.slice(0, 12))
  const requestId = asked.json.requestId as string
  const decided = await approve(requestId)
  const grantId = decided.deviceGrantOutcome!.grantId!
  // The first exchange names the request: the page learns the grant's id from the answer.
  const got = await rig.call(route(appId, "exchange"), { method: "POST", host: rig.label(appId), headers: { origin: rig.own(appId) }, body: signedBody(k, "exchange", rig.own(appId), appId, { requestId }) })
  expect(got.status, got.body).toBe(200)
  expect(got.json).toMatchObject({ grantId, header: APP_DEVICE_HEADER })
  return { grantId, token: got.json.token as string }
}

describe("the device-grant routes exist on the app's own host only", () => {
  it("refuses a missing or foreign Origin, an invented host name, the usual host, and a GET; nothing is opened", async () => {
    await withServer(async rig => {
      const body = JSON.stringify({ publicKey: keyPair().publicKey })
      const cases: Array<[string, Init, number, RegExp]> = [
        ["no Origin", { method: "POST", host: rig.label(NOTES), body }, 403, /forbidden_origin/],
        ["foreign Origin", { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(OTHER) }, body }, 403, /forbidden_origin/],
        ["web Origin", { method: "POST", host: rig.label(NOTES), headers: { origin: "http://evil.example" }, body }, 403, /forbidden_origin/],
        ["usual host, own Origin", { method: "POST", headers: { origin: rig.own(NOTES) }, body }, 403, /forbidden_isolated_route/],
        ["usual host, no Origin", { method: "POST", body }, 403, /forbidden_isolated_route/],
        ["GET", { host: rig.label(NOTES), headers: { origin: rig.own(NOTES) } }, 405, /method_not_allowed/],
      ]
      for (const [name, init, status, error] of cases) {
        const a = await rig.call(route(NOTES, "request"), init)
        expect(a.status, name).toBe(status)
        expect(a.body, name).toMatch(error)
      }
      // A host name no app has, with the Origin it claims.
      const invented = await rig.call(route(NOTES, "request"), { method: "POST", host: `nobody-here.localhost:${rig.port}`, headers: { origin: `http://nobody-here.localhost:${rig.port}` }, body })
      expect(invented.status).toBeGreaterThanOrEqual(400)
      // Another app's host cannot ask for this one.
      const cross = await rig.call(route(NOTES, "request"), { method: "POST", host: rig.label(OTHER), headers: { origin: rig.own(OTHER) }, body })
      expect(cross.status).toBe(403)
      expect(engine.list()).toEqual([])
    })
  })

  it("an app not served on its own origin can neither ask for a grant nor exchange one", async () => {
    await withServer(async rig => {
      const k = keyPair()
      for (const step of ["request", "exchange", "revoke"] as const) {
        for (const origin of [undefined, `http://127.0.0.1:${rig.port}`]) {
          const a = await rig.call(route(PLAIN, step), { method: "POST", headers: { authorization: "Bearer test-bearer", ...(origin ? { origin } : {}) }, body: JSON.stringify({ publicKey: k.publicKey }) })
          expect(a.status, `${step} ${origin}`).toBe(403)
          expect(a.body, `${step} ${origin}`).toMatch(/device_grant_app_not_isolated/)
        }
      }
      expect(engine.list()).toEqual([])
    })
  })
})

describe("a device token", () => {
  it("is accepted on its own app's host, and refused when presented from another app, on another route of the usual host, and on /mcp", async () => {
    await withServer(async rig => {
      const { token } = await grantAndToken(rig, keyPair())
      const page = `/apps/${enc(NOTES)}/ui`
      expect((await rig.call(page, { host: rig.label(NOTES), headers: { [APP_DEVICE_HEADER]: token } })).status).toBe(200)
      // The same token, taken to another app's host.
      const stolen = await rig.call(`/apps/${enc(OTHER)}/tool-call`, { method: "POST", host: rig.label(OTHER), headers: { origin: rig.own(OTHER), [APP_DEVICE_HEADER]: token }, body: JSON.stringify({ name: "app_data_read", args: {} }) })
      expect(stolen.status).toBe(403)
      expect(stolen.body).toMatch(/device_token_refused/)
      const stolenPage = await rig.call(`/apps/${enc(OTHER)}/ui`, { host: rig.label(OTHER), headers: { [APP_DEVICE_HEADER]: token } })
      expect(stolenPage.body).toMatch(/device_token_refused/)
      // On the usual host, whatever the route.
      for (const p of ["/mcp", "/health", "/sessions", `/apps/${enc(PLAIN)}/ui`]) {
        const a = await rig.call(p, { method: p === "/mcp" ? "POST" : "GET", headers: { [APP_DEVICE_HEADER]: token, authorization: "Bearer test-bearer" }, ...(p === "/mcp" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}) })
        expect(a.status, p).toBe(403)
        expect(a.body, p).toMatch(/device_token_refused/)
      }
    })
  })

  it("even valid, cannot act through its own app's tool-call, link-auth or external-blob yet: 403, and no tool is called", async () => {
    await withServer(async rig => {
      const { token } = await grantAndToken(rig, keyPair())
      const own = { host: rig.label(NOTES), headers: { origin: rig.own(NOTES), [APP_DEVICE_HEADER]: token } }
      const cases: Array<[string, Init]> = [
        ["tool-call", { method: "POST", ...own, body: JSON.stringify({ name: "app_data_read", args: {} }) }],
        ["link-auth", { method: "POST", ...own, body: JSON.stringify({}) }],
        ["link-auth", { ...own }],
        ["external-blob", { ...own }],
        ["external-blob", { method: "POST", ...own, body: JSON.stringify({}) }],
      ]
      for (const [step, init] of cases) {
        const a = await rig.call(`/apps/${enc(NOTES)}/${step}`, init)
        expect(a.status, `${step} ${init.method ?? "GET"}`).toBe(403)
        expect(a.json.error, `${step} ${init.method ?? "GET"}`).toBe("device_token_not_supported_here")
      }
      expect(toolCalls).toEqual([])
      // The same tool call without the header reaches the tool: the refusal is the token's, not the route's.
      const plain = await rig.call(`/apps/${enc(NOTES)}/tool-call`, { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ name: "app_data_read", args: {} }) })
      expect(plain.json.error).not.toBe("device_token_not_supported_here")
    })
  })

  it("that is not valid is refused on another route and on /mcp, never read as no token", async () => {
    await withServer(async rig => {
      for (const bad of ["x".repeat(43), "", "short"]) {
        const page = await rig.call(`/apps/${enc(NOTES)}/ui`, { host: rig.label(NOTES), headers: { [APP_DEVICE_HEADER]: bad } })
        expect(page.status, bad).toBe(403)
        expect(page.body, bad).toMatch(/device_token_refused/)
        const mcp = await rig.call("/mcp", { method: "POST", headers: { [APP_DEVICE_HEADER]: bad, authorization: "Bearer test-bearer" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
        expect(mcp.status, bad).toBe(403)
        expect(mcp.body, bad).toMatch(/device_token_refused/)
      }
      // The same requests without the header are not refused for it.
      expect((await rig.call(`/apps/${enc(NOTES)}/ui`, { host: rig.label(NOTES) })).status).toBe(200)
    })
  })

  it("of a revoked grant, or of one at 12 h + 1 s, is refused over HTTP, and no new one is given", async () => {
    await withServer(async rig => {
      const page = `/apps/${enc(NOTES)}/ui`
      const k = keyPair()
      const { grantId, token } = await grantAndToken(rig, k)
      const revoked = await rig.call(route(NOTES, "revoke"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "revoke", rig.own(NOTES), NOTES, { grantId }) })
      expect(revoked.status, revoked.body).toBe(200)
      expect((await rig.call(page, { host: rig.label(NOTES), headers: { [APP_DEVICE_HEADER]: token } })).body).toMatch(/device_token_refused/)
      const again = await rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "exchange", rig.own(NOTES), NOTES, { grantId }) })
      expect(again.status).toBe(403)
      expect(again.json.error).toBe("device_grant_revoked")

      t += DEVICE_REQUEST_MIN_INTERVAL_MS
      const k2 = keyPair()
      const second = await grantAndToken(rig, k2)
      t += DEVICE_GRANT_MAX_MS + 1000
      expect((await rig.call(page, { host: rig.label(NOTES), headers: { [APP_DEVICE_HEADER]: second.token } })).body).toMatch(/device_token_refused/)
      const late = await rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k2, "exchange", rig.own(NOTES), NOTES, { grantId: second.grantId }) })
      expect(late.status).toBe(403)
      expect(late.json.error).toBe("device_grant_expired")
    })
  })

  it("is never given without the owner's yes: the page waits, then is told no", async () => {
    await withServer(async rig => {
      const k = keyPair()
      const asked = await rig.call(route(NOTES, "request"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ publicKey: k.publicKey }) })
      const requestId = asked.json.requestId as string
      const exchange = () => rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "exchange", rig.own(NOTES), NOTES, { requestId }) })
      expect((await exchange()).json.error).toBe("device_grant_pending")
      // A second request while this one waits is busy.
      expect((await rig.call(route(NOTES, "request"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ publicKey: keyPair().publicKey }) })).json.error).toBe("device_grant_busy")
      await engine.decideByChannel(requestId, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" })
      expect((await exchange()).json.error).toBe("device_grant_refused")
    })
  })
})

describe("with reads and unclassified acts refused to a caller without an operator's proof", () => {
  const CLOSED = { refuse: ["local_read", "unclassified"] }
  const gateRefused = (a: Answer) => a.json.error === "operator_proof_required"
  beforeEach(async () => {
    resetAnonymousOperatorPolicy()
    const home = process.env.AGENTPROTO_HOME!
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: CLOSED } } }))
    noteAnonymousOperatorChange()
    const active = await anonymousOperatorSetting()
    expect(active === "allow" ? [] : [...active.refuse].sort()).toEqual(["device_pairing", ...CLOSED.refuse].sort())
  })
  afterEach(() => resetAnonymousOperatorPolicy())

  it("the three routes still reach their handler on an isolated app's own host", async () => {
    await withServer(async rig => {
      const k = keyPair()
      const asked = await rig.call(route(NOTES, "request"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ publicKey: k.publicKey }) })
      expect(gateRefused(asked), asked.body).toBe(false)
      expect(asked.status, asked.body).toBe(202)
      const requestId = asked.json.requestId as string
      const pending = await rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "exchange", rig.own(NOTES), NOTES, { requestId }) })
      expect(gateRefused(pending), pending.body).toBe(false)
      expect(pending.json.error).toBe("device_grant_pending")
      const grantId = (await approve(requestId)).deviceGrantOutcome!.grantId!
      const got = await rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "exchange", rig.own(NOTES), NOTES, { requestId }) })
      expect(gateRefused(got), got.body).toBe(false)
      expect(got.status, got.body).toBe(200)
      expect(got.json.grantId).toBe(grantId)
      const revoked = await rig.call(route(NOTES, "revoke"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "revoke", rig.own(NOTES), NOTES, { grantId }) })
      expect(gateRefused(revoked), revoked.body).toBe(false)
      expect(revoked.status, revoked.body).toBe(200)
    })
  })

  it("on the usual host, or for an app not served on its own origin, the routes answer 403: no request opened, no grant written", async () => {
    await withServer(async rig => {
      const k = keyPair()
      for (const step of ["request", "exchange", "revoke"] as const) {
        const cases: Array<[string, string, Init]> = [
          ["usual host, own Origin", NOTES, { method: "POST", headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ publicKey: k.publicKey }) }],
          ["usual host, bearer", NOTES, { method: "POST", headers: { authorization: "Bearer test-bearer" }, body: JSON.stringify({ publicKey: k.publicKey }) }],
          ["app not isolated", PLAIN, { method: "POST", headers: { authorization: "Bearer test-bearer", origin: `http://127.0.0.1:${rig.port}` }, body: JSON.stringify({ publicKey: k.publicKey }) }],
        ]
        for (const [name, appId, init] of cases) {
          const a = await rig.call(route(appId, step), init)
          expect(a.status, `${step} ${name}`).toBe(403)
        }
      }
      expect(engine.list()).toEqual([])
      expect(grants.list()).toEqual([])
    })
  })

  it("without the owner's yes, an exchange gives no token", async () => {
    await withServer(async rig => {
      const k = keyPair()
      const asked = await rig.call(route(NOTES, "request"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: JSON.stringify({ publicKey: k.publicKey }) })
      const requestId = asked.json.requestId as string
      const exchange = () => rig.call(route(NOTES, "exchange"), { method: "POST", host: rig.label(NOTES), headers: { origin: rig.own(NOTES) }, body: signedBody(k, "exchange", rig.own(NOTES), NOTES, { requestId }) })
      const waiting = await exchange()
      expect(waiting.json.error).toBe("device_grant_pending")
      expect(waiting.json.token).toBeUndefined()
      await engine.decideByChannel(requestId, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" })
      const refused = await exchange()
      expect(refused.json.error).toBe("device_grant_refused")
      expect(refused.json.token).toBeUndefined()
      expect(grants.list()).toEqual([])
    })
  })
})
