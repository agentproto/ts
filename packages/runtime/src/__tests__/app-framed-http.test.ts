/**
 * `apps.framed`: a listed app's screen runs inside a sandboxed frame at its usual address. Over the real REST layer, plus the shell's
 * script run against a fake window.
 */

import { runInNewContext } from "node:vm"
import { webcrypto } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { announceFramed, loadFramedSetting, readFramedSetting, type FramedSetting } from "../apps/framed/settings.js"
import { framedReport } from "../apps/framed/serve.js"
import { buildFramedDocument, framedShellScript, isRemoteSource } from "../apps/framed/shell.js"
import { labelOfApp, readIsolationSetting } from "../apps/isolated/settings.js"
import { createRuntimeEvents } from "../events.js"
import { isolationInputOf, type IsolationInput } from "../http/edge.js"
import { startHttpServer } from "../http/http-server.js"

const HTML = `<!doctype html><html><head><title>T</title></head><body><p data-x="a&amp;b">framed marker</p></body></html>`
const APP = "@acme/demo"

describe("readFramedSetting", () => {
  it("is empty when absent and refuses a wrong value", () => {
    expect(readFramedSetting(undefined)).toEqual({ state: "ok", ids: [] })
    expect(readFramedSetting({ framed: [APP] })).toEqual({ state: "ok", ids: [APP] })
    expect(readFramedSetting({ framed: APP }).state).toBe("invalid")
    expect(readFramedSetting({ framed: ["Not An Id"] }).state).toBe("invalid")
    expect(readFramedSetting({ framed: null }).state).toBe("invalid")
  })

  it("does not read a broken file that names `framed` as 'nothing framed'", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-framed-config-"))
    const file = join(dir, "config.json")
    const load = async (text: string) => {
      await writeFile(file, text, "utf8")
      return loadFramedSetting(file)
    }
    try {
      expect(await loadFramedSetting(join(dir, "absent.json"))).toEqual({ state: "ok", ids: [] })
      expect((await loadFramedSetting(dir)).state).toBe("invalid")
      expect(await load(`{ "apps": { "framed": ["${APP}"] } }`)).toEqual({ state: "ok", ids: [APP] })
      expect((await load(`{ "apps": { "framed": ["${APP}"] }, }`)).state).toBe("invalid")
      expect((await load(`{ "apps": [{ "framed": ["${APP}"] }] }`)).state).toBe("invalid")
      expect((await load(`[{ "framed": [] }]`)).state).toBe("invalid")
      // A file that never names it behaves as before.
      expect(await load(`{ "daemon": {}, }`)).toEqual({ state: "ok", ids: [] })
      expect(await load(`{ "apps": "x" }`)).toEqual({ state: "ok", ids: [] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("says which listed ids are not installed, and the mode the others get", () => {
    const registry = { getApp: (id: string) => (id === APP || id === "@acme/own" ? ({ appId: id, ui: { path: "x" } } as never) : undefined) }
    const setting: FramedSetting = { state: "ok", ids: [APP, "@acme/dmeo", "@acme/own"] }
    const warn = vi.fn()
    announceFramed(setting, registry, warn)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain("@acme/dmeo")
    expect(framedReport(setting, registry, ["@acme/own"])).toEqual({ setting: "ok", framed: [APP], notFramed: ["@acme/dmeo"], isolated: ["@acme/own"] })
  })
})

describe("framed document", () => {
  it("puts the policy before any byte of the app", () => {
    const doc = buildFramedDocument("<script>early()</script><head></head>", { daemonHosts: [] })
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("early()"))
    expect(doc).toContain("connect-src 'none'")
    expect(doc).toContain("webrtc 'block'")
  })

  it("keeps declared remote sources only", () => {
    const hosts = ["box.example.net:18790"]
    expect(isRemoteSource("https://api.example.com", hosts)).toBe(true)
    expect(isRemoteSource("wss://*.example.com:443", hosts)).toBe(true)
    for (const source of [
      "*",
      "https:",
      "https://*",
      "http://api.example.com",
      "https://localhost:18790",
      "https://app.localhost",
      "https://127.0.0.1",
      "wss://[::1]:18790",
      "https://box.example.net",
      "https://*.example.net",
    ]) {
      expect(isRemoteSource(source, hosts), source).toBe(false)
    }
  })
})

interface Listener {
  (event: unknown): void
}

function fakeElement() {
  const listeners: Record<string, Listener> = {}
  return {
    listeners,
    children: [] as any[],
    removed: false,
    textContent: "",
    href: "",
    id: "",
    appendChild(child: unknown) {
      this.children.push(child)
    },
    addEventListener(type: string, fn: Listener) {
      listeners[type] = fn
    },
    remove() {
      this.removed = true
    },
    setAttribute(name: string, value: string) {
      ;(this as Record<string, unknown>)[name] = value
    },
  }
}

function runShell(fetchImpl: (url: string, init: { body: string }) => Promise<unknown>) {
  const replies: Array<Record<string, any>> = []
  const child = { postMessage: (m: Record<string, any>) => replies.push(m) }
  const handlers: Record<string, Listener> = {}
  const frame = Object.assign(fakeElement(), { contentWindow: child, sandbox: "", srcdoc: "" })
  const body = fakeElement()
  const open = vi.fn()
  const replaceState = vi.fn()
  const fetchSpy = vi.fn(fetchImpl)
  runInNewContext(framedShellScript("./tool-call"), {
    URL,
    Uint8Array,
    JSON,
    setTimeout,
    fetch: fetchSpy,
    history: { replaceState },
    location: { origin: "http://daemon.example:18790", pathname: "/apps/x/ui/", host: "daemon.example:18790" },
    document: {
      title: "Demo",
      body,
      getElementById: () => ({ textContent: JSON.stringify("<p>doc</p>") }),
      createElement: (tag: string) => (tag === "iframe" ? frame : fakeElement()),
    },
    window: { crypto: webcrypto, open, addEventListener: (type: string, fn: Listener) => void (handlers[type] = fn) },
  })
  const say = (data: unknown, over: Record<string, unknown> = {}) => handlers.message!({ source: child, origin: "null", data, ...over })
  const bar = () => body.children.find((c) => c.id === "ask" && !c.removed)
  return { replies, frame, body, bar, open, replaceState, fetchSpy, handlers, say }
}

const rpc = (method: string, params?: unknown, id = 1) => ({ jsonrpc: "2.0", id, method, params })
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))
const reply = (status: number, body: unknown) => async () => ({ ok: status < 400, status, json: async () => body })

describe("framed shell bridge", () => {
  it("posts a tool call of its frame to this app's route, with nothing else from the frame", async () => {
    const shell = runShell(reply(200, { content: [] }))
    shell.say(rpc("tools/call", { name: "task_list", arguments: { a: 1 }, appId: "@other/app", url: "/elsewhere" }))
    await settled()
    expect(shell.fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = shell.fetchSpy.mock.calls[0]!
    expect(url).toBe("./tool-call")
    expect(JSON.parse(init.body)).toEqual({ tool: "task_list", args: { a: 1 }, requestId: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(shell.replies).toEqual([{ jsonrpc: "2.0", id: 1, result: { content: [] } }])
  })

  it("returns the daemon's refusal as an error", async () => {
    const shell = runShell(reply(403, { error: "tool_not_allowed" }))
    shell.say(rpc("tools/call", { name: "x" }))
    await settled()
    expect(shell.replies[0]!.error.message).toBe("tool_not_allowed")
  })

  it("ignores another window or origin, and refuses other methods and malformed calls", () => {
    const shell = runShell(reply(200, {}))
    shell.say(rpc("tools/call", { name: "x" }), { source: {} })
    shell.say(rpc("tools/call", { name: "x" }), { origin: "https://elsewhere.example" })
    expect(shell.replies).toEqual([])
    shell.say(rpc("resources/read", { uri: "x" }))
    shell.say(rpc("tools/call", { name: "x", arguments: [1] }))
    expect(shell.replies.map((r) => r.error.code)).toEqual([-32601, -32602])
    expect(shell.fetchSpy).not.toHaveBeenCalled()
  })

  it("cleans its address before it creates the frame", () => {
    const shell = runShell(reply(200, {}))
    expect(shell.replaceState).toHaveBeenCalledWith(null, "", "http://daemon.example:18790/apps/x/ui/")
    expect(shell.frame.sandbox).toBe("allow-scripts allow-forms")
    expect(shell.frame.srcdoc).toBe("<p>doc</p>")
    shell.handlers.hashchange!({})
    expect(shell.replaceState).toHaveBeenCalledTimes(2)
  })

  it("shows a link to another site in full and leaves the opening to the person", () => {
    const shell = runShell(reply(200, {}))
    for (const url of ["https://daemon.example:18790/apps/x", "http://127.0.0.1:1/", "http://[::1]/", "javascript:alert(1)", "/apps/x"]) {
      shell.say(rpc("ui/open-link", { url }))
    }
    expect(shell.bar()).toBeUndefined()
    shell.say(rpc("ui/open-link", { url: "https://example.org/a?b=1" }))
    const [text, link, cancel] = shell.bar()!.children
    expect(text.textContent).toContain("https://example.org/a?b=1")
    expect(link.href).toBe("https://example.org/a?b=1")
    // One question at a time: the address under the person's click never changes.
    shell.say(rpc("ui/open-link", { url: "https://example.net/" }, 2))
    expect(shell.replies.at(-1)!.error.code).toBe(-32000)
    cancel.listeners.click!({})
    expect(shell.bar()).toBeUndefined()
    expect(shell.open).not.toHaveBeenCalled()
  })

  it("drops the bridge when the frame loads a second document", () => {
    const shell = runShell(reply(200, {}))
    shell.frame.listeners.load!({})
    shell.frame.listeners.load!({})
    expect(shell.frame.removed).toBe(true)
    shell.say(rpc("ping"))
    expect(shell.replies).toEqual([])
  })
})

describe("apps.framed — REST routes", () => {
  let dir: string
  let registry: AppRegistry

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-app-framed-"))
    await mkdir(join(dir, "assets"), { recursive: true })
    await writeFile(join(dir, "ui.html"), HTML, "utf8")
    await writeFile(join(dir, "assets", "chunk.js"), "export {}", "utf8")
    registry = createAppRegistry()
    for (const appId of [APP, "@acme/other"]) {
      registry.upsertApp({ appId, dir, name: "Demo App", agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: join(dir, "ui.html") } })
    }
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = createServer()
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })

  async function withServer(
    appFramed: FramedSetting | undefined,
    fn: (base: string) => Promise<void>,
    { at, appIsolation }: { at?: number; appIsolation?: IsolationInput } = {},
  ): Promise<void> {
    const port = at ?? (await freePort())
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
      ...(appIsolation ? { appIsolation } : {}),
    })
    try {
      await fn(`http://127.0.0.1:${port}`)
    } finally {
      await http.stop()
    }
  }

  const framed: FramedSetting = { state: "ok", ids: [APP] }

  it("changes nothing with an empty list: same bytes and headers as with no setting", async () => {
    // One port for both reads: the page names its address, so another port compresses to another length and etag.
    const at = await freePort()
    const read = async (setting: FramedSetting | undefined) => {
      const out: unknown[] = []
      await withServer(setting, async (base) => {
        for (const path of ["ui/", "ui/?embed=1", "ui/assets/chunk.js"]) {
          const res = await fetch(`${base}/apps/${APP}/${path}`)
          const headers = [...res.headers].filter(([name]) => !["date", "connection", "keep-alive"].includes(name))
          out.push(res.status, headers, (await res.text()).replaceAll(base, "BASE"))
        }
      }, { at })
      return out
    }
    expect(await read({ state: "ok", ids: [] })).toEqual(await read(undefined))
  })

  it("leaves an app's own host to `apps.isolated`, whatever `apps.framed` holds", async () => {
    const at = await freePort()
    const appIsolation = isolationInputOf(registry, { setting: readIsolationSetting({ isolated: [APP] }) })
    const status = (host: string, appId: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const path = `/apps/${encodeURIComponent(appId)}/ui`
        httpRequest({ host: "127.0.0.1", port: at, path, headers: { host, accept: "text/html" } }, (res) => {
          res.resume()
          res.on("end", () => resolve(res.statusCode!))
        })
          .on("error", reject)
          .end()
      })
    await withServer(
      { state: "invalid", reason: "`apps.framed` must be a list of app ids" },
      async () => {
        expect(await status(`${labelOfApp(APP)}.localhost:${at}`, APP)).toBe(200)
        expect(await status(`127.0.0.1:${at}`, "@acme/other")).toBe(503)
      },
      { at, appIsolation },
    )
  })

  it("is off by default: the page is the app's own, as before", async () => {
    await withServer(undefined, async (base) => {
      const res = await fetch(`${base}/apps/${APP}/ui/`)
      expect(await res.text()).not.toContain('id="doc"')
      expect(res.headers.get("content-security-policy")).not.toContain("frame-src")
      expect((await fetch(`${base}/apps/${APP}/ui/assets/chunk.js`)).status).toBe(200)
    })
  })

  it("serves a listed app inside an opaque frame and leaves the others alone", async () => {
    await withServer(framed, async (base) => {
      const res = await fetch(`${base}/apps/${APP}/ui/`)
      const page = await res.text()
      expect(res.status).toBe(200)
      expect(page).not.toContain("allow-same-origin")
      expect(page).not.toContain("<iframe")
      // The app's bytes are only inside the data element, never markup of the shell.
      expect(page).not.toContain("<p data-x")
      expect(page).toContain('\\u003cp data-x=\\\"a&amp;b\\\">framed marker\\u003c/p>')
      expect(page).not.toContain("__AGENTPROTO_BASEURL__")
      expect(res.headers.get("referrer-policy")).toBe("no-referrer")
      expect(page).toContain(`href="/apps/${APP}/manifest.webmanifest"`)
      const csp = res.headers.get("content-security-policy")!
      expect(csp).toContain("frame-ancestors 'self'")
      expect(csp).toContain("frame-src 'none'")
      expect((await fetch(`${base}/apps/${APP}/ui/assets/chunk.js`)).status).toBe(404)
      const etag = res.headers.get("etag")!
      expect((await fetch(`${base}/apps/${APP}/ui/`, { headers: { "if-none-match": etag } })).status).toBe(304)
      expect((await fetch(`${base}/apps/${APP}/ui/?embed=1&et=nope`)).headers.get("content-security-policy")).toContain("frame-src 'none'")

      const blob = await fetch(`${base}/apps/${APP}/external-blob?root=${encodeURIComponent(dir)}&path=ui.html`)
      expect(blob.status).toBe(403)
      expect(await blob.json()).toMatchObject({ error: "apps_framed" })

      // A worker script or update request gets the worker that removes itself, whatever its file name.
      for (const file of ["sw.js", "chunk.js"]) {
        const worker = await fetch(`${base}/apps/${APP}/ui/assets/${file}`, { headers: { "service-worker": "script" } })
        expect(worker.status).toBe(200)
        expect(worker.headers.get("service-worker-allowed")).toBe(`/apps/${APP}/ui`)
        expect(await worker.text()).toContain("registration.unregister()")
      }

      const sub = await (await fetch(`${base}/apps/${APP}/ui/a/b`)).text()
      expect(sub).toContain('var toolTarget = "../../tool-call";')

      expect(await (await fetch(`${base}/apps/@acme/other/ui/`)).text()).not.toContain('id="doc"')
    })
  })

  it("prefers the single-file build", async () => {
    await writeFile(join(dir, "ui.mcp.html"), HTML.replace("framed marker", "single file marker"), "utf8")
    await withServer(framed, async (base) => {
      expect(await (await fetch(`${base}/apps/${APP}/ui/`)).text()).toContain("single file marker")
    })
  })

  it("answers 503 for installed app screens when the setting is wrong", async () => {
    await withServer(readFramedSetting({ framed: "x" }), async (base) => {
      const res = await fetch(`${base}/apps/${APP}/ui/`)
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ error: "apps_framed_invalid" })
      expect((await fetch(`${base}/apps/${APP}/ui/assets/chunk.js`)).status).toBe(503)
    })
  })
})
