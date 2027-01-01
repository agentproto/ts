/**
 * `page_render` — render a page to a PNG or a PDF, outside the agent's sandbox.
 *
 * The agent names a page (an HTML file in its own working directory, or an
 * http(s) address) and an output file name; the DAEMON launches
 * `chrome-headless-shell` in its own process tree, with a throwaway profile,
 * and moves the result into the session's working directory. The agent needs
 * neither a path to a browser nor a flag, and a sandboxed agent that renders
 * through this tool cannot make the user's browser abort — which is what a
 * hand-rolled launch does on macOS.
 *
 * Registered next to the `browser_*` relay, on the `core` surface. The policy
 * lives in `page-source.ts` (which files) and `page-url.ts` (which addresses),
 * the engine in `chrome-render.ts`, the refusals in `errors.ts`.
 *
 * Limits, stated in the tool description too: the resources a page loads on its
 * own (absolute `file:///…` references, network requests) are fetched with the
 * daemon's rights, and a redirect Chrome follows that the daemon did not see
 * cannot be filtered.
 */
import { copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, normalize, relative, resolve } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { loadAdapterSpawnSandboxConfig } from "@agentproto/command-sandbox"
import { z } from "zod"
import { fileURLToPath } from "node:url"
import { refuseProtectedPath } from "../access/protected-files.js"
import { createChromeEngine } from "./chrome-render.js"
import { RenderError, renderErrorText } from "./errors.js"
import type { RenderDecision, RenderEngine, RenderFormat, RenderGuard, RenderSource } from "./job.js"
import { resolveOutName, resolvePageFile, resolveReadablePath } from "./page-source.js"
import { createRequestPolicy, resolveRenderUrl } from "./page-url.js"

/** Rendered files larger than this are refused (`render:too_large`). */
export const MAX_RENDERED_BYTES = 20 * 1024 * 1024

/** Renders allowed per session per minute. */
export const RENDER_RATE_LIMIT = 10

/** How long a second render waits for its session's slot before `render:busy`. */
export const RENDER_QUEUE_WAIT_MS = 60_000

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 800

export interface RegisterPageRenderOptions {
  /** The daemon's workspace: the working directory of a call that has no session. */
  workspace: string
  /** Session registry, read for the calling session's working directory. */
  sessions?: { get(id: string): { cwd?: string; commandSandbox?: "off" | "workspace" | "strict" } | undefined }
  /** Calling session id, when the call came through a session's own mount. */
  callerSessionId?: string
  /** Whether the caller's AIP-34 node scope may see the page (as for `file_read`). */
  visible?: (abs: string) => boolean
  /** `defaults.render.allowPrivateUrls`: render pages served on this machine too. */
  allowPrivateUrls?: boolean
  /** Whether that session reaches the network. Default: its spawn's confinement. */
  networkDenied?: (sessionId: string | undefined) => boolean | Promise<boolean>
  /** The renderer. Default: the daemon's `chrome-headless-shell` engine. */
  engine?: RenderEngine
  /** One line per render, in the daemon's journal. Default `console.log`. */
  log?: (line: string) => void
  /** Test hook: where the per-call work directory is created. */
  makeWorkDir?: () => Promise<string>
  /** Test hook: the clock. */
  now?: () => number
  /** Test hook: how long a second render waits for its session's slot. */
  queueWaitMs?: number
}

type ToolResult =
  | { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown> }
  | { content: Array<{ type: "text"; text: string }>; isError: true }

const ok = (value: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value,
})

const failure = (err: RenderError): ToolResult => ({
  content: [{ type: "text", text: renderErrorText(err) }],
  isError: true,
})

const isHttpUrl = (value: string): boolean => /^https?:\/\//i.test(value)

// ── Per-session serialisation and rate limiting ────────────────────────────────
// Module state, like the daemon's other per-session maps: two concurrent calls of
// one session must queue behind each other whichever MCP connection they arrive
// on. Keyed by caller session id (`"host"` for a call without one).

const queues = new Map<string, Promise<void>>()
const renderTimes = new Map<string, number[]>()

/** Test hook: forget queued renders and their rate-limit history. */
export function resetPageRenderState(): void {
  queues.clear()
  renderTimes.clear()
}

