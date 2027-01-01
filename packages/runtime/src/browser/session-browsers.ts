/**
 * `GET /sessions/:id/browsers` lists every browser tab a session opened,
 * open ones and closed ones, merged from three sources:
 *
 *   1. Bureau `browser_list_owned_tabs` — the tabs open right now, called AS
 *      the path id (`x-agentproto-caller-session`), so Bureau's own ownership
 *      decides what is visible;
 *   2. Bureau `GET /recordings?callerSessionId=<id>` — the recording manifests
 *      of the session, reached through the link the daemon stored on the
 *      session (`browserRecordings.url`, AIP-63 M7). A recording of a tab that
 *      is no longer open is how a closed tab is known;
 *   3. the daemon live relay's kept videos (`SessionLiveRelay.listKept`), one
 *      closed entry per stream that was relayed and is kept as
 *      `recordings/live-<streamId>/video.mp4`.
 *
 * The response never carries a Bureau token URL, `urls.loopback`,
 * `urls.public`, a filesystem path or another session's data. Each entry gets
 * an opaque id (a hash of session + instance + targetId/recordingId) used by
 * the two pixel routes:
 *
 *   - `GET /sessions/:id/browsers/:browserId/thumbnail.jpg`: an open tab
 *     reuses the shared screencast reader's frame cache (no new capture; a
 *     stale/absent frame is `404 no_frame`), a closed recording serves the
 *     first frame `recordings/<recordingId>/frames/f00000.jpg` from a bounded
 *     cache (`404 no_thumbnail` otherwise);
 *   - `GET|HEAD /sessions/:id/browsers/:browserId/recording.mp4`: proxies
 *     `recordings/<recordingId>/video.mp4` (or
 *     `recordings/live-<streamId>/video.mp4`), passing `range` through;
 *     `404 no_recording` when there is no video (frames-only, unknown entry).
 *
 * The merged list is cached for 5 s per session with one in-flight fetch. A
 * source that fails makes the answer `partial: true`; a missing source (no
 * recordings link yet, no live relay) is simply empty, never an error.
 *
 * Who may ask is the HTTP gate's call (bearer, or a link token whose
 * `sessionId` / `browserSessionId` claim equals `:id`, app-link-gate.ts).
 */

import { createHash } from "node:crypto"
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { request as httpsRequest } from "node:https"
import type { KeptLiveStream } from "../sessions/live-relay.js"
import type { ProxyResultHook } from "../mcp/proxy.js"
import {
  createBrowserTabHistory,
  type BrowserTabHistory,
  type BrowserTabHistoryRecord,
  type BrowserTabHistoryRecording,
  type BrowserTabObservation,
} from "./browser-tab-history.js"
import {
  contentBlocks,
  defaultResolveAlias,
  isToolError,
  setBounded,
  type SessionScreencastReader,
} from "./session-screencast.js"
import { relayedVideoType } from "../http/relayed-media-headers.js"

export const SESSION_BROWSERS_DEFAULT_LIMIT = 20
export const SESSION_BROWSERS_MAX_LIMIT = 50
export const SESSION_BROWSERS_NO_THUMBNAIL_MESSAGE = "No thumbnail for this browser tab."
export const SESSION_BROWSERS_NO_FRAME_MESSAGE = "No cached frame for this browser tab."
export const SESSION_BROWSERS_NO_RECORDING_MESSAGE = "No recording for this browser tab."

const CACHE_TTL_MS = 5_000
const CACHE_CAP = 200
const THUMBNAIL_CACHE_TTL_MS = 60_000
const THUMBNAIL_CACHE_CAP = 50
const LOG_REPEAT_MS = 30_000
const JSON_TIMEOUT_MS = 5_000
const JSON_MAX_BYTES = 2 * 1024 * 1024
const FRAME_MAX_BYTES = 8 * 1024 * 1024
const UPSTREAM_HEADERS_TIMEOUT_MS = 10_000
const MAX_TABS = 200
const MAX_RECORDINGS = 500
const MAX_TITLE = 300
const MAX_HOST = 253
const RECORDING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** A kept live video `live-<streamId>` may reach 5 + 128 chars; `STREAM_ID_RE`
 *  allows stream ids up to 128 chars. */
const LIVE_RECORDING_ID_RE = /^live-[A-Za-z0-9_-]{1,128}$/
const BROWSER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const RASTER_MIME_RE = /^image\/(?:jpeg|png|webp|gif|avif)$/

function isSafeRecordingId(recordingId: string): boolean {
  return RECORDING_ID_RE.test(recordingId) || LIVE_RECORDING_ID_RE.test(recordingId)
}

/** Only raster images are served from a thumbnail route; anything else
 *  (including SVG with script) falls back to JPEG. */
function rasterMimeType(raw: unknown): string {
  if (typeof raw === "string") {
    const base = raw.split(";")[0]?.trim().toLowerCase() ?? ""
    if (RASTER_MIME_RE.test(base)) return base
  }
  return "image/jpeg"
}

type CallImportedTool = (
  alias: string,
  tool: string,
  args: Record<string, unknown>,
  callerSessionId?: string,
) => Promise<unknown>

export type SessionBrowserState = "open" | "closed"
export type SessionBrowserRecordingStatus = "complete" | "frames-only" | "interrupted"

export interface SessionBrowserRecording {
  recordingId: string
  source: string
  status: SessionBrowserRecordingStatus
  durationSec: number
  frames: number
  bytes: number
  /** Daemon-relative mp4 path when the video is servable, else null. */
  url: string | null
}

