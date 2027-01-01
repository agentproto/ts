/**
 * The daemon's rendering engine: `chrome-headless-shell`, launched by the daemon
 * itself — never by the agent, never inside an agent's sandbox — with a
 * throwaway profile, driven over the DevTools protocol.
 *
 * Why the protocol and not only the command line: `chrome-headless-shell
 * --screenshot` captures the viewport with fixed print settings, and neither
 * `--screenshot` nor `--print-to-pdf` can express the contract's `fullPage`,
 * `landscape` or `printBackground`. The launch flags below are the safe subset;
 * the page itself is set up and captured through CDP, on the same binary
 * (`plugin-local-browser`'s `resolveChrome`, which also downloads the shell on
 * first use).
 *
 * The engine owns nothing durable: its output goes to `job.outputPath` inside
 * the caller's work directory, its profile to `job.profileDir`; the tool deletes
 * the whole work directory when the call ends, timeout included.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { WebSocket } from "ws"
import { RenderError } from "./errors.js"
import { measureRender, type RenderEngine, type RenderJob } from "./job.js"

/** How long the browser gets to publish its DevTools endpoint. */
const STARTUP_TIMEOUT_MS = 20_000

/** A capture taller than this is clamped: Chrome's maximum texture side is 16384px. */
const MAX_CAPTURE_HEIGHT = 16_384

interface CdpMessage {
  id?: number
  method?: string
  params?: unknown
  result?: Record<string, unknown>
  error?: { code: number; message: string }
  sessionId?: string
}

interface PendingCall {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
}

/** A flattened CDP session: one browser, one target, one command stream. */
class CdpClient {
  #ws: WebSocket
  #nextId = 1
  readonly #pending = new Map<number, PendingCall>()
  readonly #events: CdpMessage[] = []
  readonly #handlers: Array<{ method: string; handler: (params: Record<string, unknown>, sessionId: string) => void }> = []
  #closed: Error | undefined

