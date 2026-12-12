import { describe, expect, it } from "vitest"

import type { InstalledAppInfo, InstalledAppUi } from "../client/types.js"
import {
  SESSION_CHAT_APP_ID,
  chatPanelUrl,
  chatReuseUrlFilter,
  chatUrl,
  installedSessionChatApp,
  installedSessionChatAppId,
  resolveSessionOpen,
} from "./sessionView.logic.js"

const CHAT_APP: InstalledAppInfo = { appId: SESSION_CHAT_APP_ID, ui: { path: "ui" } }

function app(appId: string, ui?: InstalledAppUi): InstalledAppInfo {
  return { appId, ...(ui === undefined ? {} : { ui }) }
}

describe("installedSessionChatApp", () => {
  it("requires the appId AND a ui block", () => {
    expect(installedSessionChatApp([])).toBe(false)
    expect(installedSessionChatApp([app(SESSION_CHAT_APP_ID)])).toBe(false)
    expect(installedSessionChatApp([app("@acme/other", { path: "ui" }), CHAT_APP])).toBe(true)
    expect(installedSessionChatApp([CHAT_APP])).toBe(true)
  })
})

describe("session chat installed under its old id", () => {
  const OLD: InstalledAppInfo = { appId: "@agentik/session-chat", ui: { path: "ui" } }

  it("is recognised, and the id it is installed under is the one linked", () => {
    expect(installedSessionChatApp([OLD])).toBe(true)
    expect(installedSessionChatAppId([OLD])).toBe("@agentik/session-chat")
    expect(installedSessionChatAppId([CHAT_APP])).toBe(SESSION_CHAT_APP_ID)
    expect(installedSessionChatAppId([OLD, CHAT_APP])).toBe(SESSION_CHAT_APP_ID)
    expect(installedSessionChatAppId([app("@agentik/session-chat")])).toBeUndefined()
    expect(
      resolveSessionOpen([OLD], "chat", "http://127.0.0.1:18790", "sess_1"),
    ).toEqual({ kind: "chat", url: "http://127.0.0.1:18790/apps/@agentik/session-chat/ui#session=sess_1" })
    expect(chatReuseUrlFilter("http://127.0.0.1:18790", OLD.appId)).toBe(
      "http://127.0.0.1:18790/apps/@agentik/session-chat/ui/**",
    )
  })
})

describe("chatReuseUrlFilter", () => {
  it("globs every session-chat tab on the daemon, with or without the router's trailing slash", () => {
    expect(chatReuseUrlFilter("http://127.0.0.1:18790/")).toBe(
      "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui/**",
    )
  })
})

describe("chatUrl", () => {
  it("builds the standalone app-host deep link", () => {
    expect(chatUrl("http://127.0.0.1:18790", "sess_abc")).toBe(
      "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui#session=sess_abc",
    )
  })

  it("encodes the session id and tolerates a trailing slash on daemonUrl", () => {
    expect(chatUrl("http://127.0.0.1:18790/", "sess_a b")).toBe(
      "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui#session=sess_a%20b",
    )
  })
})

describe("chatPanelUrl", () => {
  it("puts embed=1 in the query and the session in the fragment", () => {
    expect(chatPanelUrl("http://127.0.0.1:18790", "sess_abc")).toBe(
      "http://127.0.0.1:18790/apps/@agentproto/session-chat/ui?embed=1#session=sess_abc",
    )
  })
})

describe("resolveSessionOpen", () => {
  const daemonUrl = "http://127.0.0.1:18790"

  it("routes to chat when the setting is chat and the app is installed", () => {
    expect(resolveSessionOpen([CHAT_APP], "chat", daemonUrl, "sess_1")).toEqual({
      kind: "chat",
      url: chatUrl(daemonUrl, "sess_1"),
    })
  })

  it("falls back to builtin when the app is not installed (silent)", () => {
    expect(resolveSessionOpen([], "chat", daemonUrl, "sess_1")).toEqual({ kind: "builtin" })
    expect(
      resolveSessionOpen([app(SESSION_CHAT_APP_ID)], "chat", daemonUrl, "sess_1"),
    ).toEqual({ kind: "builtin" })
    expect(
      resolveSessionOpen([app("@acme/other", { path: "ui" })], "chat", daemonUrl, "sess_1"),
    ).toEqual({ kind: "builtin" })
  })

  it("falls back to builtin when the setting is builtin", () => {
    expect(resolveSessionOpen([CHAT_APP], "builtin", daemonUrl, "sess_1")).toEqual({
      kind: "builtin",
    })
  })

  it("routes to chat-panel when the setting is chat-panel and the app is installed", () => {
    expect(resolveSessionOpen([CHAT_APP], "chat-panel", daemonUrl, "sess_1")).toEqual({
      kind: "chat-panel",
      url: chatPanelUrl(daemonUrl, "sess_1"),
    })
    expect(resolveSessionOpen([CHAT_APP], "chat-panel", daemonUrl, "sess_1").kind).toBe("chat-panel")
  })

  it("falls back to builtin when the setting is chat-panel and the app is missing", () => {
    expect(resolveSessionOpen([], "chat-panel", daemonUrl, "sess_1")).toEqual({ kind: "builtin" })
    expect(
      resolveSessionOpen([app(SESSION_CHAT_APP_ID)], "chat-panel", daemonUrl, "sess_1"),
    ).toEqual({ kind: "builtin" })
    expect(
      resolveSessionOpen([app("@acme/other", { path: "ui" })], "chat-panel", daemonUrl, "sess_1"),
    ).toEqual({ kind: "builtin" })
  })
})