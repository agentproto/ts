/**
 * The page a card's button names and the page the exchange's door accepts are judged from ONE read of the approval-page settings.
 *
 * The operator can change either setting while the daemon runs (`approvals.uiBaseUrl`, `approvals.pageDecides`), so a card built
 * from the settings the daemon saw at boot keeps naming the page the door no longer accepts — the dangerous direction — or offers
 * nothing while the page would answer. Both directions are checked here, with no restart between them, and the unreadable read
 * too: a card then carries no button at all, never a page opened by default.
 */
import { APPROVAL_PAGE_APP_ID } from "@agentproto/apps"
import { describe, expect, it } from "vitest"

import { cardPageUrl, currentCardPage } from "../apps/approval-page-url.js"
import { currentApprovalPageApp, installApprovalPageSettings, type ApprovalPageSettings } from "../apps/link-gate.js"

const SESSION_CHAT = "@agentproto/session-chat"
const CONFIGURED = `https://me.example.com/d/route-9/apps/${SESSION_CHAT}/ui`

/** The address a card would open, when it carries one: a bare string, or the value the wiring returns. */
const urlOf = (carried: unknown): string | undefined =>
  typeof carried === "string" ? carried : carried !== null && typeof carried === "object" && "url" in carried ? String(carried.url) : undefined

/** The app a card's button would open, decoded; `undefined` when the card carries a sentence instead of an address. */
function appOf(carried: unknown): string | undefined {
  const url = urlOf(carried)
  return url === undefined ? undefined : /\/apps\/(.+)\/ui$/.exec(decodeURIComponent(new URL(url).pathname))?.[1]
}

async function withLiveSettings<T>(live: ApprovalPageSettings, run: () => Promise<T> | T): Promise<T> {
  const restore = installApprovalPageSettings(async () => ({ ...live }))
  try {
    return await run()
  } finally {
    restore()
  }
}

describe("the page's role and a card's address, from one read", () => {
  it("follows the page turned off while the daemon runs: no card promises the page the door now refuses", async () => {
    const live: ApprovalPageSettings = { uiBaseUrl: CONFIGURED, pageDecides: true }
    await withLiveSettings(live, async () => {
      expect(await currentApprovalPageApp()).toBe(APPROVAL_PAGE_APP_ID)
      expect(appOf(await currentCardPage("apr_1"))).toBe(APPROVAL_PAGE_APP_ID)
      // What the daemon saw at boot, kept in a variable the way the wiring used to keep it: it goes stale the moment the operator
      // moves the setting, and a card built from it would still open a page whose exchange the door now refuses.
      const atBoot: ApprovalPageSettings = { ...live }
      live.pageDecides = false
      const door = await currentApprovalPageApp()
      const button = await currentCardPage("apr_1")
      expect(door).toBe(SESSION_CHAT)
      // The page app is not offered any more: this base names another app's page, which cannot show the request, so the card
      // carries a sentence instead of a button — never the address of a page the door would refuse.
      expect(urlOf(button)).toBeUndefined()
      expect(button).toMatchObject({ refusal: expect.any(String), decides: false })
      expect(appOf(cardPageUrl(atBoot, "apr_1"))).toBe(APPROVAL_PAGE_APP_ID)
    })
  })

  it("follows the page turned on while the daemon runs: the card names the page the door now accepts", async () => {
    const live: ApprovalPageSettings = { uiBaseUrl: CONFIGURED, pageDecides: false }
    await withLiveSettings(live, async () => {
      expect(await currentApprovalPageApp()).toBe(SESSION_CHAT)
      const atBoot: ApprovalPageSettings = { ...live }
      live.pageDecides = true
      const door = await currentApprovalPageApp()
      const button = await currentCardPage("apr_1")
      expect(door).toBe(APPROVAL_PAGE_APP_ID)
      expect(appOf(button)).toBe(door)
      expect(button).toMatchObject({ decides: true })
      // The stale capture offered nothing here: the request went out in full while the page could have answered it.
      expect(urlOf(cardPageUrl(atBoot, "apr_1"))).toBeUndefined()
    })
  })

  it("follows a base changed while the daemon runs, and keeps naming the app the door accepts", async () => {
    const live: ApprovalPageSettings = { uiBaseUrl: CONFIGURED, pageDecides: true }
    await withLiveSettings(live, async () => {
      live.uiBaseUrl = `https://other.example.org/apps/${SESSION_CHAT}/ui`
      const button = await currentCardPage("apr_1")
      expect(button).toMatchObject({ decides: true })
      expect(new URL(urlOf(button)!).origin).toBe("https://other.example.org")
      expect(appOf(button)).toBe(await currentApprovalPageApp())
    })
  })

  it("carries nothing at all when the page is off and there is no page to name", async () => {
    // The default of any installation: the card must stay the card it always was, not become one that explains a missing page.
    await withLiveSettings({ pageDecides: false }, async () => {
      expect(await currentCardPage("apr_1")).toBeUndefined()
    })
  })

  it("carries nothing at all when the settings cannot be read: no page is opened by default", async () => {
    const restore = installApprovalPageSettings(async () => {
      throw new Error("unreadable")
    })
    try {
      // Unknown is not refused: a card that carried no page before this app existed must not start explaining one.
      expect(await currentCardPage("apr_1")).toBeUndefined()
    } finally {
      restore()
    }
  })
})
