/**
 * The page a card's button opens, by ROLE: which app plays it, whether the daemon serves it, and whether the address the card
 * carries names that same app.
 *
 * The daemon's own page app has to be the one the exchange accepts, or the phone opens a page whose code the daemon refuses —
 * so the last case here compares the id in the card's address with the id the door resolves. Turned off, nothing moves: the role
 * is the configured page, exactly as before this app existed.
 */
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { APPROVAL_PAGE_APP_ID } from "@agentproto/apps"
import { describe, expect, it } from "vitest"

import { pageAppUrl } from "../apps/approval-page-url.js"
import { makeBuiltinPanelApps, resolveBuiltinPanelUi } from "../apps/builtin-apps.js"
import { approvalPageAppOf, currentApprovalPageApp, installApprovalPageSettings } from "../apps/link-gate.js"
import { createAppRegistry } from "../apps/registry.js"

const SESSION_CHAT = "@agentproto/session-chat"
const CONFIGURED = `https://me.example.com/d/route-9/apps/${SESSION_CHAT}/ui`

/** The role, with both settings read through the daemon's own reader. Always put back: it is module-level. */
async function withSettings<T>(pageDecides: boolean, uiBaseUrl: string | undefined, run: () => Promise<T> | T): Promise<T> {
  const restore = installApprovalPageSettings(async () => ({ uiBaseUrl, pageDecides }))
  try {
    return await run()
  } finally {
    restore()
  }
}

describe("the approval page by role", () => {
  it("is served by the daemon itself, with no tool at all", () => {
    const served = resolveBuiltinPanelUi(APPROVAL_PAGE_APP_ID, "http://127.0.0.1:1")
    // The bundle the build ships, not a stand-in: a document, and the page that names itself.
    expect(served?.html).toMatch(/^<!doctype html>/i)
    expect(served?.html).toContain("<title>agentproto approval</title>")
    expect(served?.tools).toEqual([])
  })

  it("off, the role stays the configured page: nothing moves", async () => {
    await withSettings(false, CONFIGURED, async () => {
      expect(await currentApprovalPageApp()).toBe(SESSION_CHAT)
    })
  })

  it("on, the role is the page app, and the card's address names that same app", async () => {
    await withSettings(true, CONFIGURED, async () => {
      const role = await currentApprovalPageApp()
      expect(role).toBe(APPROVAL_PAGE_APP_ID)
      const url = pageAppUrl(CONFIGURED, role, "apr_1")
      expect(url).toBe(`https://me.example.com/d/route-9/apps/${APPROVAL_PAGE_APP_ID}/ui?approval=apr_1`)
      // What the door resolves for the exchange is what the button's address leads to: one role, one page.
      expect(approvalPageAppOf(url)).toBe(role)
    })
  })

  it("is never mounted as an MCP app, so the apps list is the same with the setting off and on", () => {
    const ops = {
      listSessions: () => [],
      httpBaseUrl: "http://127.0.0.1:18790",
      isSessionChatInstalled: () => false,
      listTasks: (boardId?: string) => ({ boardId: boardId ?? "ws:default", tasks: [] }),
    }
    const ids = makeBuiltinPanelApps(ops).map(app => app.id)
    // The page is served, never mounted: no tool, no catalog entry, nothing for an agent to call.
    expect(ids).not.toContain(APPROVAL_PAGE_APP_ID)
  })

  it("an installed app can never take the page app's id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "approval-page-registry-"))
    const uiPath = join(dir, "ui.html")
    await writeFile(uiPath, "<!doctype html><html><body>NOT-THE-PAGE</body></html>")
    const persistPath = join(dir, "apps.json")
    const app = (appId: string) => ({ appId, dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: uiPath, tools: ["app_data_read"] } })
    createAppRegistry({ persistPath }).upsertApp(app(APPROVAL_PAGE_APP_ID))
    const warn = console.warn
    const lines: string[] = []
    console.warn = (line: unknown) => { lines.push(String(line)) }
    let reopened: ReturnType<typeof createAppRegistry>
    try {
      reopened = createAppRegistry({ persistPath })
    } finally {
      console.warn = warn
    }
    expect(reopened.getApp(APPROVAL_PAGE_APP_ID)).toBeUndefined()
    expect(lines.join("\n")).toMatch(/built-in app/)
  })
})
