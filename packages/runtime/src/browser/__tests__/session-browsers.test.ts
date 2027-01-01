/**
 * `GET /sessions/:id/browsers` and its recorded pixels, against a fake Bureau
 * HTTP server (the recordings listing, first frames and mp4 ranges) and a fake
 * imported tool (the owned tabs). The real Bureau is never called.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import {
  createSessionBrowsersReader,
  parseBrowsersQuery,
  serveSessionBrowserThumbnail,
  type SessionBrowsersReaderOptions,
  type SessionBrowsersPage, preferredLiveTab } from "../session-browsers.js"
import { createSessionScreencastReader } from "../session-screencast.js"
import { createBrowserTabHistory } from "../browser-tab-history.js"
import { startHttpServer, type RuntimeHttpServerOptions } from "../../http/http-server.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { createRuntimeEvents } from "../../events.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../../apps/link-token.js"
import type { ConversationStore } from "../../conversations/conversations.js"
import type { HeartbeatRunner } from "../../automation/heartbeat.js"

const TOKEN = "session-browsers-daemon-token"
const APP_ID = "@agentik/session-chat"
const FRAME = Buffer.from("bureau-first-frame")
const VIDEO = Buffer.from("0123456789abcdefghij")
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

interface Call {
  alias: string
  tool: string
  args: Record<string, unknown>
  caller: string | undefined
}

type Handler = (call: Call) => unknown

const text = (value: unknown) => ({ type: "text", text: JSON.stringify(value) })
const tabList = (tabs: Record<string, unknown>[]) => ({
  structuredContent: { tabs },
  content: [text({ tabs })],
})
const emptyTabs = () => tabList([])
const frameResult = (bytes: Buffer) => ({
  content: [{ type: "image", data: bytes.toString("base64"), mimeType: "image/jpeg" }],
})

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

function noopConversations(): ConversationStore {
  return {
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
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

// ---------------------------------------------------------------- fake Bureau

interface FakeBureau {
  port: number
  base: string
  paths: string[]
  recordings: unknown
  recordingsStatus: number
  frames: Map<string, Buffer>
  frameTypes: Map<string, string>
  videos: Map<string, Buffer>
  thumbHits: Map<string, number>
  ranges: (string | undefined)[]
  close(): Promise<void>
}

async function startFakeBureau(): Promise<FakeBureau> {
  const state: FakeBureau = {
    port: 0,
    base: "",
    paths: [],
    recordings: { recordings: [] },
    recordingsStatus: 200,
    frames: new Map(),
    frameTypes: new Map(),
    videos: new Map(),
    thumbHits: new Map(),
    ranges: [],
    close: async () => {},
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const raw = req.url ?? "/"
    state.paths.push(raw)
    const url = new URL(raw, "http://127.0.0.1")
    if (url.pathname === "/recordings") {
      if (state.recordingsStatus !== 200) {
        res.writeHead(state.recordingsStatus, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "unavailable" }))
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(state.recordings))
      return
    }
    const frameMatch = /^\/recordings\/([^/]+)\/frames\/f00000\.jpg$/.exec(url.pathname)
    if (frameMatch && req.method === "GET") {
      const id = decodeURIComponent(frameMatch[1] as string)
      state.thumbHits.set(id, (state.thumbHits.get(id) ?? 0) + 1)
      const bytes = state.frames.get(id)
      if (!bytes) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, {
        "content-type": state.frameTypes.get(id) ?? "image/jpeg",
        "x-bureau-secret": "SECRET_BUREAU_HEADER",
      })
      res.end(bytes)
      return
    }
    const videoMatch = /^\/recordings\/([^/]+)\/video\.mp4$/.exec(url.pathname)
    if (videoMatch && (req.method === "GET" || req.method === "HEAD")) {
      const id = decodeURIComponent(videoMatch[1] as string)
      const video = state.videos.get(id)
      if (!video) {
        res.writeHead(404)
        res.end()
        return
      }
      const range = req.headers.range
      state.ranges.push(range)
      const base = {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "x-bureau-secret": "SECRET_BUREAU_HEADER",
      }
      if (range === undefined) {
        res.writeHead(200, { ...base, "content-length": video.length })
        res.end(req.method === "HEAD" ? undefined : video)
        return
      }
      const m = /^bytes=(\d+)-(\d*)$/.exec(range)
      const start = m ? Number(m[1]) : NaN
      const end = m && m[2] !== "" ? Number(m[2]) : video.length - 1
      if (!m || start >= video.length || end < start) {
        res.writeHead(416, { ...base, "content-range": `bytes */${video.length}` })
        res.end()
        return
      }
      const slice = video.subarray(start, Math.min(end, video.length - 1) + 1)
      res.writeHead(206, {
        ...base,
        "content-length": slice.length,
        "content-range": `bytes ${start}-${start + slice.length - 1}/${video.length}`,
      })
      res.end(req.method === "HEAD" ? undefined : slice)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()))
  state.port = (server.address() as AddressInfo).port
  state.base = `http://127.0.0.1:${state.port}`
  state.close = () =>
    new Promise<void>(resolve => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return state
}

// ------------------------------------------------------------------- fixtures

function recording(over: Record<string, unknown> = {}) {
  return {
    recordingId: "rec_default",
    startedAt: "2026-11-09T10:00:00Z",
    endedAt: "2026-11-09T10:05:00Z",
    status: "complete",
    mode: "screencast",
    frameCount: 10,
    bytes: 1000,
    durationMs: 5000,
    callerSessionId: "sess_a",
    ...over,
  }
}

let bureau: FakeBureau

function makeReader(
  handler: Handler | null,
  over: Partial<SessionBrowsersReaderOptions> = {},
) {
  const calls: Call[] = []
  const clock = { t: Date.parse("2026-11-09T12:30:00Z") }
  const reader = createSessionBrowsersReader({
    callImportedTool: async (alias, tool, args, caller) => {
      const call: Call = { alias, tool, args, caller }
      calls.push(call)
      if (!handler) throw new Error("bureau down")
      return handler(call)
    },
    resolveAlias: async () => "bureau",
    now: () => clock.t,
    log: () => {},
    getRecordingsUrl: id => `${bureau.base}/recordings?callerSessionId=${encodeURIComponent(id)}`,
    ...over,
  })
  return { reader, calls, clock }
}