export interface SessionBrowserEntry {
  /** Opaque hash of session + instance + targetId/recordingId. */
  id: string
  kind: "tab"
  state: SessionBrowserState
  instance: string | null
  targetId: string | null
  openedAt: string
  closedAt: string | null
  host: string | null
  title: string | null
  live: { available: boolean }
  /** When the session last drove this tab with an action tool (click, fill,
   *  navigate, ...), ISO time, or null when the daemon never saw it act. Always
   *  null on closed entries. An action that names no tab counts for the
   *  target Bureau reports, else the session's only open tab. */
  lastActionAt: string | null
  /** Daemon-relative thumbnail path, or null when there can be none. */
  thumbnail: string | null
  recording: SessionBrowserRecording | null
}

export interface SessionBrowsersPage {
  sessionId: string
  generatedAt: string
  browsers: SessionBrowserEntry[]
  nextCursor: string | null
  partial: boolean
}

export type SessionBrowsersQuery =
  | { ok: true; limit: number; offset: number }
  | { ok: false; error: "invalid_limit" | "invalid_cursor" }

export type SessionBrowserThumbnailOutcome =
  | { ok: true; bytes: Buffer; mimeType: string }
  | { ok: false; reason: "no_frame" | "no_thumbnail" }

export interface SessionBrowsersReaderOptions {
  callImportedTool?: CallImportedTool | undefined
  /** The imported MCP alias of Bureau. Default: `defaults.browser.proxyImport`. */
  resolveAlias?: () => Promise<string>
  now?: () => number
  log?: (line: string) => void
  /** The session's recordings link (`browserRecordings.url`). */
  getRecordingsUrl?: (sessionId: string) => string | undefined
  /** The daemon's shared screencast reader, for open-tab thumbnails. */
  screencast?: Pick<SessionScreencastReader, "peek"> | undefined
  /** The live relay's kept videos. */
  listKept?: (sessionId: string) => KeptLiveStream[]
  /** Durable, bounded record of the tabs this session owned. Default: a
   *  store at `<agentprotoHome>/browser-tabs.json`. */
  history?: BrowserTabHistory | undefined
}

export interface SessionBrowsersReader {
  list(
    sessionId: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<SessionBrowsersPage>
  readThumbnail(sessionId: string, browserId: string): Promise<SessionBrowserThumbnailOutcome>
  /** The open tab behind a browser id of `list`, or undefined for an unknown,
   *  closed or malformed id. Used by `live.mjpeg?browser=`. */
  resolveOpenTab(
    sessionId: string,
    browserId: string,
  ): Promise<{ targetId: string; instance?: string } | undefined>
  /** Answer `GET|HEAD /sessions/:id/browsers/:browserId/recording.mp4`. */
  serveRecording(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    browserId: string,
  ): Promise<void>
}

interface OpenTab {
  targetId: string
  instance: string | undefined
  openedAt: number
  host: string | null
  title: string | null
}

interface RawRecording {
  recordingId: string
  targetId: string | null
  instance: string | undefined
  startedAt: number
  endedAt: number | null
  durationMs: number | null
  statusRaw: string
  source: string
  frames: number
  bytes: number
  title: string | null
}

interface ResolvedBrowser {
  entry: SessionBrowserEntry
  openedAtMs: number
  closedAtMs: number | null
  recordingId: string | null
  liveVideo: boolean
}

interface MergedBrowsers {
  entries: ResolvedBrowser[]
  partial: boolean
}

interface CachedThumbnail {
  at: number
  bytes: Buffer
  mimeType: string
}

function payloadOf(result: unknown): unknown {
  const structured = (result as { structuredContent?: unknown } | null)?.structuredContent
  if (structured !== undefined) return structured
  const text = contentBlocks(result).find(b => b.type === "text" && typeof b.text === "string")
  if (!text) return undefined
  try {
    return JSON.parse(text.text as string)
  } catch {
    return undefined
  }
}

function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value !== "") {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function nonNegativeInt(value: unknown): number {
  const n = finiteNumber(value)
  return n === null || n < 0 ? 0 : Math.floor(n)
}

function textOrNull(value: unknown, max: number): string | null {
  return typeof value === "string" && value !== "" ? value.slice(0, max) : null
}

function hostOf(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    return url.host === "" ? null : url.host.slice(0, MAX_HOST)
  } catch {
    return null
  }
}

