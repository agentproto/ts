/**
 * A screen calling a tool of another app through the bridge's `callAppTool`
 * (`POST /apps/:origin/tool-call?crossApp=<target>`), behaving like a page: same
 * origin, no daemon bearer. Made-up apps and a fake imported tool, no network.
 *
 * The rule under test: the call is accepted only when the origin declares the
 * target tool in `ui.crossApp`, the target exposes it, and (for `write`) the
 * target also lists it in its own `ui.tools`; then it meets every gate a direct
 * `POST /apps/:target/tool-call` meets. It must never reach more than that
 * direct post does.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import type { IncomingMessage } from "node:http"
import { crossAppCallRefusal, crossAppCallRoute } from "../http/routes/cross-app-call.js"
import { exposedToolGrantsFor } from "../tools/exposed-tools-policy.js"
import { APP_AGENT_META_KEY } from "../sessions/contract.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry } from "../apps/registry.js"
import { registerExposedAppTools } from "../apps/exposed-tools.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const conversations: ConversationStore = {
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
}
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

const FRONT = "@acme/front-desk"
const LEDGER = "@acme/ledger-box"
const SPARE = "@acme/spare-box"
const BEARER = "test-bearer"
const FORWARDED = { "x-forwarded-for": "203.0.113.7" }

const imp = (name: string, access: "read" | "write" | "approve") => ({
  id: `imported:fake/${name}`,
  mcpName: name,
  access,
  description: `Tool ${name}.`,
})

const ledgerExposes = {
  prefix: "ledger",
  agents: [],
  workflows: [],
  tools: [
    imp("list_entries", "read"),
    imp("peek_totals", "read"),
    imp("add_entry", "write"),
    imp("post_totals", "write"),
    imp("void_entry", "write"),
    imp("sign_off", "approve"),
  ],
}
const spareExposes = { prefix: "spare", agents: [], workflows: [], tools: [imp("list_entries", "read"), imp("add_entry", "write")] }
const tid = (name: string) => `imported:fake/${name}`

/** Declared by the front screen, exposed (or not) by the ledger. */
const FRONT_DECLARES = [
  { app: LEDGER, tools: ["list_entries", "add_entry", "void_entry", "sign_off", "ghost_read", "ghost_write"].map(tid) },
  // The third app is declared for its own tools only.
  { app: SPARE, tools: [tid("list_entries"), tid("add_entry")] },
]

/** The tools the cross-app path must accept, each a read or a write. */
const ACCEPTED: readonly { name: string; access: "read" | "write" }[] = [
  { name: "list_entries", access: "read" },
  { name: "add_entry", access: "write" },
]

