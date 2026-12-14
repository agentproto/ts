/**
 * Direct tests for the pure helpers moved out of http-server.ts into
 * http-app-ui.ts, plus a check that http-server.ts still re-exports the
 * public names.
 */
import { describe, expect, it } from "vitest"
import type { IncomingMessage } from "node:http"

import * as server from "../http/http-server.js"
import {
  APP_ICON_RE,
  APP_MANIFEST_RE,
  INSTALLED_STORE_APP_ID,
  iframeEmbedAllowed,
  iframeEmbedOriginAllowed,
  normalizeStoreRedirectUrl,
  requestEmbedToken,
  requestHttpBaseUrl,
  resolveStoreRedirectUrl,
} from "../http/http-app-ui.js"

function req(headers: Record<string, string>, url = "/apps/x/ui"): IncomingMessage {
  return { headers, url } as unknown as IncomingMessage
}

describe("http-server re-exports", () => {
  it("re-exports the public names unchanged", () => {
    expect(server.normalizeStoreRedirectUrl).toBe(normalizeStoreRedirectUrl)
    expect(server.resolveStoreRedirectUrl).toBe(resolveStoreRedirectUrl)
    expect(server.requestHttpBaseUrl).toBe(requestHttpBaseUrl)
    expect(server.INSTALLED_STORE_APP_ID).toBe(INSTALLED_STORE_APP_ID)
  })
})

describe("store redirect", () => {
  it("builds the standalone url and keeps the query string", () => {
    expect(normalizeStoreRedirectUrl("/store", "@agentproto/store")).toBe("/apps/@agentproto/store/ui")
    expect(normalizeStoreRedirectUrl("/store?q=1&x=2", "@agentproto/store")).toBe("/apps/@agentproto/store/ui?q=1&x=2")
  })
  it("falls back to the builtin panel without an installed store", () => {
    expect(resolveStoreRedirectUrl("/store?a=1", undefined)).toBe(normalizeStoreRedirectUrl("/store?a=1"))
    expect(resolveStoreRedirectUrl("/store", { getApp: () => undefined } as never)).toBe(normalizeStoreRedirectUrl("/store"))
  })
  it("falls back when the installed store has no ui", () => {
    const registry = { getApp: () => ({ dir: "/nonexistent", ui: undefined }) } as never
    expect(resolveStoreRedirectUrl("/store", registry)).toBe(normalizeStoreRedirectUrl("/store"))
  })
  it("names the installed store app", () => {
    expect(INSTALLED_STORE_APP_ID).toBe("@agentproto/app-store")
  })
})

describe("route patterns", () => {
  it("matches manifest and icon paths", () => {
    expect(APP_MANIFEST_RE.exec("/apps/@a/b/manifest.webmanifest")?.[1]).toBe("@a/b")
    expect(APP_ICON_RE.exec("/apps/demo/icons/12")?.slice(1)).toEqual(["demo", "12"])
    expect(APP_ICON_RE.test("/apps/demo/icons/123")).toBe(false)
  })
})

describe("requestEmbedToken", () => {
  it("reads the et query parameter", () => {
    expect(requestEmbedToken(req({}, "/apps/x/ui?et=abc"))).toBe("abc")
    expect(requestEmbedToken(req({}, "/apps/x/ui"))).toBeNull()
  })
})

describe("iframeEmbedOriginAllowed", () => {
  const app = { ui: { csp: { frameDomains: ["https://host.example"] } } }
  it("refuses without Origin and Referer", () => {
    expect(iframeEmbedOriginAllowed(req({}), app)).toBe(false)
  })
  it("allows vscode webviews and declared frame domains", () => {
    expect(iframeEmbedOriginAllowed(req({ origin: "vscode-webview://abc" }), app)).toBe(true)
    expect(iframeEmbedOriginAllowed(req({ referer: "https://host.example/page" }), app)).toBe(true)
  })
  it("refuses other origins, including the daemon's own", () => {
    expect(iframeEmbedOriginAllowed(req({ origin: "https://evil.example" }), app)).toBe(false)
    expect(iframeEmbedOriginAllowed(req({ origin: "http://127.0.0.1:4000", host: "127.0.0.1:4000" }), {})).toBe(false)
  })
})

describe("iframeEmbedAllowed", () => {
  const app = { ui: { csp: { frameDomains: ["https://host.example"] } } }
  it("refuses a non-iframe fetch destination", () => {
    expect(iframeEmbedAllowed(req({ "sec-fetch-dest": "document", origin: "vscode-webview://abc" }), app)).toBe(false)
  })
  it("refuses without Origin and Referer", () => {
    expect(iframeEmbedAllowed(req({ "sec-fetch-dest": "iframe" }), app)).toBe(false)
  })
  it("allows the daemon's own origin, vscode webviews and declared frame domains", () => {
    expect(iframeEmbedAllowed(req({ origin: "http://127.0.0.1:4000", host: "127.0.0.1:4000" }), {})).toBe(true)
    expect(iframeEmbedAllowed(req({ "sec-fetch-dest": "iframe", origin: "vscode-webview://abc" }), app)).toBe(true)
    expect(iframeEmbedAllowed(req({ referer: "https://host.example/x" }), app)).toBe(true)
  })
  it("refuses a foreign origin", () => {
    expect(iframeEmbedAllowed(req({ origin: "https://evil.example", host: "127.0.0.1:4000" }), app)).toBe(false)
  })
})