function iso(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

function hashId(kind: string, sessionId: string, ...parts: string[]): string {
  return createHash("sha256")
    .update([kind, sessionId, ...parts].join("\u0000"))
    .digest("base64url")
    .slice(0, 22)
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url")
}

function decodeCursor(raw: string): number | null {
  if (raw.length === 0 || raw.length > 128 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
    const offset = (parsed as { o?: unknown } | null)?.o
    return typeof offset === "number" && Number.isInteger(offset) && offset >= 0 ? offset : null
  } catch {
    return null
  }
}

/** Parse `?limit=` (default 20, max 50, anything else invalid) and
 *  `?cursor=` (an opaque offset this module minted). */
export function parseBrowsersQuery(
  limitRaw: string | null,
  cursorRaw: string | null,
): SessionBrowsersQuery {
  let limit = SESSION_BROWSERS_DEFAULT_LIMIT
  if (limitRaw !== null && limitRaw !== "") {
    if (!/^\d{1,3}$/.test(limitRaw)) return { ok: false, error: "invalid_limit" }
    limit = Number(limitRaw)
    if (limit < 1 || limit > SESSION_BROWSERS_MAX_LIMIT) return { ok: false, error: "invalid_limit" }
  }
  let offset = 0
  if (cursorRaw !== null && cursorRaw !== "") {
    const decoded = decodeCursor(cursorRaw)
    if (decoded === null) return { ok: false, error: "invalid_cursor" }
    offset = decoded
  }
  return { ok: true, limit, offset }
}

function tabKey(instance: string | undefined, targetId: string): string {
  return `${instance ?? ""}\u0000${targetId}`
}

/** A recording belongs to an open tab when the target ids match and neither
 *  side names a different instance. A manifest may omit `instance`; the open
 *  tab may name one. */
function recordingMatchesTab(rec: RawRecording, tab: OpenTab): boolean {
  return (
    rec.targetId !== null &&
    rec.targetId === tab.targetId &&
    (rec.instance === undefined || tab.instance === undefined || rec.instance === tab.instance)
  )
}

function parseOpenTabs(result: unknown, sessionId: string): OpenTab[] | null {
  const payload = payloadOf(result)
  const tabs = (payload as { tabs?: unknown } | null)?.tabs
  if (!Array.isArray(tabs)) return null
  const out: OpenTab[] = []
  for (const raw of tabs) {
    if (!raw || typeof raw !== "object") continue
    const t = raw as Record<string, unknown>
    const caller = t.callerSessionId ?? t.ownerSessionId
    if (typeof caller === "string" && caller !== sessionId) continue
    if (typeof t.targetId !== "string" || t.targetId === "") continue
    out.push({
      targetId: t.targetId.slice(0, 200),
      instance: typeof t.instance === "string" && t.instance !== "" ? t.instance.slice(0, 200) : undefined,
      openedAt: parseTime(t.openedAt) ?? 0,
      host: hostOf(t.url),
      title: textOrNull(t.title, MAX_TITLE),
    })
  }
  return out.sort((a, b) => b.openedAt - a.openedAt).slice(0, MAX_TABS)
}

function historyObservationOf(tab: OpenTab): BrowserTabObservation {
  return {
    targetId: tab.targetId,
    ...(tab.instance !== undefined ? { instance: tab.instance } : {}),
    ...(tab.openedAt > 0 ? { openedAt: tab.openedAt } : {}),
    host: tab.host,
    title: tab.title,
  }
}

export type BrowserTabResultHook = ProxyResultHook

/** Bureau tools that read or watch a tab without driving it. The daemon's own
 *  screencast reader and live relay call these as the session, so counting
 *  them would make every viewed tab look like the one the agent acted on. */
const PASSIVE_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  "browser_list_owned_tabs",
  "browser_list_instances",
  "browser_live_view",
  "browser_live_stop",
  "browser_screenshot",
  "browser_screencast_frame",
  "browser_screencast_start",
  "browser_screencast_stop",
  // The names the result hook sees are Bureau's own (see proxy.ts MAPPINGS):
  // the daemon's screencast tools are `browser_record_*` there.
  "browser_record_start",
  "browser_record_frame",
  "browser_record_stop",
  // Reading a tab's DOM or text does not drive it.
  "browser_get_dom",
])

export interface BrowserTabHistoryHookOptions {
  /** Imported MCP alias of Bureau. Default: `defaultResolveAlias`. */
  resolveAlias?: () => Promise<string>
  now?: () => number
}

/** Wrap an imported-MCP result hook so successful Bureau
 *  `browser_list_owned_tabs` answers are recorded for the calling session
 *  before the wrapped hook runs. A listing filtered by `instance` is partial
 *  and never closes the session's other tabs. A history failure never
 *  disturbs the tool result. */
export function withBrowserTabHistoryResultHook(
  history: BrowserTabHistory,
  next: ProxyResultHook,
  opts: BrowserTabHistoryHookOptions = {},
): ProxyResultHook {
  const resolveAlias = opts.resolveAlias ?? defaultResolveAlias
  const now = opts.now ?? Date.now
  return async call => {
    if (call.toolName === "browser_list_owned_tabs" && call.context?.callerSessionId) {
      try {
        if (call.alias === (await resolveAlias()) && !isToolError(call.result)) {
          const sessionId = call.context.callerSessionId
          const tabs = parseOpenTabs(call.result, sessionId)
          if (tabs !== null) {
            const observations = tabs.map(historyObservationOf)
            const filtered = typeof call.args.instance === "string" && call.args.instance !== ""
            if (filtered) history.noteOpenTabs(sessionId, observations, now())
            else history.observeOpenTabs(sessionId, observations, now())
          }
        }
      } catch {
        // Tab history must never disturb the imported tool result.
      }
    }
    else if (
      call.context?.callerSessionId &&
      call.toolName.startsWith("browser_") &&
      !PASSIVE_BROWSER_TOOLS.has(call.toolName)
    ) {
      try {
        if (call.alias === (await resolveAlias()) && !isToolError(call.result)) {
          const sessionId = call.context.callerSessionId
          const target = actedTabOf(history, sessionId, call.args, call.result)
          if (target) history.noteAction(
            sessionId,
            target,
            typeof call.args.instance === "string" && call.args.instance !== "" ? call.args.instance : undefined,
            now(),
          )
        }
      } catch {
        // Same rule: never disturb the tool result.
      }
    }
    return next(call)
  }
}

/** The tab an action drove: its explicit `tabId`, else the target Bureau
 *  reports in its answer, else the session's only open tab. With several open
 *  tabs and neither hint the tab is unknown and nothing is stamped. */
function actedTabOf(
  history: BrowserTabHistory,
  sessionId: string,
  args: Record<string, unknown>,
  result: unknown,
): string | undefined {
  if (typeof args.tabId === "string" && args.tabId !== "") return args.tabId
  const reported = payloadOf(result) as { targetId?: unknown; tabId?: unknown } | null | undefined
  for (const id of [reported?.targetId, reported?.tabId]) {
    if (typeof id === "string" && id !== "") return id
  }
  const open = history.list(sessionId).filter(record => record.closedAt === null)
  return open.length === 1 ? open[0]!.targetId : undefined
}

function storedRecordingOf(recording: SessionBrowserRecording): BrowserTabHistoryRecording {
  return {
    recordingId: recording.recordingId,
    source: recording.source,
    status: recording.status,
    durationSec: recording.durationSec,
    frames: recording.frames,
    bytes: recording.bytes,
    url: recording.url,
  }
}

function recordingOfHistory(
  stored: BrowserTabHistoryRecording,
  sessionId: string,
  browserId: string,
): SessionBrowserRecording {
  return {
    recordingId: stored.recordingId,
    source: stored.source,
    status: stored.status,
    durationSec: stored.durationSec,
    frames: stored.frames,
    bytes: stored.bytes,
    url: stored.status === "complete" ? recordingPath(sessionId, browserId) : null,
  }
}