function idsOf(page: SessionBrowsersPage): Map<string, string> {
  return new Map(page.browsers.map(b => [String(b.recording?.recordingId ?? b.targetId), b.id]))
}

// --------------------------------------------------------------------- tests

describe("session browsers reader", () => {
  beforeEach(async () => {
    bureau = await startFakeBureau()
  })

  afterEach(async () => {
    await bureau.close()
  })

  it("merges open tabs, recordings and kept live videos, in order, without leaking secrets", async () => {
    bureau.recordings = {
      recordings: [
        recording({
          recordingId: "rec_open",
          targetId: "tab_new",
          instance: "chrome-a",
          startedAt: "2026-11-09T10:05:00Z",
          endedAt: "2026-11-09T10:10:00Z",
          durationMs: 5000,
          frameCount: 12,
          bytes: 3456,
          url: `http://127.0.0.1:${bureau.port}/v/SECRET_VIEW_TOKEN`,
          publicUrl: "https://public.example/SECRET_PUBLIC_TOKEN",
          storagePath: "/Users/secret/recordings/rec_open",
        }),
        recording({
          recordingId: "rec_closed",
          targetId: "tab_closed",
          instance: "chrome-a",
          startedAt: "2026-11-09T11:00:00Z",
          endedAt: "2026-11-09T11:05:00Z",
          durationMs: 300_000,
          frameCount: 3,
          bytes: 999,
          url: `http://127.0.0.1:${bureau.port}/v/SECRET_VIEW_TOKEN`,
          storagePath: "/Users/secret/recordings/rec_closed",
        }),
        recording({
          recordingId: "rec_old",
          startedAt: "2026-11-09T07:00:00Z",
          endedAt: "2026-11-09T08:00:00Z",
          status: "frames-only",
          frameCount: 4,
          bytes: 128,
          durationMs: 3_600_000,
        }),
        recording({
          recordingId: "rec_other",
          callerSessionId: "sess_other",
          targetId: "tab_other",
          startedAt: "2026-11-09T12:00:00Z",
          endedAt: "2026-11-09T12:05:00Z",
        }),
      ],
    }

    const handler: Handler = () =>
      tabList([
        {
          targetId: "tab_new",
          instance: "chrome-a",
          openedAt: "2026-11-09T10:00:00Z",
          url: "https://example.com/a?token=SECRET_TAB_TOKEN",
          title: "New page",
        },
        {
          targetId: "tab_old",
          openedAt: "2026-11-09T09:00:00Z",
          url: "https://old.example/b",
          title: "Old page",
        },
        {
          targetId: "tab_foreign",
          callerSessionId: "sess_other",
          openedAt: "2026-11-09T11:30:00Z",
          url: "https://evil.example/",
        },
      ])

    const { reader, calls } = makeReader(handler, {
      listKept: id =>
        id === "sess_a" ? [{ streamId: "live_s1", at: Date.parse("2026-11-09T12:00:00Z") }] : [],
    })

    const page = await reader.list("sess_a")
    expect(page.sessionId).toBe("sess_a")
    expect(page.partial).toBe(false)
    expect(page.nextCursor).toBeNull()
    expect(page.browsers.map(b => [b.state, b.targetId, b.recording?.recordingId ?? null])).toEqual([
      ["open", "tab_new", "rec_open"],
      ["open", "tab_old", null],
      ["closed", null, "live-live_s1"],
      ["closed", "tab_closed", "rec_closed"],
      ["closed", null, "rec_old"],
    ])

    const [openNew, openOld, live, closed, old] = page.browsers
    expect(openNew).toMatchObject({
      kind: "tab",
      state: "open",
      instance: "chrome-a",
      targetId: "tab_new",
      openedAt: "2026-11-09T10:00:00.000Z",
      closedAt: null,
      host: "example.com",
      title: "New page",
      live: { available: true },
      recording: {
        recordingId: "rec_open",
        source: "screencast",
        status: "complete",
        durationSec: 5,
        frames: 12,
        bytes: 3456,
      },
    })
    expect(openNew?.thumbnail).toBe(`/sessions/sess_a/browsers/${openNew?.id}/thumbnail.jpg`)
    expect(openNew?.recording?.url).toBe(`/sessions/sess_a/browsers/${openNew?.id}/recording.mp4`)
    expect(openOld).toMatchObject({ state: "open", targetId: "tab_old", recording: null })
    expect(live).toMatchObject({
      state: "closed",
      targetId: null,
      closedAt: "2026-11-09T12:00:00.000Z",
      live: { available: false },
      thumbnail: null,
      recording: {
        recordingId: "live-live_s1",
        source: "live",
        status: "complete",
      },
    })
    expect(live?.recording?.url).toBe(`/sessions/sess_a/browsers/${live?.id}/recording.mp4`)
    expect(closed).toMatchObject({
      state: "closed",
      targetId: "tab_closed",
      closedAt: "2026-11-09T11:05:00.000Z",
      recording: { recordingId: "rec_closed", status: "complete", durationSec: 300 },
    })
    expect(old).toMatchObject({
      state: "closed",
      targetId: null,
      closedAt: "2026-11-09T08:00:00.000Z",
      recording: { recordingId: "rec_old", status: "frames-only", frames: 4, url: null },
    })
    expect(old?.recording?.url).toBeNull()

    // Opaque ids: a hash, never the target or recording id.
    for (const browser of page.browsers) {
      expect(browser.id).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect(browser.id).not.toContain("tab_")
      expect(browser.id).not.toContain("rec_")
      expect(browser.id).not.toContain("live")
    }
    expect(new Set(page.browsers.map(b => b.id)).size).toBe(page.browsers.length)

    // Every Bureau call is made AS the path id.
    expect(calls.map(c => [c.tool, c.caller])).toEqual([["browser_list_owned_tabs", "sess_a"]])
    expect(bureau.paths).toContain("/recordings?callerSessionId=sess_a")

    // No Bureau URL, token, filesystem path or foreign host reaches the page.
    const serialized = JSON.stringify(page)
    for (const secret of [
      "SECRET_VIEW_TOKEN",
      "SECRET_PUBLIC_TOKEN",
      "SECRET_TAB_TOKEN",
      "SECRET_BUREAU_HEADER",
      "127.0.0.1",
      "/Users/secret",
      "tab_foreign",
      "tab_other",
      "sess_other",
      "evil.example",
    ]) {
      expect(serialized, secret).not.toContain(secret)
    }
  })

  it("overlays lastActionAt on open entries at answer time and resolves only open ids", async () => {
    const history = createBrowserTabHistory({ persist: false })
    const { reader } = makeReader(
      () =>
        tabList([
          { targetId: "tab_a", instance: "chrome-a", openedAt: "2026-11-09T09:00:00Z" },
          { targetId: "tab_b", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" },
        ]),
      { history },
    )
    const first = await reader.list("sess_a")
    expect(first.browsers.map(b => b.lastActionAt)).toEqual([null, null])

    // The agent drives the older tab; the merged list is still cached (5 s),
    // yet the next answer carries the stamp.
    history.noteAction("sess_a", "tab_a", "chrome-a", Date.parse("2026-11-09T12:30:00Z"))
    const second = await reader.list("sess_a")
    expect(second.browsers.find(b => b.targetId === "tab_a")?.lastActionAt).toBe("2026-11-09T12:30:00.000Z")
    expect(second.browsers.find(b => b.targetId === "tab_b")?.lastActionAt).toBeNull()

    const idA = second.browsers.find(b => b.targetId === "tab_a")!.id
    await expect(reader.resolveOpenTab("sess_a", idA)).resolves.toEqual({ targetId: "tab_a", instance: "chrome-a" })
    await expect(reader.resolveOpenTab("sess_a", "short")).resolves.toBeUndefined()
    await expect(reader.resolveOpenTab("sess_a", "x".repeat(70))).resolves.toBeUndefined()
    await expect(reader.resolveOpenTab("sess_b", idA)).resolves.toBeUndefined()
  })

  it("never fetches a recordings link whose callerSessionId names another session", async () => {
    bureau.recordings = { recordings: [recording({ recordingId: "rec_b" })] }
    const { reader } = makeReader(() => emptyTabs(), {
      getRecordingsUrl: id => `${bureau.base}/recordings?callerSessionId=sess_b`,
    })
    const page = await reader.list("sess_a")
    expect(page.browsers).toEqual([])
    expect(page.partial).toBe(false)
    expect(bureau.paths).toEqual([])
  })

  it("accepts a plain array or { items } recordings listing too", async () => {
    const handler: Handler = () => emptyTabs()
    bureau.recordings = [
      recording({
        recordingId: "rec_arr",
        targetId: "tab_a",
        endedAt: "2026-11-09T10:05:00Z",
        frameCount: undefined,
        frames: 7,
        bytes: undefined,
        sizeBytes: 77,
        durationMs: undefined,
        durationSec: 3,
      }),
    ]
    const { reader, clock } = makeReader(handler)
    const first = await reader.list("sess_a")
    expect(first.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_arr"])
    expect(first.browsers[0]?.recording).toMatchObject({
      status: "complete",
      durationSec: 3,
      frames: 7,
      bytes: 77,
    })

    clock.t += 10_000
    bureau.recordings = {
      items: [recording({ recordingId: "rec_item", targetId: "tab_b", endedAt: "2026-11-09T10:06:00Z" })],
    }
    const second = await reader.list("sess_a")
    expect(second.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_item"])
  })

  it("correlates a recording without targetId to an open tab by time overlap", async () => {
    bureau.recordings = {
      recordings: [
        recording({
          recordingId: "rec_overlap",
          startedAt: "2026-11-09T09:30:00Z",
          endedAt: "2026-11-09T09:45:00Z",
        }),
        recording({
          recordingId: "rec_before",
          startedAt: "2026-11-09T08:00:00Z",
          endedAt: "2026-11-09T08:30:00Z",
        }),
      ],
    }
    const handler: Handler = () =>
      tabList([{ targetId: "tab_1", openedAt: "2026-11-09T09:00:00Z" }])
    const { reader } = makeReader(handler)
    const page = await reader.list("sess_a")
    expect(page.browsers.map(b => [b.state, b.recording?.recordingId ?? null])).toEqual([
      ["open", "rec_overlap"],
      ["closed", "rec_before"],
    ])
  })

  it("attaches a recording without instance to an open tab that names one", async () => {
    bureau.recordings = {
      recordings: [
        recording({
          recordingId: "rec_noinst",
          targetId: "tab_1",
          endedAt: "2026-11-09T10:05:00Z",
        }),
      ],
    }
    const handler: Handler = () =>
      tabList([
        { targetId: "tab_1", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" },
      ])
    const { reader } = makeReader(handler, { listKept: () => [] })
    const page = await reader.list("sess_a")
    expect(page.browsers.map(b => [b.state, b.targetId, b.recording?.recordingId ?? null])).toEqual([
      ["open", "tab_1", "rec_noinst"],
    ])
  })

  it("keeps a recording with a different instance closed instead of attaching it", async () => {
    bureau.recordings = {
      recordings: [
        recording({
          recordingId: "rec_other_inst",
          targetId: "tab_1",
          instance: "chrome-b",
          endedAt: "2026-11-09T10:05:00Z",
        }),
      ],
    }
    const handler: Handler = () =>
      tabList([
        { targetId: "tab_1", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" },
      ])
    const { reader } = makeReader(handler, { listKept: () => [] })
    const page = await reader.list("sess_a")
    expect(page.browsers.map(b => [b.state, b.targetId, b.recording?.recordingId ?? null])).toEqual([
      ["open", "tab_1", null],
      ["closed", "tab_1", "rec_other_inst"],
    ])
  })

  it("is partial, never an error, when Bureau or the recordings source fails", async () => {
    const noLink = makeReader(null, { getRecordingsUrl: () => undefined, listKept: () => [] })
    const down = await noLink.reader.list("sess_a")
    expect(down).toMatchObject({ browsers: [], partial: true })

    bureau.recordingsStatus = 500
    const recordingsDown = makeReader(() => emptyTabs(), { listKept: () => [] })
    const failed = await recordingsDown.reader.list("sess_a")
    expect(failed).toMatchObject({ browsers: [], partial: true })
    expect(failed.browsers).toEqual([])

    bureau.recordingsStatus = 200
    const malformed = makeReader(() => ({ content: [text({ nope: true })] }), {
      getRecordingsUrl: () => undefined,
      listKept: () => [],
    })
    const bad = await malformed.reader.list("sess_a")
    expect(bad.partial).toBe(true)
    expect(bad.browsers).toEqual([])
  })

  it("treats an absent recordings link as empty, not partial", async () => {
    const { reader } = makeReader(() => emptyTabs(), {
      getRecordingsUrl: () => undefined,
      listKept: () => [],
    })
    const page = await reader.list("sess_a")
    expect(page).toMatchObject({ sessionId: "sess_a", browsers: [], nextCursor: null, partial: false })
  })

  it("caches the merged list for 5 s and makes one in-flight fetch per session", async () => {
    bureau.recordings = { recordings: [] }
    let lists = 0
    const handler: Handler = async () => {
      lists += 1
      await sleep(40)
      return emptyTabs()
    }
    const { reader, clock } = makeReader(handler, { listKept: () => [] })
    const [a, b] = await Promise.all([reader.list("sess_a"), reader.list("sess_a")])
    expect(a.browsers).toEqual([])
    expect(b.browsers).toEqual([])
    expect(lists).toBe(1)
    expect(bureau.paths.filter(p => p.startsWith("/recordings?"))).toHaveLength(1)

    clock.t += 4_999
    await reader.list("sess_a")
    expect(lists).toBe(1)
    clock.t += 2
    await reader.list("sess_a")
    expect(lists).toBe(2)
    expect(bureau.paths.filter(p => p.startsWith("/recordings?"))).toHaveLength(2)
  })

  it("keeps a closed tab as a complete row, durably and bounded to its session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-tab-history-"))
    try {
      const filePath = join(dir, "browser-tabs.json")
      let open = true
      const handler: Handler = () =>
        open
          ? tabList([
              {
                targetId: "tab_1",
                instance: "chrome-a",
                openedAt: "2026-11-09T10:00:00Z",
                url: "https://example.com/start?token=SECRET_TAB_TOKEN",
                title: "Example page",
              },
            ])
          : emptyTabs()
      const { reader, clock } = makeReader(handler, {
        history: createBrowserTabHistory({ filePath }),
        listKept: () => [],
      })
      const first = await reader.list("sess_a")
      expect(first.browsers).toHaveLength(1)
      const openId = first.browsers[0]?.id as string
      expect(first.browsers[0]).toMatchObject({
        id: openId,
        state: "open",
        host: "example.com",
        title: "Example page",
        openedAt: "2026-11-09T10:00:00.000Z",
        thumbnail: `/sessions/sess_a/browsers/${openId}/thumbnail.jpg`,
      })

      open = false
      clock.t += 5_001
      const closed = await reader.list("sess_a")
      expect(closed.browsers).toHaveLength(1)
      expect(closed.browsers[0]).toMatchObject({
        id: openId,
        kind: "tab",
        state: "closed",
        instance: "chrome-a",
        targetId: "tab_1",
        openedAt: "2026-11-09T10:00:00.000Z",
        closedAt: new Date(clock.t).toISOString(),
        host: "example.com",
        title: "Example page",
        live: { available: false },
        thumbnail: `/sessions/sess_a/browsers/${openId}/thumbnail.jpg`,
        recording: null,
      })
      expect(JSON.stringify(closed)).not.toContain("SECRET_TAB_TOKEN")

      // A fresh reader and history instance reload the durable closed row.
      const reloaded = createBrowserTabHistory({ filePath })
      const { reader: afterRestart } = makeReader(() => emptyTabs(), {
        history: reloaded,
        listKept: () => [],
      })
      const restarted = await afterRestart.list("sess_a")
      expect(restarted.browsers).toHaveLength(1)
      expect(restarted.browsers[0]).toMatchObject({
        id: openId,
        state: "closed",
        instance: "chrome-a",
        targetId: "tab_1",
        host: "example.com",
        title: "Example page",
        closedAt: new Date(clock.t).toISOString(),
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("keeps a closed tab's recording manifest and pixel paths when recordings disappear", async () => {
    bureau.recordings = {
      recordings: [
        recording({
          recordingId: "rec_tab",
          targetId: "tab_1",
          instance: "chrome-a",
          startedAt: "2026-11-09T10:00:00Z",
          endedAt: "2026-11-09T10:00:12Z",
          durationMs: 12_000,
          frameCount: 24,
          bytes: 2048,
          status: "complete",
        }),
      ],
    }
    let open = true
    const handler: Handler = () =>
      open
        ? tabList([
            {
              targetId: "tab_1",
              instance: "chrome-a",
              openedAt: "2026-11-09T10:00:00Z",
              url: "https://recorded.example/page",
              title: "Recorded page",
            },
          ])
        : emptyTabs()
    const { reader, clock } = makeReader(handler, { listKept: () => [] })
    const first = await reader.list("sess_a")
    expect(first.browsers).toHaveLength(1)
    const id = first.browsers[0]?.id as string
    expect(first.browsers[0]?.recording).toMatchObject({
      recordingId: "rec_tab",
      status: "complete",
      durationSec: 12,
      frames: 24,
      bytes: 2048,
      url: `/sessions/sess_a/browsers/${id}/recording.mp4`,
    })

    open = false
    bureau.recordings = { recordings: [] }
    clock.t += 5_001
    const closed = await reader.list("sess_a")
    expect(closed.browsers).toHaveLength(1)
    expect(closed.browsers[0]).toMatchObject({
      id,
      state: "closed",
      instance: "chrome-a",
      targetId: "tab_1",
      host: "recorded.example",
      title: "Recorded page",
      closedAt: new Date(clock.t).toISOString(),
      thumbnail: `/sessions/sess_a/browsers/${id}/thumbnail.jpg`,
      recording: {
        recordingId: "rec_tab",
        source: "screencast",
        status: "complete",
        durationSec: 12,
        frames: 24,
        bytes: 2048,
        url: `/sessions/sess_a/browsers/${id}/recording.mp4`,
      },
    })
  })

  it("paginates with an opaque cursor and validates limit/cursor", async () => {
    bureau.recordings = {
      recordings: ["rec_1", "rec_2", "rec_3"].map((id, i) =>
        recording({
          recordingId: id,
          targetId: `tab_${id}`,
          endedAt: `2026-11-09T0${i + 1}:00:00Z`,
        }),
      ),
    }
    const { reader } = makeReader(() => emptyTabs(), { listKept: () => [] })
    const first = await reader.list("sess_a", { limit: 2, offset: 0 })
    expect(first.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_3", "rec_2"])
    expect(first.nextCursor).toBeTruthy()
    expect(first.nextCursor).not.toBe("2")

    const query = parseBrowsersQuery(null, first.nextCursor)
    expect(query.ok).toBe(true)
    if (!query.ok) return
    const second = await reader.list("sess_a", { limit: query.limit, offset: query.offset })
    expect(second.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_1"])
    expect(second.nextCursor).toBeNull()

    expect(parseBrowsersQuery(null, null)).toEqual({ ok: true, limit: 20, offset: 0 })
    expect(parseBrowsersQuery("50", null)).toEqual({ ok: true, limit: 50, offset: 0 })
    expect(parseBrowsersQuery("0", null)).toEqual({ ok: false, error: "invalid_limit" })
    expect(parseBrowsersQuery("51", null)).toEqual({ ok: false, error: "invalid_limit" })
    expect(parseBrowsersQuery("-1", null)).toEqual({ ok: false, error: "invalid_limit" })
    expect(parseBrowsersQuery("abc", null)).toEqual({ ok: false, error: "invalid_limit" })
    expect(parseBrowsersQuery(null, "not-a-cursor!")).toEqual({ ok: false, error: "invalid_cursor" })
    expect(parseBrowsersQuery(null, "e30")).toEqual({ ok: false, error: "invalid_cursor" })
  })

  it("serves an open tab's thumbnail only from the shared screencast frame cache", async () => {
    bureau.recordings = { recordings: [] }
    let frame: { bytes: Buffer; mimeType: string; targetId: string; instance?: string } | null =
      null
    let peeks = 0
    const { reader } = makeReader(
      () =>
        tabList([
          { targetId: "tab_1", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" },
          { targetId: "tab_2", instance: "chrome-a", openedAt: "2026-11-09T09:00:00Z" },
        ]),
      {
        listKept: () => [],
        screencast: {
          peek: () => {
            peeks += 1
            return frame
          },
        },
      },
    )
    const page = await reader.list("sess_a")
    const id1 = page.browsers[0]?.id as string
    const id2 = page.browsers[1]?.id as string
    expect(await reader.readThumbnail("sess_a", id1)).toEqual({ ok: false, reason: "no_frame" })
    frame = {
      bytes: FRAME,
      mimeType: "image/jpeg",
      targetId: "tab_1",
      instance: "chrome-a",
    }
    expect(await reader.readThumbnail("sess_a", id1)).toEqual({
      ok: true,
      bytes: FRAME,
      mimeType: "image/jpeg",
    })
    // The cached frame belongs to tab_1; tab_2 is not served another tab's pixels.
    expect(await reader.readThumbnail("sess_a", id2)).toEqual({
      ok: false,
      reason: "no_frame",
    })
    expect(peeks).toBe(3)
    expect(bureau.paths.filter(p => p.includes("/frames/"))).toEqual([])
  })

  it("serves only raster thumbnail types with no-sniff/no-referrer headers", async () => {
    bureau.recordings = {
      recordings: [recording({ recordingId: "rec_svg", targetId: "tab_svg" })],
    }
    const svg = Buffer.from("<svg/>")
    bureau.frames.set("rec_svg", svg)
    bureau.frameTypes.set("rec_svg", "image/svg+xml")
    const { reader } = makeReader(() => emptyTabs(), { listKept: () => [] })
    const id = idsOf(await reader.list("sess_a")).get("rec_svg") as string
    expect(await reader.readThumbnail("sess_a", id)).toEqual({
      ok: true,
      bytes: svg,
      mimeType: "image/jpeg",
    })

    const out: {
      status?: number
      headers?: Record<string, string>
      body?: Buffer
    } = {}
    const res = {
      writeHead(status: number, headers: Record<string, string>) {
        out.status = status
        out.headers = headers
      },
      end(body?: Buffer | string) {
        if (body) out.body = Buffer.from(body)
      },
    } as unknown as ServerResponse
    await serveSessionBrowserThumbnail(res, reader, "sess_a", id)
    expect(out.status).toBe(200)
    expect(out.headers?.["content-type"]).toBe("image/jpeg")
    expect(out.headers?.["x-content-type-options"]).toBe("nosniff")
    expect(out.headers?.["referrer-policy"]).toBe("no-referrer")
    expect(out.headers?.["cache-control"]).toBe("private, max-age=60")
    expect(out.body?.equals(svg)).toBe(true)
  })

  it("caches a closed recording's first frame for 60 s and skips kept live videos", async () => {
    bureau.recordings = {
      recordings: [
        recording({ recordingId: "rec_closed", targetId: "tab_closed" }),
      ],
    }
    bureau.frames.set("rec_closed", FRAME)
    const { reader, clock } = makeReader(() => emptyTabs(), {
      listKept: () => [{ streamId: "live_s1", at: Date.parse("2026-11-09T12:00:00Z") }],
    })
    const page = await reader.list("sess_a")
    const ids = idsOf(page)
    const closedId = ids.get("rec_closed") as string
    const liveId = ids.get("live-live_s1") as string

    const first = await reader.readThumbnail("sess_a", closedId)
    expect(first).toEqual({ ok: true, bytes: FRAME, mimeType: "image/jpeg" })
    const second = await reader.readThumbnail("sess_a", closedId)
    expect(second).toEqual(first)
    expect(bureau.thumbHits.get("rec_closed")).toBe(1)
    expect(bureau.paths).toContain(
      "/recordings/rec_closed/frames/f00000.jpg?callerSessionId=sess_a",
    )

    clock.t += 59_999
    await reader.readThumbnail("sess_a", closedId)
    expect(bureau.thumbHits.get("rec_closed")).toBe(1)
    clock.t += 2
    await reader.readThumbnail("sess_a", closedId)
    expect(bureau.thumbHits.get("rec_closed")).toBe(2)

    expect(await reader.readThumbnail("sess_a", liveId)).toEqual({
      ok: false,
      reason: "no_thumbnail",
    })
    expect(await reader.readThumbnail("sess_a", "unknownbrowserid0000")).toEqual({
      ok: false,
      reason: "no_thumbnail",
    })
  })

  it("returns no_thumbnail when the first frame is absent", async () => {
    bureau.recordings = {
      recordings: [recording({ recordingId: "rec_noframe", targetId: "tab_x" })],
    }
    const { reader } = makeReader(() => emptyTabs(), { listKept: () => [] })
    const id = idsOf(await reader.list("sess_a")).get("rec_noframe") as string
    expect(await reader.readThumbnail("sess_a", id)).toEqual({
      ok: false,
      reason: "no_thumbnail",
    })
  })
})

describe("session browser routes", () => {
  let dir: string | undefined

  beforeEach(async () => {
    bureau = await startFakeBureau()
  })

  afterEach(async () => {
    await bureau.close()
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
    resetAppLinkSigningKeyCacheForTests()
  })

  interface Ctx {
    base: string
    sessionId: string
    calls: Call[]
    linkToken: (claims: Record<string, string>) => string
  }

  async function withServer(
    handler: Handler,
    fn: (ctx: Ctx) => Promise<void>,
    over: Partial<RuntimeHttpServerOptions> = {},
  ): Promise<void> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-session-browsers-"))
    const keyPath = join(dir, "app_link_hmac")
    const port = await freePort()
    const sessions = createSessionsRegistry({ persist: false })
    const desc = sessions.registerBrowser({
      adapterId: "bureau",
      port: 1234,
      baseUrl: "http://127.0.0.1:1234",
      wasAlreadyRunning: true,
      stop: async () => {},
    })
    sessions.setBrowserRecordings(desc.id, {
      url: `${bureau.base}/recordings?callerSessionId=${encodeURIComponent(desc.id)}`,
    })
    const calls: Call[] = []
    const http = await startHttpServer({
      port,
      token: TOKEN,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
      sessions,
      appLinkKeyPath: keyPath,
      appToolCallDeps: {
        callImportedTool: async (alias, tool, args, caller) => {
          const call: Call = { alias, tool, args, caller }
          calls.push(call)
          return handler(call)
        },
      },
      ...over,
    })
    try {
      await fn({
        base: `http://127.0.0.1:${port}`,
        sessionId: desc.id,
        calls,
        linkToken: claims =>
          mintAppLinkSessionToken({
            appId: APP_ID,
            claims: { telegramUserId: "42", ...claims },
            ttlMs: 60_000,
            keyPath,
          }).token,
      })
    } finally {
      await http.stop()
    }
  }

  const bearer = { authorization: `Bearer ${TOKEN}` }

  it("lists, paginates, validates query and 404s an unknown session", async () => {
    await withServer(() => emptyTabs(), async ({ base, sessionId }) => {
      bureau.recordings = {
        recordings: ["rec_1", "rec_2", "rec_3"].map((id, i) =>
          recording({
            recordingId: id,
            targetId: `tab_${id}`,
            callerSessionId: sessionId,
            endedAt: `2026-11-09T0${i + 1}:00:00Z`,
          }),
        ),
      }
      const first = await fetch(`${base}/sessions/${sessionId}/browsers?limit=2`, { headers: bearer })
      expect(first.status).toBe(200)
      expect(first.headers.get("cache-control")).toBe("no-store")
      const body = (await first.json()) as SessionBrowsersPage
      expect(body.sessionId).toBe(sessionId)
      expect(body.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_3", "rec_2"])
      expect(body.nextCursor).toBeTruthy()
      expect(body.partial).toBe(false)

      const second = await fetch(
        `${base}/sessions/${sessionId}/browsers?limit=2&cursor=${encodeURIComponent(body.nextCursor as string)}`,
        { headers: bearer },
      )
      const next = (await second.json()) as SessionBrowsersPage
      expect(next.browsers.map(b => b.recording?.recordingId)).toEqual(["rec_1"])
      expect(next.nextCursor).toBeNull()

      for (const qs of ["limit=0", "limit=51", "limit=abc", "limit=-1"]) {
        const bad = await fetch(`${base}/sessions/${sessionId}/browsers?${qs}`, { headers: bearer })
        expect(bad.status, qs).toBe(400)
        expect(((await bad.json()) as { error: string }).error).toBe("invalid_limit")
      }
      const badCursor = await fetch(`${base}/sessions/${sessionId}/browsers?cursor=nope!`, {
        headers: bearer,
      })
      expect(badCursor.status).toBe(400)
      expect(((await badCursor.json()) as { error: string }).error).toBe("invalid_cursor")

      const unknown = await fetch(`${base}/sessions/sess_unknown/browsers`, { headers: bearer })
      expect(unknown.status).toBe(404)
      expect(((await unknown.json()) as { error: string }).error).toBe("session_not_found")
    })
  })

  it("gates the browser routes on the link token's own session", async () => {
    await withServer(() => emptyTabs(), async ({ base, sessionId, linkToken }) => {
      bureau.recordings = {
        recordings: [
          recording({
            recordingId: "rec_1",
            targetId: "tab_1",
            callerSessionId: sessionId,
            endedAt: "2026-11-09T10:05:00Z",
          }),
        ],
      }
      const list = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
      const page = (await list.json()) as SessionBrowsersPage
      const id = page.browsers[0]?.id as string

      const own = { authorization: `Bearer ${linkToken({ sessionId })}` }
      const ownList = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: own })
      expect(ownList.status).toBe(200)
      const ownThumb = await fetch(
        `${base}/sessions/${sessionId}/browsers/${id}/thumbnail.jpg`,
        { headers: own },
      )
      expect([200, 404]).toContain(ownThumb.status)
      const ownMp4 = await fetch(
        `${base}/sessions/${sessionId}/browsers/${id}/recording.mp4`,
        { headers: own },
      )
      expect([200, 404]).toContain(ownMp4.status)
      await ownMp4.arrayBuffer()

      const browserClaim = {
        authorization: `Bearer ${linkToken({ browserSessionId: sessionId })}`,
      }
      const claimList = await fetch(`${base}/sessions/${sessionId}/browsers`, {
        headers: browserClaim,
      })
      expect(claimList.status).toBe(200)

      const other = { authorization: `Bearer ${linkToken({ sessionId: "sess_other" })}` }
      for (const path of [
        `/sessions/${sessionId}/browsers`,
        `/sessions/${sessionId}/browsers/${id}/thumbnail.jpg`,
        `/sessions/${sessionId}/browsers/${id}/recording.mp4`,
      ]) {
        const refused = await fetch(`${base}${path}`, { headers: other })
        expect(refused.status, path).toBe(401)
        await refused.text()
      }

      const noCredential = await fetch(`${base}/sessions/${sessionId}/browsers`)
      expect(noCredential.status).toBe(401)
    })
  })

  it("serves recorded thumbnails and mp4 ranges/HEAD, with 404 no_recording for frames-only", async () => {
    bureau.frames.set("rec_complete", FRAME)
    bureau.videos.set("rec_complete", VIDEO)
    bureau.videos.set("rec_frames", VIDEO)

    await withServer(() => emptyTabs(), async ({ base, sessionId }) => {
      bureau.recordings = {
        recordings: [
          recording({
            recordingId: "rec_complete",
            targetId: "tab_complete",
            callerSessionId: sessionId,
          }),
          recording({
            recordingId: "rec_frames",
            targetId: "tab_frames",
            callerSessionId: sessionId,
            status: "frames-only",
            endedAt: "2026-11-09T10:06:00Z",
          }),
        ],
      }
      const list = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
      const page = (await list.json()) as SessionBrowsersPage
      const ids = idsOf(page)
      const completeId = ids.get("rec_complete") as string
      const framesId = ids.get("rec_frames") as string
      expect(page.browsers.every(b => b.thumbnail !== null)).toBe(true)

      // Closed thumbnail: first frame, cached.
      const thumb = await fetch(
        `${base}/sessions/${sessionId}/browsers/${completeId}/thumbnail.jpg`,
        { headers: bearer },
      )
      expect(thumb.status).toBe(200)
      expect(thumb.headers.get("content-type")).toBe("image/jpeg")
      expect(thumb.headers.get("cache-control")).toBe("private, max-age=60")
      expect(Buffer.from(await thumb.arrayBuffer()).equals(FRAME)).toBe(true)
      const again = await fetch(
        `${base}/sessions/${sessionId}/browsers/${completeId}/thumbnail.jpg`,
        { headers: bearer },
      )
      expect(again.status).toBe(200)
      await again.arrayBuffer()
      expect(bureau.thumbHits.get("rec_complete")).toBe(1)

      // Complete recording mp4: full, Range, HEAD.
      const mp4 = `${base}/sessions/${sessionId}/browsers/${completeId}/recording.mp4`
      const full = await fetch(mp4, { headers: bearer })
      expect(full.status).toBe(200)
      expect(full.headers.get("content-type")).toBe("video/mp4")
      expect(full.headers.get("content-length")).toBe(String(VIDEO.length))
      expect(full.headers.get("accept-ranges")).toBe("bytes")
      expect(full.headers.get("cache-control")).toBe("private, max-age=60")
      expect(full.headers.get("x-content-type-options")).toBe("nosniff")
      expect(full.headers.get("content-security-policy")).toBe("sandbox allow-same-origin")
      expect(full.headers.get("referrer-policy")).toBe("no-referrer")
      const fullBody = Buffer.from(await full.arrayBuffer())
      expect(fullBody.equals(VIDEO)).toBe(true)
      const headersText = [...full.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n")
      expect(headersText).not.toContain("SECRET_BUREAU_HEADER")
      expect(headersText).not.toContain(bureau.base)

      const part = await fetch(mp4, { headers: { ...bearer, range: "bytes=2-5" } })
      expect(part.status).toBe(206)
      expect(part.headers.get("content-range")).toBe(`bytes 2-5/${VIDEO.length}`)
      expect(part.headers.get("content-length")).toBe("4")
      expect(await part.text()).toBe("2345")

      const head = await fetch(mp4, { method: "HEAD", headers: { ...bearer, range: "bytes=0-3" } })
      expect(head.status).toBe(206)
      expect(head.headers.get("content-length")).toBe("4")
      expect(head.headers.get("content-range")).toBe(`bytes 0-3/${VIDEO.length}`)
      expect(await head.text()).toBe("")

      const badRange = await fetch(mp4, { headers: { ...bearer, range: "bytes=99-" } })
      expect(badRange.status).toBe(416)
      expect(badRange.headers.get("content-range")).toBe(`bytes */${VIDEO.length}`)
      await badRange.text()

      // Frames-only: no video promised, 404 even though Bureau has bytes.
      for (const method of ["GET", "HEAD"]) {
        const res = await fetch(
          `${base}/sessions/${sessionId}/browsers/${framesId}/recording.mp4`,
          { method, headers: bearer },
        )
        expect(res.status, method).toBe(404)
        if (method === "GET") {
          expect(await res.json()).toMatchObject({ error: "no_recording" })
        } else {
          await res.text()
        }
      }
      expect(bureau.paths.some(p => p.includes("/recordings/rec_frames/video.mp4"))).toBe(false)

      // Unknown browser id and unknown session.
      for (const path of [
        `/sessions/${sessionId}/browsers/unknownbrowserid0000/recording.mp4`,
        `/sessions/${sessionId}/browsers/unknownbrowserid0000/thumbnail.jpg`,
      ]) {
        const res = await fetch(`${base}${path}`, { headers: bearer })
        expect(res.status, path).toBe(404)
        await res.text()
      }
      const unknownSession = await fetch(
        `${base}/sessions/sess_unknown/browsers/unknownbrowserid0000/recording.mp4`,
        { headers: bearer },
      )
      expect(unknownSession.status).toBe(404)
      expect(await unknownSession.json()).toMatchObject({ error: "session_not_found" })
    })
  })

  it("serves an open tab thumbnail from the shared screencast frame cache without a new capture", async () => {
    bureau.recordings = { recordings: [] }
    let screenshots = 0
    const call = async (_alias: string, tool: string) => {
      if (tool === "browser_list_owned_tabs") {
        return tabList([{ targetId: "tab_1", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" }])
      }
      screenshots += 1
      return frameResult(FRAME)
    }
    const screencast = createSessionScreencastReader({ callImportedTool: call, log: () => {} })

    await withServer(
      () => tabList([{ targetId: "tab_1", instance: "chrome-a", openedAt: "2026-11-09T10:00:00Z" }]),
      async ({ base, sessionId }) => {
        expect(await screencast.read(sessionId)).toMatchObject({ ok: true })
        expect(screenshots).toBe(1)
        const list = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const page = (await list.json()) as SessionBrowsersPage
        expect(page.browsers).toHaveLength(1)
        const id = page.browsers[0]?.id as string
        const thumb = await fetch(
          `${base}/sessions/${sessionId}/browsers/${id}/thumbnail.jpg`,
          { headers: bearer },
        )
        expect(thumb.status).toBe(200)
        expect(thumb.headers.get("content-type")).toBe("image/jpeg")
        expect(thumb.headers.get("cache-control")).toBe("private, max-age=60")
        expect(Buffer.from(await thumb.arrayBuffer()).equals(FRAME)).toBe(true)
        expect(screenshots).toBe(1)
      },
      { sessionScreencast: screencast },
    )
  })

  it("serves a kept live video whose streamId is the maximum 128 chars", async () => {
    const streamId = "s".repeat(128)
    const recordingId = `live-${streamId}`
    bureau.videos.set(recordingId, VIDEO)
    const { reader } = makeReader(() => emptyTabs(), {
      listKept: () => [{ streamId, at: Date.parse("2026-11-09T12:00:00Z") }],
    })
    await withServer(
      () => emptyTabs(),
      async ({ base, sessionId }) => {
        const list = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const page = (await list.json()) as SessionBrowsersPage
        expect(page.browsers).toHaveLength(1)
        const entry = page.browsers[0]
        expect(entry?.recording?.recordingId).toBe(recordingId)
        expect(entry?.recording?.url).toBe(
          `/sessions/${sessionId}/browsers/${entry?.id}/recording.mp4`,
        )
        const mp4 = await fetch(
          `${base}/sessions/${sessionId}/browsers/${entry?.id}/recording.mp4`,
          { headers: bearer },
        )
        expect(mp4.status).toBe(200)
        expect(Buffer.from(await mp4.arrayBuffer()).equals(VIDEO)).toBe(true)
      },
      { sessionBrowsers: reader },
    )
  })

  it("route keeps a complete closed row after an unrecorded tab closes", async () => {
    let open = true
    const handler: Handler = () =>
      open
        ? tabList([
            {
              targetId: "tab_route",
              instance: "chrome-a",
              openedAt: "2026-11-09T10:00:00Z",
              url: "https://closed.example/page?token=SECRET_TAB_TOKEN",
              title: "Closed page",
            },
          ])
        : emptyTabs()
    const { reader, clock } = makeReader(handler, { listKept: () => [] })
    await withServer(
      handler,
      async ({ base, sessionId }) => {
        const first = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const openPage = (await first.json()) as SessionBrowsersPage
        expect(openPage.browsers).toHaveLength(1)
        const id = openPage.browsers[0]?.id as string
        expect(openPage.browsers[0]).toMatchObject({ id, state: "open" })

        open = false
        clock.t += 5_001
        const second = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const closedPage = (await second.json()) as SessionBrowsersPage
        expect(closedPage.browsers).toHaveLength(1)
        expect(closedPage.browsers[0]).toMatchObject({
          id,
          kind: "tab",
          state: "closed",
          instance: "chrome-a",
          targetId: "tab_route",
          openedAt: "2026-11-09T10:00:00.000Z",
          closedAt: new Date(clock.t).toISOString(),
          host: "closed.example",
          title: "Closed page",
          live: { available: false },
          thumbnail: `/sessions/${sessionId}/browsers/${id}/thumbnail.jpg`,
          recording: null,
        })
      },
      { sessionBrowsers: reader },
    )
  })

  it("route reads a supplied browserTabHistory for a closed tab", async () => {
    const history = createBrowserTabHistory({ persist: false })
    await withServer(
      () => emptyTabs(),
      async ({ base, sessionId }) => {
        history.observeOpenTabs(
          sessionId,
          [
            {
              targetId: "tab_history",
              instance: "chrome-a",
              openedAt: Date.parse("2026-11-09T10:00:00Z"),
              host: "history.example",
              title: "History page",
            },
          ],
          1_000,
        )
        history.observeOpenTabs(sessionId, [], 2_000)
        const res = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const page = (await res.json()) as SessionBrowsersPage
        expect(page.browsers).toHaveLength(1)
        expect(page.browsers[0]).toMatchObject({
          state: "closed",
          instance: "chrome-a",
          targetId: "tab_history",
          openedAt: "2026-11-09T10:00:00.000Z",
          closedAt: new Date(2_000).toISOString(),
          host: "history.example",
          title: "History page",
          recording: null,
        })
      },
      { browserTabHistory: history },
    )
  })

  it("answers 404 no_frame for an open tab when no fresh frame is cached", async () => {
    bureau.recordings = { recordings: [] }
    await withServer(
      () => tabList([{ targetId: "tab_1", openedAt: "2026-11-09T10:00:00Z" }]),
      async ({ base, sessionId }) => {
        const list = await fetch(`${base}/sessions/${sessionId}/browsers`, { headers: bearer })
        const page = (await list.json()) as SessionBrowsersPage
        const id = page.browsers[0]?.id as string
        const res = await fetch(
          `${base}/sessions/${sessionId}/browsers/${id}/thumbnail.jpg`,
          { headers: bearer },
        )
        expect(res.status).toBe(404)
        expect(await res.json()).toMatchObject({ error: "no_frame" })
      },
    )
  })
})

describe("preferredLiveTab", () => {
  const reqOf = (url: string) => ({ url }) as IncomingMessage
  const tab = { targetId: "T1", instance: "chrome" }
  const reader = (resolve: (id: string) => Promise<typeof tab | undefined>) => ({ resolveOpenTab: async (_s: string, id: string) => resolve(id) })

  it("resolves ?browser= to the open tab", async () => {
    expect(await preferredLiveTab(reqOf("/sessions/s1/live.mjpeg?browser=b1"), reader(async () => tab), "s1")).toEqual(tab)
  })

  it("has no preference without the parameter, for an empty one, or when the id is unknown", async () => {
    const r = reader(async () => undefined)
    expect(await preferredLiveTab(reqOf("/sessions/s1/live.mjpeg"), r, "s1")).toBeUndefined()
    expect(await preferredLiveTab(reqOf("/sessions/s1/live.mjpeg?browser="), r, "s1")).toBeUndefined()
    expect(await preferredLiveTab(reqOf("/sessions/s1/live.mjpeg?browser=zzz"), r, "s1")).toBeUndefined()
  })

  it("never fails the live request when the lookup throws", async () => {
    const r = reader(async () => {
      throw new Error("bureau down")
    })
    expect(await preferredLiveTab(reqOf("/sessions/s1/live.mjpeg?browser=b1"), r, "s1")).toBeUndefined()
  })
})
