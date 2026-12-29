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

  it("closes all open tabs on closeSession", () => {
    const history = createBrowserTabHistory({ persist: false })
    history.observeOpenTabs(
      "sess_a",
      [
        { targetId: "tab_1", instance: "chrome-a", openedAt: 1_000 },
        { targetId: "tab_2", openedAt: 1_100 },
      ],
      1_000,
    )
    history.closeSession("sess_a", 2_000)
    expect(history.list("sess_a").map(r => [r.targetId, r.closedAt])).toEqual([
      ["tab_1", 2_000],
      ["tab_2", 2_000],
    ])
  })

  it("matches omitted instances, preserves and clears them, and never closes on notes", () => {
    const history = createBrowserTabHistory({ persist: false })
    history.observeOpenTabs(
      "sess_a",
      [{ targetId: "tab_1", instance: "chrome-a", openedAt: 1_000, host: "example.com" }],
      1_000,
    )
    history.observeOpenTabs("sess_a", [{ targetId: "tab_1", title: "No instance" }], 2_000)
    expect(history.list("sess_a")).toHaveLength(1)
    expect(history.list("sess_a")[0]).toMatchObject({
      instance: "chrome-a",
      host: "example.com",
      title: "No instance",
      closedAt: null,
      lastSeenAt: 2_000,
    })

    history.observeOpenTabs("sess_a", [{ targetId: "tab_1", instance: null }], 2_500)
    expect(history.list("sess_a")).toHaveLength(1)
    expect(history.list("sess_a")[0]).toMatchObject({ instance: null, closedAt: null })

    history.observeOpenTabs("sess_b", [{ targetId: "tab_2", openedAt: 1_000, host: "second.example" }], 1_000)
    history.observeOpenTabs("sess_b", [{ targetId: "tab_2", instance: "chrome-b", openedAt: 1_000 }], 2_000)
    expect(history.list("sess_b")).toHaveLength(1)
    expect(history.list("sess_b")[0]).toMatchObject({
      instance: "chrome-b",
      host: "second.example",
      closedAt: null,
    })

    history.noteOpenTabs("sess_c", [{ targetId: "tab_3", openedAt: 1_000 }], 1_000)
    history.noteOpenTabs("sess_c", [{ targetId: "tab_4", openedAt: 2_000 }], 2_000)
    expect(history.list("sess_c").map(r => [r.targetId, r.closedAt])).toEqual([
      ["tab_3", null],
      ["tab_4", null],
    ])
  })

  it("persists lastSeenAt-only observations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentproto-tab-history-last-seen-"))
    try {
      const filePath = join(dir, "browser-tabs.json")
      const history = createBrowserTabHistory({ filePath })
      const tab = {
        targetId: "tab_1",
        instance: "chrome-a",
        openedAt: 1_000,
        host: "example.com",
      }
      history.observeOpenTabs("sess_a", [tab], 1_000)
      history.observeOpenTabs("sess_a", [tab], 2_000)
      expect(createBrowserTabHistory({ filePath }).list("sess_a")[0]?.lastSeenAt).toBe(2_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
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

  it("observes only Bureau full listings through the result hook", async () => {
    const history = createBrowserTabHistory({ persist: false })
    const seen: string[] = []
    const hook = withBrowserTabHistoryResultHook(
      history,
      call => {
        seen.push(call.toolName)
        return call.result
      },
      { resolveAlias: async () => "bureau", now: () => 5_000 },
    )
    const tabList = (tabs: Record<string, unknown>[]) => ({
      structuredContent: { tabs },
    })
    const tabOne = {
      targetId: "tab_1",
      instance: "chrome-a",
      openedAt: "2026-11-09T10:00:00Z",
      url: "https://hook.example/page?token=SECRET_HOOK_TOKEN",
      title: "Hook page",
    }
    const tabTwo = { targetId: "tab_2", instance: "chrome-b", title: "Second" }

    // A non-Bureau import exposing the same tool name is ignored.
    await hook({
      alias: "other",
      toolName: "browser_list_owned_tabs",
      args: {},
      result: tabList([tabOne]),
      context: { callerSessionId: "sess_a" },
    })
    expect(history.list("sess_a")).toEqual([])

    await hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      args: {},
      result: tabList([tabOne]),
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

    // A filtered instance listing is partial: it records tab_2 but never
    // closes tab_1 on another instance.
    await hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      args: { instance: "chrome-b" },
      result: tabList([tabTwo]),
      context: { callerSessionId: "sess_a" },
    })
    expect(
      history
        .list("sess_a")
        .filter(r => r.closedAt === null)
        .map(r => r.targetId)
        .sort(),
    ).toEqual(["tab_1", "tab_2"])

    // An error result and another tool leave the open records untouched.
    await hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      args: {},
      result: { isError: true, content: [{ type: "text", text: "{}" }] },
      context: { callerSessionId: "sess_a" },
    })
    await hook({
      alias: "bureau",
      toolName: "browser_screenshot",
      args: {},
      result: tabList([]),
      context: { callerSessionId: "sess_a" },
    })
    expect(history.list("sess_a").filter(r => r.closedAt === null)).toHaveLength(2)

    // A later full listing that omits tab_1 closes it.
    await hook({
      alias: "bureau",
      toolName: "browser_list_owned_tabs",
      args: {},
      result: tabList([tabTwo]),
      context: { callerSessionId: "sess_a" },
    })
    expect(
      history
        .list("sess_a")
        .map(r => [r.targetId, r.closedAt === null ? "open" : "closed"])
        .sort(),
    ).toEqual([
      ["tab_1", "closed"],
      ["tab_2", "open"],
    ])
    expect(seen).toEqual([
      "browser_list_owned_tabs",
      "browser_list_owned_tabs",
      "browser_list_owned_tabs",
      "browser_list_owned_tabs",
      "browser_screenshot",
      "browser_list_owned_tabs",
    ])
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
  it("stamps lastActionAt on the tab an action tool drove, not on a viewed one", async () => {
    const history = createBrowserTabHistory({ persist: false })
    let clock = 1_000
    const hook = withBrowserTabHistoryResultHook(history, call => call.result, {
      resolveAlias: async () => "bureau",
      now: () => clock,
    })
    const ctx = { callerSessionId: "sess_a" }
    history.observeOpenTabs(
      "sess_a",
      [
        { targetId: "tab_1", instance: "chrome-a", openedAt: 100 },
        { targetId: "tab_2", instance: "chrome-a", openedAt: 200 },
      ],
      1_000,
    )
    const acted = () =>
      Object.fromEntries(history.list("sess_a").map(record => [record.targetId, record.lastActionAt]))
    expect(acted()).toEqual({ tab_1: null, tab_2: null })

    // The daemon's own reader and relay view the newest tab as the session.
    clock = 2_000
    for (const toolName of [
      "browser_screenshot",
      "browser_live_view",
      "browser_record_frame",
      "browser_record_start",
      "browser_get_dom",
      "browser_list_instances",
    ]) {
      await hook({ alias: "bureau", toolName, args: { tabId: "tab_2", instance: "chrome-a" }, result: {}, context: ctx })
    }
    expect(acted()).toEqual({ tab_1: null, tab_2: null })

    // The agent clicks in the older tab.
    clock = 3_000
    await hook({ alias: "bureau", toolName: "browser_click", args: { tabId: "tab_1", instance: "chrome-a" }, result: {}, context: ctx })
    expect(acted()).toEqual({ tab_1: 3_000, tab_2: null })

    // A failed call, another import and a call without a session do not count.
    clock = 4_000
    await hook({ alias: "bureau", toolName: "browser_click", args: { tabId: "tab_2" }, result: { isError: true }, context: ctx })
    await hook({ alias: "other", toolName: "browser_click", args: { tabId: "tab_2" }, result: {}, context: ctx })
    await hook({ alias: "bureau", toolName: "browser_click", args: { tabId: "tab_2" }, result: {} })
    expect(acted()).toEqual({ tab_1: 3_000, tab_2: null })

    // An action without an instance still lands on the open tab.
    clock = 5_000
    await hook({ alias: "bureau", toolName: "browser_navigate", args: { tabId: "tab_2" }, result: {}, context: ctx })
    expect(acted()).toEqual({ tab_1: 3_000, tab_2: 5_000 })
  })

  it("stamps an action that names no tab on the reported target, else the only open tab", async () => {
    const history = createBrowserTabHistory({ persist: false })
    const hook = withBrowserTabHistoryResultHook(history, call => call.result, {
      resolveAlias: async () => "bureau",
      now: () => 9_000,
    })
    const ctx = { callerSessionId: "sess_a" }
    history.observeOpenTabs("sess_a", [{ targetId: "tab_1", instance: "chrome-a", openedAt: 1 }], 1_000)
    const acted = () => history.list("sess_a").map(r => [r.targetId, r.lastActionAt])

    await hook({ alias: "bureau", toolName: "browser_click", args: {}, result: {}, context: ctx })
    expect(acted()).toEqual([["tab_1", 9_000]])

    history.observeOpenTabs(
      "sess_a",
      [
        { targetId: "tab_1", instance: "chrome-a", openedAt: 1 },
        { targetId: "tab_2", instance: "chrome-a", openedAt: 2 },
      ],
      10_000,
    )
    // Two open tabs and no hint: unknown, nothing is stamped on either.
    const before = acted()
    await hook({ alias: "bureau", toolName: "browser_fill", args: {}, result: {}, context: ctx })
    expect(acted()).toEqual(before)
    // Bureau names the target in its answer.
    await hook({
      alias: "bureau",
      toolName: "browser_navigate",
      args: {},
      result: { structuredContent: { targetId: "tab_2" } },
      context: ctx,
    })
    expect(history.list("sess_a").find(r => r.targetId === "tab_2")?.lastActionAt).toBe(9_000)
  })

  it("reads the reported target from a JSON text block with no structuredContent", async () => {
    const history = createBrowserTabHistory({ persist: false })
    const hook = withBrowserTabHistoryResultHook(history, call => call.result, {
      resolveAlias: async () => "bureau",
      now: () => 7_000,
    })
    history.observeOpenTabs(
      "sess_a",
      [
        { targetId: "tab_1", instance: "chrome-a", openedAt: 1 },
        { targetId: "tab_2", instance: "chrome-a", openedAt: 2 },
      ],
      1_000,
    )
    await hook({
      alias: "bureau",
      toolName: "browser_navigate",
      args: {},
      result: { content: [{ type: "text", text: JSON.stringify({ targetId: "tab_2" }) }] },
      context: { callerSessionId: "sess_a" },
    })
    expect(history.list("sess_a").map(r => [r.targetId, r.lastActionAt])).toEqual([
      ["tab_1", null],
      ["tab_2", 7_000],
    ])
  })
})