function parseRecordings(payload: unknown, sessionId: string): RawRecording[] | null {
  const list = Array.isArray(payload)
    ? payload
    : (payload as { recordings?: unknown; items?: unknown; data?: unknown } | null)?.recordings ??
      (payload as { recordings?: unknown; items?: unknown; data?: unknown } | null)?.items ??
      (payload as { recordings?: unknown; items?: unknown; data?: unknown } | null)?.data
  if (!Array.isArray(list)) return null
  const out: RawRecording[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue
    const r = raw as Record<string, unknown>
    const caller = r.callerSessionId ?? r.ownerSessionId
    if (typeof caller === "string" && caller !== sessionId) continue
    const recordingId = r.recordingId ?? r.id
    if (typeof recordingId !== "string" || !RECORDING_ID_RE.test(recordingId)) continue
    const targetId =
      typeof r.targetId === "string" && r.targetId !== ""
        ? r.targetId.slice(0, 200)
        : typeof r.tabId === "string" && r.tabId !== ""
          ? r.tabId.slice(0, 200)
          : null
    const startedAt =
      parseTime(r.startedAt) ?? parseTime(r.startedAtMs) ?? parseTime(r.createdAt) ?? 0
    const endedAt = parseTime(r.endedAt) ?? parseTime(r.endedAtMs)
    const durationMs =
      finiteNumber(r.durationMs) ??
      (() => {
        const seconds = finiteNumber(r.durationSec) ?? finiteNumber(r.duration)
        return seconds !== null ? Math.max(0, seconds * 1000) : null
      })() ??
      (endedAt !== null && startedAt > 0 ? Math.max(0, endedAt - startedAt) : null)
    const statusRaw =
      typeof r.status === "string" ? r.status.trim().toLowerCase() : ""
    const source =
      typeof r.source === "string" && r.source.trim() !== ""
        ? r.source.trim()
        : typeof r.mode === "string" && r.mode.trim() !== ""
          ? r.mode.trim()
          : "screencast"
    out.push({
      recordingId,
      targetId,
      instance:
        typeof r.instance === "string" && r.instance !== ""
          ? r.instance.slice(0, 200)
          : typeof r.instanceId === "string" && r.instanceId !== ""
            ? r.instanceId.slice(0, 200)
            : undefined,
      startedAt,
      endedAt,
      durationMs,
      statusRaw,
      source: source.slice(0, 80),
      frames: nonNegativeInt(r.frameCount ?? r.frames),
      bytes: nonNegativeInt(r.bytes ?? r.sizeBytes ?? r.size),
      title: textOrNull(r.title, MAX_TITLE),
    })
  }
  return out.slice(0, MAX_RECORDINGS)
}

function mapStatus(raw: string): SessionBrowserRecordingStatus {
  if (raw === "complete") return "complete"
  if (raw === "frames-only") return "frames-only"
  if (raw === "interrupted" || raw === "failed") return "interrupted"
  // "recording" and anything unknown: frames are being (or were) written,
  // and no encoded video is promised.
  return "frames-only"
}

function closedAtOf(rec: RawRecording): number | null {
  if (rec.statusRaw === "recording") return null
  if (rec.endedAt !== null) return rec.endedAt
  if (rec.durationMs !== null && rec.startedAt > 0) return rec.startedAt + rec.durationMs
  return rec.startedAt > 0 ? rec.startedAt : null
}

function durationSecOf(rec: RawRecording): number {
  if (rec.durationMs !== null) return Math.max(0, Math.round((rec.durationMs / 1000) * 1000) / 1000)
  if (rec.endedAt !== null && rec.startedAt > 0) {
    return Math.max(0, Math.round(((rec.endedAt - rec.startedAt) / 1000) * 1000) / 1000)
  }
  return 0
}

function recordingPath(sessionId: string, browserId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/browsers/${browserId}/recording.mp4`
}

function thumbnailPath(sessionId: string, browserId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/browsers/${browserId}/thumbnail.jpg`
}

function recordingOf(
  rec: RawRecording,
  sessionId: string,
  browserId: string,
): SessionBrowserRecording {
  const status = mapStatus(rec.statusRaw)
  return {
    recordingId: rec.recordingId,
    source: rec.source,
    status,
    durationSec: durationSecOf(rec),
    frames: rec.frames,
    bytes: rec.bytes,
    // Only a complete recording promises an encoded video. A frames-only or
    // interrupted one keeps its frames; the mp4 route answers 404.
    url: status === "complete" ? recordingPath(sessionId, browserId) : null,
  }
}

function overlaps(rec: RawRecording, tab: OpenTab, now: number): boolean {
  const start = rec.startedAt > 0 ? rec.startedAt : rec.endedAt ?? 0
  const end = rec.endedAt ?? now
  const tabStart = tab.openedAt
  return tabStart <= end && start <= now
}

function latestByStart(records: RawRecording[]): RawRecording | null {
  let best: RawRecording | null = null
  for (const rec of records) {
    if (!best || rec.startedAt > best.startedAt) best = rec
  }
  return best
}

function sendNoRecording(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(404, {
    "content-type": "application/json",
    "cache-control": "no-store",
  })
  res.end(JSON.stringify({ error: "no_recording", message: SESSION_BROWSERS_NO_RECORDING_MESSAGE }))
}

const SAFE_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // Opened as a document, a relayed response runs nothing.
  "content-security-policy": "sandbox",
} as const

interface OpenedUpstream {
  upstream: IncomingMessage
  abort: () => void
}

