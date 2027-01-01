/**
 * HTTP gateway timing. The gateway logs completed requests over one second
 * with a safe route or registered tool name and elapsed duration. Streaming
 * responses are excluded from slow logging, except finite MCP POST replies
 * transported over SSE.
 *
 * Detailed timing is opt-in via `AGENTPROTO_REQUEST_TIMING=1` and sampled by
 * `AGENTPROTO_REQUEST_TIMING_SAMPLE=<0..1>` (default 1). A slow-request line
 * takes precedence over a sampled detailed line for that request.
 *
 * Route templates keep only known static route words; every other path
 * segment becomes `:id`, and the query string is always dropped. A parsed
 * MCP `tools/call` body can name its tool (`mcp:<tool>`) without touching
 * the request stream.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"

export const REQUEST_TIMING_ENV = "AGENTPROTO_REQUEST_TIMING"
export const REQUEST_TIMING_SAMPLE_ENV = "AGENTPROTO_REQUEST_TIMING_SAMPLE"

/**
 * Static route words that may remain in a route template. Anything else in
 * a path position is treated as an id/token and rendered as `:id`, so a new
 * route never leaks an identifier just because its value was not predicted.
 */
const STATIC_ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  "a2a",
  "action-decisions",
  "active",
  "activities",
  "adapters",
  "add",
  "agent",
  "alive",
  "apply",
  "approvals",
  "approve",
  "apps",
  "archive",
  "artifacts",
  "auth",
  "brain",
  "branches",
  "browser",
  "browsers",
  "bundles",
  "call",
  "caller",
  "cancel",
  "capabilities",
  "catalog",
  "chat",
  "completions",
  "config",
  "confirm",
  "continue-interrupted",
  "conversation",
  "conversations",
  "cron",
  "debug",
  "decision",
  "decline",
  "deliver",
  "device-inference",
  "device-prompt",
  "device-spawn",
  "devices",
  "disable",
  "discovered",
  "egress-health",
  "enable",
  "escalation",
  "events",
  "exchange",
  "exec",
  "exec-stream",
  "explain",
  "export",
  "external-blob",
  "files",
  "fingerprint",
  "follows",
  "gc",
  "grants",
  "harnesses",
  "health",
  "heap",
  "heap-snapshot",
  "heartbeat",
  "host",
  "hostnames",
  "identity",
  "imported",
  "imports",
  "inbound",
  "inbound-journal",
  "inbox",
  "inventory",
  "jobs",
  "join-tokens",
  "json",
  "kill",
  "key",
  "link-auth",
  "live",
  "llm-endpoint",
  "load",
  "login",
  "mcp",
  "mcp-app-sandbox",
  "mcps",
  "messages",
  "migrate",
  "model",
  "models",
  "offer",
  "open",
  "orchestrator",
  "order",
  "orphans",
  "output",
  "pairings",
  "pending",
  "permissions",
  "pin",
  "pinned",
  "policies",
  "posture",
  "presets",
  "preview",
  "probe",
  "profiles",
  "prompt-policy",
  "providers",
  "proxy",
  "prs",
  "pty",
  "purge-revoked",
  "query",
  "queue",
  "raw",
  "reactions",
  "reap",
  "reconcile",
  "reconnect",
  "reload",
  "remote",
  "report",
  "restart",
  "retire",
  "rollup",
  "routes",
  "routine-defs",
  "routines",
  "run",
  "runs",
  "sandboxes",
  "scopes",
  "screencast",
  "sentinels",
  "sessions",
  "spawn-admission",
  "start",
  "stats",
  "status",
  "store",
  "stream",
  "summaries",
  "tasks",
  "terminal",
  "tick",
  "tool-call",
  "touch",
  "transcripts",
  "trigger",
  "tunnels",
  "turns",
  "ui",
  "upload",
  "usage",
  "user-presets",
  "v1",
  "verdict",
  "views",
  "wait",
  "workflows",
  "workspaces",
  "worktrees",
])

export interface RequestTimingConfig {
  enabled: boolean
  sampleRate: number
}

/** Read the flag and sample rate from the environment (off by default). */
export function readRequestTimingConfig(
  env: Record<string, string | undefined> = process.env,
): RequestTimingConfig {
  const flag = env[REQUEST_TIMING_ENV]?.trim().toLowerCase()
  const enabled = flag === "1" || flag === "true"
  if (!enabled) return { enabled: false, sampleRate: 0 }
  const raw = env[REQUEST_TIMING_SAMPLE_ENV]?.trim()
  if (raw === undefined || raw === "") return { enabled: true, sampleRate: 1 }
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return { enabled: true, sampleRate: 0 }
  return { enabled: true, sampleRate: Math.min(1, Math.max(0, parsed)) }
}

