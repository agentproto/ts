/**
 * The shared chat-window brick as its own file (`/apps/<appId>/open/telegram/window.js`): the real source run in a `vm` with a fake window,
 * and the real route answering without a credential, with the same bytes for every app and no secret in them. Every value is invented.
 */
import { runInNewContext } from "node:vm"

import { describe, expect, it } from "vitest"

import { WINDOW_SCRIPT_SOURCE } from "../owner-opening/window-brick.js"
import { WINDOW_SCRIPT_ANSWER } from "../../http/routes/owner-window-script.js"
import { OWNER_WINDOW_SCRIPT_NAME, matchOwnerOpenRoute } from "../../http/owner-open-paths.js"

const ORIGINS = ["https://web.telegram.org", "https://webk.telegram.org", "https://webz.telegram.org"]

interface Hosted {
  window: any
  events: Array<[string, any]>
  root: { attrs: Record<string, string>; props: Record<string, string> }
  receive: (type: string, data: unknown) => void
}

/** The served file, run for real in a new context: a client at `version`, in a page whose address carries it as a launch key. */
function run(version: string | null): Hosted {
  const events: Array<[string, any]> = []
  const attrs: Record<string, string> = {}
  const props: Record<string, string> = {}
  const listeners: Record<string, Array<(e: any) => void>> = {}
  const root = { setAttribute: (k: string, v: string) => { attrs[k] = v }, style: { setProperty: (k: string, v: string) => { props[k] = v } } }
  const window: any = { parent: null as any }
  window.parent = window
  window.TelegramWebviewProxy = { postEvent: (type: string, data: string) => events.push([type, data === "" ? undefined : JSON.parse(data)]) }
  window.addEventListener = (name: string, fn: (e: any) => void) => (listeners[name] ??= []).push(fn)
  window.Telegram = { WebView: {} }
  const location = { hash: version === null ? "" : `#tgWebAppVersion=${version}&tgWebAppData=invented`, href: "https://h.example/apps/%40acme%2Fnotes/ui", origin: "https://h.example" }
  runInNewContext(WINDOW_SCRIPT_SOURCE, { window, location, document: { documentElement: root }, setTimeout, JSON, Error })
  return {
    window,
    events,
    root: { attrs, props },
    receive: (type, data) => window.Telegram.WebView.receiveEvent(type, data),
  }
}

describe("the window brick served as a file", () => {
  it("announces the page, then asks for fullscreen and the two safe areas on a client that has them (8.0)", () => {
    const h = run("8.0")
    expect(h.events.map(e => e[0])).toEqual(["web_app_ready", "web_app_expand", "web_app_request_fullscreen", "web_app_request_safe_area", "web_app_request_content_safe_area"])
    expect(h.window.AgentprotoWindow.version).toBe("8.0")
    expect(h.root.attrs["data-tg-fullscreen"]).toBe("pending")
  })

  it("asks for neither fullscreen nor a safe area on 7.x, and still announces the page", () => {
    const h = run("7.10")
    expect(h.events.map(e => e[0])).toEqual(["web_app_ready", "web_app_expand"])
    expect(h.root.attrs["data-tg-fullscreen"]).toBeUndefined()
    expect(h.root.props).toEqual({})
  })

  it("follows the two safe areas into the variables a page reads in CSS, and fullscreen into a state", () => {
    const h = run("8.0")
    h.receive("safe_area_changed", { safeAreaInset: { top: 11, bottom: 34, left: 0, right: 0 } })
    h.receive("content_safe_area_changed", { contentSafeAreaInset: { top: 5, bottom: 6, left: 0, right: 0 } })
    expect(h.root.props["--tg-safe-area-inset-top"]).toBe("11px")
    expect(h.root.props["--tg-safe-area-inset-bottom"]).toBe("34px")
    expect(h.root.props["--tg-content-safe-area-inset-top"]).toBe("5px")
    h.receive("fullscreen_changed", { is_fullscreen: true, blur_enabled: false })
    expect(h.root.attrs["data-tg-fullscreen"]).toBe("on")
    expect(h.window.AgentprotoWindow.fullscreen).toBe("on")
    h.receive("fullscreen_failed", { error: "UNSUPPORTED" })
    expect(h.window.AgentprotoWindow.fullscreen).toBe("failed")
  })

  it("holds a back button a page asks for, whose presses reach the page only when no step back is left", () => {
    const h = run("8.0")
    const seen: string[] = []
    h.events.length = 0
    h.window.AgentprotoWindow.backButton.onPress(() => seen.push("press"))
    h.window.AgentprotoWindow.backButton.show()
    expect(h.events).toEqual([["web_app_setup_back_button", { is_visible: true }]])
    h.receive("back_button_pressed", "")
    expect(seen).toEqual(["press"])
  })

  it("asks for nothing without a version, and never reads one as a right: it is the page's own word", () => {
    const h = run(null)
    expect(h.events.map(e => e[0])).toEqual(["web_app_ready", "web_app_expand"])
    expect(h.window.AgentprotoWindow.version).toBe("")
    // A version a page can write is only a hint: nothing here is granted, and nothing else is sent.
    expect(h.window.AgentprotoWindow).not.toHaveProperty("capabilities")
    expect(h.window.AgentprotoWindow).not.toHaveProperty("callTool")
  })
})

describe("the window brick as a route", () => {
  const path = "/apps/@acme/notes/open/telegram/window.js"
  const { status, headers, body } = WINDOW_SCRIPT_ANSWER

  it("is the route the page matcher names, and never the entry page", () => {
    expect(matchOwnerOpenRoute("GET", path)).toEqual({ kind: "window", appId: "@acme/notes" })
    expect(matchOwnerOpenRoute("GET", "/apps/@acme/notes/open/telegram")).toEqual({ kind: "page", appId: "@acme/notes", rest: undefined })
    expect(matchOwnerOpenRoute("GET", "/apps/@acme/notes/open/telegram/settings")).toEqual({ kind: "page", appId: "@acme/notes", rest: "settings" })
    expect(OWNER_WINDOW_SCRIPT_NAME).toBe("window.js")
  })

  it("is readable with no credential at all: the answer is built from no request, so the same bytes answer every caller and every app", () => {
    expect(status).toBe(200)
    expect(String(headers["content-type"])).toContain("text/javascript")
    expect(headers["x-content-type-options"]).toBe("nosniff")
    // Nothing of a caller can reach these bytes: the answer is a constant, and the route adds only the rate limit.
    expect(body).toBe(WINDOW_SCRIPT_SOURCE)
    expect(Object.keys(headers).sort()).toEqual(["cache-control", "content-type", "referrer-policy", "x-content-type-options"])
  })

  it("holds no key, no token, no account and no address of the host: the only hosts it names are the web client origins", () => {
    expect(body).not.toMatch(/aok_|aoc_|obv1|ownerCode|ownerTrail|tgWebAppData|x-agentproto|owner-key|bearer|capabilities|userId|user_id|account|localhost|127\.0\.0\.1|\[::1\]/i)
    expect(body).not.toContain("${")
    expect(body).not.toContain("</script")
    expect([...new Set(body.match(/https:\/\/[a-z0-9.-]+/gi) ?? [])].sort()).toEqual([...ORIGINS].sort())
  })
})