function openUpstream(
  url: URL,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  clientRes: ServerResponse,
): Promise<OpenedUpstream | null> {
  return new Promise(resolve => {
    let settled = false
    const request = url.protocol === "https:" ? httpsRequest : httpRequest
    const upReq = request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
      },
      upstream => {
        clearTimeout(timer)
        if (settled) {
          upstream.destroy()
          return
        }
        settled = true
        resolve({ upstream, abort })
      },
    )
    const abort = (): void => {
      upReq.destroy()
    }
    const finish = (): void => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      resolve(null)
    }
    const timer = setTimeout(() => {
      upReq.destroy()
      finish()
    }, UPSTREAM_HEADERS_TIMEOUT_MS)
    timer.unref?.()
    upReq.on("error", finish)
    clientRes.once("close", () => {
      upReq.destroy()
      finish()
    })
    upReq.end()
  })
}

interface FetchedBuffer {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

function requestBuffer(
  url: URL,
  timeoutMs: number,
  maxBytes: number,
): Promise<FetchedBuffer | null> {
  return new Promise(resolve => {
    let settled = false
    const request = url.protocol === "https:" ? httpsRequest : httpRequest
    const finish = (value: FetchedBuffer | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const req = request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === "" ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
      },
      res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on("data", (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) {
            req.destroy()
            finish(null)
            return
          }
          chunks.push(chunk)
        })
        res.on("end", () => {
          finish({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
        res.on("error", () => finish(null))
      },
    )
    const timer = setTimeout(() => {
      req.destroy()
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    req.on("error", () => finish(null))
    req.end()
  })
}

export function createSessionBrowsersReader(
  opts: SessionBrowsersReaderOptions,
): SessionBrowsersReader {
  const now = opts.now ?? Date.now
  const log = opts.log ?? ((line: string) => console.warn(line))
  const resolveAlias = opts.resolveAlias ?? defaultResolveAlias
  const history = opts.history ?? createBrowserTabHistory({ log })

  const mergedCache = new Map<string, { at: number; merged: MergedBrowsers }>()
  const inFlight = new Map<string, Promise<MergedBrowsers>>()
  const thumbnailCache = new Map<string, CachedThumbnail>()
  const lastLogged = new Map<string, number>()

  const logPartial = (sessionId: string): void => {
    const at = now()
    const prev = lastLogged.get(sessionId)
    if (prev !== undefined && at - prev < LOG_REPEAT_MS) return
    setBounded(lastLogged, sessionId, at, CACHE_CAP)
    log(`[browsers] session ${JSON.stringify(sessionId.slice(0, 80))}: partial`)
  }

  /** The recordings link of `sessionId`, with its `callerSessionId` pinned
   *  to the path id. Never returns a URL with credentials or another
   *  session's caller id. */
  const recordingsBase = (sessionId: string): URL | null => {
    const raw = opts.getRecordingsUrl?.(sessionId)
    if (typeof raw !== "string" || raw === "") return null
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return null
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (url.username !== "" || url.password !== "") return null
    const caller = url.searchParams.get("callerSessionId")
    if (caller !== null && caller !== sessionId) return null
    if (caller === null) url.searchParams.set("callerSessionId", sessionId)
    return url
  }

  const assetUrl = (base: URL, recordingId: string, tail: string): URL | null => {
    if (!isSafeRecordingId(recordingId)) return null
    const url = new URL(base.toString())
    url.pathname = `/recordings/${encodeURIComponent(recordingId)}/${tail}`
    // Keep the link's query (the pinned `callerSessionId`, and any token a
    // Bureau base URL carries): Bureau sees the request as the path id.
    url.hash = ""
    return url
  }

  const fetchRecordings = async (
    sessionId: string,
  ): Promise<{ recordings: RawRecording[]; failed: boolean }> => {
    const base = recordingsBase(sessionId)
    if (!base) return { recordings: [], failed: false }
    const res = await requestBuffer(base, JSON_TIMEOUT_MS, JSON_MAX_BYTES)
    if (!res || res.status !== 200) return { recordings: [], failed: true }
    let payload: unknown
    try {
      payload = JSON.parse(res.body.toString("utf8"))
    } catch {
      return { recordings: [], failed: true }
    }
    const recordings = parseRecordings(payload, sessionId)
    return recordings === null
      ? { recordings: [], failed: true }
      : { recordings, failed: false }
  }

  const fetchMerged = async (sessionId: string): Promise<MergedBrowsers> => {
    let partial = false
    const nowMs = now()

    let tabs: OpenTab[] | null = null
    const call = opts.callImportedTool
    if (!call) {
      partial = true
    } else {
      try {
        const alias = await resolveAlias()
        const result = await call(alias, "browser_list_owned_tabs", {}, sessionId)
        if (isToolError(result)) {
          partial = true
        } else {
          tabs = parseOpenTabs(result, sessionId)
          if (tabs === null) partial = true
        }
      } catch {
        partial = true
      }
    }
    const openTabs = tabs ?? []
    if (tabs !== null) {
      history.observeOpenTabs(sessionId, tabs.map(historyObservationOf), nowMs)
    }

    const fetchedRecordings = await fetchRecordings(sessionId)
    if (fetchedRecordings.failed) partial = true
    const recordings = fetchedRecordings.recordings

    let kept: KeptLiveStream[] = []
    try {
      kept = opts.listKept?.(sessionId) ?? []
    } catch {
      partial = true
    }

    if (partial) logPartial(sessionId)

    const usedRecordings = new Set<string>()
    const openEntries: ResolvedBrowser[] = []

    const unattributed = recordings.filter(r => r.targetId === null)

    // Newest tabs first, so an ambiguous time-overlap recording lands on the
    // tab that was most recently opened.
    for (const tab of openTabs) {
      const candidates = recordings.filter(r => recordingMatchesTab(r, tab))
      let best = latestByStart(candidates.filter(r => !usedRecordings.has(r.recordingId)))
      if (!best) {
        const overlapping = unattributed.filter(
          r => !usedRecordings.has(r.recordingId) && overlaps(r, tab, nowMs),
        )
        best = latestByStart(overlapping)
      }
      if (best) usedRecordings.add(best.recordingId)

      const id = hashId("tab", sessionId, tab.instance ?? "", tab.targetId)
      const recording = best ? recordingOf(best, sessionId, id) : null
      if (recording) {
        history.attachRecording(
          sessionId,
          tab.targetId,
          tab.instance,
          storedRecordingOf(recording),
          nowMs,
        )
      }
      openEntries.push({
        entry: {
          id,
          kind: "tab",
          state: "open",
          instance: tab.instance ?? null,
          targetId: tab.targetId,
          openedAt: iso(tab.openedAt) ?? new Date(0).toISOString(),
          closedAt: null,
          host: tab.host,
          title: tab.title,
          live: { available: true },
          lastActionAt: null,
          thumbnail: thumbnailPath(sessionId, id),
          recording,
        },
        openedAtMs: tab.openedAt,
        closedAtMs: null,
        recordingId: best?.recordingId ?? null,
        liveVideo: false,
      })
    }

    const closedEntries: ResolvedBrowser[] = []
    const closedTargets = new Map<string, RawRecording>()

    for (const rec of recordings) {
      if (usedRecordings.has(rec.recordingId)) continue
      if (rec.targetId !== null) {
        const key = tabKey(rec.instance, rec.targetId)
        const stillOpen = openTabs.some(tab => recordingMatchesTab(rec, tab))
        if (stillOpen) continue
        const prev = closedTargets.get(key)
        const closedAt = closedAtOf(rec)
        if (closedAt === null) continue
        if (!prev || (closedAtOf(prev) ?? 0) < closedAt) closedTargets.set(key, rec)
      } else {
        if (closedAtOf(rec) === null) continue
        if (openTabs.some(tab => overlaps(rec, tab, nowMs))) continue
        closedEntries.push(resolvedClosed(rec, sessionId))
      }
    }

    const historyClosed = history
      .list(sessionId)
      .filter(record => record.closedAt !== null)
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    const matchedHistory = new Map<BrowserTabHistoryRecord, RawRecording>()

    for (const rec of closedTargets.values()) {
      const matched = historyClosed.find(
        record =>
          rec.targetId !== null &&
          record.targetId === rec.targetId &&
          (rec.instance === undefined ||
            record.instance === null ||
            rec.instance === record.instance) &&
          !matchedHistory.has(record),
      )
      if (matched) matchedHistory.set(matched, rec)
      else closedEntries.push(resolvedClosed(rec, sessionId))
    }

    for (const record of historyClosed) {
      closedEntries.push(
        resolvedHistoryClosed(record, matchedHistory.get(record) ?? null, sessionId, nowMs),
      )
    }

    for (const stream of kept) {
      const id = hashId("live", sessionId, stream.streamId)
      const recordingId = `live-${stream.streamId}`
      closedEntries.push({
        entry: {
          id,
          kind: "tab",
          state: "closed",
          instance: null,
          targetId: null,
          openedAt: iso(stream.at) ?? new Date(0).toISOString(),
          closedAt: iso(stream.at),
          host: null,
          title: null,
          live: { available: false },
          lastActionAt: null,
          // The frames of a kept live stream are deleted once encoded.
          thumbnail: null,
          recording: {
            recordingId,
            source: "live",
            status: "complete",
            durationSec: 0,
            frames: 0,
            bytes: 0,
            url: recordingPath(sessionId, id),
          },
        },
        openedAtMs: stream.at,
        closedAtMs: stream.at,
        recordingId,
        liveVideo: true,
      })
    }

    // A closed entry whose id already exists (a recording and a kept stream
    // naming the same tab) keeps the first.
    const seen = new Set(openEntries.map(e => e.entry.id))
    const uniqueClosed = closedEntries.filter(e => {
      if (seen.has(e.entry.id)) return false
      seen.add(e.entry.id)
      return true
    })

    openEntries.sort((a, b) => b.openedAtMs - a.openedAtMs)
    uniqueClosed.sort((a, b) => (b.closedAtMs ?? 0) - (a.closedAtMs ?? 0))
    return { entries: [...openEntries, ...uniqueClosed], partial }
  }

  const resolvedHistoryClosed = (
    record: BrowserTabHistoryRecord,
    fresh: RawRecording | null,
    sessionId: string,
    at: number,
  ): ResolvedBrowser => {
    const id = hashId("tab", sessionId, record.instance ?? "", record.targetId)
    const recording = fresh
      ? recordingOf(fresh, sessionId, id)
      : record.recording
        ? recordingOfHistory(record.recording, sessionId, id)
        : null
    if (fresh && recording) {
      history.attachRecording(
        sessionId,
        record.targetId,
        record.instance,
        storedRecordingOf(recording),
        at,
      )
    }
    const closedAt = record.closedAt ?? record.lastSeenAt
    return {
      entry: {
        id,
        kind: "tab",
        state: "closed",
        instance: record.instance,
        targetId: record.targetId,
        openedAt: iso(record.openedAt) ?? new Date(0).toISOString(),
        closedAt: iso(closedAt),
        host: record.host,
        title: record.title ?? fresh?.title ?? null,
        live: { available: false },
        lastActionAt: null,
        thumbnail: thumbnailPath(sessionId, id),
        recording,
      },
      openedAtMs: record.openedAt,
      closedAtMs: closedAt,
      recordingId: recording?.recordingId ?? null,
      liveVideo: false,
    }
  }

  const resolvedClosed = (rec: RawRecording, sessionId: string): ResolvedBrowser => {
    const closedAt = closedAtOf(rec)
    const id =
      rec.targetId !== null
        ? hashId("tab", sessionId, rec.instance ?? "", rec.targetId)
        : hashId("rec", sessionId, rec.recordingId)
    return {
      entry: {
        id,
        kind: "tab",
        state: "closed",
        instance: rec.instance ?? null,
        targetId: rec.targetId,
        openedAt: iso(rec.startedAt) ?? new Date(0).toISOString(),
        closedAt: iso(closedAt),
        host: null,
        title: rec.title,
        live: { available: false },
        lastActionAt: null,
        thumbnail: thumbnailPath(sessionId, id),
        recording: recordingOf(rec, sessionId, id),
      },
      openedAtMs: rec.startedAt,
      closedAtMs: closedAt,
      recordingId: rec.recordingId,
      liveVideo: false,
    }
  }

  const merged = async (sessionId: string): Promise<MergedBrowsers> => {
    const cached = mergedCache.get(sessionId)
    if (cached && now() - cached.at < CACHE_TTL_MS) return cached.merged
    const pending = inFlight.get(sessionId)
    if (pending) return pending

    const started = fetchMerged(sessionId)
      .then(value => {
        setBounded(mergedCache, sessionId, { at: now(), merged: value }, CACHE_CAP)
        return value
      })
      .catch((): MergedBrowsers => {
        const value: MergedBrowsers = { entries: [], partial: true }
        setBounded(mergedCache, sessionId, { at: now(), merged: value }, CACHE_CAP)
        return value
      })
    inFlight.set(sessionId, started)
    void started.finally(() => {
      if (inFlight.get(sessionId) === started) inFlight.delete(sessionId)
    })
    return started
  }

  const findEntry = async (
    sessionId: string,
    browserId: string,
  ): Promise<ResolvedBrowser | undefined> => {
    if (!BROWSER_ID_RE.test(browserId)) return undefined
    const value = await merged(sessionId)
    return value.entries.find(item => item.entry.id === browserId)
  }

  const cachedThumbnail = (key: string): CachedThumbnail | null => {
    const hit = thumbnailCache.get(key)
    if (!hit) return null
    if (now() - hit.at >= THUMBNAIL_CACHE_TTL_MS) {
      thumbnailCache.delete(key)
      return null
    }
    return hit
  }

  return {
    async list(sessionId, options = {}) {
      const value = await merged(sessionId)
      const requestedLimit = options.limit ?? SESSION_BROWSERS_DEFAULT_LIMIT
      const limit = Math.min(
        Math.max(1, Math.floor(Number.isFinite(requestedLimit) ? requestedLimit : SESSION_BROWSERS_DEFAULT_LIMIT)),
        SESSION_BROWSERS_MAX_LIMIT,
      )
      const offset = Math.max(0, Math.floor(options.offset ?? 0))
      // The action times move faster than the 5 s merged cache: read them
      // from the history at answer time.
      const acted = new Map<string, number>()
      for (const record of history.list(sessionId)) {
        if (record.lastActionAt === null || record.closedAt !== null) continue
        const key = tabKey(record.instance ?? undefined, record.targetId)
        acted.set(key, Math.max(acted.get(key) ?? 0, record.lastActionAt))
      }
      const browsers = value.entries.slice(offset, offset + limit).map(item => {
        const at =
          item.entry.state === "open" && item.entry.targetId !== null
            ? acted.get(tabKey(item.entry.instance ?? undefined, item.entry.targetId))
            : undefined
        return at === undefined ? item.entry : { ...item.entry, lastActionAt: iso(at) }
      })
      const nextOffset = offset + browsers.length
      return {
        sessionId,
        generatedAt: new Date(now()).toISOString(),
        browsers,
        nextCursor:
          browsers.length > 0 && nextOffset < value.entries.length ? encodeCursor(nextOffset) : null,
        partial: value.partial,
      }
    },

    async resolveOpenTab(sessionId, browserId) {
      const found = await findEntry(sessionId, browserId)
      if (!found || found.entry.state !== "open" || found.entry.targetId === null) return undefined
      return {
        targetId: found.entry.targetId,
        ...(found.entry.instance ? { instance: found.entry.instance } : {}),
      }
    },

    async readThumbnail(sessionId, browserId) {
      const found = await findEntry(sessionId, browserId)
      if (!found) return { ok: false, reason: "no_thumbnail" }

      if (found.entry.state === "open") {
        const frame = opts.screencast?.peek(sessionId)
        const sameTab =
          frame !== undefined &&
          frame !== null &&
          frame.targetId === found.entry.targetId &&
          (frame.instance ?? null) === found.entry.instance
        return sameTab
          ? { ok: true, bytes: frame.bytes, mimeType: frame.mimeType }
          : { ok: false, reason: "no_frame" }
      }

      if (!found.recordingId || found.liveVideo) return { ok: false, reason: "no_thumbnail" }
      const key = `${sessionId}\u0000${browserId}`
      const cached = cachedThumbnail(key)
      if (cached) return { ok: true, bytes: cached.bytes, mimeType: cached.mimeType }

      const base = recordingsBase(sessionId)
      if (!base) return { ok: false, reason: "no_thumbnail" }
      const url = assetUrl(base, found.recordingId, "frames/f00000.jpg")
      if (!url) return { ok: false, reason: "no_thumbnail" }
      const res = await requestBuffer(url, JSON_TIMEOUT_MS, FRAME_MAX_BYTES)
      if (!res || res.status !== 200 || res.body.length === 0) {
        return { ok: false, reason: "no_thumbnail" }
      }
      const mimeType = rasterMimeType(res.headers["content-type"])
      setBounded(
        thumbnailCache,
        key,
        { at: now(), bytes: res.body, mimeType },
        THUMBNAIL_CACHE_CAP,
      )
      return { ok: true, bytes: res.body, mimeType }
    },

    async serveRecording(req, res, sessionId, browserId) {
      const method = req.method === "HEAD" ? "HEAD" : "GET"
      const found = await findEntry(sessionId, browserId)
      if (!found?.recordingId || !found.entry.recording?.url) {
        sendNoRecording(res)
        return
      }
      const base = recordingsBase(sessionId)
      if (!base) {
        sendNoRecording(res)
        return
      }
      const url = assetUrl(base, found.recordingId, "video.mp4")
      if (!url) {
        sendNoRecording(res)
        return
      }

      let closed = false
      res.once("close", () => {
        closed = true
      })
      const headers: Record<string, string> = {}
      const range = req.headers.range
      if (typeof range === "string" && range.length <= 200) headers.range = range

      const opened = await openUpstream(url, method, headers, res)
      if (!opened) {
        if (!closed) sendNoRecording(res)
        return
      }
      const { upstream, abort } = opened
      const status = upstream.statusCode ?? 0
      if (status !== 200 && status !== 206 && status !== 416) {
        upstream.resume()
        abort()
        sendNoRecording(res)
        return
      }

      const out: Record<string, string> = {
        ...SAFE_HEADERS,
        "cache-control": "private, max-age=60",
      }
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges"] as const) {
        const value = upstream.headers[name]
        if (typeof value === "string") out[name] = value
      }
      if (out["content-type"] !== undefined) out["content-type"] = relayedVideoType(out["content-type"])
      // A video opened on its own needs its origin to play; `allow-scripts` stays out.
      out["content-security-policy"] = "sandbox allow-same-origin"
      res.writeHead(status, out)
      if (method === "HEAD") {
        upstream.resume()
        abort()
        res.end()
        return
      }
      res.once("close", abort)
      upstream.on("error", () => res.destroy())
      upstream.on("aborted", () => res.destroy())
      upstream.pipe(res)
    },
  }
}

/** Answer `GET /sessions/:id/browsers`. Always ends `res`. */
export async function serveSessionBrowsers(
  res: ServerResponse,
  reader: SessionBrowsersReader,
  sessionId: string,
  query: Extract<SessionBrowsersQuery, { ok: true }>,
): Promise<void> {
  let page: SessionBrowsersPage
  try {
    page = await reader.list(sessionId, { limit: query.limit, offset: query.offset })
  } catch {
    page = {
      sessionId,
      generatedAt: new Date().toISOString(),
      browsers: [],
      nextCursor: null,
      partial: true,
    }
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(page))
}

/** Answer `GET /sessions/:id/browsers/:browserId/thumbnail.jpg`. Always ends
 *  `res`. */
export async function serveSessionBrowserThumbnail(
  res: ServerResponse,
  reader: SessionBrowsersReader,
  sessionId: string,
  browserId: string,
): Promise<void> {
  let outcome: SessionBrowserThumbnailOutcome
  try {
    outcome = await reader.readThumbnail(sessionId, browserId)
  } catch {
    outcome = { ok: false, reason: "no_thumbnail" }
  }
  if (outcome.ok) {
    res.writeHead(200, {
      ...SAFE_HEADERS,
      "content-type": rasterMimeType(outcome.mimeType),
      "cache-control": "private, max-age=60",
      "content-length": outcome.bytes.length,
    })
    res.end(outcome.bytes)
    return
  }
  const noFrame = outcome.reason === "no_frame"
  res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(
    JSON.stringify({
      error: noFrame ? "no_frame" : "no_thumbnail",
      message: noFrame ? SESSION_BROWSERS_NO_FRAME_MESSAGE : SESSION_BROWSERS_NO_THUMBNAIL_MESSAGE,
    }),
  )
}

/** Dispatch `GET /sessions/:id/browsers`, its thumbnail and its recording.mp4
 *  (GET|HEAD). Returns true when it answered (including 400/404). The caller
 *  has already run the route's session gate. */
export async function handleSessionBrowsersRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  reader: SessionBrowsersReader,
  sessionExists: (sessionId: string) => boolean,
): Promise<boolean> {
  const method = req.method ?? "GET"
  const sendJson = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const sessionMissing = (id: string): boolean => {
    if (sessionExists(id)) return false
    sendJson(404, { error: "session_not_found", message: "No session with that id." })
    return true
  }

  const list = method === "GET" ? /^\/sessions\/([^/]+)\/browsers$/.exec(path) : null
  if (list) {
    const id = list[1] as string
    if (sessionMissing(id)) return true
    const search = new URL(req.url ?? "/", "http://localhost").searchParams
    const query = parseBrowsersQuery(search.get("limit"), search.get("cursor"))
    if (!query.ok) {
      sendJson(400, {
        error: query.error,
        message: `Invalid ${query.error === "invalid_limit" ? "limit" : "cursor"}.`,
      })
      return true
    }
    await serveSessionBrowsers(res, reader, id, query)
    return true
  }

  const thumbnail =
    method === "GET"
      ? /^\/sessions\/([^/]+)\/browsers\/([^/]+)\/thumbnail\.jpg$/.exec(path)
      : null
  if (thumbnail) {
    const id = thumbnail[1] as string
    if (sessionMissing(id)) return true
    await serveSessionBrowserThumbnail(res, reader, id, thumbnail[2] as string)
    return true
  }

  const recording =
    method === "GET" || method === "HEAD"
      ? /^\/sessions\/([^/]+)\/browsers\/([^/]+)\/recording\.mp4$/.exec(path)
      : null
  if (recording) {
    const id = recording[1] as string
    if (sessionMissing(id)) return true
    await reader.serveRecording(req, res, id, recording[2] as string)
    return true
  }
  return false
}

/**
 * The tab `live.mjpeg?browser=<id of /browsers>` asks to start on, or
 * undefined. An absent, unknown, closed or malformed id is not an error: the
 * live relay then makes its usual pick.
 */
export async function preferredLiveTab(
  req: IncomingMessage,
  reader: Pick<SessionBrowsersReader, "resolveOpenTab">,
  sessionId: string,
): Promise<{ targetId: string; instance?: string } | undefined> {
  const browserParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("browser")
  if (!browserParam) return undefined
  return reader.resolveOpenTab(sessionId, browserParam).catch(() => undefined)
}