describe("a screen calls a tool of another app (callAppTool)", () => {
  let dir: string
  afterEach(async () => {
    resetAppLinkSigningKeyCacheForTests()
    vi.restoreAllMocks()
    delete process.env.AGENTPROTO_OPERATOR_APPS
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  type Page = {
    origin: string
    /** What the bridge's callAppTool sends: this app's own route, the target in the query. */
    cross: (origin: string, target: string, tool: string, args?: Record<string, unknown>, headers?: Record<string, string>) => Promise<Response>
    /** A page's own direct fetch to an app's route. */
    direct: (appId: string, tool: string, args?: Record<string, unknown>, headers?: Record<string, string>) => Promise<Response>
    html: (appId: string) => Promise<string>
    mintLink: (appId: string) => string
    imported: ReturnType<typeof vi.fn>
    registry: ReturnType<typeof createAppRegistry>
    journal: () => string[]
  }

  async function run(fn: (page: Page) => Promise<void>, opts: { declare?: boolean } = {}) {
    dir = await mkdtemp(join(tmpdir(), "agentproto-cross-app-write-"))
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>front</body></html>")
    const keyPath = join(dir, "app_link_hmac")
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: FRONT, dir, agents: [], workflows: [], unvalidatedAgentTools: [],
      ui: { path: join(dir, "ui.html"), tools: [], ...(opts.declare === false ? {} : { crossApp: FRONT_DECLARES }) },
    })
    appRegistry.upsertApp({
      appId: LEDGER, dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: ledgerExposes,
      // The ledger's author opened these two write tools to a page; not void_entry, not sign_off.
      ui: { path: join(dir, "ui.html"), tools: [tid("add_entry"), tid("post_totals"), tid("sign_off")] },
    })
    appRegistry.upsertApp({ appId: SPARE, dir, agents: [], workflows: [], unvalidatedAgentTools: [], exposes: spareExposes })
    const imported = vi.fn(async (_alias: string, tool: string) => ({
      content: [{ type: "text", text: JSON.stringify({ tool }) }],
    }))
    const lines: string[] = []
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")) })
    const registry = createSessionsRegistry({ persist: false, spawnPty: () => ({ pid: 1, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} }) })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "bearer", token: BEARER },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      meta: { workspace: process.cwd(), registered: [] },
      sessions: registry,
      resolveAgentAdapter: (async () => { throw new Error("not used in this test") }) as never,
      appRegistry,
      appLinkKeyPath: keyPath,
      appToolCallDeps: { exposedToolsMode: "read", callImportedTool: imported, dispatchTool: async (tool, args) => ({ tool, args }) },
    } satisfies RuntimeHttpServerOptions)
    const origin = `http://127.0.0.1:${port}`
    const pageHeaders = (appId: string) => ({ origin, referer: `${origin}/apps/${encodeURIComponent(appId)}/ui`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" })
    const post = (appId: string, query: string, tool: string, args: Record<string, unknown>, headers: Record<string, string>, from = appId) =>
      fetch(`${origin}/apps/${encodeURIComponent(appId)}/tool-call${query}`, {
        method: "POST",
        headers: { ...pageHeaders(from), "content-type": "application/json", ...headers },
        body: JSON.stringify({ tool, args }),
      })
    try {
      await fn({
        origin,
        cross: (from, target, tool, args = {}, headers = {}) => post(from, `?crossApp=${encodeURIComponent(target)}`, tool, args, headers),
        direct: (appId, tool, args = {}, headers = {}) => post(appId, "", tool, args, headers),
        html: async appId => (await fetch(`${origin}/apps/${encodeURIComponent(appId)}/ui`, { headers: { accept: "text/html" } })).text(),
        mintLink: appId => mintAppLinkSessionToken({ appId, claims: { sessionId: "s1", telegramUserId: "42" }, ttlMs: 60_000, keyPath }).token,
        imported,
        registry: appRegistry,
        journal: () => lines.filter(l => l.startsWith("app_cross_call:")),
      })
    } finally {
      await http.stop()
      registry.shutdown()
    }
  }

  const bodyText = async (res: Response) => JSON.stringify(await res.json())
  const accepted = async (res: Response) => res.status === 200 && !(await bodyText(res.clone())).includes("app_tool_call:")

  describe("accepted", () => {
    it.each(ACCEPTED)("the screen calls a declared, exposed $access tool ($name)", async ({ name }) => {
      await run(async page => {
        const res = await page.cross(FRONT, LEDGER, tid(name))
        expect(await accepted(res)).toBe(true)
        expect(page.imported).toHaveBeenCalledTimes(1)
        expect(page.imported.mock.calls[0]![1]).toBe(name)
      })
    })

    it.each(ACCEPTED)("no widening: the same anonymous call posted directly to the target is accepted too ($name)", async ({ name }) => {
      await run(async page => {
        const viaScreen = await page.cross(FRONT, LEDGER, tid(name), { n: 1 })
        const direct = await page.direct(LEDGER, tid(name), { n: 1 })
        expect(await accepted(viaScreen)).toBe(true)
        expect(await accepted(direct)).toBe(true)
        expect(page.imported).toHaveBeenCalledTimes(2)
      })
    })

    it("the injected bridge's callAppTool posts to its OWN route with the target in the query, and callTool is unchanged", async () => {
      await run(async page => {
        const html = await page.html(FRONT)
        expect(html).toMatch(/JSON\.stringify\(\{ tool: name, args: args \|\| \{\}, requestId: newRequestId\(\) \}\)/)
        const script = /<script>\n\(function \(\) \{\n  window\.__AGENTPROTO_UI_TRANSPORT__[\s\S]*?<\/script>/.exec(html)![0].replace(/^<script>|<\/script>$/g, "")
        const sent: { url: string; init: { method: string; body: string; headers: Record<string, string> } }[] = []
        const win: Record<string, unknown> = {}
        const fetchStub = async (url: string, init: { method: string; body: string; headers: Record<string, string> }) => {
          sent.push({ url: String(url), init })
          return { ok: true, status: 200, json: async () => ({ content: [] }) }
        }
        runInNewContext(script, {
          window: win, URL, URLSearchParams, Promise, fetch: fetchStub, history: { state: null, replaceState() {} },
          location: { href: `${page.origin}/apps/${encodeURIComponent(FRONT)}/ui`, protocol: "http:", hostname: "127.0.0.1", origin: page.origin, hash: "", pathname: `/apps/${encodeURIComponent(FRONT)}/ui`, search: "" },
        })
        const bridge = await (win.McpApp as { connect(): Promise<Record<string, (...a: unknown[]) => Promise<unknown>>> }).connect()
        await bridge.callTool!("plain_tool", { a: 1 })
        await bridge.callAppTool!(LEDGER, tid("list_entries"), { b: 2 })
        expect(sent[0]!.url).toBe("./tool-call")
        // The body is `{ tool, args, requestId }`: the request id is a sibling of `args`, in the shape the route accepts.
        const requestIdOf = (body: string) => (JSON.parse(body) as { requestId?: unknown }).requestId
        expect(JSON.parse(sent[0]!.init.body)).toEqual({ tool: "plain_tool", args: { a: 1 }, requestId: expect.stringMatching(/^[A-Za-z0-9_.:-]{1,128}$/) })
        expect(sent[1]!.url).toBe(`${page.origin}/apps/${encodeURIComponent(FRONT)}/tool-call?crossApp=${encodeURIComponent(LEDGER)}`)
        expect(JSON.parse(sent[1]!.init.body)).toEqual({ tool: tid("list_entries"), args: { b: 2 }, requestId: expect.stringMatching(/^[A-Za-z0-9_.:-]{1,128}$/) })
        // Two calls, two ids: a second click is a new call, not a resend.
        expect(requestIdOf(sent[0]!.init.body)).not.toBe(requestIdOf(sent[1]!.init.body))
        await expect(bridge.callAppTool!("", "x")).rejects.toThrow(/required/)
      })
    })
  })

  describe("refused", () => {
    const rows = [
      { access: "read", declaredExposed: "list_entries", notDeclared: "peek_totals", notExposed: "ghost_read" },
      { access: "write", declaredExposed: "add_entry", notDeclared: "post_totals", notExposed: "ghost_write" },
    ] as const

    describe.each(rows)("$access", row => {
      it("a tool the screen did not declare", async () => {
        await run(async page => {
          const res = await page.cross(FRONT, LEDGER, tid(row.notDeclared))
          expect(res.status).toBe(403)
          expect(await bodyText(res)).toContain("does not declare")
          expect(page.imported).not.toHaveBeenCalled()
        })
      })

      it("a tool declared but not exposed by the target", async () => {
        await run(async page => {
          const res = await page.cross(FRONT, LEDGER, tid(row.notExposed))
          expect(res.status).toBe(403)
          expect(await bodyText(res)).toContain("does not expose")
          expect(page.imported).not.toHaveBeenCalled()
        })
      })

      it("an app the screen did not declare", async () => {
        await run(async page => {
          const res = await page.cross(SPARE, LEDGER, tid(row.declaredExposed))
          expect(res.status).toBe(403)
          expect(await bodyText(res)).toContain("does not declare")
          expect(page.imported).not.toHaveBeenCalled()
        }, {})
      })

      it("another app's declaration used in place of the target's", async () => {
        await run(async page => {
          // The front declares the spare box's list_entries/add_entry, and the ledger has the same ids,
          // but the declaration is per app: naming the ledger needs the ledger's own entry.
          const res = await page.cross(FRONT, LEDGER, tid(row.declaredExposed))
          expect(res.status).toBe(200)
          page.registry.upsertApp({
            ...page.registry.getApp(FRONT)!,
            ui: { ...page.registry.getApp(FRONT)!.ui!, crossApp: [{ app: SPARE, tools: FRONT_DECLARES[1]!.tools }] },
          })
          const refused = await page.cross(FRONT, LEDGER, tid(row.declaredExposed))
          expect(refused.status).toBe(403)
          expect(await bodyText(refused)).toContain("does not declare")
          expect(page.imported).toHaveBeenCalledTimes(1)
        })
      })

      it("a link-session token", async () => {
        await run(async page => {
          const token = page.mintLink(FRONT)
          const res = await page.cross(FRONT, LEDGER, tid(row.declaredExposed), {}, { ...FORWARDED, authorization: `Bearer ${token}` })
          expect(res.status).toBe(403)
          expect(await bodyText(res)).toContain("link-session or device token")
          const other = await page.cross(FRONT, LEDGER, tid(row.declaredExposed), {}, { ...FORWARDED, authorization: `Bearer ${page.mintLink(LEDGER)}` })
          expect([401, 403]).toContain(other.status)
          expect(page.imported).not.toHaveBeenCalled()
        })
      })
    })

    it("a device token: the route helper flags it, the refusal says so and journals it, and the HTTP route dispatches nothing", async () => {
      await run(async page => {
        const req = (headers: Record<string, string>) => ({ url: `/apps/x/tool-call?crossApp=${encodeURIComponent(LEDGER)}`, headers }) as unknown as IncomingMessage
        const served = (id: string) => id
        const viaHeader = crossAppCallRoute(req({ authorization: "Bearer dvt_abc123" }), FRONT, served)
        const viaCookie = crossAppCallRoute(req({ cookie: "agentproto_device=dvt_abc123" }), FRONT, served)
        const none = crossAppCallRoute(req({}), FRONT, served)
        expect(viaHeader.crossCall).toEqual({ originAppId: FRONT, targetAppId: LEDGER, tokenPresented: true })
        expect(viaCookie.crossCall?.tokenPresented).toBe(true)
        expect(none.crossCall?.tokenPresented).toBe(false)
        expect(viaHeader.routeAppId).toBe(LEDGER)
        // Even a declared, exposed read tool is refused when a device token rode on the request.
        expect(crossAppCallRefusal(page.registry, viaHeader.crossCall!, tid("list_entries"))).toMatchObject({ code: "link_or_device_token" })
        expect(crossAppCallRefusal(page.registry, none.crossCall!, tid("list_entries"))).toBeUndefined()
        expect(page.journal()).toEqual([
          `app_cross_call: originRouteApp=${FRONT} targetApp=${LEDGER} tool=${tid("list_entries")} result=refused:link_or_device_token`,
        ])
        // On the wire an unknown device token is answered by the device gate before the decision: nothing runs.
        const res = await page.cross(FRONT, LEDGER, tid("list_entries"), {}, { authorization: "Bearer dvt_unknowntoken" })
        expect(res.status).toBe(401)
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("without a declaration the target is not reachable through the new method", async () => {
      await run(async page => {
        const res = await page.cross(FRONT, LEDGER, tid("list_entries"))
        expect(res.status).toBe(403)
        expect(page.imported).not.toHaveBeenCalled()
      }, { declare: false })
    })

    it("an exposed write tool the target does not list in ui.tools stays refused, declared or not, and a direct post is refused too", async () => {
      await run(async page => {
        const viaScreen = await page.cross(FRONT, LEDGER, tid("void_entry"))
        expect(viaScreen.status).toBe(403)
        const text = await bodyText(viaScreen)
        expect(text).toContain("not in that app's ui.tools")
        expect(text).toContain("cannot reach it directly either")
        const direct = await page.direct(LEDGER, tid("void_entry"))
        expect(await bodyText(direct)).toMatch(/access: write, which needs a caller session/)
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("an access: approve tool is refused across apps in this version", async () => {
      await run(async page => {
        const res = await page.cross(FRONT, LEDGER, tid("sign_off"))
        expect(res.status).toBe(403)
        expect(await bodyText(res)).toContain("access: approve")
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("an app_tool_call meta-call is never a cross-app target", async () => {
      await run(async page => {
        const res = await page.cross(FRONT, LEDGER, "app_tool_call", { appId: LEDGER, tool: tid("list_entries") })
        expect(res.status).toBe(403)
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("the target's operator gate still refuses a write through the front", async () => {
      process.env.AGENTPROTO_OPERATOR_APPS = LEDGER
      await run(async page => {
        const write = await page.cross(FRONT, LEDGER, tid("add_entry"))
        expect(write.status).toBe(403)
        expect(await bodyText(write)).toContain("app_operator_required")
        expect(page.journal()).toEqual([
          `app_cross_call: originRouteApp=${FRONT} targetApp=${LEDGER} tool=${tid("add_entry")} result=refused:app_operator_required`,
        ])
        const direct = await page.direct(LEDGER, tid("add_entry"))
        expect(direct.status).toBe(403)
        // An anonymous read of an exposed read tool is what the gate allows on a direct post too.
        expect(await accepted(await page.cross(FRONT, LEDGER, tid("list_entries")))).toBe(true)
        expect(page.imported).toHaveBeenCalledTimes(1)
      })
    })

    it("over the tunnel the call needs the daemon bearer like a direct post", async () => {
      await run(async page => {
        const res = await page.cross(FRONT, LEDGER, tid("list_entries"), {}, FORWARDED)
        expect(res.status).toBe(401)
        const ok = await page.cross(FRONT, LEDGER, tid("list_entries"), {}, { ...FORWARDED, authorization: `Bearer ${BEARER}` })
        expect(ok.status).toBe(200)
      })
    })
  })

  describe("nothing changes without a cross-app call", () => {
    it("a direct page post to the target's route behaves as before: read answers, write outside ui.tools is refused", async () => {
      await run(async page => {
        expect(await accepted(await page.direct(LEDGER, tid("list_entries")))).toBe(true)
        expect(await bodyText(await page.direct(LEDGER, tid("void_entry")))).toMatch(/needs a caller session/)
      }, { declare: false })
    })

    it("the front's own route still refuses an app_tool_call meta-call naming another app with 400", async () => {
      await run(async page => {
        const res = await page.direct(FRONT, "app_tool_call", { appId: LEDGER, tool: tid("list_entries") })
        expect(res.status).toBe(400)
      })
    })

    it("the declaration gives the app's agent no tool and no grant", async () => {
      await run(async page => {
        const meta = { [APP_AGENT_META_KEY]: FRONT }
        expect([...exposedToolGrantsFor(page.registry, meta)]).toEqual([])
        const listFor = async (callerMeta: Record<string, string>) => {
          const server = new McpServer({ name: "gateway", version: "0" })
          await registerExposedAppTools(server, {
            appRegistry: page.registry, mode: "read", callImportedTool: page.imported,
            caller: { sessionId: "s1", grants: exposedToolGrantsFor(page.registry, callerMeta) },
          })
          const [c, s] = InMemoryTransport.createLinkedPair()
          await server.connect(s)
          const client = new Client({ name: "t", version: "0" }, { capabilities: {} })
          await client.connect(c)
          return (await client.listTools()).tools.map(t => t.name).sort()
        }
        const withDeclaration = await listFor(meta)
        expect(withDeclaration).toEqual(await listFor({ [APP_AGENT_META_KEY]: SPARE }))
        expect(withDeclaration).not.toContain("ledger_add_entry")
        expect(withDeclaration).not.toContain("ledger_void_entry")
      })
    })
  })

  describe("journal", () => {
    it("notes an accepted and a refused call with origin, target, tool and result, never the arguments", async () => {
      await run(async page => {
        await page.cross(FRONT, LEDGER, tid("add_entry"), { memo: "SECRET-MEMO-VALUE" })
        await page.cross(FRONT, LEDGER, tid("void_entry"), { memo: "SECRET-MEMO-VALUE" })
        await page.cross(SPARE, LEDGER, tid("list_entries"))
        const lines = page.journal()
        expect(lines).toEqual([
          `app_cross_call: originRouteApp=${FRONT} targetApp=${LEDGER} tool=${tid("add_entry")} result=ok`,
          `app_cross_call: originRouteApp=${FRONT} targetApp=${LEDGER} tool=${tid("void_entry")} result=refused:write_not_in_ui_tools`,
          `app_cross_call: originRouteApp=${SPARE} targetApp=${LEDGER} tool=${tid("list_entries")} result=refused:not_declared`,
        ])
        expect(lines.join("\n")).not.toContain("SECRET-MEMO-VALUE")
      })
    })
  })
})