export function routeTemplate(input: string): string {
  const path = input.split(/[?#]/, 1)[0] ?? ""
  if (path === "" || path === "/") return "/"
  const prefixed = path.startsWith("/") ? path : `/${path}`
  const rendered =
    prefixed
      .split("/")
      .map((segment, index) => {
        if (index === 0) return ""
        if (segment === "") return ""
        return STATIC_ROUTE_SEGMENTS.has(segment) ? segment : ":id"
      })
      .join("/") || "/"
  return rendered.length <= 256 ? rendered : `${rendered.slice(0, 253)}...`
}

/** Normalized route label for diagnostics. Unknown routes (no recognized static
 *  segment) fall back to a fixed label instead of mirroring path structure. */
export function safeDiagnosticRoute(input: string): string {
  const template = routeTemplate(input)
  const segments = template.split("/").filter(Boolean)
  if (segments.length > 0 && segments.every(s => s === ":id")) return UNKNOWN_ROUTE_LABEL
  return template
}

function sanitizeToken(value: string, maxLength: number): string {
  return value.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, maxLength)
}

const UNKNOWN_ROUTE_LABEL = "/<unknown>"

function routeForDisplay(route: string): string {
  if (route === UNKNOWN_ROUTE_LABEL) return route
  if (route.startsWith("mcp:")) {
    const tool = sanitizeToken(route.slice(4), 80)
    return tool === "" ? "/mcp" : `mcp:${tool}`
  }
  return routeTemplate(route)
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function formatMs(value: number): string {
  return nonNegative(value).toFixed(1)
}

export interface RequestTimingRecord {
  method: string
  route: string
  status: number
  durationMs: number
  responseBytes: number
  loopP50Ms: number
  loopMaxMs: number
}

/** Pure formatter for one request timing line. */
export function formatRequestTimingLine(record: RequestTimingRecord): string {
  const method = sanitizeToken(record.method.toUpperCase(), 16) || "?"
  const status = Number.isFinite(record.status) ? Math.trunc(record.status) : 0
  const bytes = Math.round(nonNegative(record.responseBytes))
  return (
    `[request-timing] method=${method} route=${routeForDisplay(record.route)}` +
    ` status=${status} duration_ms=${formatMs(record.durationMs)}` +
    ` response_bytes=${bytes} loop_p50_ms=${formatMs(record.loopP50Ms)}` +
    ` loop_max_ms=${formatMs(record.loopMaxMs)}`
  )
}

export type RandomSource = () => number

export interface RequestTimingSampler {
  sample(): boolean
}

/** Deterministic-injectable Bernoulli sampler (rate clamped to 0..1). */
export function createRequestTimingSampler(
  sampleRate: number,
  random: RandomSource = Math.random,
): RequestTimingSampler {
  const rate = Number.isFinite(sampleRate) ? Math.min(1, Math.max(0, sampleRate)) : 0
  if (rate <= 0) return { sample: () => false }
  if (rate >= 1) return { sample: () => true }
  return { sample: () => random() < rate }
}

export interface EventLoopDelaySample {
  p50Ms: number
  maxMs: number
}

export interface EventLoopDelayReader {
  read(): EventLoopDelaySample
  close(): void
}

export interface EventLoopDelayReaderOptions {
  /** Sampling resolution passed to `monitorEventLoopDelay` (ms). */
  resolutionMs?: number
  /** How often the histogram is snapshotted and reset (ms). */
  intervalMs?: number
  nowMs?: () => number
}

/**
 * Reads event-loop delay p50/max over a recent interval built on
 * `perf_hooks.monitorEventLoopDelay`. The histogram is snapshotted and reset
 * at most once per interval; reads inside that interval reuse the snapshot.
 */
export function createEventLoopDelayReader(
  options: EventLoopDelayReaderOptions = {},
): EventLoopDelayReader {
  const histogram = monitorEventLoopDelay({
    resolution: Math.max(1, options.resolutionMs ?? 10),
  })
  histogram.enable()
  const intervalMs = Math.max(0, options.intervalMs ?? 10_000)
  const nowMs = options.nowMs ?? (() => performance.now())
  let lastAt = nowMs()
  let hasSnapshot = false
  let closed = false
  let snapshot: EventLoopDelaySample = { p50Ms: 0, maxMs: 0 }

  const refresh = (): void => {
    if (histogram.count > 0) {
      snapshot = {
        p50Ms: nonNegative(Number(histogram.percentile(50)) / 1e6),
        maxMs: nonNegative(Number(histogram.max) / 1e6),
      }
      histogram.reset()
    }
    lastAt = nowMs()
    hasSnapshot = true
  }

  return {
    read() {
      if (closed) return snapshot
      if (!hasSnapshot || nowMs() - lastAt >= intervalMs) refresh()
      return snapshot
    },
    close() {
      if (closed) return
      closed = true
      histogram.disable()
    },
  }
}

interface PendingRequest {
  startedAt: number
  path: string
  responseBytes: number
  mcpTool?: string
  registeredMcpTool?: string
  streaming?: boolean
  /** Is the response one meant to stay open? */
  isStream?: () => boolean
}

/** Requests whose response is still open, whichever server of this process took them. */
const openRequests = new Set<PendingRequest>()

/** The route a log line may name: a tool's name only once it is known to be registered. */
const loggedRoute = (entry: PendingRequest): string =>
  entry.registeredMcpTool ? `mcp:${entry.registeredMcpTool}` : safeDiagnosticRoute(entry.path)

/** How many requests are open per route, most first: what the daemon was busy with when its heap climbed. */
export function openRequestCounts(limit = 10): Record<string, number> {
  const counts = new Map<string, number>()
  for (const entry of openRequests) {
    const route = loggedRoute(entry)
    counts.set(route, (counts.get(route) ?? 0) + 1)
  }
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, limit))
}

