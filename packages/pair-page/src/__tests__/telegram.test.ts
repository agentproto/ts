import { describe, expect, it, vi } from "vitest"
import { isTelegramWebview, openExternally, stripTelegramParams } from "../lib/telegram"

const CHROME = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36"

describe("isTelegramWebview", () => {
  it("is false in a plain browser", () => {
    expect(isTelegramWebview({ userAgent: CHROME, hash: "" })).toBe(false)
    expect(isTelegramWebview({ userAgent: CHROME, hash: "#v=2&rv=abc", win: {} })).toBe(false)
  })

  it("does not match an unrelated user agent", () => {
    expect(isTelegramWebview({ userAgent: `${CHROME} Safari/537.36 Telegramish`, hash: "" })).toBe(false)
  })

  it("detects the webview proxy, the WebApp SDK, the user agent and the launch fragment", () => {
    expect(isTelegramWebview({ userAgent: CHROME, hash: "", win: { TelegramWebviewProxy: {} } })).toBe(true)
    expect(isTelegramWebview({ userAgent: CHROME, hash: "", win: { Telegram: { WebApp: {} } } })).toBe(true)
    expect(isTelegramWebview({ userAgent: `${CHROME} Telegram-Android/11.0`, hash: "" })).toBe(true)
    expect(isTelegramWebview({ userAgent: CHROME, hash: "#tgWebAppData=x&tgWebAppVersion=8.0" })).toBe(true)
    expect(isTelegramWebview({ userAgent: CHROME, hash: "#v=2&tgWebAppVersion=8.0" })).toBe(true)
  })
})

describe("stripTelegramParams", () => {
  it("keeps the offer and drops Telegram's parameters", () => {
    expect(stripTelegramParams("#v=2&rv=abc&tgWebAppData=q%3D1&tgWebAppVersion=8.0")).toBe("v=2&rv=abc")
    expect(stripTelegramParams("#tgWebAppData=x&tgWebAppPlatform=android")).toBe("")
    expect(stripTelegramParams("")).toBe("")
  })
})

describe("openExternally", () => {
  const url = "https://ae5b.agentproto.cloud/d/ae5b/apps/x"

  it("prefers WebApp.openLink", () => {
    const openLink = vi.fn()
    const postEvent = vi.fn()
    expect(openExternally(url, { Telegram: { WebApp: { openLink } }, TelegramWebviewProxy: { postEvent } })).toBe("webapp")
    expect(openLink).toHaveBeenCalledWith(url, { try_browser: "chrome" })
    expect(postEvent).not.toHaveBeenCalled()
  })

  it("falls back to web_app_open_link through the proxy", () => {
    const postEvent = vi.fn()
    expect(openExternally(url, { TelegramWebviewProxy: { postEvent } })).toBe("proxy")
    expect(postEvent).toHaveBeenCalledWith("web_app_open_link", JSON.stringify({ url, try_browser: "chrome" }))
  })

  it("asks for an anchor when Telegram offers nothing", () => {
    expect(openExternally(url, {})).toBe("anchor")
  })
})
