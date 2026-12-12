import { describe, expect, it } from "vitest"
import {
  RENAMED_APPS,
  appIdAliases,
  canonicalAppId,
  isSameApp,
  resolveInstalledAppId,
} from "../renamed-apps.js"
import { SESSION_CHAT_APP_ID } from "../session-chat/index.js"

describe("renamed apps table", () => {
  it("maps the old session-chat id to the new one, which is the exported constant", () => {
    expect(RENAMED_APPS["@agentik/session-chat"]).toBe("@agentproto/session-chat")
    expect(SESSION_CHAT_APP_ID).toBe("@agentproto/session-chat")
  })

  it("canonicalAppId resolves an old id and leaves any other id alone", () => {
    expect(canonicalAppId("@agentik/session-chat")).toBe("@agentproto/session-chat")
    expect(canonicalAppId("@agentproto/session-chat")).toBe("@agentproto/session-chat")
    expect(canonicalAppId("@agentik/other")).toBe("@agentik/other")
    expect(canonicalAppId("constructor")).toBe("constructor")
  })

  it("appIdAliases lists the canonical id first, then the old ids; a plain id is alone", () => {
    expect(appIdAliases("@agentik/session-chat")).toEqual(["@agentproto/session-chat", "@agentik/session-chat"])
    expect(appIdAliases("@agentproto/session-chat")).toEqual(["@agentproto/session-chat", "@agentik/session-chat"])
    expect(appIdAliases("@agentik/other")).toEqual(["@agentik/other"])
  })

  it("isSameApp is true for the two ids only", () => {
    expect(isSameApp("@agentik/session-chat", "@agentproto/session-chat")).toBe(true)
    expect(isSameApp("@agentproto/session-chat", "@agentik/session-chat")).toBe(true)
    expect(isSameApp("@agentik/session-chat", "@agentik/session-chat")).toBe(true)
    expect(isSameApp("@agentik/session-chat", "@agentik/other")).toBe(false)
    expect(isSameApp("@agentproto/session-chat", "@agentproto/other")).toBe(false)
  })

  it("resolveInstalledAppId returns the id the app is installed under, either way", () => {
    const only = (id: string) => ({ getApp: (x: string) => (x === id ? {} : undefined) })
    expect(resolveInstalledAppId(only("@agentik/session-chat"), "@agentproto/session-chat")).toBe("@agentik/session-chat")
    expect(resolveInstalledAppId(only("@agentproto/session-chat"), "@agentik/session-chat")).toBe("@agentproto/session-chat")
    expect(resolveInstalledAppId(only("@agentproto/session-chat"), "@agentproto/session-chat")).toBe("@agentproto/session-chat")
    expect(resolveInstalledAppId(only("@agentik/other"), "@agentproto/session-chat")).toBeUndefined()
  })
})
