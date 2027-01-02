/**
 * The approval PAGE app as a catalog handle (`ui` only, no agent, no tool). The daemon serves it from `resolveBuiltinPanelUi` on the
 * app route a phone can reach, and it is not mounted as an MCP app.
 */
import { defineApp, type AppHandle } from "@agentproto/app"
import { APPROVAL_PAGE_APP_ID, APPROVAL_PAGE_HTML, APPROVAL_PAGE_UI_TOOLS } from "./panel.js"

export { APPROVAL_PAGE_APP_ID, APPROVAL_PAGE_HTML, APPROVAL_PAGE_UI_TOOLS }

export const approvalPageApp: AppHandle = defineApp({
  id: APPROVAL_PAGE_APP_ID,
  name: "Approval page",
  description: "One request, and its two answers: the page a card's button opens. It shows the request the daemon hands back to the person the card was sent to, and nothing else.",
  agents: [],
  ui: {
    html: APPROVAL_PAGE_HTML,
    title: "Approval",
    tools: [...APPROVAL_PAGE_UI_TOOLS],
  },
})