  constructor(ws: WebSocket) {
    this.#ws = ws
    ws.on("message", raw => this.#onMessage(raw.toString()))
    ws.on("error", err => this.#fail(err instanceof Error ? err : new Error(String(err))))
    ws.on("close", () => this.#fail(new Error("the browser closed the DevTools connection")))
  }

  #onMessage(raw: string): void {
    let message: CdpMessage
    try {
      message = JSON.parse(raw) as CdpMessage
    } catch {
      return
    }
    if (message.id === undefined) {
      this.#events.push(message)
      const session = message.sessionId ?? ""
      for (const { method, handler } of this.#handlers) {
        if (method !== message.method) continue
        try {
          handler((message.params ?? {}) as Record<string, unknown>, session)
        } catch {
          // a handler never breaks the protocol loop
        }
      }
      return
    }
    const pending = this.#pending.get(message.id)
    if (!pending) return
    this.#pending.delete(message.id)
    if (message.error) pending.reject(new Error(`${message.error.message} (CDP ${message.error.code})`))
    else pending.resolve(message.result ?? {})
  }

  #fail(err: Error): void {
    this.#closed ??= err
    for (const pending of this.#pending.values()) pending.reject(err)
    this.#pending.clear()
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.#closed) return Promise.reject(this.#closed)
    const id = this.#nextId++
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }), err => {
        if (!err) return
        this.#pending.delete(id)
        reject(err)
      })
    })
  }

  /**
   * Handle one event, now and for every later one. The handler runs off the
   * message loop, so a slow answer (a DNS lookup for a suspended request) never
   * blocks the rest of the protocol.
   */
  on(method: string, handler: (params: Record<string, unknown>, sessionId: string) => void): void {
    this.#handlers.push({ method, handler })
  }

  /** Wait for one event, including one that already arrived. */
  async once(method: string, sessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = this.#events.findIndex(m => m.method === method && m.sessionId === sessionId)
      if (index >= 0) {
        this.#events.splice(index, 1)
        return
      }
      if (this.#closed) throw this.#closed
      if (Date.now() > deadline) throw new Error(`the page did not finish loading (no ${method})`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  close(): void {
    this.#fail(new Error("the render is over"))
    this.#ws.close()
  }
}

function hostResolverRules(pins: Readonly<Record<string, string>>): string | undefined {
  const rules = Object.entries(pins).map(([host, address]) => `MAP ${host} ${address}`)
  return rules.length > 0 ? rules.join(", ") : undefined
}

/** Poll `<profile>/DevToolsActivePort`, which Chrome writes once it is listening. */
async function waitForDevTools(profileDir: string, signal: AbortSignal): Promise<number> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS
  const file = join(profileDir, "DevToolsActivePort")
  for (;;) {
    if (signal.aborted) throw new RenderError("render:timeout", "the render timed out before the browser started")
    try {
      const [port] = (await readFile(file, "utf8")).split("\n")
      const parsed = Number(port)
      if (Number.isInteger(parsed) && parsed > 0) return parsed
    } catch {
      // not written yet
    }
    if (Date.now() > deadline) throw new RenderError("render:failed", "the browser never opened its DevTools port")
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

async function connect(port: number, signal: AbortSignal): Promise<CdpClient> {
  const version = await fetch(`http://127.0.0.1:${port}/json/version`, { signal })
  const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl?: string }
  if (!webSocketDebuggerUrl) throw new RenderError("render:failed", "the browser published no DevTools URL")
  return new Promise<CdpClient>((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl)
    ws.once("open", () => resolve(new CdpClient(ws)))
    ws.once("error", err => reject(new RenderError("render:failed", `DevTools connection failed: ${err.message}`)))
  })
}

interface GuardedRun {
  /** Requests the guard refused. */
  blocked: number
  /** A WebSocket the page opened at a refused address, if any. */
  refusedSocket?: string
}

/**
 * Ask the guard about every request the page makes, and refuse what it refuses.
 *
 * A request the guard is still thinking about when the render is over is left
 * unanswered: Chrome waits, the deadline kills it, and the call fails — never a
 * silent allow.
 */
function intercept(client: CdpClient, session: string, job: RenderJob, run: GuardedRun): void {
  const guard = job.guard
  if (!guard) return
  const answer = (params: Record<string, unknown>): void => {
    const requestId = String(params.requestId)
    const request = params.request as { url?: string } | undefined
    const url = request?.url ?? ""
    void Promise.resolve(guard({ url }))
      .then(decision => {
        if (decision.allow) return client.send("Fetch.continueRequest", { requestId }, session)
        run.blocked += 1
        return client.send(
          "Fetch.failRequest",
          { requestId, errorReason: "BlockedByClient" },
          session,
        )
      })
      .catch(() => client.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session))
      .catch(() => undefined)
  }
  client.on("Fetch.requestPaused", (params, from) => {
    if (from === session) answer(params)
  })
  // A page that wants a credential never gets a prompt: refused, like an address
  // the policy refuses.
  client.on("Fetch.authRequired", (params, from) => {
    if (from !== session) return
    void client
      .send(
        "Fetch.continueWithAuth",
        { requestId: String(params.requestId), authChallengeResponse: { response: "CancelAuth" } },
        session,
      )
      .catch(() => undefined)
  })
  // The DevTools network interception does not cover a WebSocket handshake. The
  // connection cannot be stopped, so the render is: a page that opens a socket to
  // an address the policy refuses never hands back a file.
  client.on("Network.webSocketCreated", (params, from) => {
    if (from !== session) return
    const url = typeof params.url === "string" ? params.url : ""
    void Promise.resolve(guard({ url }))
      .then(decision => {
        if (!decision.allow && run.refusedSocket === undefined) run.refusedSocket = decision.reason
      })
      .catch(() => undefined)
  })
}

/** Open the page, wait for its load event, and capture it. */
async function renderTarget(client: CdpClient, job: RenderJob, run: GuardedRun): Promise<void> {
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true })
  const session = String(sessionId)
  try {
    await client.send("Page.enable", {}, session)
    await client.send("Network.enable", {}, session)
    intercept(client, session, job, run)
    if (job.guard) {
      await client.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, session)
    }
    await client.send(
      "Emulation.setDeviceMetricsOverride",
      { width: job.width, height: job.height, deviceScaleFactor: 1, mobile: false },
      session,
    )
    const url = job.source.kind === "file" ? `file://${encodeURI(job.source.path)}` : job.source.url
    const navigation = (await client.send("Page.navigate", { url }, session)) as { errorText?: string }
    if (typeof navigation.errorText === "string" && navigation.errorText.length > 0) {
      throw new RenderError("render:failed", `the browser could not load the page: ${navigation.errorText}`)
    }
    await client.once("Page.loadEventFired", session, STARTUP_TIMEOUT_MS * 3)
    // Let layout and the first paint settle before the capture.
    await new Promise(resolve => setTimeout(resolve, 150))

    if (job.format === "pdf") {
      const printed = await client.send(
        "Page.printToPDF",
        { landscape: job.landscape, printBackground: job.printBackground, preferCSSPageSize: false },
        session,
      )
      await writeFile(job.outputPath, Buffer.from(String(printed.data), "base64"))
      return
    }

    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined
    if (job.fullPage) {
      const metrics = await client.send("Page.getLayoutMetrics", {}, session)
      const content = metrics.cssContentSize as { width?: number; height?: number } | undefined
      const height = Math.min(Math.max(Math.ceil(content?.height ?? job.height), 1), MAX_CAPTURE_HEIGHT)
      await client.send(
        "Emulation.setDeviceMetricsOverride",
        { width: job.width, height, deviceScaleFactor: 1, mobile: false },
        session,
      )
      await new Promise(resolve => setTimeout(resolve, 100))
      clip = { x: 0, y: 0, width: job.width, height, scale: 1 }
    }
    const captured = await client.send(
      "Page.captureScreenshot",
      { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : {}) },
      session,
    )
    await writeFile(job.outputPath, Buffer.from(String(captured.data), "base64"))
  } finally {
    await client.send("Target.closeTarget", { targetId }).catch(() => undefined)
  }
}

