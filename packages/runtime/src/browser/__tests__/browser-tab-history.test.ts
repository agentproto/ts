/**
 * The durable, bounded closed-tab history behind `GET /sessions/:id/browsers`:
 * open/closed transitions, recording manifests, session close, retention
 * bounds and the persist-off switch.
 */

import { describe, expect, it } from "vitest"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBrowserTabHistory } from "../browser-tab-history.js"
import { withBrowserTabHistoryResultHook } from "../session-browsers.js"

describe("browser tab history", () => {
  it("marks a missing tab closed and stores its host, title and recording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-tab-history-store-"))
    try {
      const filePath = join(dir, "browser-tabs.json")
      const history = createBrowserTabHistory({ filePath })
      history.observeOpenTabs(
        "sess_a",
        [
          {
            targetId: "tab_1",
            instance: "chrome-a",
            openedAt: 1_000,
            host: "example.com",
            title: "Example",
          },
        ],
        1_000,
      )
      history.attachRecording(
        "sess_a",
        "tab_1",
        "chrome-a",
        {
          recordingId: "rec_1",
          source: "screencast",
          status: "complete",
          durationSec: 4,
          frames: 8,
          bytes: 64,
          url: "/sessions/sess_a/browsers/id/recording.mp4",
        },
        1_500,
      )
      history.observeOpenTabs("sess_a", [], 2_000)

      const records = history.list("sess_a")
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({
        sessionId: "sess_a",
        targetId: "tab_1",
        instance: "chrome-a",
        openedAt: 1_000,
        closedAt: 2_000,
        host: "example.com",
        title: "Example",
        recording: {
          recordingId: "rec_1",
          status: "complete",
          durationSec: 4,
          frames: 8,
          bytes: 64,
        },
      })

      const reloaded = createBrowserTabHistory({ filePath }).list("sess_a")
      expect(reloaded).toEqual(records)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("closes one tab on markClosed and all open tabs on closeSession", () => {
    const history = createBrowserTabHistory({ persist: false })
    history.observeOpenTabs(
      "sess_a",
      [
        { targetId: "tab_1", instance: "chrome-a", openedAt: 1_000 },
        { targetId: "tab_2", openedAt: 1_100 },
      ],
      1_000,
    )
    history.markClosed("sess_a", "tab_1", "chrome-a", 1_500)
    expect(history.list("sess_a").map(r => [r.targetId, r.closedAt])).toEqual([
      ["tab_1", 1_500],
      ["tab_2", null],
    ])

    history.closeSession("sess_a", 2_000)
    expect(history.list("sess_a").map(r => [r.targetId, r.closedAt])).toEqual([
      ["tab_1", 1_500],
      ["tab_2", 2_000],
    ])
  })

  it("bounds retained closed tabs and sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-tab-history-bounds-"))
    try {
      const filePath = join(dir, "browser-tabs.json")
      const history = createBrowserTabHistory({ filePath, maxPerSession: 2, maxSessions: 2 })
      history.observeOpenTabs(
        "sess_a",
        Array.from({ length: 5 }, (_, i) => ({
          targetId: `tab_${i}`,
          openedAt: 1_000 + i * 100,
        })),
        2_000,
      )
      history.observeOpenTabs("sess_a", [], 3_000)
      expect(history.list("sess_a").map(r => r.targetId).sort()).toEqual(["tab_3", "tab_4"])

      history.observeOpenTabs("sess_b", [{ targetId: "tab_b", openedAt: 3_000 }], 3_000)
      history.observeOpenTabs("sess_c", [{ targetId: "tab_c", openedAt: 4_000 }], 4_000)
      expect(history.list("sess_a")).toEqual([])
      expect(history.list("sess_b")).toHaveLength(1)
      expect(history.list("sess_c")).toHaveLength(1)

      const reloaded = createBrowserTabHistory({
        filePath,
        maxPerSession: 2,
        maxSessions: 2,
      })
      expect(reloaded.list("sess_c")).toHaveLength(1)
      expect(reloaded.list("sess_b")).toHaveLength(1)

      const closing = createBrowserTabHistory({ persist: false, maxPerSession: 2 })
      closing.observeOpenTabs(
        "sess_closing",
        Array.from({ length: 4 }, (_, i) => ({ targetId: `tab_${i}`, openedAt: 1_000 + i * 100 })),
        2_000,
      )
      closing.closeSession("sess_closing", 3_000)
      expect(closing.list("sess_closing")).toHaveLength(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("observes only successful full tab listings through the result hook", () => {
    const history = createBrowserTabHistory({ persist: false })
    const seen: string[] = []
    const hook = withBrowserTabHistoryResultHook(history, call => {
      seen.push(call.toolName)
      return call.result
    })
    const tabs = {
      structuredContent: {
        tabs: [
          {
            targetId: "tab_1",
            instance: "chrome-a",
            openedAt: "2026-11-09T10:00:00Z",
            url: "https://hook.example/page?token=SECRET_HOOK_TOKEN",
            title: "Hook page",
          },
        ],
      },
    }
    hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      result: tabs,
      context: { callerSessionId: "sess_a" },
    })
    expect(history.list("sess_a")[0]).toMatchObject({
      targetId: "tab_1",
      instance: "chrome-a",
      host: "hook.example",
      title: "Hook page",
      closedAt: null,
    })
    expect(JSON.stringify(history.list("sess_a"))).not.toContain("SECRET_HOOK_TOKEN")

    // An error result and another tool leave the open record untouched.
    hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      result: { isError: true, content: [{ type: "text", text: "{}" }] },
      context: { callerSessionId: "sess_a" },
    })
    hook({
      alias: "bureau",
      toolName: "browser_screenshot",
      result: { structuredContent: { tabs: [] } },
      context: { callerSessionId: "sess_a" },
    })
    expect(history.list("sess_a")[0]?.closedAt).toBeNull()
    expect(seen).toEqual(["browser_list_owned_tabs", "browser_list_owned_tabs", "browser_screenshot"])
  })

  it("persists nothing when persist is off and starts empty on a corrupt file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-tab-history-corrupt-"))
    try {
      const offPath = join(dir, "off.json")
      const off = createBrowserTabHistory({ filePath: offPath, persist: false })
      off.observeOpenTabs("sess_a", [{ targetId: "tab_1", openedAt: 1_000 }], 1_000)
      off.observeOpenTabs("sess_a", [], 2_000)
      expect(off.list("sess_a")).toHaveLength(1)
      expect(existsSync(offPath)).toBe(false)

      const corruptPath = join(dir, "corrupt.json")
      await writeFile(corruptPath, "{not json")
      const corrupt = createBrowserTabHistory({ filePath: corruptPath, log: () => {} })
      corrupt.observeOpenTabs("sess_a", [{ targetId: "tab_1", openedAt: 1_000 }], 1_000)
      expect(corrupt.list("sess_a")).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
