/**
 * `apps.framed` in a real Chromium, against the real HTTP server. Skipped unless `AGENTPROTO_TEST_BROWSER` names a Chromium binary
 * (`chrome-headless-shell` is enough; CI runs it with the runner's Chrome):
 *   AGENTPROTO_TEST_BROWSER=/path/to/chrome-headless-shell pnpm --filter @agentproto/runtime test app-framed-browser
 */

import { spawn, type ChildProcess } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import type { FramedSetting } from "../apps/framed/settings.js"
import { initDataRoot } from "../apps/data-markers.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"

const BROWSER = process.env.AGENTPROTO_TEST_BROWSER
const APP = "@acme/demo"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 150; i++) {
    const value = await read()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** What the framed app finds, sent back through its own tool call. */
const APP_PAGE = `<!doctype html><html><head><title>Demo</title></head><body><script>
(async function () {
  var seen = { base: document.baseURI, href: location.href, referrer: document.referrer };
  try { localStorage.getItem("x"); seen.storage = "open" } catch (e) { seen.storage = e.name }
  try { parent.document.title; seen.parent = "open" } catch (e) { seen.parent = e.name }
  try { await fetch(new URL("/health", document.baseURI)); seen.fetch = "open" } catch (e) { seen.fetch = "blocked" }
  var app = await window.McpApp.connect();
  try { seen.tool = JSON.stringify(await app.callTool("probe", {})) } catch (e) { seen.tool = e.message }
  await app.callTool("report", seen).catch(function () {});
})();
</script></body></html>`

/** The app before it was framed: it registers a worker that then answers its page itself. */
const OLD_PAGE = `<!doctype html><html><head><title>Old</title></head><body><script>
navigator.serviceWorker.register("assets/sw.js", { scope: "./" }).then(function () { return navigator.serviceWorker.ready }).then(function () { document.title = "registered" });
</script></body></html>`
const OLD_WORKER = `self.addEventListener("activate", function (e) { e.waitUntil(clients.claim()) });
self.addEventListener("fetch", function (e) {
  if (e.request.mode === "navigate") e.respondWith(new Response("<title>old copy</title>", { headers: { "content-type": "text/html" } }));
});`

describe.skipIf(!BROWSER)("apps.framed in a real browser", () => {
  let dir: string
  let prevHome: string | undefined
  let registry: AppRegistry
  let port: number
  let browser: ChildProcess
  let socket: WebSocket
  let nextId = 0
  const answers = new Map<number, (result: any) => void>()
  const toolCalls: Array<{ url: string; body: any }> = []

  const cdp = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve) => {
      answers.set(++nextId, resolve)
      socket.send(JSON.stringify({ id: nextId, method, params }))
    })
  const evaluate = async (expression: string) => (await cdp("Runtime.evaluate", { expression, returnByValue: true }))?.result?.value
  const ui = () => `http://127.0.0.1:${port}/apps/${APP}/ui/`

  async function withServer(appFramed: FramedSetting | undefined, fn: () => Promise<void>): Promise<void> {
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: {
        async open() {},
        async appendTurn() {},
        async read() {
          return { meta: {} as never, turns: [] }
        },
        async list() {
          return []
        },
        pathFor: (id: string) => id,
      },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      meta: { workspace: process.cwd(), registered: [] },
      appRegistry: registry,
      ...(appFramed ? { appFramed } : {}),
    })
    try {
      await fn()
    } finally {
      await cdp("Page.navigate", { url: "about:blank" })
      await http.stop()
    }
  }

  beforeAll(async () => {
    // The app folder lasts the whole file, the setup's `$HOME` one test: data the app keeps is bound to one data root.
    port = await new Promise<number>((resolve) => {
      const srv = createServer()
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    dir = await mkdtemp(join(tmpdir(), "agentproto-app-framed-browser-"))
    prevHome = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = join(dir, "home")
    initDataRoot(process.env.AGENTPROTO_HOME)
    await mkdir(join(dir, "assets"))
    await writeFile(join(dir, "assets", "sw.js"), OLD_WORKER, "utf8")
    await writeFile(join(dir, "page.html"), `<script>fetch("/apps/${APP}/ui/tool-call",{method:"POST",body:'{"tool":"from_a_file"}'})</script>`, "utf8")
    registry = createAppRegistry()
    for (const appId of [APP, "@acme/other"]) {
      registry.upsertApp({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], externalReadRoots: [dir], ui: { path: join(dir, "ui.html"), tools: [] } })
    }

    const profile = join(dir, "profile")
    browser = spawn(BROWSER!, ["--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" })
    const debugPort = await until(async () => (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split("\n")[0], "the browser")
    const page = await until(async () => {
      const targets = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>
      return targets.find((t) => t.type === "page")
    }, "a page")
    socket = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id) answers.get(message.id)?.(message.result)
      const request = message.method === "Network.requestWillBeSent" ? message.params.request : undefined
      if (request?.url.endsWith("/tool-call")) toolCalls.push({ url: request.url, body: JSON.parse(request.postData ?? "{}") })
    }
    await cdp("Network.enable")
  }, 60000)

  afterAll(async () => {
    socket?.close()
    // The profile is removed below: wait until the browser has stopped writing in it.
    if (browser && browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise((resolve) => browser.once("exit", resolve))
      browser.kill("SIGKILL")
      await exited
    }
    if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevHome
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }, 30_000)

  it("replaces a worker the app registered before it was framed", { timeout: 60000 }, async () => {
    await writeFile(join(dir, "ui.html"), OLD_PAGE, "utf8")
    await withServer(undefined, async () => {
      await cdp("Page.navigate", { url: ui() })
      await until(async () => (await evaluate("document.title")) === "registered", "the old worker")
      await cdp("Page.navigate", { url: ui() })
      await until(async () => (await evaluate("document.title")) === "old copy", "the old copy")
    })
    await writeFile(join(dir, "ui.html"), APP_PAGE, "utf8")
    await withServer({ state: "ok", ids: [APP] }, async () => {
      await cdp("Page.navigate", { url: ui() })
      await until(() => evaluate("!!document.getElementById('doc')"), "the framed shell")
    })
  })

  it("keeps the page's query, fragment and storage away from the frame", { timeout: 60000 }, async () => {
    await writeFile(join(dir, "ui.html"), APP_PAGE, "utf8")
    await withServer({ state: "ok", ids: [APP] }, async () => {
      toolCalls.length = 0
      await cdp("Page.navigate", { url: `${ui()}?et=QUERY_SECRET#token=FRAGMENT_SECRET` })
      const report = await until(() => toolCalls.find((c) => c.body.tool === "report"), "the report")
      const seen = report.body.args
      expect(JSON.stringify(seen)).not.toMatch(/SECRET/)
      expect(seen).toMatchObject({ base: ui(), referrer: "", storage: "SecurityError", parent: "SecurityError", fetch: "blocked" })
      expect(report.url).toBe(`http://127.0.0.1:${port}/apps/${APP}/tool-call`)
      // The real route judged the frame's own call (the app declares no tool), and did not refuse the shell's origin.
      expect(seen.tool).toMatch(/probe/)
      expect(seen.tool).not.toMatch(/forbidden_origin/)
    })
  })

  it("does not run an HTML file of a granted folder as a page", { timeout: 60000 }, async () => {
    await withServer({ state: "ok", ids: [APP] }, async () => {
      for (const appId of [APP, "@acme/other"]) {
        toolCalls.length = 0
        await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/apps/${appId}/external-blob?root=${encodeURIComponent(dir)}&path=page.html` })
        await sleep(1500)
        expect(toolCalls).toEqual([])
      }
    })
  })
})
