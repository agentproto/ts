/**
 * The host's page calling a module through a role (`callModuleRole`, `POST /apps/:host/tool-call` with `{ moduleRole }`),
 * and a screen calling an `access: approve` tool of another app when the host can keep the approval request. Made-up apps
 * (`@acme/...`), a fake imported tool and a fake approval engine, no network.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { createMcpServer } from "@agentproto/mcp-server"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import { handleModuleRoleCall } from "../http/routes/module-role-call.js"
import { createRuntimeEvents } from "../events.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createAppRegistry, type InstalledApp } from "../apps/registry.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import type { AppToolApprovals } from "../apps/tool-approval.js"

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
  async read() { return { meta: {} as never, turns: [] } },
  async list() { return [] },
  pathFor: (id: string) => id,
}
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

const HOST = "@acme/studio"
const VIDEOS = "@acme/promo-videos"
const REELS = "@acme/reels"
const LEDGER = "@acme/ledger-box"
const BEARER = "test-bearer"
const tid = (name: string) => `imported:fake/${name}`
const imp = (name: string, access: "read" | "write" | "approve") => ({ id: tid(name), mcpName: name, access, description: `Tool ${name}.` })

const SLOT = {
  id: "video-type",
  version: "1.0.0",
  schema: ".agentproto/slots/video-type.schema.json",
  roles: {
    projects: { kind: "tool", access: "read", required: true },
    revise: { kind: "tool", access: "write" },
    produce: { kind: "workflow" },
  },
} as const

type Decision = "approved" | "denied"

describe("module roles from a page, and an approve tool across apps", () => {
  let dir: string
  afterEach(async () => {
    resetAppLinkSigningKeyCacheForTests()
    vi.restoreAllMocks()
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function run(
    fn: (page: {
      origin: string
      role: (slot: string, role: string, args?: Record<string, unknown>, extra?: { module?: string; headers?: Record<string, string> }) => Promise<Response>
      cross: (target: string, tool: string, args?: Record<string, unknown>) => Promise<Response>
      imported: ReturnType<typeof vi.fn>
      runner: { startFromFile: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn> }
      approvals: { requests: unknown[]; consumed: unknown[] }
      registry: ReturnType<typeof createAppRegistry>
      mintLink: (appId: string) => string
      html: (appId: string) => Promise<string>
      setup: () => Promise<void>
    }) => Promise<void>,
    opts: { withApprovals?: Decision | false; videosUi?: string[]; videosAccess?: "read" | "write"; second?: boolean; mode?: "read" | "all" | "off" } = {},
  ) {
    dir = await mkdtemp(join(tmpdir(), "agentproto-module-role-"))
    const hostDir = join(dir, "host")
    const videosDir = join(dir, "videos")
    const reelsDir = join(dir, "reels")
    for (const d of [join(hostDir, ".agentproto", "slots"), join(videosDir, ".agentproto"), join(reelsDir, ".agentproto")]) await mkdir(d, { recursive: true })
    await writeFile(join(hostDir, SLOT.schema), JSON.stringify({ type: "object", required: ["label"], properties: { label: { type: "string" } } }))
    await writeFile(join(videosDir, ".agentproto", "video-type.yaml"), "label: Promo\n")
    await writeFile(join(reelsDir, ".agentproto", "video-type.yaml"), "label: Reels\n")
    await writeFile(join(dir, "ui.html"), "<!doctype html><html><head></head><body>x</body></html>")
    const keyPath = join(dir, "app_link_hmac")
    const appRegistry = createAppRegistry()
    const base = { agents: [], workflows: [], unvalidatedAgentTools: [] }
    const uiOf = (tools: string[], crossApp?: unknown) => ({ path: join(dir, "ui.html"), tools, ...(crossApp ? { crossApp: crossApp as never } : {}) })
    const install = (): void => {
      appRegistry.upsertApp({
        ...base, appId: HOST, dir: hostDir, moduleSlots: [SLOT as never],
        ui: uiOf([], [{ app: LEDGER, tools: [tid("sign_off"), tid("add_entry"), tid("void_entry")] }]),
      })
      appRegistry.upsertApp({
        ...base, appId: VIDEOS, dir: videosDir, requires: [HOST], workflows: [{ id: "make-video", path: join(videosDir, "make.md") }],
        exposes: { prefix: "promo", agents: [], workflows: ["make-video"], tools: [imp("list_projects", "read"), imp("revise_project", "write"), imp("secret_read", "read")] },
        moduleOf: [{
          app: HOST, slot: "video-type", version: "^1", descriptor: ".agentproto/video-type.yaml",
          roles: { projects: tid("list_projects"), produce: "make-video", revise: tid("revise_project") },
        }],
        ui: uiOf(opts.videosUi ?? []),
      })
      if (opts.second) {
        appRegistry.upsertApp({
          ...base, appId: REELS, dir: reelsDir, requires: [HOST],
          exposes: { prefix: "reels", agents: [], workflows: [], tools: [imp("reel_projects", "read")] },
          moduleOf: [{ app: HOST, slot: "video-type", descriptor: ".agentproto/video-type.yaml", roles: { projects: tid("reel_projects") } }],
        })
      }
      appRegistry.upsertApp({
        ...base, appId: LEDGER, dir: hostDir,
        exposes: { prefix: "ledger", agents: [], workflows: [], tools: [imp("add_entry", "write"), imp("void_entry", "write"), imp("sign_off", "approve")] },
        // The ledger opened `add_entry` to a page; not `void_entry`. The approve tool is never in ui.tools.
        ui: uiOf([tid("add_entry")]),
      })
    }
    install()
    const imported = vi.fn(async (_alias: string, tool: string) => ({ content: [{ type: "text", text: JSON.stringify({ tool }) }] }))
    const runner = {
      startFromFile: vi.fn(async () => ({ runId: "run_7" })),
      status: vi.fn(() => ({ status: "done", output: { video: "v1" } })),
    }
    const approvals = { requests: [] as unknown[], consumed: [] as unknown[] }
    const engine: AppToolApprovals = {
      request(input) { approvals.requests.push(input); return { id: "apr_1", status: "pending" } },
      async wait() { return { id: "apr_1", status: (opts.withApprovals === "denied" ? "denied" : "approved") as never } },
      consume(_id, _requester, payload) { approvals.consumed.push(payload); return undefined },
    }
    vi.spyOn(console, "error").mockImplementation(() => {})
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
      workflowRunner: runner as never,
      appToolCallDeps: {
        exposedToolsMode: opts.mode ?? "read", callImportedTool: imported, dispatchTool: async (tool, args) => ({ tool, args }),
        ...(opts.withApprovals ? { approvals: engine, approvalTimeoutMs: 1_000 } : {}),
      },
    } satisfies RuntimeHttpServerOptions)
    const origin = `http://127.0.0.1:${port}`
    const pageHeaders = (appId: string) => ({ origin, referer: `${origin}/apps/${encodeURIComponent(appId)}/ui`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "content-type": "application/json" })
    const rid = (): string => Math.random().toString(16).slice(2).padEnd(20, "0")
    try {
      await fn({
        origin,
        role: (slot, role, args = {}, extra = {}) =>
          fetch(`${origin}/apps/${encodeURIComponent(HOST)}/tool-call`, {
            method: "POST",
            headers: { ...pageHeaders(HOST), ...(extra.headers ?? {}) },
            body: JSON.stringify({ moduleRole: { slot, role, ...(extra.module ? { module: extra.module } : {}) }, args, requestId: rid() }),
          }),
        cross: (target, tool, args = {}) =>
          fetch(`${origin}/apps/${encodeURIComponent(HOST)}/tool-call?crossApp=${encodeURIComponent(target)}`, {
            method: "POST", headers: pageHeaders(HOST), body: JSON.stringify({ tool, args, requestId: rid() }),
          }),
        imported, runner, approvals, registry: appRegistry,
        mintLink: appId => mintAppLinkSessionToken({ appId, claims: { sessionId: "s1", telegramUserId: "42" }, ttlMs: 60_000, keyPath }).token,
        html: async appId => (await fetch(`${origin}/apps/${encodeURIComponent(appId)}/ui`, { headers: { accept: "text/html" } })).text(),
        setup: async () => install(),
      })
    } finally {
      await http.stop()
      registry.shutdown()
    }
  }

  const json = async (res: Response) => (await res.json()) as Record<string, unknown>

  describe("callModuleRole from the page of the host", () => {
    it("calls the tool the module named for a read role, and nothing else", async () => {
      await run(async page => {
        const res = await page.role("video-type", "projects")
        expect(res.status).toBe(200)
        expect(page.imported).toHaveBeenCalledTimes(1)
        expect(page.imported.mock.calls[0]![1]).toBe("list_projects")
      })
    })

    it("starts the workflow of a workflow role through the runner, as a call of the host, and returns the run", async () => {
      await run(async page => {
        const res = await page.role("video-type", "produce", { brief: "launch" })
        expect(res.status).toBe(200)
        expect(page.runner.startFromFile).toHaveBeenCalledWith(expect.objectContaining({ appId: VIDEOS, input: { brief: "launch" }, callerApp: { appId: HOST, proved: false } }))
        expect(JSON.stringify(await json(res))).toContain("run_7")
      })
    })

    it("refuses a tool id given as a role, a workflow id given as a role and a role the slot does not declare", async () => {
      await run(async page => {
        for (const role of [tid("list_projects"), "make-video", "nope"]) {
          const res = await page.role("video-type", role)
          expect(res.status).toBe(403)
          expect((await json(res)).error).toBe("module_role_refused")
        }
        expect(page.imported).not.toHaveBeenCalled()
        expect(page.runner.startFromFile).not.toHaveBeenCalled()
      })
    })

    it("refuses an unknown slot, and a slot the host does not declare", async () => {
      await run(async page => {
        const res = await page.role("audio-type", "projects")
        expect(res.status).toBe(403)
        expect((await json(res)).code).toBe("no-module")
      })
    })

    it("does not make `ui.crossApp` a way in: a tool of the module that is not behind a role stays out of reach", async () => {
      await run(async page => {
        // `secret_read` is exposed by the module and filled by no role.
        const res = await page.role("video-type", tid("secret_read"))
        expect(res.status).toBe(403)
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("a write role is refused when the module never opened that entry to a page", async () => {
      await run(async page => {
        const res = await page.role("video-type", "revise")
        expect(res.status).toBe(403)
        expect(await json(res)).toMatchObject({ code: "write-not-opened-to-page" })
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("a write role runs when the module listed the entry in its own ui.tools", async () => {
      await run(async page => {
        const res = await page.role("video-type", "revise", { id: 1 })
        expect(res.status).toBe(200)
        expect(page.imported).toHaveBeenCalledTimes(1)
        expect(page.imported.mock.calls[0]![1]).toBe("revise_project")
      }, { videosUi: [tid("revise_project")] })
    })

    it("a role call adds nothing for anybody else: the module's ui.tools and the host's ui.tools are unchanged", async () => {
      await run(async page => {
        await page.role("video-type", "revise")
        expect(page.registry.getApp(VIDEOS)!.ui!.tools).toEqual([tid("revise_project")])
        expect(page.registry.getApp(HOST)!.ui!.tools).toEqual([])
        expect(page.registry.getApp(HOST)!.requiresApps).toBeUndefined()
      }, { videosUi: [tid("revise_project")] })
    })

    it("refuses a call whose binding stopped holding, naming the reason", async () => {
      await run(async page => {
        await rm(join(dir, "videos", ".agentproto", "video-type.yaml"))
        const res = await page.role("video-type", "projects")
        expect(res.status).toBe(403)
        expect(JSON.stringify(await json(res))).toContain("descriptor-missing")
      })
    })

    it("with two bound modules, a call that names none is ambiguous and one that names a module reaches it", async () => {
      await run(async page => {
        const ambiguous = await page.role("video-type", "projects")
        expect(ambiguous.status).toBe(403)
        expect((await json(ambiguous)).code).toBe("ambiguous-module")
        const named = await page.role("video-type", "projects", {}, { module: REELS })
        expect(named.status).toBe(200)
        expect(page.imported.mock.calls[0]![1]).toBe("reel_projects")
      }, { second: true })
    })

    it("a link token never calls a role", async () => {
      await run(async page => {
        const res = await page.role("video-type", "projects", {}, { headers: { authorization: `Bearer ${page.mintLink(HOST)}`, origin: "https://elsewhere.example" } })
        expect([401, 403]).toContain(res.status)
        expect(page.imported).not.toHaveBeenCalled()
      })
    })

    it("a bad body is a 400 and nothing runs", async () => {
      await run(async page => {
        const res = await fetch(`${page.origin}/apps/${encodeURIComponent(HOST)}/tool-call`, {
          method: "POST",
          headers: { origin: page.origin, referer: `${page.origin}/apps/${encodeURIComponent(HOST)}/ui`, "sec-fetch-site": "same-origin", "content-type": "application/json" },
          body: JSON.stringify({ moduleRole: { slot: "video-type" } }),
        })
        expect(res.status).toBe(400)
      })
    })

    it("the standalone bridge sends a role call to its own route, by slot and role, never a tool id", async () => {
      await run(async page => {
        const html = await page.html(HOST)
        const script = /<script>\n\(function \(\) \{\n  window\.__AGENTPROTO_UI_TRANSPORT__[\s\S]*?<\/script>/.exec(html)![0].replace(/^<script>|<\/script>$/g, "")
        const sent: { url: string; init: { body: string } }[] = []
        const win: Record<string, unknown> = {}
        runInNewContext(script, {
          window: win, URL, URLSearchParams, Promise,
          fetch: async (url: string, init: { body: string }) => { sent.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => ({ content: [] }) } },
          history: { state: null, replaceState() {} },
          location: { href: `${page.origin}/apps/${encodeURIComponent(HOST)}/ui`, protocol: "http:", hostname: "127.0.0.1", origin: page.origin, hash: "", pathname: `/apps/${encodeURIComponent(HOST)}/ui`, search: "" },
        })
        const bridge = await (win.McpApp as { connect(): Promise<Record<string, (...a: unknown[]) => Promise<unknown>>> }).connect()
        await bridge.callModuleRole!("video-type", "projects", { a: 1 }, { module: VIDEOS })
        expect(sent).toHaveLength(1)
        expect(sent[0]!.url).toBe(`${page.origin}/apps/${encodeURIComponent(HOST)}/tool-call`)
        expect(JSON.parse(sent[0]!.init.body)).toEqual({ moduleRole: { slot: "video-type", role: "projects", module: VIDEOS }, args: { a: 1 }, requestId: expect.any(String) })
        await expect(bridge.callModuleRole!("", "projects")).rejects.toThrow(/required/)
      })
    })
  })

  describe("handleModuleRoleCall", () => {
    const fakeRes = () => {
      const out: { status?: number; body?: string; headers?: unknown } = {}
      const res = {
        writableEnded: false, destroyed: false,
        once() { return res }, removeListener() { return res },
        writeHead(status: number, headers: unknown) { out.status = status; out.headers = headers; return res },
        end(body: string) { out.body = body; res.writableEnded = true },
      }
      return { res, out }
    }
    const refused = async (over: { linkClaims?: Record<string, string>; deviceCall?: boolean; anonymousOperator?: "read" | "refuse"; crossCall?: never }) => {
      const registry = createAppRegistry()
      const { res, out } = fakeRes()
      await handleModuleRoleCall({ headers: {}, url: "/x" } as never, res as never, {
        hostId: HOST, body: { moduleRole: { slot: "video-type", role: "projects" }, requestId: "r1" }, appRegistry: registry, deps: {}, ...over,
      })
      return out
    }

    it("keeps one caller's requestId from answering another caller", async () => {
      const registry = createAppRegistry()
      const getApp = vi.spyOn(registry, "getApp")
      const callAs = async (sessionId: string, requestId: string) => {
        const { res } = fakeRes()
        const before = getApp.mock.calls.length
        await handleModuleRoleCall({ headers: {}, url: "/x" } as never, res as never, {
          hostId: HOST, body: { moduleRole: { slot: "video-type", role: "projects" }, requestId }, appRegistry: registry, deps: { caller: { sessionId } } as never,
        })
        return getApp.mock.calls.length - before
      }
      expect(await callAs("sess-a", "same-id")).toBeGreaterThan(0)
      expect(await callAs("sess-a", "same-id")).toBe(0) // the same caller replays the stored answer
      expect(await callAs("sess-b", "same-id")).toBeGreaterThan(0) // another caller runs its own call
    })

    it("refuses a link token, a device token, an operator session and a cross-app route, before looking at any app", async () => {
      expect(await refused({ linkClaims: { sessionId: "s" } })).toMatchObject({ status: 403 })
      expect(JSON.parse((await refused({ deviceCall: true })).body!)).toMatchObject({ code: "link_or_device_token" })
      expect(JSON.parse((await refused({ anonymousOperator: "read" })).body!)).toMatchObject({ code: "operator" })
      expect(JSON.parse((await refused({ crossCall: { originAppId: HOST, targetAppId: VIDEOS, tokenPresented: false } as never })).body!)).toMatchObject({ code: "cross_app" })
    })
  })

  describe("a screen calling an approve tool of another app", () => {
    it("is refused when the host cannot keep the approval request (no engine), as before", async () => {
      await run(async page => {
        const res = await page.cross(LEDGER, tid("sign_off"))
        expect(res.status).toBe(403)
        expect(await json(res)).toMatchObject({ code: "approve_unsupported" })
        expect(page.imported).not.toHaveBeenCalled()
      }, { withApprovals: false })
    })

    it("keeps the request for the human who decides, and runs the tool only after the answer is approved", async () => {
      await run(async page => {
        const res = await page.cross(LEDGER, tid("sign_off"), { entry: 4 })
        expect(res.status).toBe(200)
        expect(JSON.stringify(await json(res))).not.toContain("tool was not executed")
        expect(page.approvals.requests).toHaveLength(1)
        expect(page.approvals.requests[0]).toMatchObject({ appId: LEDGER, kind: `cross-app-call:${LEDGER}/${tid("sign_off")}` })
        expect(page.approvals.consumed).toHaveLength(1)
        expect(page.imported).toHaveBeenCalledTimes(1)
        expect(page.imported.mock.calls[0]![1]).toBe("sign_off")
        expect(page.imported.mock.calls[0]![2]).toEqual({ entry: 4 })
      }, { withApprovals: "approved" })
    })

    it("leaves the tool unrun when the person denies it", async () => {
      await run(async page => {
        const res = await page.cross(LEDGER, tid("sign_off"))
        expect(JSON.stringify(await json(res))).toContain("approval denied; tool was not executed")
        expect(page.imported).not.toHaveBeenCalled()
        expect(page.approvals.consumed).toHaveLength(0)
      }, { withApprovals: "denied" })
    })

    it("does not touch rule 3: a write tool the target never opened to a page stays out of reach, approvals or not", async () => {
      await run(async page => {
        const res = await page.cross(LEDGER, tid("void_entry"))
        expect(res.status).toBe(403)
        expect(await json(res)).toMatchObject({ code: "write_not_in_ui_tools" })
        expect(page.approvals.requests).toHaveLength(0)
        expect(page.imported).not.toHaveBeenCalled()
      }, { withApprovals: "approved" })
    })

    it("still needs the origin to declare the tool in ui.crossApp: no approval is asked for an undeclared one", async () => {
      await run(async page => {
        const res = await page.cross(LEDGER, tid("other_approve"))
        expect(res.status).toBe(403)
        expect(page.approvals.requests).toHaveLength(0)
      }, { withApprovals: "approved" })
    })
  })
})
