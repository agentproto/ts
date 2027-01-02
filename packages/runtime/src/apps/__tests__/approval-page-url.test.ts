/**
 * The address a card's button carries, turned round: the page it names must be the page that holds the card's code.
 *
 * These are the cases a phone meets — a device route, a tunnel base, a bare app page — and the ones that must be refused rather
 * than guessed, because a button to a page that cannot answer is worse than no button at all.
 */
import { describe, expect, it } from "vitest"

import { cardPageUrl, pageAppUrl, PAGE_ADDRESS_REFUSAL } from "../approval-page-url.js"

const PAGE = "@agentproto/approval-page"

describe("the approval page's own address", () => {
  it("names the page app on the device route the base already uses, and nothing else changes", () => {
    expect(pageAppUrl("https://me.example.com/d/route-1/apps/@agentproto/session-chat/ui", PAGE, "apr_1")).toBe(
      "https://me.example.com/d/route-1/apps/@agentproto/approval-page/ui?approval=apr_1",
    )
  })

  it("names it on a tunnel base too: the host is the operator's, the app is ours", () => {
    expect(pageAppUrl("https://quiet-hill.example.dev/apps/@agentproto/session-chat/ui", PAGE, "apr_2")).toBe(
      "https://quiet-hill.example.dev/apps/@agentproto/approval-page/ui?approval=apr_2",
    )
  })

  it("keeps a sub-path the base carried under the page", () => {
    expect(pageAppUrl("https://me.example.com/apps/other/ui/some/where", PAGE, "apr_3")).toBe(
      "https://me.example.com/apps/@agentproto/approval-page/ui/some/where?approval=apr_3",
    )
  })

  it("replaces a page app that is already the right one without doubling it", () => {
    expect(pageAppUrl(`https://me.example.com/apps/${PAGE}/ui`, PAGE, "apr_4")).toBe(
      `https://me.example.com/apps/${PAGE}/ui?approval=apr_4`,
    )
  })

  it.each([
    ["no base at all", undefined],
    ["a base that is not a URL", "not a url"],
    ["a console that is not an app page", "https://me.example.com/console"],
    ["an app page prefix, not the page", "https://me.example.com/apps/other/uiary"],
    ["a base already carrying a query", "https://me.example.com/apps/other/ui?x=1"],
    ["a base carrying a fragment", "https://me.example.com/apps/other/ui#top"],
    ["credentials in the base", "https://user:pw@me.example.com/apps/other/ui"],
  ])("refuses %s", (_name, base) => {
    expect(pageAppUrl(base, PAGE, "apr_5")).toBeUndefined()
  })

  it("says the request goes out in full, and promises no page", () => {
    expect(PAGE_ADDRESS_REFUSAL).toContain("sent here in full")
    expect(PAGE_ADDRESS_REFUSAL).not.toContain("page")
  })
})

describe("what a card's button carries for one request", () => {
  const CONFIGURED = "https://me.example.com/d/route-1/apps/@agentproto/session-chat/ui"

  it("off, keeps the configured page exactly as before: no page app in sight", () => {
    expect(cardPageUrl({ uiBaseUrl: CONFIGURED, pageDecides: false }, "apr_1")).toEqual({
      refusal: expect.stringContaining("@agentproto/session-chat"),
    })
  })

  it("off, with no base at all, points at nothing — as before", () => {
    expect(cardPageUrl({ pageDecides: false }, "apr_1")).toBeUndefined()
    expect(cardPageUrl(undefined, "apr_1")).toBeUndefined()
  })

  it("on, the button names the page app on the same host and device route", () => {
    expect(cardPageUrl({ uiBaseUrl: CONFIGURED, pageDecides: true }, "apr_1")).toBe(
      "https://me.example.com/d/route-1/apps/@agentproto/approval-page/ui?approval=apr_1",
    )
  })

  it("on, a base that names no app page is refused: the request is sent where it can be answered", () => {
    expect(cardPageUrl({ uiBaseUrl: "https://me.example.com/console", pageDecides: true }, "apr_1")).toEqual({ refusal: PAGE_ADDRESS_REFUSAL })
    expect(cardPageUrl({ pageDecides: true }, "apr_1")).toEqual({ refusal: PAGE_ADDRESS_REFUSAL })
  })
})