/** Seconds the oldest open request of each route has been running, longest first. Streams stay open by design and are left out. */
export function openRequestAges(limit = 10, nowMs: number = performance.now()): Record<string, number> {
  const ages = new Map<string, number>()
  for (const entry of openRequests) {
    if (entry.isStream?.()) continue
    const route = loggedRoute(entry)
    ages.set(route, Math.max(ages.get(route) ?? 0, Math.round((nowMs - entry.startedAt) / 1000)))
  }
  return Object.fromEntries([...ages].sort((a, b) => b[1] - a[1]).slice(0, limit))
}

export interface RequestTimingOptions {
  /** Log every completed request over one second, even with sampling off. */
  slowRequests?: boolean
  env?: Record<string, string | undefined>
  log?: (line: string) => void
  random?: RandomSource
  nowMs?: () => number
  eventLoopDelayReader?: EventLoopDelayReader
}

export interface RequestTiming {
  /**
   * Call at request start. Returns a finish callback to attach to
   * `res.once("finish", …)`, or `undefined` when neither slow nor sampled detailed timing is enabled.
   */
  start(req: IncomingMessage, res: ServerResponse): (() => void) | undefined
  /**
   * Attach an already-parsed MCP JSON-RPC body (the existing MCP dispatcher
   * already buffered it) so a `tools/call` can be named `mcp:<tool>`.
   * Never reads the request stream.
   */
  noteParsedBody(req: IncomingMessage, body: unknown, isRegistered?: (name: string) => boolean): void
  noteStream(req: IncomingMessage): void
  close(): void
}

function countChunkBytes(chunk: unknown, encoding: unknown): number {
  if (typeof chunk === "string") {
    const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8"
    return Buffer.byteLength(chunk, enc)
  }
  if (Buffer.isBuffer(chunk)) return chunk.length
  if (chunk instanceof Uint8Array) return chunk.byteLength
  return 0
}

function trackResponseBytes(res: ServerResponse, add: (bytes: number) => void): void {
  const originalWrite = res.write
  const originalEnd = res.end
  Reflect.set(res, "write", function (this: ServerResponse, ...args: unknown[]): boolean {
    add(countChunkBytes(args[0], args[1]))
    return Reflect.apply(originalWrite, this, args) as boolean
  })
  Reflect.set(res, "end", function (this: ServerResponse, ...args: unknown[]): ServerResponse {
    if (typeof args[0] !== "function") add(countChunkBytes(args[0], args[1]))
    return Reflect.apply(originalEnd, this, args) as ServerResponse
  })
}

/** A response meant to stay open: its duration says nothing. */
function isStream(req: IncomingMessage, res: ServerResponse, entry: PendingRequest): boolean {
  const contentType = String(res.getHeader("content-type") ?? "").toLowerCase()
  return entry.streaming === true || contentType.startsWith("multipart/x-mixed-replace")
    || (req.method !== "POST" && contentType.startsWith("text/event-stream"))
}