/** One download attempt per daemon boot: a failure is remembered, not retried. */
let unavailable: string | undefined

/** Test hook: forget the remembered download failure. */
export function resetRenderEngineCache(): void {
  unavailable = undefined
}

async function defaultResolveBin(): Promise<string> {
  if (unavailable !== undefined) throw new RenderError("render:unavailable", unavailable)
  try {
    // Loaded on first use: the browser plugin drags the profile-copying code in
    // with it, and a daemon that never renders should not pay for it — nor hold
    // the dependency open in a test that drives the tool with its own engine.
    const { resolveChrome } = await import("@agentproto/plugin-local-browser")
    return (await resolveChrome({ sources: ["env", "headless-shell"] })).path
  } catch (err) {
    unavailable =
      `no chrome-headless-shell to render with (${err instanceof Error ? err.message : String(err)}). ` +
      "The daemon downloads one under ~/.agentproto/chrome-headless-shell on first use. " +
      "Set AGENTPROTO_CHROME_PATH to a chrome-headless-shell, or install one with " +
      "`npx --yes @puppeteer/browsers install chrome-headless-shell@stable --path ~/.agentproto/chrome-headless-shell`. " +
      "Say it; do not launch Chrome yourself."
    throw new RenderError("render:unavailable", unavailable)
  }
}

/**
 * The real engine. `resolveBin` is a seam for a test that has a browser of its
 * own; the daemon uses `resolveChrome({ sources: ["env", "headless-shell"] })`,
 * which never reaches for the user's installed Chrome.
 */
export function createChromeEngine(
  opts: { resolveBin?: () => Promise<string> } = {},
): RenderEngine {
  const resolveBin = opts.resolveBin ?? defaultResolveBin

  return async job => {
    let bin: string
    try {
      bin = await resolveBin()
    } catch (err) {
      if (err instanceof RenderError) throw err
      throw new RenderError("render:unavailable", err instanceof Error ? err.message : String(err))
    }
    const rules = hostResolverRules(job.hostPins)
    const args = [
      "--headless",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--disable-extensions",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      ...(rules ? [`--host-resolver-rules=${rules}`] : []),
      `--user-data-dir=${job.profileDir}`,
      "--remote-debugging-port=0",
      "about:blank",
    ]
    let child: ChildProcess | undefined
    let client: CdpClient | undefined
    let stderr = ""
    const run: GuardedRun = { blocked: 0 }
    const stop = (): void => {
      try {
        child?.kill("SIGKILL")
      } catch {
        // already gone
      }
      child = undefined
    }
    const onAbort = (): void => stop()
    job.signal.addEventListener("abort", onAbort, { once: true })
    try {
      child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] })
      child.stderr?.on("data", chunk => {
        stderr = `${stderr}${String(chunk)}`.slice(-2000)
      })
      const exited = new Promise<never>((_, reject) => {
        child?.once("error", err => reject(new RenderError("render:failed", `cannot start the browser: ${err.message}`)))
        child?.once("exit", code => {
          if (!job.signal.aborted) {
            reject(new RenderError("render:failed", `the browser exited with ${code}: ${stderr.trim()}`))
          }
        })
      })
      exited.catch(() => undefined)
      const port = await Promise.race([waitForDevTools(job.profileDir, job.signal), exited])
      client = await Promise.race([connect(port, job.signal), exited])
      await Promise.race([renderTarget(client, job, run), exited])
      if (run.refusedSocket !== undefined) {
        throw new RenderError("render:url_denied", `the page opened a socket the policy refuses: ${run.refusedSocket}`)
      }
      const written = await stat(job.outputPath).catch(() => undefined)
      if (!written || written.size === 0) {
        throw new RenderError("render:failed", `the browser wrote no ${job.format}`)
      }
    } catch (err) {
      if (job.signal.aborted) throw new RenderError("render:timeout", "the render timed out")
      if (err instanceof RenderError) throw err
      throw new RenderError("render:failed", err instanceof Error ? err.message : String(err))
    } finally {
      job.signal.removeEventListener("abort", onAbort)
      client?.close()
      stop()
    }
    return { ...(await measureRender(job.outputPath, job)), ...(run.blocked > 0 ? { blocked: run.blocked } : {}) }
  }
}
