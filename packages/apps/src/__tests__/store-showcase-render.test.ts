/**
 * The App Store panel never offers to install a showcase (a catalog listing
 * with no package, `installable: false`): no Install button on the card or
 * on the detail page, links to buy it and to the publisher's catalog instead,
 * and only for addresses that are safe to open.
 */

import { describe, expect, it } from "vitest"
import { EMPTY_VIEW, availableCount, installAction, renderCatalogAvailable, renderDetail, safeHttpsUrl } from "../store/ui/render.js"
import type { CatalogRow, StoreSnapshot } from "../store/ui/types.js"

const showcase: CatalogRow = {
  appId: "@acme/pro",
  name: "Pro",
  installable: false,
  installed: false,
  entitlement: { required: true, purchaseUrl: "https://shop.example.test/buy" },
  publisherCatalogUrl: "https://publisher.example.test/catalog.json",
}
const free: CatalogRow = {
  appId: "@acme/free",
  name: "Free",
  installed: false,
  source: { kind: "agentapp", url: "https://x.test/f.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
}
const snapshot = (rows: CatalogRow[]): StoreSnapshot => ({ catalog: rows, installed: [], updates: [] })

describe("a showcase in the App Store panel", () => {
  it("has no Install button on its card, but links to buy and to the publisher's catalog", () => {
    const html = renderCatalogAvailable([showcase])
    expect(html).not.toContain("store-install-btn")
    expect(html).not.toContain('data-decision="install"')
    expect(html).toContain('href="https://shop.example.test/buy"')
    expect(html).toContain('href="https://publisher.example.test/catalog.json"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain("not installable here")
  })

  it("has no Install button on its detail page", () => {
    const html = renderDetail(snapshot([showcase]), { ...EMPTY_VIEW, app: "@acme/pro" })
    expect(html).not.toContain("store-install-btn")
    expect(html).toContain('href="https://shop.example.test/buy"')
  })

  it("an installable entry keeps its Install button and gets no showcase link", () => {
    const html = renderCatalogAvailable([free])
    expect(html).toContain("store-install-btn")
    expect(html).not.toContain("store-showcase-link")
    expect(installAction(free)).toContain('data-decision="install"')
  })

  it.each([
    ["credentials", "https://trusted.example@evil.example/"],
    ["http", "http://shop.example.test/buy"],
    ["a script", "javascript:alert(1)"],
    ["a backslash", "https://shop.example.test\\evil.example"],
    ["whitespace", "https://shop.example.test/a b"],
    ["nothing", undefined],
  ])("draws no link for an address with %s", (_label, url) => {
    const html = installAction({ ...showcase, entitlement: { required: true, ...(url !== undefined ? { purchaseUrl: url } : {}) }, publisherCatalogUrl: url })
    expect(html).not.toContain("<a ")
    expect(html).not.toContain("store-install-btn")
    expect(html).not.toContain("evil.example")
  })

  it("normalises an address it opens", () => {
    expect(safeHttpsUrl("https://SHOP.example.test")).toBe("https://shop.example.test/")
  })
})

describe("the \"available\" count of the status line", () => {
  it("counts what can be installed: not a showcase, not an installed app, not a builtin panel", () => {
    const installed: CatalogRow = { ...free, appId: "@acme/had", installed: true }
    const panel: CatalogRow = { ...free, appId: "@acme/panel", category: "builtin" }
    expect(availableCount([free, showcase, installed, panel])).toBe(1)
    expect(availableCount([showcase])).toBe(0)
    expect(availableCount([free, { ...free, appId: "@acme/other" }])).toBe(2)
  })
})