export function createRequestTiming(options: RequestTimingOptions = {}): RequestTiming {
  const config = readRequestTimingConfig(options.env ?? process.env)
  const detailed = config.enabled && config.sampleRate > 0
  if (!detailed && !options.slowRequests) {
    return { start: () => undefined, noteParsedBody: () => {}, noteStream: () => {}, close: () => {} }
  }

  const log = options.log ?? ((line: string) => console.error(line))
  const nowMs = options.nowMs ?? (() => performance.now())
  const sampler = createRequestTimingSampler(config.sampleRate, options.random ?? Math.random)
  const delayReader = detailed ? options.eventLoopDelayReader ?? createEventLoopDelayReader() : undefined
  const pending = new WeakMap<IncomingMessage, PendingRequest>()
  let closed = false

  return {
    start(req, res) {
      if (closed) return undefined
      const sampled = detailed && sampler.sample()
      if (!sampled && !options.slowRequests) return undefined
      const entry: PendingRequest = {
        startedAt: nowMs(),
        path: req.url ?? "/",
        responseBytes: 0,
      }
      entry.isStream = () => isStream(req, res, entry)
      pending.set(req, entry)
      openRequests.add(entry)
      res.once("close", () => {
        openRequests.delete(entry)
        // Closed without finishing: the client left. Its handler may still be
        // running, so a slow one is worth a line too.
        if (pending.get(req) !== entry) return
        pending.delete(req)
        const durationMs = nowMs() - entry.startedAt
        if (!options.slowRequests || durationMs <= 1000 || isStream(req, res, entry)) return
        log(`[slow-request] route=${loggedRoute(entry)} duration_ms=${formatMs(durationMs)} aborted=true`)
      })
      if (sampled) trackResponseBytes(res, bytes => {
        entry.responseBytes += bytes
      })
      return () => {
        const current = pending.get(req)
        if (!current) return
        pending.delete(req)
        const durationMs = nowMs() - current.startedAt
        if (options.slowRequests && durationMs > 1000) {
          if (isStream(req, res, current)) return
          log(`[slow-request] route=${loggedRoute(current)} duration_ms=${formatMs(durationMs)}`)
          return
        }
        if (!sampled || !delayReader) return
        const delay = delayReader.read()
        const route = current.mcpTool ? `mcp:${current.mcpTool}` : safeDiagnosticRoute(current.path)
        log(
          formatRequestTimingLine({
            method: req.method ?? "GET",
            route,
            status: res.statusCode,
            durationMs,
            responseBytes: current.responseBytes,
            loopP50Ms: delay.p50Ms,
            loopMaxMs: delay.maxMs,
          }),
        )
      }
    },
    noteParsedBody(req, body, isRegistered) {
      const entry = pending.get(req)
      if (!entry) return
      if (body === null || typeof body !== "object" || Array.isArray(body)) return
      const message = body as Record<string, unknown>
      if (message.method !== "tools/call") return
      const params = message.params
      if (params === null || typeof params !== "object" || Array.isArray(params)) return
      const name = (params as Record<string, unknown>).name
      if (typeof name === "string") {
        const trimmed = name.trim()
        if (trimmed !== "") {
          entry.mcpTool = sanitizeToken(trimmed, 80)
          if (isRegistered?.(name)) entry.registeredMcpTool = entry.mcpTool
        }
      }
    },
    noteStream(req) {
      const entry = pending.get(req)
      if (entry) entry.streaming = true
    },
    close() {
      if (closed) return
      closed = true
      delayReader?.close()
    },
  }
}

export interface ForwardedRequestEvents {
  emit(event: { type: "remote-log"; at: string; line: string }): void
}

/**
 * Diagnostic: emit forwarded requests (those carrying XFF) onto the events
 * stream so /events tailers can see what cloudflared actually sends.
 * Loopback-only traffic stays quiet to avoid flooding subscribers during
 * normal local use. Kept verbatim from `http-server.ts`.
 */
export function emitForwardedRequestDiagnostic(
  req: Pick<IncomingMessage, "headers" | "method">,
  url: string,
  events: ForwardedRequestEvents,
): void {
  if (!req.headers["x-forwarded-for"]) return
  events.emit({
    type: "remote-log",
    at: new Date().toISOString(),
    line: `[http-in] ${req.method} ${safeDiagnosticRoute(url)} host=${req.headers.host ?? "?"} xff=${String(req.headers["x-forwarded-for"])}`,
  })
}