async function serialized<T>(key: string, waitMs: number, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  let release = (): void => {}
  const gate = new Promise<void>(resolveGate => {
    release = resolveGate
  })
  const tail = previous.then(() => gate)
  queues.set(key, tail)
  let timer: ReturnType<typeof setTimeout> | undefined
  const slot = await Promise.race([
    previous.then(() => "free" as const),
    new Promise<"busy">(resolveBusy => {
      timer = setTimeout(() => resolveBusy("busy"), waitMs)
      timer.unref?.()
    }),
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (slot === "busy") {
    release()
    if (queues.get(key) === tail) queues.delete(key)
    throw new RenderError(
      "render:busy",
      `another render of this session still runs after ${Math.round(waitMs / 1000)} s: try again later`,
    )
  }
  try {
    return await run()
  } finally {
    release()
    if (queues.get(key) === tail) queues.delete(key)
  }
}

function spendRateBudget(key: string, now: number): void {
  const window = 60_000
  const recent = (renderTimes.get(key) ?? []).filter(at => now - at < window)
  if (recent.length >= RENDER_RATE_LIMIT) {
    renderTimes.set(key, recent)
    throw new RenderError(
      "render:rate_limited",
      `${RENDER_RATE_LIMIT} renders per minute for one session: wait a moment`,
    )
  }
  recent.push(now)
  renderTimes.set(key, recent)
}

/** Schemes that grant nothing beyond what the page already holds. */
const HARMLESS_SCHEMES = new Set(["data:", "blob:", "about:"])

/**
 * The guard the engine asks before every request the page makes, the document
 * included. It applies the SAME policy as the page the caller named:
 *
 *   - `file:` — a path is readable only inside the accepted folder (the session's
 *     working directory, real path), and never under a credential folder, the
 *     agentproto home's secrets, or a node scope the caller cannot see. This is
 *     what keeps an image, a stylesheet, a script or a frame from reaching a file
 *     the tool itself would refuse.
 *   - `http:`/`https:` — scheme, credentials, port, and the addresses the name
 *     resolves to, exactly as for the page: a local, link-local or private
 *     address is refused unless the operator allowed them, and every hop of a
 *     redirect is asked again.
 *   - `ws:`/`wss:` — refused. A handshake is not interceptable (see
 *     `chrome-render.ts`), so the policy refuses the address here and the engine
 *     fails the render when one was opened.
 *
 * `data:`, `blob:` and `about:` load without asking: they carry a copy of what
 * the page already has.
 */
export function pageRenderGuard(opts: {
  /** Real path of the session's working directory: the only folder a file may come from. */
  root: string
  allowPrivate: boolean
  visible?: (abs: string) => boolean
  lookup?: Parameters<typeof createRequestPolicy>[0]["lookup"]
}): RenderGuard {
  const decideUrl = createRequestPolicy({
    allowPrivate: opts.allowPrivate,
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  })
  return async (request): Promise<RenderDecision> => {
    let scheme: string
    try {
      scheme = new URL(request.url).protocol
    } catch {
      return { allow: false, reason: "not a URL this renderer loads" }
    }
    if (HARMLESS_SCHEMES.has(scheme)) return { allow: true }
    if (scheme === "file:") {
      try {
        await resolveReadablePath({
          raw: fileURLToPath(request.url),
          root: opts.root,
          ...(opts.visible ? { visible: opts.visible } : {}),
        })
        return { allow: true }
      } catch (err) {
        return { allow: false, reason: err instanceof Error ? err.message : String(err) }
      }
    }
    return decideUrl(request.url)
  }
}

/** A URL reduced to what the journal may hold: no credentials, query or fragment. */
export function safeUrlForLog(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.origin}${url.pathname}`
  } catch {
    return "(unparsable URL)"
  }
}

// ── The tool ──────────────────────────────────────────────────────────────────

const DESCRIPTION =
  "Render a page to a PNG or a PDF OUTSIDE the agent's sandbox. Give `source` — an HTML " +
  "file in this session's working directory (relative, or absolute inside it), or an " +
  "http(s) URL — with `format` and an `out` file name; the daemon runs its own headless " +
  "browser with a throwaway profile and writes the result into the working directory. " +
  "Use this for a screenshot or a PDF instead of launching a browser yourself: a browser " +
  "launched from a sandboxed session aborts and makes the user's machine show a crash " +
  "dialog. Returns the file's path relative to the working directory. " +
  "Refusals are named: `render:path_outside_workspace`, `render:path_denied`, " +
  "`render:url_denied`, `render:not_a_file`, `render:not_html`, `render:too_large`, " +
  "`render:timeout`, `render:unavailable`, `render:exists`, `render:busy`, " +
  "`render:rate_limited`, `render:failed`. " +
  "The page's OWN loads are held to the same policy before they are fetched: an image, a " +
  "frame, a stylesheet, a script or a request it makes cannot read a file outside this " +
  "session's working directory, and cannot reach a local or private address, whatever the " +
  "page asks for; `blocked` in the result counts the ones refused. `data:`, `blob:` and " +
  "`about:` are not checked. A WebSocket handshake is the one load the browser's " +
  "interception cannot stop: a page that opens one at a refused address fails the render " +
  "rather than return a file."

const INPUT = {
  source: z
    .string()
    .min(1)
    .describe(
      "Page to render: a file relative to this session's working directory (or absolute, " +
        "inside it), or an http(s) URL. A file must start with a doctype or <html.",
    ),
  format: z.enum(["png", "pdf"]).describe("Output format."),
  out: z
    .string()
    .min(1)
    .describe(
      "File name to write, in this session's working directory: letters, digits, dot, dash, " +
        "underscore; no path separator. The format's extension is appended when absent. " +
        "An existing file is replaced only with `overwrite`.",
    ),
  width: z.number().int().min(320).max(3840).optional().describe(`Viewport width. Default ${DEFAULT_WIDTH}.`),
  height: z.number().int().min(240).max(2160).optional().describe(`Viewport height. Default ${DEFAULT_HEIGHT}.`),
  fullPage: z.boolean().optional().describe("PNG: capture the whole document, not just the viewport. Default false."),
  landscape: z.boolean().optional().describe("PDF: landscape orientation. Default false."),
  printBackground: z.boolean().optional().describe("PDF: print background graphics. Default true."),
  overwrite: z.boolean().optional().describe("Replace `out` when it already exists. Default false."),
  timeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(60_000)
    .optional()
    .describe(`Render deadline. Default ${DEFAULT_TIMEOUT_MS}.`),
}

interface RenderOutcome {
  bytes: number
  width: number
  height: number
  /** The page as the journal may name it: relative path, or origin+path of a URL. */
  logged: string
}

/** Reject as soon as the deadline passes, whatever the engine is doing. */
function raceDeadline<T>(work: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  const deadline = new Promise<never>((_, reject) => {
    const onAbort = (): void =>
      reject(new RenderError("render:timeout", `the render did not finish in ${timeoutMs} ms`))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  return Promise.race([work, deadline])
}

/** Copy or rename the engine's file into place; a cross-device move becomes a copy. */
async function place(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true })
  try {
    await rename(source, destination)
  } catch {
    await copyFile(source, destination)
    await rm(source, { force: true })
  }
}

export function registerPageRenderTools(server: McpServer, opts: RegisterPageRenderOptions): void {
  const engine = opts.engine ?? createChromeEngine()
  const log = opts.log ?? ((line: string) => console.log(line))
  const clock = opts.now ?? (() => Date.now())
  const makeWorkDir = opts.makeWorkDir ?? (() => mkdtemp(join(tmpdir(), "agentproto-page-render-")))

  /**
   * Whether the session reaches the network at all — the same rule the spawn
   * used: `strict` denies it, and so does `network: "deny"` in the workspace's
   * `.agentproto/command-sandbox.json` (`adapterSpawn` section).
   */
  const networkDenied =
    opts.networkDenied ??
    (async (sessionId: string | undefined): Promise<boolean> => {
      if (sessionId === undefined) return false
      const descriptor = opts.sessions?.get(sessionId)
      if (descriptor?.cwd === undefined) return false
      if (descriptor.commandSandbox === "strict") return true
      const config = await loadAdapterSpawnSandboxConfig(descriptor.cwd)
      return config.network === "deny"
    })

  /**
   * The working directory a call reads from and writes into, as its real path:
   * a session's `cwd` may be spelled through a link (`/tmp`, `/var`, a
   * symlinked checkout), and the page it names is compared by real path.
   */
  const rootOf = async (sessionId: string | undefined): Promise<string> => {
    if (sessionId === undefined) return resolve(opts.workspace)
    const cwd = opts.sessions?.get(sessionId)?.cwd
    if (cwd === undefined) {
      throw new RenderError(
        "render:path_outside_workspace",
        `session '${sessionId}' has no working directory the daemon knows: no page to read, nowhere to write`,
      )
    }
    try {
      return await realpath(resolve(cwd))
    } catch {
      throw new RenderError("render:path_outside_workspace", `session '${sessionId}': ${cwd} is gone`)
    }
  }

  server.tool("page_render", DESCRIPTION, INPUT, async input => {
    const startedAt = clock()
    const sessionId = opts.callerSessionId
    const key = sessionId ?? "host"
    const format: RenderFormat = input.format
    let root: string
    try {
      if (sessionId === undefined && !isHttpUrl(input.source)) {
        throw new RenderError(
          "render:path_outside_workspace",
          "a call without a calling session renders an http(s) URL only: there is no working directory to read a page from",
        )
      }
      const outName = resolveOutName(input.out, format)
      root = await rootOf(sessionId)
      const destination = join(root, outName)
      // Same guard as `file_write`: the name is the caller's, and a working
      // directory inside an agentproto home must not let it land on a record.
      try {
        refuseProtectedPath(destination)
      } catch (err) {
        throw new RenderError("render:path_denied", err instanceof Error ? err.message : String(err))
      }
      if (!input.overwrite) {
        // `lstat`: a symlink at that name exists too, and the move would replace it.
        const existing = await lstat(destination).catch(() => undefined)
        if (existing !== undefined) {
          throw new RenderError(
            "render:exists",
            `"${outName}" already exists in the working directory: pass overwrite: true to replace it`,
          )
        }
      }
      spendRateBudget(key, startedAt)

      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const outcome = await serialized(key, opts.queueWaitMs ?? RENDER_QUEUE_WAIT_MS, async () => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        timer.unref?.()
        const workDir = await makeWorkDir()
        try {
          let source: RenderSource
          let hostPins: Record<string, string> = {}
          let logged: string
          if (isHttpUrl(input.source)) {
            if (await networkDenied(sessionId)) {
              throw new RenderError(
                "render:url_denied",
                "this session is confined without a network: render a file instead of a URL",
              )
            }
            const checked = await raceDeadline(
              resolveRenderUrl({
                raw: input.source,
                allowPrivate: opts.allowPrivateUrls === true,
                signal: controller.signal,
              }),
              controller.signal,
              timeoutMs,
            )
            source = { kind: "url", url: checked.url }
            hostPins = checked.hostPins
            logged = safeUrlForLog(checked.url)
          } else {
            const pagePath = await resolvePageFile({
              raw: input.source,
              root,
              ...(opts.visible ? { visible: opts.visible } : {}),
            })
            source = { kind: "file", path: pagePath }
            logged = relative(root, pagePath)
          }

          const outputPath = join(workDir, `page.${format}`)
          const measured = await raceDeadline(
            engine({
              source,
              format,
              width: input.width ?? DEFAULT_WIDTH,
              height: input.height ?? DEFAULT_HEIGHT,
              fullPage: input.fullPage === true,
              landscape: input.landscape === true,
              printBackground: input.printBackground !== false,
              outputPath,
              profileDir: join(workDir, "profile"),
              hostPins,
              // Every request the page makes answers to the policy of the page
              // itself: no file outside the accepted folder, no local or private
              // address, whatever the page asks through an image, a frame or a
              // script.
              guard: pageRenderGuard({
                root,
                allowPrivate: opts.allowPrivateUrls === true,
                ...(opts.visible ? { visible: opts.visible } : {}),
              }),
              signal: controller.signal,
            }),
            controller.signal,
            timeoutMs,
          )
          const written = await stat(outputPath).catch(() => undefined)
          if (written === undefined || written.size === 0) {
            throw new RenderError("render:failed", `the renderer wrote no ${format}`)
          }
          if (written.size > MAX_RENDERED_BYTES) {
            throw new RenderError(
              "render:too_large",
              `the rendered file is ${written.size} bytes: over ${MAX_RENDERED_BYTES / (1024 * 1024)} MB is refused`,
            )
          }
          // Re-checked right before the move: the file may have appeared while the
          // page rendered, and this is the last moment before it would be replaced.
          if (!input.overwrite && (await lstat(destination).catch(() => undefined)) !== undefined) {
            throw new RenderError(
              "render:exists",
              `"${outName}" appeared in the working directory during the render: pass overwrite: true to replace it`,
            )
          }
          await place(outputPath, destination)
          return {
            bytes: written.size,
            width: measured.width,
            height: measured.height,
            blocked: measured.blocked ?? 0,
            logged,
          }
        } finally {
          clearTimeout(timer)
          await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
        }
      })

      const durationMs = clock() - startedAt
      log(
        `[page_render] session=${sessionId ?? "host"} format=${format} source=${outcome.logged} ` +
          `bytes=${outcome.bytes} blocked=${outcome.blocked} durationMs=${durationMs}`,
      )
      return ok({
        path: normalize(relative(root, destination)),
        ...(sessionId === undefined ? { absolutePath: destination } : {}),
        format,
        bytes: outcome.bytes,
        width: outcome.width,
        height: outcome.height,
        blocked: outcome.blocked,
        durationMs,
      })
    } catch (err) {
      const refused =
        err instanceof RenderError
          ? err
          : new RenderError("render:failed", err instanceof Error ? err.message : String(err))
      log(`[page_render] session=${sessionId ?? "host"} format=${format} refused=${refused.code}`)
      return failure(refused)
    }
  })
}

export type { RenderErrorCode } from "./errors.js"
