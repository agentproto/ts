/**
 * The page sent for an artifact opened with a credential in its address, in a real Chromium against the real HTTP server: the response
 * headers apply to that page, so only a browser tells whether its script runs under them. Skipped unless `AGENTPROTO_TEST_BROWSER`
 * names a Chromium binary (`chrome-headless-shell` is enough); CI runs it with the runner's Chrome:
 *   AGENTPROTO_TEST_BROWSER=/path/to/chrome-headless-shell pnpm --filter @agentproto/runtime test session-artifact-browser
 */

import { spawn, type ChildProcess } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import type { PtyFactory } from "../sessions/sessions.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { setDefaultSessionsBaseDir } from "../transcripts/transcript-writer.js"
import { useTempHome, type TempHome } from "./helpers/temp-home.js"

const BROWSER = process.env.AGENTPROTO_TEST_BROWSER
const TOKEN = "test-secret-token"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(read: () => Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 150; i++) {
    const value = await read()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

const fakePty: PtyFactory = () => ({ pid: 987_657_778, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} })

/** Sends the origin it runs in to the top page. */
const REPORT = "parent.postMessage(self.origin, '*')"
const FILES = [
  ["text/html", `<p>artifact</p><script>${REPORT}</script>`],
  ["image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg"><script>${REPORT}</script></svg>`],
] as const

describe.skipIf(!BROWSER)("an artifact opened with a credential in its address, in a real browser", () => {
  let dir: string
  let base: string
  let browser: ChildProcess
  let socket: WebSocket
  let stop: () => Promise<void>
  let nextId = 0
  const answers = new Map<number, (result: any) => void>()

  const cdp = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve) => {
      answers.set(++nextId, resolve)
      socket.send(JSON.stringify({ id: nextId, method, params }))
    })
  const page = async (): Promise<{ href: string; frames: number; got: string[] }> => {
    const read = await cdp("Runtime.evaluate", {
      expression: "JSON.stringify({ href: location.href, frames: document.querySelectorAll('iframe').length, got: window.got })",
      returnByValue: true,
    })
    return JSON.parse(read.result.value)
  }

  let suiteHome: TempHome | undefined
  beforeAll(async () => {
    suiteHome = await useTempHome()
    dir = await mkdtemp(join(tmpdir(), "session-artifact-browser-"))
    setDefaultSessionsBaseDir(dir)
    const port = await new Promise<number>((resolve) => {
      const srv = createServer()
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as AddressInfo).port
        srv.close(() => resolve(p))
      })
    })
    const registry = createSessionsRegistry({ persist: false, transcriptDir: dir, spawnPty: fakePty })
    const session = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
    const http = await startHttpServer({
      port,
      token: TOKEN,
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
      sessions: registry,
    })
    stop = async () => {
      registry.kill(session.id)
      await http.stop()
    }
    base = `http://127.0.0.1:${port}/sessions/${session.id}/artifacts`
    for (const [index, [mimeType, markup]] of FILES.entries()) {
      await fetch(base, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: `file-${index}`, mimeType, bytes: Buffer.from(markup).toString("base64") }),
      })
    }

    const profile = join(dir, "profile")
    browser = spawn(BROWSER!, ["--headless", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" })
    const active = await until(() => readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => ""), "the browser")
    const targets = (await (await fetch(`http://127.0.0.1:${active.split("\n")[0]}/json`)).json()) as any[]
    socket = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl)
    await new Promise((resolve) => (socket.onopen = resolve))
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data))
      answers.get(message.id)?.(message.result)
    }
    await cdp("Page.enable")
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: "window.got = []; addEventListener('message', function (e) { got.push(e.data) })" })
  }, 60_000)

  afterAll(async () => {
    await suiteHome?.restore()
    socket?.close()
    // The profile is removed below: wait until the browser has stopped writing in it.
    if (browser && browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise((resolve) => browser.once("exit", resolve))
      browser.kill("SIGKILL")
      await exited
    }
    await stop?.()
    setDefaultSessionsBaseDir(undefined)
    // A browser that has just exited can still be closing files under its profile: removing the tree right away fails with a
    // directory it could not empty, which fails a suite whose cases all passed. The removals retry for as long as a slow runner
    // takes to finish closing them, not for a few hundred milliseconds.
    await rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 })
  }, 30_000)

  it.each(FILES.map(([mimeType], index) => [mimeType, index] as const))("shows a %s file on an opaque origin, without the credential", async (_, index) => {
    await cdp("Page.navigate", { url: "about:blank" })
    await cdp("Page.navigate", { url: `${base}/file-${index}/raw?token=${TOKEN}#part` })
    const shown = await until(async () => {
      const now = await page()
      return now.got?.length ? now : undefined
    }, "the file")
    expect(shown).toEqual({ href: `${base}/file-${index}/raw#part`, frames: 1, got: ["null"] })
  }, 30_000)
})
